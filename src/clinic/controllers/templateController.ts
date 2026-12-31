import { Request, Response } from 'express';
import Template from '../models/Template';
import { ctxOf, idParam, fail } from './patientController';
import { parseRxBody, isEmptyRx } from '../rxRules';

/**
 * Notes templates (kind "notes"): text a doctor drops into a visit.
 * - Doctors see clinic-wide templates + their own (personal), and manage their own.
 * - Owner / administrator see clinic-wide + their own and manage clinic-wide ones.
 * Prescription and message templates use the same collection in later modules.
 */
const NOTE_FIELDS = ['chiefComplaint', 'examination', 'diagnosisText', 'advice', 'notes'];

const parseNotesBody = (b: any) => {
    const out: any = {};
    for (const f of NOTE_FIELDS) if (b?.[f]) out[f] = String(b[f]).slice(0, 4000);
    return out;
};

/** A template's body by kind; null when empty. Rx templates: { items, investigations, notes }. */
const parseBody = (kind: string, b: any): { body?: any; error?: string } => {
    if (kind === 'rx') {
        const r = parseRxBody(b);
        if (r.error) return { error: r.error };
        return isEmptyRx(r.data!) ? { error: 'Add at least one medicine, test or advice to the template.' } : { body: r.data };
    }
    const body = parseNotesBody(b);
    return Object.keys(body).length ? { body } : { error: 'Write at least one section of the template.' };
};

const serialize = (t: any) => ({
    id: t._id, kind: t.kind, name: t.name, specialty: t.specialty || '', body: t.body || {},
    doctorId: t.doctorId || null, shared: t.scope !== 'personal', useCount: t.useCount || 0, updatedAt: t.updatedAt,
});

const visibleFilter = (req: Request, kind: string) => {
    const ctx = ctxOf(req);
    const q: any = { hospitalId: ctx.hospitalId, kind, deletedAt: null };
    q.$or = [{ scope: { $ne: 'personal' } }, { createdBy: ctx.userId }];
    return q;
};

const mayManage = (req: Request, t: any) => {
    const ctx = ctxOf(req);
    if (t.scope === 'personal') return String(t.createdBy) === String(ctx.userId);
    return ctx.role !== 'doctor';
};

/** GET /templates?kind=notes */
export const listTemplates = async (req: Request, res: Response) => {
    const kind = String(req.query.kind || 'notes');
    if (!['notes', 'rx', 'message'].includes(kind)) { res.status(400).json({ message: 'Unknown template kind' }); return; }
    try {
        const rows: any[] = await Template.find(visibleFilter(req, kind)).sort({ useCount: -1, name: 1 }).limit(200).lean();
        res.json({ items: rows.map((t) => ({ ...serialize(t), canEdit: mayManage(req, t) })) });
    } catch (err) { fail(res, err, 'load templates'); }
};

/** POST /templates  { kind:'notes'|'rx', name, specialty, body, shared } */
export const createTemplate = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const b = req.body || {};
    const kind = String(b.kind || 'notes');
    if (!['notes', 'rx'].includes(kind)) { res.status(400).json({ message: 'Only notes and prescription templates can be made here for now.' }); return; }
    const name = String(b.name || '').trim().slice(0, 80);
    if (!name) { res.status(400).json({ message: 'Give the template a name.' }); return; }
    const parsed = parseBody(kind, b.body);
    if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
    const body = parsed.body;
    // Doctors' templates are always personal; owner/admin make shared ones unless they ask for personal.
    const scope = ctx.role === 'doctor' || b.shared === false ? 'personal' : 'clinic';
    const doctorId = ctx.role === 'doctor' ? ctx.doctorId || null : null;
    try {
        const t: any = await Template.create({
            hospitalId: ctx.hospitalId, kind, name, specialty: String(b.specialty || '').trim().slice(0, 60),
            body, scope, doctorId, createdBy: ctx.userId,
        });
        res.status(201).json({ ...serialize(t.toObject()), canEdit: true });
    } catch (err) { fail(res, err, 'save the template'); }
};

/** PUT /templates/:id */
export const updateTemplate = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const t: any = await Template.findOne({ hospitalId: ctx.hospitalId, _id: id, deletedAt: null });
        if (!t || (t.scope === 'personal' && String(t.createdBy) !== String(ctx.userId))) { res.status(404).json({ message: 'Template not found' }); return; }
        if (!mayManage(req, t)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'Only the owner or an administrator can change shared templates.' }); return; }
        const b = req.body || {};
        if (b.name !== undefined) {
            const name = String(b.name).trim().slice(0, 80);
            if (!name) { res.status(400).json({ message: 'Give the template a name.' }); return; }
            t.name = name;
        }
        if (b.specialty !== undefined) t.specialty = String(b.specialty).trim().slice(0, 60);
        if (b.body !== undefined) {
            const parsed = parseBody(t.kind, b.body);
            if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
            t.body = parsed.body; t.markModified('body');
        }
        await t.save();
        res.json({ ...serialize(t.toObject()), canEdit: true });
    } catch (err) { fail(res, err, 'save the template'); }
};

/** DELETE /templates/:id  (soft) */
export const deleteTemplate = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const t: any = await Template.findOne({ hospitalId: ctx.hospitalId, _id: id, deletedAt: null });
        if (!t || (t.scope === 'personal' && String(t.createdBy) !== String(ctx.userId))) { res.status(404).json({ message: 'Template not found' }); return; }
        if (!mayManage(req, t)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'Only the owner or an administrator can remove shared templates.' }); return; }
        t.deletedAt = new Date();
        await t.save();
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'remove the template'); }
};
