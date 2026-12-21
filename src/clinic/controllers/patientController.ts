import { Request, Response } from 'express';
import { Types } from 'mongoose';
import Patient, { nameKeyOf, ageOf } from '../models/Patient';
import Visit from '../models/Visit';
import Consent from '../models/Consent';
import PatientFile from '../models/PatientFile';
import Doctor from '../../models/Doctor';
import { ClinicRequest } from '../context';
import { audit, changedFields } from '../audit';
import { nextSeq, formatPatientCode, counterKeys } from '../counters';
import { parsePatientInput, classifyQuery, escapeRegex } from '../patientRules';
import { safeErrorLabel } from '../redact';

export const CONSENT_TEXT_VERSION = 'v1-2026-12';

export const fail = (res: Response, err: any, what: string) => {
    console.error(`[clinic] ${what} failed: ${safeErrorLabel(err)}`);
    res.status(500).json({ message: `Could not ${what}. Please try again.` });
};

export const ctxOf = (req: Request) => (req as ClinicRequest).clinic;

/** Parse an ObjectId route param or answer 400. */
export const idParam = (req: Request, res: Response, name = 'id'): Types.ObjectId | null => {
    const v = req.params[name];
    if (!v || !Types.ObjectId.isValid(v)) { res.status(400).json({ message: 'Not found' }); return null; }
    return new Types.ObjectId(v);
};

/** The patient in this clinic (not deleted), or a 404 answer. */
export const loadPatient = async (req: Request, res: Response, id: Types.ObjectId, lean = true): Promise<any | null> => {
    const q = Patient.findOne({ hospitalId: ctxOf(req).hospitalId, _id: id, deletedAt: null });
    const p = lean ? await q.lean() : await q;
    if (!p) { res.status(404).json({ message: 'Patient not found' }); return null; }
    return p;
};

export const patientSummary = (p: any) => ({
    id: p._id, code: p.patientCode, name: p.name, sex: p.sex, age: ageOf(p), mobile: p.mobile || null,
    lastVisitAt: p.lastVisitAt || null,
});

export const patientFull = (p: any) => ({
    ...patientSummary(p),
    dob: p.dob || null, ageYears: p.ageYears ?? null,
    address: p.address || '', abhaNumber: p.abhaNumber || '', abhaAddress: p.abhaAddress || '',
    emergencyContact: p.emergencyContact || null, bloodGroup: p.bloodGroup || 'unknown',
    allergies: p.allergies || '', chronicConditions: p.chronicConditions || '',
    preferredLanguage: p.preferredLanguage || 'en', createdAt: p.createdAt, updatedAt: p.updatedAt,
});

const sameMobile = async (hospitalId: Types.ObjectId, mobile: string, exceptId?: Types.ObjectId) => {
    const q: any = { hospitalId, mobile, deletedAt: null };
    if (exceptId) q._id = { $ne: exceptId };
    const rows = await Patient.find(q).sort({ createdAt: 1 }).limit(10).lean();
    return rows.map(patientSummary);
};

/** GET /patients?q=  search by name, mobile or patient ID (empty q = recently updated). */
export const searchPatients = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const { kind, value } = classifyQuery(String(req.query.q || '').slice(0, 80));
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));
    const filter: any = { hospitalId: ctx.hospitalId, deletedAt: null };
    if (kind === 'code') filter.patientCode = value;
    else if (kind === 'mobile') filter.mobile = value.length === 10 ? value : { $regex: `^${escapeRegex(value)}` };
    else if (kind === 'name') {
        const words = nameKeyOf(value).split(' ').filter(Boolean).slice(0, 4);
        if (!words.length) { res.json({ items: [] }); return; } // only punctuation: nothing to match
        filter.$and = words.map((w) => ({ nameKey: { $regex: `(^| )${escapeRegex(w)}` } }));
    }
    try {
        const rows = await Patient.find(filter).sort(kind === 'none' ? { updatedAt: -1 } : { lastVisitAt: -1, updatedAt: -1 }).limit(limit).lean();
        await audit(req, { action: 'search', entity: 'patient' });
        res.json({ items: rows.map(patientSummary) });
    } catch (err) { fail(res, err, 'search patients'); }
};

/** GET /patients/check-mobile?mobile=  existing patients on this number (duplicate warning). */
export const checkMobile = async (req: Request, res: Response) => {
    const parsed = parsePatientInput({ mobile: req.query.mobile }, true);
    if (parsed.error || !parsed.data?.mobile) { res.json({ matches: [] }); return; }
    try {
        res.json({ matches: await sameMobile(ctxOf(req).hospitalId, parsed.data.mobile) });
    } catch (err) { fail(res, err, 'check the mobile number'); }
};

/**
 * POST /patients  register. Body: patient fields + consent: { treatment: true, messages: bool }
 * Same mobile as an existing patient -> 409 POSSIBLE_DUPLICATE with the matches,
 * unless confirmDuplicate: true (e.g. a family member sharing the number).
 */
export const createPatient = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const parsed = parsePatientInput(req.body, false);
    if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
    const consent = req.body?.consent || {};
    if (consent.treatment !== true) {
        res.status(400).json({ code: 'CONSENT_REQUIRED', message: 'The patient must agree to the clinic keeping their health records.' });
        return;
    }
    try {
        const data = parsed.data!;
        if (data.mobile && req.body?.confirmDuplicate !== true) {
            const matches = await sameMobile(ctx.hospitalId, data.mobile);
            if (matches.length) {
                res.status(409).json({ code: 'POSSIBLE_DUPLICATE', message: 'A patient with this mobile number is already registered.', matches });
                return;
            }
        }
        const seq = await nextSeq(ctx.hospitalId, counterKeys.patient());
        const p: any = await Patient.create({
            ...data, hospitalId: ctx.hospitalId, patientCode: formatPatientCode(seq), nameKey: nameKeyOf(data.name!),
            createdBy: ctx.userId, updatedBy: ctx.userId,
        });
        const now = new Date();
        await Consent.create({ hospitalId: ctx.hospitalId, patientId: p._id, purpose: 'treatment', textVersion: CONSENT_TEXT_VERSION, channel: 'desk', recordedBy: ctx.userId, givenAt: now });
        if (consent.messages === true) {
            await Consent.create({ hospitalId: ctx.hospitalId, patientId: p._id, purpose: 'messages', textVersion: CONSENT_TEXT_VERSION, channel: 'desk', recordedBy: ctx.userId, givenAt: now });
        }
        await audit(req, { action: 'create', entity: 'patient', entityId: p._id, patientId: p._id });
        res.status(201).json(patientFull(p.toObject()));
    } catch (err) { fail(res, err, 'register the patient'); }
};

/** GET /patients/:id  full details + consent state + counts. */
export const getPatient = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const p = await loadPatient(req, res, id); if (!p) return;
        const consents: any[] = await Consent.find({ hospitalId: ctx.hospitalId, patientId: id }).sort({ givenAt: -1 }).lean();
        const active = (purpose: string) => consents.some((c) => c.purpose === purpose && !c.withdrawnAt);
        const [visits, files, sameNumber] = await Promise.all([
            Visit.countDocuments({ hospitalId: ctx.hospitalId, patientId: id, deletedAt: null }),
            PatientFile.countDocuments({ hospitalId: ctx.hospitalId, patientId: id, deletedAt: null }),
            p.mobile ? sameMobile(ctx.hospitalId, p.mobile, id) : Promise.resolve([]),
        ]);
        await audit(req, { action: 'view', entity: 'patient', entityId: id, patientId: id });
        res.json({
            ...patientFull(p),
            consent: { treatment: active('treatment'), messages: active('messages') },
            counts: { visits, files },
            sameMobile: sameNumber,
        });
    } catch (err) { fail(res, err, 'load the patient'); }
};

const EDITABLE = ['name', 'sex', 'dob', 'ageYears', 'mobile', 'address', 'abhaNumber', 'abhaAddress', 'emergencyContact',
    'bloodGroup', 'allergies', 'chronicConditions', 'preferredLanguage'];

/** PUT /patients/:id  edit details (fields sent only). */
export const updatePatient = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    const parsed = parsePatientInput(req.body, true);
    if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
    try {
        const p: any = await loadPatient(req, res, id, false); if (!p) return;
        const before = p.toObject();
        const data: any = parsed.data!;
        for (const k of Object.keys(data)) p.set(k, data[k] === null ? undefined : data[k]);
        if (data.name) p.nameKey = nameKeyOf(data.name);
        p.updatedBy = ctx.userId;
        const changed = changedFields(before, p.toObject(), EDITABLE);
        if (changed.length) {
            await p.save();
            await audit(req, { action: 'update', entity: 'patient', entityId: id, patientId: id, fieldsChanged: changed });
        }
        res.json(patientFull(p.toObject()));
    } catch (err) { fail(res, err, 'save the patient'); }
};

/** GET /doctors  active doctors of this clinic (for the visit form). */
export const listDoctors = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rows: any[] = await Doctor.find({ hospital: ctx.hospitalId, is_active: { $ne: false }, isSpecialtyGroup: { $ne: true } })
            .select('name specialty registrationNumber qualification').sort({ name: 1 }).lean();
        res.json({ items: rows.map((d) => ({ id: d._id, name: d.name, specialty: d.specialty, registrationNumber: d.registrationNumber || '', qualification: d.qualification || '' })), myDoctorId: ctx.doctorId || null });
    } catch (err) { fail(res, err, 'load doctors'); }
};

/** GET /patients/:id/consents and POST { purpose, given } */
export const listConsents = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        if (!(await loadPatient(req, res, id))) return;
        const rows: any[] = await Consent.find({ hospitalId: ctx.hospitalId, patientId: id }).sort({ givenAt: -1 }).lean();
        res.json({ items: rows.map((c) => ({ id: c._id, purpose: c.purpose, channel: c.channel, givenAt: c.givenAt, withdrawnAt: c.withdrawnAt || null, textVersion: c.textVersion })) });
    } catch (err) { fail(res, err, 'load consents'); }
};

export const setConsent = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    const { purpose, given } = req.body || {};
    if (!['treatment', 'messages'].includes(purpose) || typeof given !== 'boolean') { res.status(400).json({ message: 'Choose a consent and yes or no.' }); return; }
    try {
        if (!(await loadPatient(req, res, id))) return;
        const activeQ = { hospitalId: ctx.hospitalId, patientId: id, purpose, withdrawnAt: null };
        if (given) {
            if (!(await Consent.exists(activeQ))) {
                await Consent.create({ hospitalId: ctx.hospitalId, patientId: id, purpose, textVersion: CONSENT_TEXT_VERSION, channel: 'desk', recordedBy: ctx.userId });
            }
        } else {
            await Consent.updateMany(activeQ, { $set: { withdrawnAt: new Date() } });
        }
        await audit(req, { action: 'consent', entity: 'consent', patientId: id, fieldsChanged: [`${purpose}:${given ? 'given' : 'withdrawn'}`] });
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'save the consent'); }
};
