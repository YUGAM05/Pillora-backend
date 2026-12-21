import { Request, Response } from 'express';
import { Types } from 'mongoose';
import Payment from '../models/Payment';
import Invoice from '../models/Invoice';
import Doctor from '../../models/Doctor';
import { audit } from '../audit';
import { istDateKey } from '../counters';
import { csvCell } from '../billingRules';
import { ctxOf, fail } from './patientController';

/**
 * Daily collection report: money in and out by payment mode, by doctor and by
 * day, from the payment entries (refunds count on the day they are paid back).
 * Doctors see only their own patients' collections.
 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 92;

const range = (req: Request): { from: string; to: string; error?: string } => {
    const today = istDateKey();
    const from = DAY.test(String(req.query.from)) ? String(req.query.from) : today;
    const to = DAY.test(String(req.query.to)) ? String(req.query.to) : from;
    if (from > to) return { from, to, error: 'The start date is after the end date.' };
    if ((Date.parse(to) - Date.parse(from)) / 864e5 > MAX_DAYS) return { from, to, error: `Choose at most ${MAX_DAYS} days.` };
    return { from, to };
};

/** Doctor filter: doctors are limited to themselves; others may pick one. */
const doctorFilter = (req: Request): { id: Types.ObjectId | null; error?: string } => {
    const ctx = ctxOf(req);
    if (ctx.role === 'doctor') return ctx.doctorId ? { id: new Types.ObjectId(String(ctx.doctorId)) } : { id: null, error: 'Your login is not linked to a doctor.' };
    const d = String(req.query.doctorId || '');
    if (!d) return { id: null };
    return Types.ObjectId.isValid(d) ? { id: new Types.ObjectId(d) } : { id: null, error: 'Unknown doctor.' };
};

const loadEntries = async (req: Request) => {
    const ctx = ctxOf(req);
    const r = range(req); if (r.error) return { error: r.error };
    const d = doctorFilter(req); if (d.error) return { error: d.error };
    const q: any = { hospitalId: ctx.hospitalId, dateKey: { $gte: r.from, $lte: r.to } };
    if (d.id) q.doctorId = d.id;
    const rows: any[] = await Payment.find(q).select('-reason').sort({ receivedAt: 1 }).limit(20000).lean();
    return { rows, from: r.from, to: r.to, doctorId: d.id };
};

const names = async (hospitalId: Types.ObjectId) => {
    const rows: any[] = await Doctor.find({ hospital: hospitalId }).select('name').lean();
    return new Map(rows.map((x) => [String(x._id), x.name]));
};

type Bucket = { inPaise: number; outPaise: number; netPaise: number; count: number };
const bucket = (): Bucket => ({ inPaise: 0, outPaise: 0, netPaise: 0, count: 0 });
const add = (b: Bucket, p: any) => {
    if (p.kind === 'refund') b.outPaise += p.amountPaise; else b.inPaise += p.amountPaise;
    b.netPaise = b.inPaise - b.outPaise; b.count++;
};

/** GET /reports/collections?from=&to=&doctorId= */
export const collections = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const e: any = await loadEntries(req);
        if (e.error) { res.status(400).json({ message: e.error }); return; }
        const docNames = await names(ctx.hospitalId);
        const total = bucket();
        const byMode = new Map<string, Bucket>(); const byDoctor = new Map<string, Bucket>(); const byDay = new Map<string, Bucket>();
        for (const p of e.rows) {
            add(total, p);
            for (const [m, k] of [[byMode, p.mode], [byDoctor, p.doctorId ? String(p.doctorId) : ''], [byDay, p.dateKey]] as [Map<string, Bucket>, string][]) {
                if (!m.has(k)) m.set(k, bucket());
                add(m.get(k)!, p);
            }
        }
        // Bills made in the same days (what was billed vs collected, and what is still owed).
        const invQ: any = { hospitalId: ctx.hospitalId, invoiceDate: { $gte: new Date(`${e.from}T00:00:00+05:30`), $lte: new Date(`${e.to}T23:59:59.999+05:30`) } };
        if (e.doctorId) invQ.doctorId = e.doctorId;
        const invs: any[] = await Invoice.find(invQ).select('status totalPaise discountPaise taxPaise duePaise').lean();
        const live = invs.filter((i) => i.status !== 'cancelled');
        const billed = {
            count: live.length, cancelled: invs.length - live.length,
            totalPaise: live.reduce((a, i) => a + i.totalPaise, 0),
            discountPaise: live.reduce((a, i) => a + (i.discountPaise || 0), 0),
            taxPaise: live.reduce((a, i) => a + (i.taxPaise || 0), 0),
            duePaise: live.reduce((a, i) => a + (i.duePaise || 0), 0),
        };
        await audit(req, { action: 'view', entity: 'collections_report' });
        res.json({
            from: e.from, to: e.to, doctorId: e.doctorId, total, billed,
            byMode: [...byMode.entries()].map(([mode, b]) => ({ mode, ...b })).sort((a, b) => b.netPaise - a.netPaise),
            byDoctor: [...byDoctor.entries()].map(([id, b]) => ({ doctorId: id || null, name: id ? docNames.get(id) || 'Doctor' : 'No doctor', ...b })).sort((a, b) => b.netPaise - a.netPaise),
            byDay: [...byDay.entries()].map(([date, b]) => ({ date, ...b })).sort((a, b) => a.date.localeCompare(b.date)),
            truncated: e.rows.length >= 20000,
        });
    } catch (err) { fail(res, err, 'make the report'); }
};

const IST = 'Asia/Kolkata';
const MODE: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', online: 'Online', other: 'Other' };
const amount = (p: number) => (p / 100).toFixed(2);

/** GET /reports/collections.csv  every entry, for Excel / the accountant. Contains patient names: audited. */
export const collectionsCsv = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const e: any = await loadEntries(req);
        if (e.error) { res.status(400).json({ message: e.error }); return; }
        const docNames = await names(ctx.hospitalId);
        const invIds = [...new Set(e.rows.map((p: any) => String(p.invoiceId)))];
        const invs: any[] = invIds.length ? await Invoice.find({ hospitalId: ctx.hospitalId, _id: { $in: invIds } }).select('invoiceNumber billTo').lean() : [];
        const byId = new Map(invs.map((i) => [String(i._id), i]));
        const lines = [['Date', 'Time', 'Invoice', 'Patient ID', 'Patient', 'Doctor', 'Type', 'Mode', 'Reference', 'Amount (Rs)'].join(',')];
        for (const p of e.rows) {
            const inv: any = byId.get(String(p.invoiceId)) || {};
            const time = new Date(p.receivedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: IST });
            lines.push([
                p.dateKey, time, csvCell(inv.invoiceNumber || ''), csvCell(inv.billTo?.code || ''), csvCell(inv.billTo?.name || ''),
                csvCell(p.doctorId ? docNames.get(String(p.doctorId)) || '' : ''), p.kind === 'refund' ? 'Refund' : 'Payment',
                MODE[p.mode] || p.mode, csvCell(p.reference || ''), `${p.kind === 'refund' ? '-' : ''}${amount(p.amountPaise)}`,
            ].join(','));
        }
        await audit(req, { action: 'export', entity: 'collections_report', fieldsChanged: [`${e.from}..${e.to}`] });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="collections-${e.from}${e.to !== e.from ? `-to-${e.to}` : ''}.csv"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(`\uFEFF${lines.join('\r\n')}\r\n`); // BOM so Excel reads it as UTF-8
    } catch (err) { fail(res, err, 'export the report'); }
};
