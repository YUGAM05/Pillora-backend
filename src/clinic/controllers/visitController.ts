import { Request, Response } from 'express';
import { Types } from 'mongoose';
import Visit, { VISIT_CLINICAL } from '../models/Visit';
import Patient from '../models/Patient';
import Template from '../models/Template';
import Doctor from '../../models/Doctor';
import { audit, changedFields } from '../audit';
import { parseVitals, parseIcd10 } from '../patientRules';
import { searchIcd10 } from '../data/icd10';
import { ctxOf, idParam, loadPatient, fail } from './patientController';

/**
 * Visits (consultations).
 * - clinicalWrite (doctor, owner, administrator): everything.
 * - vitalsWrite only (receptionist): may open a visit and record vitals; never
 *   sees or sends complaint, examination, diagnosis, advice or notes.
 * - A doctor edits only their own visits (their Doctor record, or ones they created).
 */
const TEXT_LIMITS: Record<string, number> = { chiefComplaint: 1000, examination: 4000, diagnosisText: 1000, advice: 4000, notes: 4000 };

const canClinical = (req: Request) => ctxOf(req).permissions.includes('clinicalRead');
const canWriteClinical = (req: Request) => ctxOf(req).permissions.includes('clinicalWrite');

const doctorNames = async (hospitalId: Types.ObjectId, ids: any[]) => {
    const list = [...new Set(ids.filter(Boolean).map(String))];
    if (!list.length) return new Map<string, string>();
    const rows: any[] = await Doctor.find({ _id: { $in: list }, hospital: hospitalId }).select('name').lean();
    return new Map(rows.map((d) => [String(d._id), d.name]));
};

const serializeVisit = (v: any, names: Map<string, string>, full: boolean) => {
    const base: any = {
        id: v._id, patientId: v.patientId, visitDate: v.visitDate, doctorId: v.doctorId || null,
        doctorName: v.doctorId ? names.get(String(v.doctorId)) || 'Doctor' : null,
        vitals: v.vitals || null, followUpDate: v.followUpDate || null, status: v.status,
        appointmentId: v.appointmentId || null, createdAt: v.createdAt, updatedAt: v.updatedAt,
    };
    if (full) {
        for (const f of VISIT_CLINICAL) if (f !== 'followUpDate') base[f] = v[f] ?? (f === 'icd10' ? [] : '');
    }
    return base;
};

/** Build the $set for a visit from the request, honouring what this role may write. */
const visitChanges = async (req: Request, res: Response, forCreate: boolean): Promise<any | null> => {
    const ctx = ctxOf(req);
    const b = req.body || {};
    const set: any = {};
    const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);

    if (has('vitals')) {
        const v = parseVitals(b.vitals);
        if (v.error) { res.status(400).json({ message: v.error }); return null; }
        set.vitals = v.data ?? null;
    }
    if (has('visitDate') && b.visitDate) {
        const d = new Date(b.visitDate);
        if (isNaN(d.getTime()) || d.getTime() > Date.now() + 864e5) { res.status(400).json({ message: 'Visit date is not valid.' }); return null; }
        set.visitDate = d;
    }
    if (has('doctorId') || forCreate) {
        let docId = b.doctorId || (forCreate ? ctx.doctorId : null);
        if (docId) {
            if (!Types.ObjectId.isValid(String(docId)) || !(await Doctor.exists({ _id: docId, hospital: ctx.hospitalId }))) {
                res.status(400).json({ message: 'Choose a doctor of this clinic.' }); return null;
            }
            docId = new Types.ObjectId(String(docId));
        }
        if (docId || has('doctorId')) set.doctorId = docId || null;
    }

    const clinicalSent = VISIT_CLINICAL.filter(has);
    if (clinicalSent.length && !canWriteClinical(req)) {
        res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'Only doctors can write clinical notes.' }); return null;
    }
    for (const f of Object.keys(TEXT_LIMITS)) if (has(f)) set[f] = String(b[f] ?? '').slice(0, TEXT_LIMITS[f]);
    if (has('icd10')) {
        const icd = parseIcd10(b.icd10);
        if (icd.error) { res.status(400).json({ message: icd.error }); return null; }
        set.icd10 = icd.data;
    }
    if (has('followUpDate')) {
        if (!b.followUpDate) set.followUpDate = null;
        else {
            const d = new Date(b.followUpDate);
            if (isNaN(d.getTime())) { res.status(400).json({ message: 'Follow-up date is not valid.' }); return null; }
            set.followUpDate = d;
        }
    }
    if (has('status')) {
        if (!['open', 'closed'].includes(b.status)) { res.status(400).json({ message: 'Unknown visit status.' }); return null; }
        set.status = b.status;
    }
    return set;
};

const mayEdit = (req: Request, v: any): boolean => {
    const ctx = ctxOf(req);
    if (ctx.role !== 'doctor') return true;
    return (!!ctx.doctorId && String(v.doctorId || '') === String(ctx.doctorId)) || String(v.createdBy) === String(ctx.userId);
};

/** GET /patients/:id/visits  the timeline, newest first. */
export const listVisits = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    const page = Math.max(1, Math.min(500, parseInt(String(req.query.page || '1'), 10) || 1));
    const limit = 20;
    try {
        if (!(await loadPatient(req, res, id))) return;
        const rows: any[] = await Visit.find({ hospitalId: ctx.hospitalId, patientId: id, deletedAt: null })
            .sort({ visitDate: -1 }).skip((page - 1) * limit).limit(limit + 1).lean();
        const names = await doctorNames(ctx.hospitalId, rows.map((r) => r.doctorId));
        const full = canClinical(req);
        await audit(req, { action: 'view', entity: full ? 'visit_timeline' : 'visit_list', patientId: id });
        res.json({ page, more: rows.length > limit, clinical: full, items: rows.slice(0, limit).map((v) => serializeVisit(v, names, full)) });
    } catch (err) { fail(res, err, 'load visits'); }
};

/** POST /patients/:id/visits */
export const createVisit = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        if (!(await loadPatient(req, res, id))) return;
        const set = await visitChanges(req, res, true); if (!set) return;
        const v: any = await Visit.create({
            hospitalId: ctx.hospitalId, patientId: id, visitDate: set.visitDate || new Date(), ...set,
            createdBy: ctx.userId, updatedBy: ctx.userId,
        });
        await Patient.updateOne({ hospitalId: ctx.hospitalId, _id: id }, { $max: { lastVisitAt: v.visitDate } });
        if (req.body?.templateId && Types.ObjectId.isValid(req.body.templateId)) {
            await Template.updateOne({ hospitalId: ctx.hospitalId, _id: req.body.templateId }, { $inc: { useCount: 1 } });
        }
        await audit(req, { action: 'create', entity: 'visit', entityId: v._id, patientId: id, fieldsChanged: Object.keys(set) });
        const names = await doctorNames(ctx.hospitalId, [v.doctorId]);
        res.status(201).json(serializeVisit(v.toObject(), names, canClinical(req)));
    } catch (err) { fail(res, err, 'save the visit'); }
};

const loadVisit = async (req: Request, res: Response, lean = true) => {
    const id = idParam(req, res); if (!id) return null;
    const q = Visit.findOne({ hospitalId: ctxOf(req).hospitalId, _id: id, deletedAt: null });
    const v = lean ? await q.lean() : await q;
    if (!v) { res.status(404).json({ message: 'Visit not found' }); return null; }
    return v as any;
};

/** GET /visits/:id */
export const getVisit = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const v = await loadVisit(req, res); if (!v) return;
        const names = await doctorNames(ctx.hospitalId, [v.doctorId]);
        const full = canClinical(req);
        await audit(req, { action: 'view', entity: 'visit', entityId: v._id, patientId: v.patientId });
        res.json({ ...serializeVisit(v, names, full), canEdit: mayEdit(req, v) });
    } catch (err) { fail(res, err, 'load the visit'); }
};

/** PUT /visits/:id */
export const updateVisit = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const v = await loadVisit(req, res, false); if (!v) return;
        if (!mayEdit(req, v)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only edit your own visits.' }); return; }
        const set = await visitChanges(req, res, false); if (!set) return;
        const before = v.toObject();
        for (const k of Object.keys(set)) v.set(k, set[k] === null ? undefined : set[k]);
        v.updatedBy = ctx.userId;
        const changed = changedFields(before, v.toObject(), Object.keys(set));
        if (changed.length) {
            await v.save();
            if (set.visitDate) await Patient.updateOne({ hospitalId: ctx.hospitalId, _id: v.patientId }, { $max: { lastVisitAt: v.visitDate } });
            await audit(req, { action: 'update', entity: 'visit', entityId: v._id, patientId: v.patientId, fieldsChanged: changed });
        }
        const names = await doctorNames(ctx.hospitalId, [v.doctorId]);
        res.json(serializeVisit(v.toObject(), names, canClinical(req)));
    } catch (err) { fail(res, err, 'save the visit'); }
};

/** DELETE /visits/:id  soft delete (kept in the database, hidden from the timeline). */
export const deleteVisit = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const v = await loadVisit(req, res, false); if (!v) return;
        if (!mayEdit(req, v)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only remove your own visits.' }); return; }
        v.deletedAt = new Date(); v.updatedBy = ctx.userId;
        await v.save();
        await audit(req, { action: 'update', entity: 'visit', entityId: v._id, patientId: v.patientId, fieldsChanged: ['deletedAt'] });
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'remove the visit'); }
};

/** GET /icd10?q= */
export const icd10Search = (req: Request, res: Response) => {
    res.json({ items: searchIcd10(String(req.query.q || '').slice(0, 60)) });
};
