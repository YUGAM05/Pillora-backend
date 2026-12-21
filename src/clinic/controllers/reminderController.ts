import { Request, Response } from 'express';
import { Types } from 'mongoose';
import ClinicSettings from '../models/ClinicSettings';
import MessageTemplate from '../models/MessageTemplate';
import ClinicMessage, { MESSAGE_STATUSES } from '../models/ClinicMessage';
import Patient, { nameKeyOf } from '../models/Patient';
import Appointment from '../../models/Appointment';
import { audit } from '../audit';
import { istDateKey } from '../counters';
import { ctxOf, fail } from './patientController';
import { loadSetup } from '../reminders';
import {
    MESSAGE_KINDS, MessageKind, PLACEHOLDERS, DEFAULT_TEMPLATES, DEFAULT_SWITCHES, LIMITS, parseTemplate, parseSwitches,
} from '../reminderRules';

const waConfigured = () => !!(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN);
const smsConfigured = () => !!process.env.FAST2SMS_API_KEY;

const settingsView = async (hospitalId: any) => {
    // Created on first use, like the main clinic settings.
    await ClinicSettings.updateOne({ hospitalId }, { $setOnInsert: { hospitalId } }, { upsert: true });
    const setup = (await loadSetup(hospitalId))!;
    return {
        switches: setup.switches,
        smsFallback: setup.smsFallback,
        templates: MESSAGE_KINDS.map((kind) => ({ kind, ...setup.templates[kind], default: DEFAULT_TEMPLATES[kind] })),
        placeholders: PLACEHOLDERS,
        limits: LIMITS,
        sample: {
            patient: 'Ramesh Patel', doctor: 'Dr. Meera Shah', clinic: setup.clinicName, date: '24 Dec 2026', time: '10:30 AM',
            token: '12', clinicPhone: setup.clinicPhone || '98250 00000', bookingLink: setup.bookingLink || 'https://pillorahospital.in/book/your-clinic',
        },
        channels: { whatsapp: waConfigured(), sms: smsConfigured() },
    };
};

/** GET /reminders/settings */
export const getReminderSettings = async (req: Request, res: Response) => {
    try { res.json(await settingsView(ctxOf(req).hospitalId)); } catch (err) { fail(res, err, 'load reminder settings'); }
};

/** PUT /reminders/settings { switches?, smsFallback? } */
export const updateReminderSettings = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const s: any = await ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).lean();
        const current = { ...DEFAULT_SWITCHES, ...(s?.reminders || {}) };
        const parsed = parseSwitches(req.body?.switches || {}, current);
        if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
        const $set: any = { reminders: parsed.data, updatedBy: ctx.userId };
        if (req.body?.smsFallback !== undefined) $set.smsFallback = !!req.body.smsFallback;
        await ClinicSettings.updateOne({ hospitalId: ctx.hospitalId }, { $set }, { upsert: true });
        await audit(req, { action: 'update', entity: 'reminder_settings', fieldsChanged: Object.keys(req.body?.switches || {}).concat(req.body?.smsFallback !== undefined ? ['smsFallback'] : []) });
        res.json(await settingsView(ctx.hospitalId));
    } catch (err) { fail(res, err, 'save reminder settings'); }
};

const kindParam = (req: Request, res: Response): MessageKind | null => {
    const k = String(req.params.kind);
    if (!(MESSAGE_KINDS as readonly string[]).includes(k)) { res.status(404).json({ message: 'Unknown message.' }); return null; }
    return k as MessageKind;
};

/** PUT /reminders/templates/:kind { waTemplate, waLanguage, waParams, smsText } */
export const saveTemplate = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const kind = kindParam(req, res); if (!kind) return;
    try {
        const parsed = parseTemplate(kind, req.body || {});
        if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
        await MessageTemplate.updateOne({ hospitalId: ctx.hospitalId, kind }, { $set: { ...parsed.data, updatedBy: ctx.userId } }, { upsert: true });
        await audit(req, { action: 'update', entity: 'message_template', fieldsChanged: [kind] });
        res.json(await settingsView(ctx.hospitalId));
    } catch (err) { fail(res, err, 'save the message'); }
};

/** DELETE /reminders/templates/:kind  back to Pillora's default wording. */
export const resetTemplate = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const kind = kindParam(req, res); if (!kind) return;
    try {
        await MessageTemplate.deleteOne({ hospitalId: ctx.hospitalId, kind });
        await audit(req, { action: 'update', entity: 'message_template', fieldsChanged: [`${kind}:reset`] });
        res.json(await settingsView(ctx.hospitalId));
    } catch (err) { fail(res, err, 'reset the message'); }
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PAGE = 50;
const SKIPPED = ['skipped_quota', 'skipped_consent', 'skipped_no_mobile', 'skipped_booked'];

/** GET /reminders/log?from&to&status&kind&q&page  delivery log, newest first. */
export const listMessages = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const today = istDateKey();
        const from = DAY.test(String(req.query.from)) ? String(req.query.from) : today;
        const to = DAY.test(String(req.query.to)) ? String(req.query.to) : from;
        if (to < from) { res.status(400).json({ message: 'The end date is before the start date.' }); return; }
        const start = new Date(`${from}T00:00:00+05:30`);
        const end = new Date(new Date(`${to}T00:00:00+05:30`).getTime() + 864e5);
        if (end.getTime() - start.getTime() > 93 * 864e5) { res.status(400).json({ message: 'Choose at most 3 months.' }); return; }

        const filter: any = { hospitalId: ctx.hospitalId, createdAt: { $gte: start, $lt: end } };
        const st = String(req.query.status || '');
        if (st === 'failed') filter.status = { $in: ['failed', 'send_error'] };
        else if (st === 'skipped') filter.status = { $in: SKIPPED };
        else if (st === 'delivered') filter.status = { $in: ['delivered', 'read'] };
        else if ((MESSAGE_STATUSES as readonly string[]).includes(st)) filter.status = st;
        const kind = String(req.query.kind || '');
        if ((MESSAGE_KINDS as readonly string[]).includes(kind)) filter.kind = kind;
        const q = String(req.query.q || '').trim().slice(0, 60);
        if (q) {
            const code = q.toUpperCase();
            const key = nameKeyOf(q);
            const ors: any[] = [{ patientCode: code }];
            if (key) ors.push({ nameKey: { $regex: `^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } });
            if (/^\d{4,10}$/.test(q)) ors.push({ mobile: { $regex: `${q}$` } });
            const ids = (await Patient.find({ hospitalId: ctx.hospitalId, $or: ors }).select('_id').limit(100).lean()).map((p: any) => p._id);
            filter.patientId = { $in: ids };
        }
        const page = Math.max(0, Math.min(200, Number(req.query.page) || 0));

        const [rows, counts]: [any[], any[]] = await Promise.all([
            ClinicMessage.find(filter).sort({ createdAt: -1, _id: -1 }).skip(page * PAGE).limit(PAGE + 1).lean(),
            ClinicMessage.aggregate([{ $match: { hospitalId: new Types.ObjectId(String(ctx.hospitalId)), createdAt: filter.createdAt } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
        ]);
        const more = rows.length > PAGE;
        const items = rows.slice(0, PAGE);
        const pids = Array.from(new Set(items.map((r) => String(r.patientId || '')).filter(Boolean)));
        const aids = Array.from(new Set(items.map((r) => String(r.appointmentId || '')).filter(Boolean)));
        const [patients, appts]: [any[], any[]] = await Promise.all([
            pids.length ? Patient.find({ hospitalId: ctx.hospitalId, _id: { $in: pids } }).select('name patientCode anonymizedAt').lean() : [],
            aids.length ? Appointment.find({ hospital: ctx.hospitalId, _id: { $in: aids } }).select('slotTime patientName').lean() : [],
        ]);
        const pm = new Map(patients.map((p) => [String(p._id), p]));
        const am = new Map(appts.map((a) => [String(a._id), a]));
        const n = (s: string[]) => counts.filter((c) => s.includes(c._id)).reduce((t, c) => t + c.n, 0);
        res.json({
            from, to, page, more,
            summary: {
                total: n(counts.map((c) => c._id)),
                sent: n(['sent', 'sending', 'dry_run']),
                delivered: n(['delivered', 'read']),
                read: n(['read']),
                failed: n(['failed', 'send_error']),
                skipped: n(SKIPPED),
            },
            items: items.map((r) => {
                const p: any = r.patientId ? pm.get(String(r.patientId)) : null;
                const a: any = r.appointmentId ? am.get(String(r.appointmentId)) : null;
                return {
                    id: r._id, at: r.createdAt, kind: r.kind, channel: r.channel, status: r.status, statusAt: r.statusAt,
                    error: r.error || null, to4: r.to4 || null, template: r.template || null, fallback: !!r.fallbackFrom,
                    patient: p ? { id: p._id, name: p.anonymizedAt ? 'Deleted patient' : p.name, code: p.patientCode } : a ? { id: null, name: a.patientName || 'Patient', code: null } : null,
                    appointmentAt: a?.slotTime || null,
                    visitId: r.visitId || null,
                };
            }),
        });
    } catch (err) { fail(res, err, 'load the message log'); }
};
