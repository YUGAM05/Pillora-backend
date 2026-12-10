import axios from 'axios';
import mongoose from 'mongoose';
import SalesLead, { ISalesLead, SalesLeadStatus } from '../models/SalesLead';
import SalesMessage from '../models/SalesMessage';
import SalesDailyCount from '../models/SalesDailyCount';
import { sendWhatsAppTemplate } from './whatsappService';
import { sendAdminAlertEmail } from './emailService';

/**
 * WhatsApp sales outreach to doctors and clinics (admin panel > Sales leads).
 *
 * Uses the same WhatsApp Cloud API number as appointment reminders and OTPs,
 * but none of their code paths: invites and follow-ups go through a queue in
 * MongoDB (SalesLead.queuedKind), replies come in through the existing webhook
 * (controllers/whatsappController.ts calls handleSalesInbound first).
 *
 * Vercel only runs code while a request is open, so the queue is drained
 *  - right after "Send demo invite", inside the same function call (waitUntil), and
 *  - by POST /api/cron/sales-queue and /api/cron/sales-followups (voice-server timers).
 */

// ------------------------------------------------------------------ config

export const SALES_INVITE_TEMPLATE = 'pillora_demo_invite_v1';
export const SALES_FOLLOWUP_TEMPLATE = 'pillora_followup_v1';
export const SALES_TEMPLATE_LANGUAGE = 'en';
const DEFAULT_BOOKING_LINK = 'https://calendar.app.google/7fDoT71PRzMDNBMf9';
const FOLLOWUP_AFTER_MS = 3 * 24 * 3600 * 1000;

export const salesConfig = () => {
    const cap = parseInt(process.env.SALES_DAILY_CAP || '', 10);
    const budget = parseInt(process.env.SALES_QUEUE_BUDGET_MS || '', 10);
    return {
        dailyCap: Number.isFinite(cap) && cap >= 0 ? Math.min(cap, 1000) : 100,
        bookingLink: (process.env.SALES_BOOKING_LINK || '').trim() || DEFAULT_BOOKING_LINK,
        dryRun: String(process.env.WHATSAPP_DRY_RUN || '').toLowerCase() === 'true',
        // How long one queue run may keep sending. Vercel stops a function after its
        // max duration (300 s by default), so stay well inside it.
        queueBudgetMs: Number.isFinite(budget) && budget > 0 ? budget : 240_000,
    };
};

// ------------------------------------------------------------------ indexes

/**
 * The unique indexes (lead phone, WhatsApp message id, cap day) are what stop
 * duplicate leads, duplicate webhook deliveries and going over the daily cap.
 * Mongoose's automatic index build doesn't run in this app (bufferCommands is
 * off globally, so it fails before the connection opens), so build them here,
 * once per process, before the first write. `npm run migrate:sales` does the same.
 */
let indexesReady: Promise<void> | null = null;
export const ensureSalesIndexes = (): Promise<void> => {
    if (!indexesReady) {
        indexesReady = Promise.all([SalesLead.createIndexes(), SalesMessage.createIndexes(), SalesDailyCount.createIndexes()])
            .then(() => undefined)
            .catch((err) => {
                indexesReady = null; // try again next time
                throw err;
            });
    }
    return indexesReady;
};

// ------------------------------------------------------------------ phones

/**
 * Indian mobile number → digits with country code 91 (e.g. "098765 43210",
 * "+91-98765-43210", "0091 9876543210" → "919876543210"). Returns null for
 * anything that isn't a 10-digit Indian mobile (6-9 first digit): landlines
 * and foreign numbers can't be checked here, so they are rejected.
 */
export const normalizeIndianPhone = (raw: unknown): string | null => {
    let d = String(raw ?? '').replace(/\D/g, '');
    if (!d) return null;
    if (d.startsWith('0091')) d = d.slice(4);
    else if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
    else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
    if (!/^[6-9]\d{9}$/.test(d)) return null;
    return '91' + d;
};

// ------------------------------------------------------------------ CSV

/** Small RFC 4180 CSV parser (quoted fields, "" escapes, CRLF/LF). */
export const parseCsv = (text: string): string[][] => {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;
    const src = text.replace(/^﻿/, '');
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (inQuotes) {
            if (c === '"') {
                if (src[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else field += c;
        } else if (c === '"') inQuotes = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && src[i + 1] === '\n') i++;
            row.push(field); field = '';
            if (row.some((f) => f.trim() !== '')) rows.push(row);
            row = [];
        } else field += c;
    }
    row.push(field);
    if (row.some((f) => f.trim() !== '')) rows.push(row);
    return rows;
};

export interface ImportReport {
    totalRows: number;
    imported: number;
    duplicates: number;
    invalid: number;
    problems: { row: number; reason: string }[];
}

const MAX_IMPORT_ROWS = 5000;

/** CSV columns: name, clinic_name, city, phone (header row required; order free; optional source). */
export const importLeadsFromCsv = async (csvText: string, defaultSource = 'csv_import'): Promise<ImportReport> => {
    await ensureSalesIndexes();
    const rows = parseCsv(csvText);
    if (rows.length === 0) throw new SalesError('The file is empty.', 400);
    const header = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
    const col = (name: string) => header.indexOf(name);
    const iName = col('name'), iClinic = col('clinic_name'), iCity = col('city'), iPhone = col('phone'), iSource = col('source');
    if (iName < 0 || iPhone < 0) {
        throw new SalesError('The first row must be the header: name, clinic_name, city, phone', 400);
    }
    const dataRows = rows.slice(1);
    if (dataRows.length > MAX_IMPORT_ROWS) throw new SalesError(`At most ${MAX_IMPORT_ROWS} rows per file.`, 400);

    const report: ImportReport = { totalRows: dataRows.length, imported: 0, duplicates: 0, invalid: 0, problems: [] };
    const note = (row: number, reason: string) => { if (report.problems.length < 100) report.problems.push({ row, reason }); };

    const seen = new Set<string>();
    const candidates: { rowNo: number; doc: any }[] = [];
    dataRows.forEach((r, idx) => {
        const rowNo = idx + 2; // spreadsheet row number (header is row 1)
        const get = (i: number) => (i >= 0 ? String(r[i] ?? '').trim() : '');
        const name = get(iName);
        const phone = normalizeIndianPhone(get(iPhone));
        if (!name) { report.invalid++; note(rowNo, 'Name is missing'); return; }
        if (!phone) { report.invalid++; note(rowNo, `Not a valid Indian mobile number: "${get(iPhone)}"`); return; }
        if (seen.has(phone)) { report.duplicates++; note(rowNo, `Duplicate of an earlier row (${phone})`); return; }
        seen.add(phone);
        candidates.push({
            rowNo,
            doc: {
                name: name.slice(0, 120),
                clinicName: get(iClinic).slice(0, 160) || undefined,
                city: get(iCity).slice(0, 80) || undefined,
                phone,
                source: (get(iSource) || defaultSource).slice(0, 60),
                status: 'new',
            },
        });
    });

    if (candidates.length) {
        const existing = await SalesLead.find({ phone: { $in: candidates.map((c) => c.doc.phone) } }).select('phone').lean();
        const existingSet = new Set(existing.map((e: any) => e.phone));
        const fresh = candidates.filter((c) => {
            if (existingSet.has(c.doc.phone)) {
                report.duplicates++;
                note(c.rowNo, `Already in your leads (${c.doc.phone})`);
                return false;
            }
            return true;
        });
        if (fresh.length) {
            try {
                const inserted = await SalesLead.insertMany(fresh.map((c) => c.doc), { ordered: false });
                report.imported += inserted.length;
            } catch (err: any) {
                // Another import added some of the same phones in the meantime.
                const insertedCount = err?.insertedDocs?.length ?? err?.result?.insertedCount ?? 0;
                const dupCount = (err?.writeErrors || []).filter((w: any) => (w.code ?? w.err?.code) === 11000).length;
                if (!dupCount) throw err;
                report.imported += insertedCount;
                report.duplicates += dupCount;
            }
        }
    }
    return report;
};

// ------------------------------------------------------------------ daily cap

/** YYYY-MM-DD in India time. */
export const istDay = (d: Date = new Date()): string =>
    new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

export const sentToday = async (now = new Date()): Promise<number> => {
    const row = await SalesDailyCount.findOne({ day: istDay(now) }).lean();
    return row?.sent || 0;
};

/** Takes one slot of today's cap. False when the cap is used up. Atomic. */
export const reserveDailySlot = async (cap: number, now = new Date()): Promise<boolean> => {
    if (cap <= 0) return false;
    const day = istDay(now);
    try {
        const res = await SalesDailyCount.findOneAndUpdate(
            { day, sent: { $lt: cap } },
            { $inc: { sent: 1 } },
            { upsert: true, new: true }
        );
        return !!res;
    } catch (err: any) {
        // Upsert hit the unique `day` index: today's row exists and is full.
        if (err?.code === 11000) return false;
        throw err;
    }
};

export const releaseDailySlot = async (now = new Date()) => {
    await SalesDailyCount.updateOne({ day: istDay(now), sent: { $gt: 0 } }, { $inc: { sent: -1 } });
};

// ------------------------------------------------------------------ sending

export class SalesError extends Error {
    status: number;
    constructor(message: string, status = 400) {
        super(message);
        this.status = status;
    }
}

interface SendResult { ok: boolean; id?: string; error?: string; dryRun?: boolean }

const errText = (e: any): string => {
    if (!e) return 'Unknown error';
    if (typeof e === 'string') return e.slice(0, 1000);
    const m = e?.error?.message || e?.message;
    const code = e?.error?.code;
    return (m ? `${code ? code + ': ' : ''}${m}` : JSON.stringify(e)).slice(0, 1000);
};

const dryRunId = () => `dryrun.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;

const sendTemplate = async (to: string, template: string, params: string[]): Promise<SendResult> => {
    if (salesConfig().dryRun) {
        console.log(`[Sales][DRY RUN] template ${template} → ${to} params=${JSON.stringify(params)}`);
        return { ok: true, id: dryRunId(), dryRun: true };
    }
    const components = [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }];
    const res: any = await sendWhatsAppTemplate(to, template, SALES_TEMPLATE_LANGUAGE, components);
    if (res?.success) return { ok: true, id: res.data?.messages?.[0]?.id };
    return { ok: false, error: errText(res?.error) };
};

/** Free-form text (only allowed within 24 h of the lead's last message). */
const sendText = async (to: string, body: string): Promise<SendResult> => {
    if (salesConfig().dryRun) {
        console.log(`[Sales][DRY RUN] text → ${to}:\n${body}`);
        return { ok: true, id: dryRunId(), dryRun: true };
    }
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
    if (!phoneNumberId || !accessToken) return { ok: false, error: 'WhatsApp API configuration missing' };
    try {
        const r = await axios.post(
            `https://graph.facebook.com/v20.0/${phoneNumberId}/messages`,
            { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body, preview_url: true } },
            { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, timeout: 15000 }
        );
        return { ok: true, id: r.data?.messages?.[0]?.id };
    } catch (e: any) {
        return { ok: false, error: errText(e?.response?.data || e?.message) };
    }
};

/** "Dr. Mehta" / "dr mehta" → "Mehta", so "Dr. {{name}}" never reads "Dr. Dr. Mehta". */
export const doctorName = (name: string): string =>
    String(name || '').trim().replace(/^(dr\.?\s+|doctor\s+)/i, '').trim() || String(name || '').trim();

export const replyTexts = (name: string, link: string) => {
    const n = doctorName(name);
    return {
        yes:
            `Great, thank you Dr. ${n}! Please pick a time that suits you here (takes 30 seconds):\n${link}\n\n` +
            `You'll get a Google Meet link by email as soon as you book. Looking forward to showing you Pillora.`,
        more:
            `Happy to explain, Dr. ${n}. Pillora helps clinics and hospitals manage appointments in three ways:\n\n` +
            `1. Website booking: patients book online, 24/7\n` +
            `2. AI calling: an AI assistant answers calls and books appointments, so no call goes unanswered\n` +
            `3. Walk-ins: your front desk adds walk-in patients to the same schedule\n\n` +
            `The result is fewer missed calls and a calmer front desk.\n\n` +
            `If you'd like to see it working, you can book a quick 15-minute demo here:\n${link}`,
        stop:
            `No problem, Dr. ${n}, thank you for letting us know. We won't message you again. ` +
            `If you ever want to explore appointment automation, you can reach us anytime on this number.`,
    };
};

// ------------------------------------------------------------------ queue

/**
 * POST /admin/sales/leads/send-invite. Puts eligible leads in the queue.
 * Refuses (409) when they wouldn't all fit in what's left of today's cap.
 */
export const queueInvites = async (leadIds: string[], now = new Date()) => {
    await ensureSalesIndexes();
    const ids = Array.from(new Set((leadIds || []).map(String))).filter((id) => mongoose.isValidObjectId(id));
    if (!ids.length) throw new SalesError('Select at least one lead.', 400);
    if (ids.length > 500) throw new SalesError('Select at most 500 leads at a time.', 400);

    const leads = await SalesLead.find({ _id: { $in: ids } }).select('status lastSentAt queuedKind').lean();
    const skipped = { optedOut: 0, alreadySent: 0, alreadyQueued: 0, notFound: ids.length - leads.length };
    const eligible: string[] = [];
    for (const l of leads as any[]) {
        if (l.status === 'opted_out') skipped.optedOut++;
        else if (l.lastSentAt || l.status === 'booked') skipped.alreadySent++;
        else if (l.queuedKind) skipped.alreadyQueued++;
        else eligible.push(String(l._id));
    }

    const { dailyCap } = salesConfig();
    const remaining = await remainingToday(now);
    if (eligible.length > remaining) {
        throw new SalesError(
            `Only ${remaining} of today's ${dailyCap} invites are left, but ${eligible.length} leads can be sent. Select fewer leads or try tomorrow.`,
            409
        );
    }
    let queued = 0;
    if (eligible.length) {
        const r = await SalesLead.updateMany(
            { _id: { $in: eligible }, queuedKind: null, lastSentAt: null, status: { $nin: ['opted_out', 'booked'] } },
            { $set: { queuedKind: 'invite', queuedAt: now } }
        );
        queued = r.modifiedCount;
    }
    return { queued, skipped, remainingAfter: Math.max(0, remaining - queued) };
};

/** Today's cap minus what was sent and what is already waiting in the queue. */
export const remainingToday = async (now = new Date()): Promise<number> => {
    const { dailyCap } = salesConfig();
    const [sent, queued] = await Promise.all([sentToday(now), SalesLead.countDocuments({ queuedKind: { $ne: null } })]);
    return Math.max(0, dailyCap - sent - queued);
};

/** Mongo filter for leads that are due their one follow-up. */
export const followupDueFilter = (now = new Date()) => ({
    status: 'sent',
    lastSentAt: { $ne: null, $lte: new Date(now.getTime() - FOLLOWUP_AFTER_MS) },
    followupSentAt: null,
    lastReplyAt: null,
    queuedKind: null,
});

/** Daily job: queue follow-ups (oldest invites first), as many as today's cap allows. */
export const queueFollowups = async (now = new Date()): Promise<number> => {
    const room = await remainingToday(now);
    if (room <= 0) return 0;
    const due = await SalesLead.find(followupDueFilter(now)).sort({ lastSentAt: 1 }).limit(room).select('_id').lean();
    if (!due.length) return 0;
    const r = await SalesLead.updateMany(
        { _id: { $in: due.map((d: any) => d._id) }, ...followupDueFilter(now) },
        { $set: { queuedKind: 'followup', queuedAt: now } }
    );
    return r.modifiedCount;
};

const LOCK_ID = 'sales-queue';
const locks = () => mongoose.connection.collection<{ _id: string; lockedUntil: Date }>('sales_locks');

const takeLock = async (ms: number): Promise<boolean> => {
    const now = new Date();
    try {
        await locks().findOneAndUpdate(
            { _id: LOCK_ID, lockedUntil: { $lt: now } },
            { $set: { lockedUntil: new Date(now.getTime() + ms) } },
            { upsert: true }
        );
        return true; // matched an expired lock, or created it: we hold it
    } catch (err: any) {
        if (err?.code === 11000) return false; // someone else holds it
        throw err;
    }
};
const freeLock = async () => { await locks().updateOne({ _id: LOCK_ID }, { $set: { lockedUntil: new Date(0) } }); };

export const randomDelayMs = () => 3000 + Math.floor(Math.random() * 5001); // 3-8 s
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface QueueRunResult { sent: number; failed: number; skipped: number; capReached: boolean; left: number; busy?: boolean }

/**
 * Sends queued invites/follow-ups one by one with a random 3-8 s gap.
 * Only one run at a time (lock in sales_locks). Stops before its time budget runs
 * out; whatever is left stays queued for the next run.
 */
export const processSalesQueue = async (opts: { budgetMs?: number; delay?: () => Promise<void> } = {}): Promise<QueueRunResult> => {
    const { dailyCap, queueBudgetMs } = salesConfig();
    const budget = opts.budgetMs ?? queueBudgetMs;
    const delay = opts.delay ?? (() => sleep(randomDelayMs()));
    const result: QueueRunResult = { sent: 0, failed: 0, skipped: 0, capReached: false, left: 0 };

    await ensureSalesIndexes();
    if (!(await takeLock(budget + 60_000))) return { ...result, busy: true };
    const started = Date.now();
    try {
        let first = true;
        while (true) {
            // Leave room for the longest gap plus one API call.
            if (Date.now() - started > budget - 8000 - 15000 && !first) break;
            const lead = await SalesLead.findOneAndUpdate(
                { queuedKind: { $in: ['invite', 'followup'] } },
                { $set: { queuedKind: null } },
                { sort: { queuedAt: 1 }, new: false }
            ).lean<ISalesLead & { _id: any }>();
            if (!lead) break;
            const kind = lead.queuedKind as 'invite' | 'followup';
            const now = new Date();

            const eligible = kind === 'invite'
                ? !lead.lastSentAt && lead.status !== 'opted_out' && lead.status !== 'booked'
                : lead.status === 'sent' && !lead.followupSentAt && !lead.lastReplyAt && !!lead.lastSentAt;
            if (!eligible) { result.skipped++; continue; }

            if (!(await reserveDailySlot(dailyCap, now))) {
                result.capReached = true;
                const msg = `Not sent: today's limit of ${dailyCap} messages was reached.`;
                if (kind === 'invite') await SalesLead.updateOne({ _id: lead._id }, { $set: { lastError: msg, lastErrorAt: now } });
                // Nothing else can go today: take the remaining invites out of the queue
                // (admin can send them again tomorrow). Follow-ups are picked up again tomorrow.
                await SalesLead.updateMany({ queuedKind: 'invite' }, { $set: { queuedKind: null, lastError: msg, lastErrorAt: now } });
                await SalesLead.updateMany({ queuedKind: 'followup' }, { $set: { queuedKind: null } });
                break;
            }

            if (!first) await delay();
            first = false;

            const template = kind === 'invite' ? SALES_INVITE_TEMPLATE : SALES_FOLLOWUP_TEMPLATE;
            const name = doctorName(lead.name);
            const params = kind === 'invite' ? [name, lead.city || 'your city'] : [name];
            const sendRes = await sendTemplate(lead.phone, template, params);
            const sentAt = new Date();

            await SalesMessage.create({
                lead: lead._id,
                direction: 'out',
                type: 'template',
                template,
                body: `${template} (${params.join(', ')})`,
                whatsappMessageId: sendRes.ok ? sendRes.id : undefined,
                status: sendRes.ok ? (sendRes.dryRun ? 'dry_run' : 'accepted') : 'error',
                error: sendRes.ok ? undefined : sendRes.error,
            });

            if (sendRes.ok) {
                result.sent++;
                if (kind === 'invite') {
                    await SalesLead.updateOne(
                        { _id: lead._id },
                        { $set: { lastSentAt: sentAt, ...(lead.status === 'new' ? { status: 'sent' } : {}) }, $unset: { lastError: 1, lastErrorAt: 1 } }
                    );
                } else {
                    await SalesLead.updateOne({ _id: lead._id }, { $set: { followupSentAt: sentAt }, $unset: { lastError: 1, lastErrorAt: 1 } });
                }
            } else {
                // Not sent: give the slot back, keep the error, no automatic retry.
                result.failed++;
                await releaseDailySlot(now);
                await SalesLead.updateOne({ _id: lead._id }, { $set: { lastError: sendRes.error, lastErrorAt: sentAt } });
                console.error(`[Sales] ${template} to ${lead.phone} failed:`, sendRes.error);
            }
        }
    } finally {
        await freeLock();
    }
    result.left = await SalesLead.countDocuments({ queuedKind: { $ne: null } });
    return result;
};

/**
 * Drains the queue without holding up the HTTP reply. On Vercel the function is
 * kept alive for it through waitUntil (the request context Vercel provides);
 * on a normal Node server the promise just runs on.
 */
export const kickSalesQueue = () => {
    const p = processSalesQueue().catch((e) => console.error('[Sales] queue run failed:', e?.message || e));
    try {
        const ctx = (globalThis as any)[Symbol.for('@vercel/request-context')]?.get?.();
        if (ctx?.waitUntil) ctx.waitUntil(p);
    } catch { /* not on Vercel */ }
    return p;
};

/** Cron: daily follow-ups, then send them. */
export const runSalesFollowups = async (opts: Parameters<typeof processSalesQueue>[0] = {}) => {
    const queued = await queueFollowups();
    const run = await processSalesQueue(opts);
    return { queued, ...run };
};

// ------------------------------------------------------------------ webhook

export type ReplyKind = 'yes' | 'more' | 'stop' | 'other';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** What the lead meant. Button taps and typed text are treated the same. */
export const classifyReply = (text: string): ReplyKind => {
    const t = norm(text || '');
    if (!t) return 'other';
    if (t === 'yes book a demo') return 'yes';
    if (t === 'tell me more') return 'more';
    if (t === 'not interested' || /\b(stop|unsubscribe)\b/.test(t) || t.includes('not interested')) return 'stop';
    return 'other';
};

/** The text of an incoming message (body, or a button's text/payload). */
export const incomingText = (m: any): { type: string; text: string } => {
    switch (m?.type) {
        case 'text': return { type: 'text', text: String(m.text?.body || '') };
        case 'button': return { type: 'button', text: String(m.button?.text || m.button?.payload || '') };
        case 'interactive': {
            const r = m.interactive?.button_reply || m.interactive?.list_reply;
            return { type: 'interactive', text: String(r?.title || r?.id || '') };
        }
        default: return { type: String(m?.type || 'other'), text: `[${m?.type || 'unknown'} message]` };
    }
};

const STATUS_RANK: Record<string, number> = { new: 0, sent: 1, warm: 2, interested: 3, booked: 4 };
const atLeast = (current: SalesLeadStatus, wanted: SalesLeadStatus): SalesLeadStatus =>
    (STATUS_RANK[current] ?? 0) >= (STATUS_RANK[wanted] ?? 0) ? current : wanted;

const notifyAdmin = async (lead: any, text: string) => {
    const lines = [
        `${lead.name}${lead.clinicName ? ` (${lead.clinicName}` + (lead.city ? `, ${lead.city})` : ')') : ''} replied on WhatsApp:`,
        `"${text.slice(0, 1000)}"`,
        `Phone: +${lead.phone}`,
        'Open the admin panel > Sales leads to read the conversation and reply from WhatsApp.',
    ];
    if (salesConfig().dryRun) {
        console.log('[Sales][DRY RUN] admin alert:', lines.join(' | '));
        return;
    }
    await sendAdminAlertEmail({ subject: `Sales lead replied: ${lead.name}`, heading: 'A sales lead sent a message', lines });
};

/**
 * Called by the WhatsApp webhook for every incoming message, before the existing
 * logic. Returns false when the sender is not a sales lead: the webhook then
 * carries on exactly as before. Returns true when handled (or a duplicate).
 */
export const handleSalesInbound = async (m: any): Promise<boolean> => {
    const from = String(m?.from || '').replace(/\D/g, '');
    if (!from) return false;
    const lead = await SalesLead.findOne({ phone: from }).lean<ISalesLead & { _id: any }>();
    if (!lead) return false;
    await ensureSalesIndexes();

    const { type, text } = incomingText(m);
    const receivedAt = m?.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();

    // Idempotency: the unique whatsappMessageId rejects a message we already have.
    try {
        await SalesMessage.create({ lead: lead._id, direction: 'in', type, body: text.slice(0, 4000), whatsappMessageId: m?.id || undefined });
    } catch (err: any) {
        if (err?.code === 11000) return true;
        throw err;
    }

    const kind = classifyReply(text);
    const set: any = { lastReplyText: text.slice(0, 2000), lastReplyAt: receivedAt };

    // Opted out: never message them again. Show the reply to the admin instead.
    if (lead.status === 'opted_out') {
        set.unreadReply = true;
        await SalesLead.updateOne({ _id: lead._id }, { $set: set });
        if (kind !== 'stop') await notifyAdmin(lead, text);
        return true;
    }

    const texts = replyTexts(lead.name, salesConfig().bookingLink);
    let reply: string | null = null;
    if (kind === 'yes') { reply = texts.yes; set.status = atLeast(lead.status, 'interested'); }
    else if (kind === 'more') { reply = texts.more; set.status = atLeast(lead.status, 'warm'); }
    else if (kind === 'stop') { reply = texts.stop; set.status = 'opted_out'; set.queuedKind = null; }
    else set.unreadReply = true;

    await SalesLead.updateOne({ _id: lead._id }, { $set: set });

    if (reply) {
        const r = await sendText(lead.phone, reply);
        await SalesMessage.create({
            lead: lead._id,
            direction: 'out',
            type: 'text',
            body: reply,
            whatsappMessageId: r.ok ? r.id : undefined,
            status: r.ok ? (r.dryRun ? 'dry_run' : 'accepted') : 'error',
            error: r.ok ? undefined : r.error,
        });
        if (!r.ok) {
            await SalesLead.updateOne({ _id: lead._id }, { $set: { lastError: `Auto-reply failed: ${r.error}`, lastErrorAt: new Date() } });
            console.error(`[Sales] auto-reply to ${lead.phone} failed:`, r.error);
        }
    } else {
        await notifyAdmin(lead, text).catch((e) => console.error('[Sales] admin alert failed:', e?.message || e));
    }
    return true;
};

const OUT_RANK: Record<string, number> = { accepted: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/** Delivery report for an outgoing sales message (no-op for any other message). */
export const applySalesStatus = async (s: any) => {
    const id = s?.id;
    const status = s?.status;
    if (!id || !(status in OUT_RANK)) return;
    const lower = Object.keys(OUT_RANK).filter((k) => OUT_RANK[k] < OUT_RANK[status]);
    const error = s.errors?.[0] ? `${s.errors[0].code}: ${s.errors[0].title || s.errors[0].message || ''}`.trim() : undefined;
    await SalesMessage.updateOne(
        { whatsappMessageId: id, direction: 'out', status: status === 'failed' ? { $ne: 'failed' } : { $in: lower } },
        { $set: { status, ...(error ? { error } : {}) } }
    );
};

// ------------------------------------------------------------------ stats

export const salesStats = async (now = new Date()) => {
    const { dailyCap, dryRun } = salesConfig();
    const [byStatusRows, total, sent, queued, unread, failed] = await Promise.all([
        SalesLead.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
        SalesLead.countDocuments({}),
        sentToday(now),
        SalesLead.countDocuments({ queuedKind: { $ne: null } }),
        SalesLead.countDocuments({ unreadReply: true }),
        SalesLead.countDocuments({ lastError: { $exists: true, $ne: null } }),
    ]);
    const byStatus: Record<string, number> = { new: 0, sent: 0, interested: 0, warm: 0, opted_out: 0, booked: 0 };
    for (const r of byStatusRows) byStatus[r._id] = r.n;
    return {
        total,
        byStatus,
        sentToday: sent,
        dailyCap,
        queued,
        remainingToday: Math.max(0, dailyCap - sent - queued),
        unreadReplies: unread,
        withErrors: failed,
        dryRun,
    };
};
