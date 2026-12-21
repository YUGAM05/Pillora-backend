import { Types } from 'mongoose';
import Counter from './models/Counter';

/**
 * Atomic per-clinic sequence. Safe under concurrency: MongoDB applies $inc on
 * one document atomically, and the unique (hospitalId, key) index makes two
 * racing upserts collapse into one (the loser retries once).
 */
export const nextSeq = async (hospitalId: Types.ObjectId | string, key: string): Promise<number> => {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const row: any = await Counter.findOneAndUpdate(
                { hospitalId, key },
                { $inc: { seq: 1 } },
                { upsert: true, new: true, lean: true },
            );
            return row.seq;
        } catch (err: any) {
            if (err?.code !== 11000 || attempt === 2) throw err;
        }
    }
    throw new Error('unreachable');
};

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** Calendar parts of a moment in India time. */
export const istParts = (d: Date) => {
    const t = new Date(d.getTime() + IST_OFFSET_MS);
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, day: t.getUTCDate() };
};

/** "2026-12-21" in India time. */
export const istDateKey = (d: Date = new Date()): string => {
    const { y, m, day } = istParts(d);
    return `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

/** Indian financial year (1 April – 31 March, India time), e.g. "2026-27". */
export const financialYear = (d: Date = new Date()): string => {
    const { y, m } = istParts(d);
    const start = m >= 4 ? y : y - 1;
    return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

export const pad = (n: number, width = 6) => String(n).padStart(width, '0');

/** P-000123 */
export const formatPatientCode = (seq: number) => `P-${pad(seq)}`;

/** INV/2026-27/000123 (prefix editable per clinic) */
export const formatInvoiceNumber = (prefix: string, fy: string, seq: number) =>
    `${(prefix || 'INV').trim()}/${fy}/${pad(seq)}`;

/** RX-2026-000123 (calendar year, India time) */
export const formatRxNumber = (d: Date, seq: number) => `RX-${istParts(d).y}-${pad(seq)}`;

export const counterKeys = {
    patient: () => 'patient',
    invoice: (fy: string) => `invoice:${fy}`,
    rx: (d: Date) => `rx:${istParts(d).y}`,
    token: (dateKey: string, doctorId: string) => `token:${dateKey}:${doctorId}`,
};
