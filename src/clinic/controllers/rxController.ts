import { Request, Response } from 'express';
import crypto from 'crypto';
import { Types } from 'mongoose';
import Prescription, { RxImmutableError } from '../models/Prescription';
import MedicineName from '../models/MedicineName';
import ShareLink from '../models/ShareLink';
import Visit from '../models/Visit';
import Patient from '../models/Patient';
import Consent from '../models/Consent';
import ClinicSettings from '../models/ClinicSettings';
import Template from '../models/Template';
import Doctor from '../../models/Doctor';
import { audit } from '../audit';
import { nextSeq, counterKeys, formatRxNumber } from '../counters';
import { newLinkToken } from '../fieldCrypto';
import { escapeRegex } from '../patientRules';
import { parseRxBody, isEmptyRx, allergyHits, medicineKey } from '../rxRules';
import { rxPdfFor, rxFileName, loadRxContext } from '../rxDocs';
import { panelUrl } from './linksController';
import { ctxOf, idParam, loadPatient, fail } from './patientController';
import { sendWhatsAppTemplate } from '../../services/whatsappService';
import { sendSms } from '../../services/sms.service';

/**
 * Prescriptions written inside a visit.
 * - Write / finalise (prescriptionWrite): doctors for their own patients, and the
 *   clinic owner (often the doctor in a small clinic) for any doctor of the clinic.
 *   The printed prescription always carries the signing doctor's name and registration.
 * - Read contents (prescriptionRead): owner, administrator, doctors.
 * - Print / send (prescriptionDeliver): also the front desk, without seeing the contents on screen.
 * Final prescriptions never change: "edit" makes a new version.
 */
const perms = (req: Request) => ctxOf(req).permissions;
const canRead = (req: Request) => perms(req).includes('prescriptionRead');
const canWrite = (req: Request) => perms(req).includes('prescriptionWrite');

const doctorNames = async (hospitalId: Types.ObjectId, ids: any[]) => {
    const list = [...new Set(ids.filter(Boolean).map(String))];
    if (!list.length) return new Map<string, string>();
    const rows: any[] = await Doctor.find({ _id: { $in: list }, hospital: hospitalId }).select('name').lean();
    return new Map(rows.map((d) => [String(d._id), d.name]));
};

/** May this user write prescriptions as this doctor for this visit? */
const mayWriteFor = (req: Request, visit: any, doctorId: any): boolean => {
    const ctx = ctxOf(req);
    if (!canWrite(req)) return false;
    if (ctx.role !== 'doctor') return true;
    if (!ctx.doctorId) return false;
    const mine = String(ctx.doctorId);
    return (!visit?.doctorId || String(visit.doctorId) === mine) && (!doctorId || String(doctorId) === mine);
};

const serialize = (rx: any, names: Map<string, string>, full: boolean, extra: any = {}) => {
    const base: any = {
        id: rx._id, visitId: rx.visitId, patientId: rx.patientId, doctorId: rx.doctorId || null,
        doctorName: rx.doctorId ? names.get(String(rx.doctorId)) || 'Doctor' : null,
        rxNumber: rx.rxNumber || null, version: rx.version || 1, status: rx.status,
        supersedesId: rx.supersedesId || null, supersededById: rx.supersededById || null,
        finalizedAt: rx.finalizedAt || null, lastSentAt: rx.lastSentAt || null, sendCount: rx.sendCount || 0,
        createdAt: rx.createdAt, updatedAt: rx.updatedAt, sendToPharmacy: false,
    };
    if (full) {
        base.items = rx.items || [];
        base.investigations = rx.investigations || [];
        base.notes = rx.notes || '';
        base.allergyWarnings = rx.allergyWarnings || [];
    }
    return { ...base, ...extra };
};

const loadRx = async (req: Request, res: Response, lean = true): Promise<any | null> => {
    const id = idParam(req, res); if (!id) return null;
    const q = Prescription.findOne({ hospitalId: ctxOf(req).hospitalId, _id: id, status: { $ne: 'discarded' } });
    const rx = lean ? await q.lean() : await q;
    if (!rx) { res.status(404).json({ message: 'Prescription not found' }); return null; }
    return rx;
};

const loadVisitFor = (hospitalId: Types.ObjectId, id: any) => Visit.findOne({ hospitalId, _id: id, deletedAt: null }).lean() as Promise<any>;

/** Allergy matches for the current lines (shown, never blocking). */
const warningsFor = async (hospitalId: Types.ObjectId, patientId: any, items: any[]) => {
    if (!items?.length) return [];
    const p: any = await Patient.findOne({ hospitalId, _id: patientId }).select('allergies').lean();
    return allergyHits(items.map((i) => i.medicineName), p?.allergies || '');
};

/** GET /patients/:id/prescriptions  newest first (contents only for clinical roles). */
export const listPatientRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        if (!(await loadPatient(req, res, id))) return;
        const full = canRead(req);
        const q: any = { hospitalId: ctx.hospitalId, patientId: id, status: full ? { $ne: 'discarded' } : { $in: ['final', 'superseded'] } };
        const rows: any[] = await Prescription.find(q).sort({ createdAt: -1 }).limit(100).lean();
        const names = await doctorNames(ctx.hospitalId, rows.map((r) => r.doctorId));
        await audit(req, { action: 'view', entity: full ? 'prescriptions' : 'prescription_list', patientId: id });
        res.json({ clinical: full, canWrite: canWrite(req), items: rows.map((r) => serialize(r, names, full)) });
    } catch (err) { fail(res, err, 'load prescriptions'); }
};

/** POST /visits/:id/prescriptions  open the visit's draft (or make one). Body: { doctorId? } */
export const createRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const visitId = idParam(req, res); if (!visitId) return;
    try {
        const visit = await loadVisitFor(ctx.hospitalId, visitId);
        if (!visit) { res.status(404).json({ message: 'Visit not found' }); return; }
        const names = async (rx: any) => doctorNames(ctx.hospitalId, [rx.doctorId]);
        const existing: any = await Prescription.findOne({ hospitalId: ctx.hospitalId, visitId, status: 'draft' }).lean();
        if (existing) {
            if (!mayWriteFor(req, visit, existing.doctorId)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'Another doctor is writing this prescription.' }); return; }
            res.json(serialize(existing, await names(existing), true, { allergyWarnings: await warningsFor(ctx.hospitalId, existing.patientId, existing.items) }));
            return;
        }
        // Signing doctor: the doctor's own record; for the owner, the visit's doctor (or the one chosen).
        let doctorId: any = ctx.role === 'doctor' ? ctx.doctorId : visit.doctorId || req.body?.doctorId || null;
        if (!doctorId && ctx.role !== 'doctor') {
            const all: any[] = await Doctor.find({ hospital: ctx.hospitalId, is_active: { $ne: false }, isSpecialtyGroup: { $ne: true } }).select('_id').limit(2).lean();
            if (all.length === 1) doctorId = all[0]._id;
        }
        if (doctorId && (!Types.ObjectId.isValid(String(doctorId)) || !(await Doctor.exists({ _id: doctorId, hospital: ctx.hospitalId })))) {
            res.status(400).json({ message: 'Choose a doctor of this clinic.' }); return;
        }
        if (!mayWriteFor(req, visit, doctorId)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only write prescriptions for your own patients.' }); return; }
        let rx: any;
        try {
            rx = (await Prescription.create({
                hospitalId: ctx.hospitalId, patientId: visit.patientId, visitId, doctorId: doctorId || undefined,
                status: 'draft', version: 1, items: [], investigations: [], notes: '', createdBy: ctx.userId, updatedBy: ctx.userId,
            })).toObject();
        } catch (e: any) {
            if (e?.code !== 11000) throw e;
            rx = await Prescription.findOne({ hospitalId: ctx.hospitalId, visitId, status: 'draft' }).lean(); // made at the same moment
        }
        await audit(req, { action: 'create', entity: 'prescription', entityId: rx._id, patientId: visit.patientId });
        res.status(201).json(serialize(rx, await names(rx), true, { allergyWarnings: [] }));
    } catch (err) { fail(res, err, 'start the prescription'); }
};

/** GET /prescriptions/:id */
export const getRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        const visit = await loadVisitFor(ctx.hospitalId, rx.visitId);
        const names = await doctorNames(ctx.hospitalId, [rx.doctorId]);
        await audit(req, { action: 'view', entity: 'prescription', entityId: rx._id, patientId: rx.patientId });
        res.json(serialize(rx, names, true, {
            canEdit: rx.status === 'draft' && mayWriteFor(req, visit, rx.doctorId),
            canRevise: rx.status === 'final' && mayWriteFor(req, visit, rx.doctorId),
            allergyWarnings: rx.status === 'draft' ? await warningsFor(ctx.hospitalId, rx.patientId, rx.items) : rx.allergyWarnings || [],
        }));
    } catch (err) { fail(res, err, 'load the prescription'); }
};

/** PUT /prescriptions/:id  save a draft: { items, investigations, notes, doctorId? } */
export const updateRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        if (rx.status !== 'draft') { res.status(409).json({ code: 'FINAL', message: 'This prescription is final. Make a new version to change it.' }); return; }
        const visit = await loadVisitFor(ctx.hospitalId, rx.visitId);
        const b = req.body || {};
        let doctorId = rx.doctorId;
        if (b.doctorId !== undefined && ctx.role !== 'doctor') {
            if (!Types.ObjectId.isValid(String(b.doctorId)) || !(await Doctor.exists({ _id: b.doctorId, hospital: ctx.hospitalId }))) {
                res.status(400).json({ message: 'Choose a doctor of this clinic.' }); return;
            }
            doctorId = new Types.ObjectId(String(b.doctorId));
        }
        if (!mayWriteFor(req, visit, doctorId)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only write prescriptions for your own patients.' }); return; }
        const parsed = parseRxBody({ items: b.items ?? rx.items, investigations: b.investigations ?? rx.investigations, notes: b.notes ?? rx.notes });
        if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
        // Only while it is still a draft (it may have been finalised from another screen a moment ago).
        const saved: any = await Prescription.findOneAndUpdate(
            { hospitalId: ctx.hospitalId, _id: rx._id, status: 'draft' },
            { $set: { ...parsed.data!, doctorId, updatedBy: ctx.userId } },
            { new: true, lean: true },
        );
        if (!saved) { res.status(409).json({ code: 'FINAL', message: 'This prescription was finalised meanwhile. Reload it.' }); return; }
        if (b.templateId && Types.ObjectId.isValid(b.templateId)) {
            await Template.updateOne({ hospitalId: ctx.hospitalId, _id: b.templateId, kind: 'rx' }, { $inc: { useCount: 1 } });
        }
        await audit(req, { action: 'update', entity: 'prescription', entityId: rx._id, patientId: rx.patientId, fieldsChanged: ['items', 'investigations', 'notes', 'doctorId'].filter((k) => k in b) });
        const names = await doctorNames(ctx.hospitalId, [saved.doctorId]);
        res.json(serialize(saved, names, true, { canEdit: true, allergyWarnings: await warningsFor(ctx.hospitalId, saved.patientId, saved.items) }));
    } catch (err) { fail(res, err, 'save the prescription'); }
};

/** POST /prescriptions/:id/finalize  number it, lock it, retire the version it replaces. */
export const finalizeRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        if (rx.status !== 'draft') { res.status(409).json({ code: 'FINAL', message: 'This prescription is already final.' }); return; }
        const visit = await loadVisitFor(ctx.hospitalId, rx.visitId);
        if (!mayWriteFor(req, visit, rx.doctorId)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only finalise your own prescriptions.' }); return; }
        if (!rx.doctorId) { res.status(400).json({ code: 'NEEDS_DOCTOR', message: 'Choose the doctor who signs this prescription.' }); return; }
        const body = { items: rx.items || [], investigations: rx.investigations || [], notes: rx.notes || '' };
        if (isEmptyRx(body)) { res.status(400).json({ message: 'Add at least one medicine, test or advice before finalising.' }); return; }

        const now = new Date();
        const rxNumber = rx.rxNumber || formatRxNumber(now, await nextSeq(ctx.hospitalId, counterKeys.rx(now)));
        const warnings = await warningsFor(ctx.hospitalId, rx.patientId, body.items);
        const done: any = await Prescription.findOneAndUpdate(
            { hospitalId: ctx.hospitalId, _id: rx._id, status: 'draft' },
            { $set: { status: 'final', rxNumber, verifyCode: crypto.randomBytes(9).toString('base64url'), finalizedAt: now, finalizedBy: ctx.userId, allergyWarnings: warnings, updatedBy: ctx.userId } },
            { new: true, lean: true },
        );
        if (!done) { res.status(409).json({ code: 'FINAL', message: 'This prescription was just finalised.' }); return; }
        if (rx.supersedesId) {
            await Prescription.updateOne(
                { hospitalId: ctx.hospitalId, _id: rx.supersedesId, status: 'final' },
                { $set: { status: 'superseded', supersededById: rx._id } },
            );
        }
        // Remember the names for this clinic's autocomplete.
        await Promise.all(body.items.map((i: any) => MedicineName.updateOne(
            { hospitalId: ctx.hospitalId, nameKey: medicineKey(i.medicineName) },
            { $set: { name: i.medicineName, lastUsedAt: now }, $inc: { useCount: 1 } },
            { upsert: true },
        )));
        await audit(req, { action: 'finalize', entity: 'prescription', entityId: rx._id, patientId: rx.patientId, fieldsChanged: rx.supersedesId ? ['new_version'] : [] });
        const names = await doctorNames(ctx.hospitalId, [done.doctorId]);
        res.json(serialize(done, names, true, { canRevise: true }));
    } catch (err) { fail(res, err, 'finalise the prescription'); }
};

/** POST /prescriptions/:id/revise  a new draft version of a final prescription. */
export const reviseRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        if (rx.status !== 'final') { res.status(409).json({ code: 'NOT_FINAL', message: rx.status === 'superseded' ? 'A newer version already exists.' : 'Only a final prescription can get a new version.' }); return; }
        const visit = await loadVisitFor(ctx.hospitalId, rx.visitId);
        if (!mayWriteFor(req, visit, rx.doctorId)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only change your own prescriptions.' }); return; }
        const names = await doctorNames(ctx.hospitalId, [rx.doctorId]);
        const open: any = await Prescription.findOne({ hospitalId: ctx.hospitalId, visitId: rx.visitId, status: 'draft' }).lean();
        if (open) {
            if (String(open.supersedesId || '') === String(rx._id)) { res.json(serialize(open, names, true, { canEdit: true })); return; }
            res.status(409).json({ code: 'DRAFT_OPEN', draftId: open._id, message: 'This visit already has a prescription being written. Finish or discard it first.' }); return;
        }
        let draft: any;
        try {
            draft = (await Prescription.create({
                hospitalId: ctx.hospitalId, patientId: rx.patientId, visitId: rx.visitId, doctorId: rx.doctorId,
                rxNumber: rx.rxNumber, version: (rx.version || 1) + 1, supersedesId: rx._id, status: 'draft',
                items: rx.items || [], investigations: rx.investigations || [], notes: rx.notes || '',
                createdBy: ctx.userId, updatedBy: ctx.userId,
            })).toObject();
        } catch (e: any) {
            if (e?.code !== 11000) throw e;
            res.status(409).json({ code: 'DRAFT_OPEN', message: 'This visit already has a prescription being written.' }); return;
        }
        await audit(req, { action: 'create', entity: 'prescription', entityId: draft._id, patientId: rx.patientId, fieldsChanged: ['new_version'] });
        res.status(201).json(serialize(draft, names, true, { canEdit: true }));
    } catch (err) { fail(res, err, 'start a new version'); }
};

/** DELETE /prescriptions/:id  throw away a draft (kept as "discarded"). */
export const discardRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        if (rx.status !== 'draft') { res.status(409).json({ code: 'FINAL', message: 'A final prescription cannot be removed. Make a new version instead.' }); return; }
        const visit = await loadVisitFor(ctx.hospitalId, rx.visitId);
        if (!mayWriteFor(req, visit, rx.doctorId)) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only discard your own drafts.' }); return; }
        await Prescription.updateOne({ hospitalId: ctx.hospitalId, _id: rx._id, status: 'draft' }, { $set: { status: 'discarded', updatedBy: ctx.userId } });
        await audit(req, { action: 'update', entity: 'prescription', entityId: rx._id, patientId: rx.patientId, fieldsChanged: ['discarded'] });
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'discard the draft'); }
};

/** GET /prescriptions/:id/pdf  final ones for anyone who may print; drafts as a marked preview for writers. */
export const rxPdf = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        if (rx.status === 'draft') {
            const visit = await loadVisitFor(ctx.hospitalId, rx.visitId);
            if (!mayWriteFor(req, visit, rx.doctorId)) { res.status(404).json({ message: 'Prescription not found' }); return; }
        }
        const pdf = await rxPdfFor(rx);
        await audit(req, { action: 'print', entity: 'prescription', entityId: rx._id, patientId: rx.patientId });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${rxFileName(rx)}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(pdf);
    } catch (err) { fail(res, err, 'make the PDF'); }
};

const isDryRun = () => String(process.env.WHATSAPP_DRY_RUN || '').toLowerCase() === 'true' || process.env.NODE_ENV === 'test';

/**
 * POST /prescriptions/:id/send  { via: 'link' | 'whatsapp' | 'sms' }
 * Always makes a new patient link. 'link' hands it back for the desk to share
 * (copy, or open WhatsApp on the desk's own phone: no cost). 'whatsapp' / 'sms'
 * send it from the server and need the patient's messages consent.
 */
export const sendRx = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const via = String(req.body?.via || 'link');
    if (!['link', 'whatsapp', 'sms'].includes(via)) { res.status(400).json({ message: 'Choose how to send it.' }); return; }
    try {
        const rx = await loadRx(req, res); if (!rx) return;
        if (rx.status !== 'final') { res.status(409).json({ code: 'NOT_FINAL', message: rx.status === 'draft' ? 'Finalise the prescription before sending it.' : 'A newer version of this prescription exists. Send that one.' }); return; }
        const patient: any = await Patient.findOne({ hospitalId: ctx.hospitalId, _id: rx.patientId }).lean();
        const settings: any = (await ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).lean()) || {};
        if (via !== 'link') {
            if (!patient?.mobile) { res.status(400).json({ code: 'NO_MOBILE', message: 'This patient has no mobile number on file.' }); return; }
            const consented = await Consent.exists({ hospitalId: ctx.hospitalId, patientId: rx.patientId, purpose: 'messages', withdrawnAt: null });
            if (!consented) { res.status(409).json({ code: 'NO_CONSENT', message: 'The patient has not agreed to messages. Print it, or share the link by hand.' }); return; }
            if (via === 'whatsapp' && !process.env.WA_TEMPLATE_RX_LINK && !isDryRun()) {
                res.status(409).json({ code: 'NOT_SET_UP', message: 'Sending from Pillora\'s WhatsApp number needs an approved template. Use "Open WhatsApp" for now.' }); return;
            }
            if (via === 'sms' && !settings.smsFallback) { res.status(409).json({ code: 'SMS_OFF', message: 'SMS is switched off in Clinic setup.' }); return; }
        }

        const c = await loadRxContext(rx);
        const { token, tokenHash } = newLinkToken();
        const days = Number(settings.linkExpiryDays) || 30;
        const expiresAt = new Date(Date.now() + days * 864e5);
        await ShareLink.create({ hospitalId: ctx.hospitalId, kind: 'rx', docId: rx._id, patientId: rx.patientId, tokenHash, expiresAt, createdBy: ctx.userId });
        const url = `${panelUrl()}/rx/${token}`;
        const text = `${c.clinic.name}: your prescription from Dr. ${c.doctorView.name} (${rx.rxNumber}). Open it here: ${url}`;

        let sent = false;
        if (via === 'whatsapp') {
            if (isDryRun()) sent = true;
            else {
                const r: any = await sendWhatsAppTemplate(`91${patient.mobile}`, String(process.env.WA_TEMPLATE_RX_LINK), process.env.WA_TEMPLATE_LANG || 'en', [
                    { type: 'body', parameters: [{ type: 'text', text: c.clinic.name.slice(0, 60) }, { type: 'text', text: `Dr. ${c.doctorView.name}`.slice(0, 60) }, { type: 'text', text: url }] },
                ]);
                sent = !!r?.success;
            }
        } else if (via === 'sms') {
            sent = isDryRun() ? true : !!(await sendSms(patient.mobile, text))?.success;
        }
        if (via !== 'link' && !sent) { res.status(502).json({ code: 'SEND_FAILED', message: 'The message could not be sent. Try "Open WhatsApp" or print it.', url }); return; }

        await Prescription.updateOne({ hospitalId: ctx.hospitalId, _id: rx._id }, { $set: { lastSentAt: new Date() }, $inc: { sendCount: 1 } });
        await audit(req, { action: 'send', entity: 'prescription', entityId: rx._id, patientId: rx.patientId, fieldsChanged: [via] });
        const mobile = patient?.mobile || null;
        res.json({
            via, sent, url, expiresAt, text,
            whatsappUrl: mobile ? `https://wa.me/91${mobile}?text=${encodeURIComponent(text)}` : null,
        });
    } catch (err) { fail(res, err, 'send the prescription'); }
};

/** POST /prescriptions/:id/pharmacy  reserved for the pharmacy marketplace (not in this phase). */
export const sendToPharmacy = (_req: Request, res: Response) => {
    res.status(501).json({ code: 'NOT_AVAILABLE', message: 'Sending to a pharmacy is not available yet.' });
};

/** GET /medicines?q=  names this clinic has prescribed before (most used first). */
export const medicineSearch = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const q = medicineKey(String(req.query.q || '')).slice(0, 60);
    try {
        const filter: any = { hospitalId: ctx.hospitalId };
        if (q) filter.nameKey = { $regex: `(^|\\s)${escapeRegex(q)}` };
        const rows: any[] = await MedicineName.find(filter).sort({ useCount: -1, lastUsedAt: -1 }).limit(10).lean();
        res.json({ items: rows.map((r) => ({ name: r.name, useCount: r.useCount })) });
    } catch (err) { fail(res, err, 'search medicines'); }
};

export { RxImmutableError };
