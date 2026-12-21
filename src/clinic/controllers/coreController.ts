import { Request, Response } from 'express';
import { Types } from 'mongoose';
import ClinicSettings from '../models/ClinicSettings';
import PatientAccessLog from '../models/PatientAccessLog';
import User from '../../models/User';
import { ClinicRequest } from '../context';
import { safeErrorLabel } from '../redact';

const fail = (res: Response, err: any, what: string) => {
    console.error(`[clinic] ${what} failed: ${safeErrorLabel(err)}`);
    res.status(500).json({ message: `Could not ${what}. Please try again.` });
};

const SETTINGS_FIELDS = ['gstEnabled', 'gstin', 'invoicePrefix', 'upiVpa', 'upiPayeeName', 'letterhead',
    'smsFallback', 'linkExpiryDays', 'defaultLanguage', 'publicBookingEnabled'] as const;

const settingsFor = async (hospitalId: Types.ObjectId) =>
    (await ClinicSettings.findOne({ hospitalId }).lean()) || { hospitalId, ...new ClinicSettings({ hospitalId }).toObject(), _id: undefined };

/** GET /api/clinic/me: who am I, what can I open, clinic basics. */
export const getMe = async (req: Request, res: Response) => {
    const { clinic, user } = req as ClinicRequest;
    try {
        const settings: any = await settingsFor(clinic.hospitalId);
        res.json({
            hospital: { id: clinic.hospitalId, name: clinic.hospitalName },
            user: { id: user._id, name: user.name },
            role: clinic.role,
            doctorId: clinic.doctorId || null,
            permissions: clinic.permissions,
            settings: { gstEnabled: !!settings.gstEnabled, defaultLanguage: settings.defaultLanguage || 'en' },
        });
    } catch (err) { fail(res, err, 'load your clinic'); }
};

/** GET /api/clinic/settings */
export const getSettings = async (req: Request, res: Response) => {
    const { clinic } = req as ClinicRequest;
    try {
        const s: any = await settingsFor(clinic.hospitalId);
        const out: any = {};
        for (const f of SETTINGS_FIELDS) out[f] = s[f];
        res.json(out);
    } catch (err) { fail(res, err, 'load clinic settings'); }
};

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const VPA = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/;

/** PUT /api/clinic/settings */
export const updateSettings = async (req: Request, res: Response) => {
    const { clinic } = req as ClinicRequest;
    const body = req.body || {};
    const $set: any = { updatedBy: clinic.userId };
    for (const f of SETTINGS_FIELDS) if (f in body) $set[f] = body[f];
    // Letterhead text only, field by field: the logo is set through its own upload and must survive this save.
    if ('letterhead' in $set) {
        const lh = $set.letterhead && typeof $set.letterhead === 'object' ? $set.letterhead : {};
        delete $set.letterhead;
        for (const k of ['clinicName', 'tagline', 'address', 'phone', 'email']) if (k in lh) $set[`letterhead.${k}`] = String(lh[k] ?? '');
    }

    if ($set.gstin) $set.gstin = String($set.gstin).toUpperCase().trim();
    if ($set.gstin && !GSTIN.test($set.gstin)) { res.status(400).json({ message: 'GSTIN does not look right (15 characters, e.g. 24ABCDE1234F1Z5).' }); return; }
    if ($set.gstEnabled && !($set.gstin || (await ClinicSettings.findOne({ hospitalId: clinic.hospitalId }).lean() as any)?.gstin)) {
        res.status(400).json({ message: 'Add the clinic GSTIN before turning GST on.' }); return;
    }
    if ($set.upiVpa && !VPA.test(String($set.upiVpa).trim())) { res.status(400).json({ message: 'UPI ID does not look right (e.g. clinic@okhdfc).' }); return; }
    if ('invoicePrefix' in $set && !/^[A-Za-z0-9-]{1,10}$/.test(String($set.invoicePrefix))) {
        res.status(400).json({ message: 'Invoice prefix: 1–10 letters, digits or dashes.' }); return;
    }
    try {
        const s: any = await ClinicSettings.findOneAndUpdate(
            { hospitalId: clinic.hospitalId },
            { $set },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true, lean: true },
        );
        const out: any = {};
        for (const f of SETTINGS_FIELDS) out[f] = s[f];
        res.json(out);
    } catch (err: any) {
        if (err?.name === 'ValidationError' || err?.name === 'CastError') { res.status(400).json({ message: 'Some settings are not valid.' }); return; }
        fail(res, err, 'save clinic settings');
    }
};

/** GET /api/clinic/audit?patientId=&from=&to=&page= (owner / administrator) */
export const listAudit = async (req: Request, res: Response) => {
    const { clinic } = req as ClinicRequest;
    const q: any = { hospitalId: clinic.hospitalId };
    const { patientId, from, to } = req.query as Record<string, string>;
    if (patientId) {
        if (!Types.ObjectId.isValid(patientId)) { res.status(400).json({ message: 'Invalid patient' }); return; }
        q.patientId = new Types.ObjectId(patientId);
    }
    if (from || to) {
        q.at = {};
        if (from && !isNaN(Date.parse(from))) q.at.$gte = new Date(from);
        if (to && !isNaN(Date.parse(to))) q.at.$lte = new Date(to);
    }
    const page = Math.max(1, Math.min(1000, parseInt(String(req.query.page || '1'), 10) || 1));
    const limit = 50;
    try {
        const rows: any[] = await PatientAccessLog.find(q).sort({ at: -1 }).skip((page - 1) * limit).limit(limit + 1).lean();
        const more = rows.length > limit;
        const items = rows.slice(0, limit);
        const actorIds = [...new Set(items.map((r) => String(r.actorId || '')).filter(Boolean))];
        const actors = await User.find({ _id: { $in: actorIds } }).select('name').lean();
        const names = new Map(actors.map((a: any) => [String(a._id), a.name]));
        res.json({
            page, more,
            items: items.map((r) => ({
                id: r._id, at: r.at, action: r.action, entity: r.entity, entityId: r.entityId,
                patientId: r.patientId, fieldsChanged: r.fieldsChanged || [],
                actor: r.actorId ? (names.get(String(r.actorId)) || 'Former staff') : (r.actorRole === 'patient_link' ? 'Patient (link)' : 'System'),
                actorRole: r.actorRole,
            })),
        });
    } catch (err) { fail(res, err, 'load the access log'); }
};
