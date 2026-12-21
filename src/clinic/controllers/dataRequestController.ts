import { Request, Response } from 'express';
import Patient from '../models/Patient';
import Visit from '../models/Visit';
import Consent from '../models/Consent';
import PatientFile from '../models/PatientFile';
import DataRequest from '../models/DataRequest';
import Invoice from '../models/Invoice';
import ClinicPayment from '../models/Payment';
import ClinicMessage from '../models/ClinicMessage';
import { audit } from '../audit';
import { ctxOf, idParam, loadPatient, fail, patientFull } from './patientController';

/**
 * DPDP Act requests from a patient.
 * - Anyone at the desk can log a request (patientDemographics).
 * - Only the owner (dataRequests) sees the list, downloads an export, or
 *   carries out a deletion.
 * Deletion = anonymisation: identity and contact details are erased, clinical
 * rows are kept but hidden (soft-deleted) for medico-legal retention, files
 * are hidden, consents withdrawn. Invoices are kept for tax records (amounts,
 * numbers, items) but the bill-to name, phone and notes are erased.
 */

/** POST /patients/:id/data-requests  { kind: 'export'|'delete', note?, requestedVia? } */
export const createDataRequest = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    const { kind, note, requestedVia } = req.body || {};
    if (!['export', 'delete'].includes(kind)) { res.status(400).json({ message: 'Choose export or delete.' }); return; }
    try {
        if (!(await loadPatient(req, res, id))) return;
        const open = await DataRequest.findOne({ hospitalId: ctx.hospitalId, patientId: id, kind, status: 'open' }).lean();
        if (open) { res.status(409).json({ message: 'A request like this is already open for this patient.' }); return; }
        const r: any = await DataRequest.create({
            hospitalId: ctx.hospitalId, patientId: id, kind, note: String(note || '').slice(0, 500),
            requestedVia: ['desk', 'phone', 'email', 'link'].includes(requestedVia) ? requestedVia : 'desk', createdBy: ctx.userId,
        });
        await audit(req, { action: kind === 'delete' ? 'delete_request' : 'export', entity: 'data_request', entityId: r._id, patientId: id, fieldsChanged: ['requested'] });
        res.status(201).json({ id: r._id, kind, status: r.status, createdAt: r.createdAt });
    } catch (err) { fail(res, err, 'log the request'); }
};

/** GET /data-requests?status=open */
export const listDataRequests = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const status = ['open', 'done', 'rejected'].includes(String(req.query.status)) ? String(req.query.status) : 'open';
    try {
        const rows: any[] = await DataRequest.find({ hospitalId: ctx.hospitalId, status }).sort({ createdAt: -1 }).limit(100).lean();
        const patients: any[] = await Patient.find({ hospitalId: ctx.hospitalId, _id: { $in: rows.map((r) => r.patientId) } }).select('name patientCode').lean();
        const byId = new Map(patients.map((p) => [String(p._id), p]));
        res.json({
            items: rows.map((r) => ({
                id: r._id, kind: r.kind, status: r.status, note: r.note || '', requestedVia: r.requestedVia, createdAt: r.createdAt, handledAt: r.handledAt || null,
                patient: { id: r.patientId, name: byId.get(String(r.patientId))?.name || '—', code: byId.get(String(r.patientId))?.patientCode || '' },
            })),
        });
    } catch (err) { fail(res, err, 'load requests'); }
};

const loadRequest = async (req: Request, res: Response) => {
    const id = idParam(req, res); if (!id) return null;
    const r: any = await DataRequest.findOne({ hospitalId: ctxOf(req).hospitalId, _id: id });
    if (!r) { res.status(404).json({ message: 'Request not found' }); return null; }
    if (r.status !== 'open') { res.status(409).json({ message: 'This request is already closed.' }); return null; }
    return r;
};

/** Everything the clinic holds about a patient, as plain JSON. */
export const buildExport = async (hospitalId: any, patientId: any) => {
    const [p, visits, consents, files, invoices, payments, messages]: any[] = await Promise.all([
        Patient.findOne({ hospitalId, _id: patientId }).lean(),
        Visit.find({ hospitalId, patientId, deletedAt: null }).sort({ visitDate: 1 }).lean(),
        Consent.find({ hospitalId, patientId }).sort({ givenAt: 1 }).lean(),
        PatientFile.find({ hospitalId, patientId, deletedAt: null }).lean(),
        Invoice.find({ hospitalId, patientId }).sort({ invoiceDate: 1 }).lean(),
        ClinicPayment.find({ hospitalId, patientId }).sort({ receivedAt: 1 }).lean(),
        ClinicMessage.find({ hospitalId, patientId }).sort({ createdAt: 1 }).limit(2000).lean(),
    ]);
    const rs = (paise: number) => Math.round(paise || 0) / 100;
    return {
        exportedAt: new Date().toISOString(),
        patient: p ? patientFull(p) : null,
        visits: visits.map((v: any) => ({
            date: v.visitDate, chiefComplaint: v.chiefComplaint || '', vitals: v.vitals || null, examination: v.examination || '',
            diagnosis: v.diagnosisText || '', icd10: v.icd10 || [], advice: v.advice || '', notes: v.notes || '', followUpDate: v.followUpDate || null,
        })),
        consents: consents.map((c: any) => ({ purpose: c.purpose, givenAt: c.givenAt, withdrawnAt: c.withdrawnAt || null, channel: c.channel })),
        files: files.map((f: any) => ({ title: f.title, type: f.mime, uploadedAt: f.createdAt })),
        invoices: invoices.map((i: any) => ({
            number: i.invoiceNumber, date: i.invoiceDate, status: i.status,
            items: (i.lines || []).map((l: any) => ({ description: l.description, qty: l.qty, amountRs: rs(l.amountPaise) })),
            totalRs: rs(i.totalPaise), paidRs: rs(i.paidPaise), refundedRs: rs(i.refundedPaise), dueRs: rs(i.duePaise),
            payments: payments.filter((x: any) => String(x.invoiceId) === String(i._id))
                .map((x: any) => ({ type: x.kind, mode: x.mode, amountRs: rs(x.amountPaise), date: x.receivedAt })),
        })),
        messages: messages.map((m: any) => ({ type: m.kind, channel: m.channel, status: m.status, at: m.createdAt })),
        note: 'Report files themselves can be shared by the clinic on request.',
    };
};

/** POST /data-requests/:id/export  returns the export and closes the request. */
export const runExport = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const r = await loadRequest(req, res); if (!r) return;
        if (r.kind !== 'export') { res.status(400).json({ message: 'This is not an export request.' }); return; }
        const data = await buildExport(ctx.hospitalId, r.patientId);
        r.status = 'done'; r.handledBy = ctx.userId; r.handledAt = new Date();
        await r.save();
        await audit(req, { action: 'export', entity: 'patient', entityId: r.patientId, patientId: r.patientId });
        res.json(data);
    } catch (err) { fail(res, err, 'export the data'); }
};

/** POST /data-requests/:id/delete  { confirmCode: 'P-000123' } anonymises the patient. */
export const runDelete = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const r = await loadRequest(req, res); if (!r) return;
        if (r.kind !== 'delete') { res.status(400).json({ message: 'This is not a deletion request.' }); return; }
        const p: any = await Patient.findOne({ hospitalId: ctx.hospitalId, _id: r.patientId });
        if (!p) { res.status(404).json({ message: 'Patient not found' }); return; }
        if (String(req.body?.confirmCode || '').trim().toUpperCase() !== p.patientCode) {
            res.status(400).json({ message: `Type the patient ID (${p.patientCode}) to confirm.` }); return;
        }
        const now = new Date();
        await anonymizePatient(ctx.hospitalId, p, now);
        r.status = 'done'; r.handledBy = ctx.userId; r.handledAt = now;
        await r.save();
        await audit(req, { action: 'anonymize', entity: 'patient', entityId: p._id, patientId: p._id });
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'carry out the deletion'); }
};

export const anonymizePatient = async (hospitalId: any, p: any, now = new Date()) => {
    p.name = 'Deleted patient';
    p.nameKey = 'deleted patient';
    for (const f of ['mobile', 'dob', 'ageYears', 'ageRecordedAt', 'address', 'abhaNumber', 'abhaAddress', 'emergencyContact',
        'allergies', 'chronicConditions', 'userId']) p.set(f, undefined);
    p.anonymizedAt = now;
    p.deletedAt = now;
    await p.save();
    await Visit.updateMany({ hospitalId, patientId: p._id, deletedAt: null }, { $set: { deletedAt: now } });
    await PatientFile.updateMany({ hospitalId, patientId: p._id, deletedAt: null }, { $set: { deletedAt: now } });
    await Consent.updateMany({ hospitalId, patientId: p._id, withdrawnAt: null }, { $set: { withdrawnAt: now } });
    // Bills stay (GST / accounts law) but no longer say who the patient was.
    await Invoice.updateMany({ hospitalId, patientId: p._id },
        { $set: { billTo: { name: 'Deleted patient', code: p.patientCode, mobile: '' }, notes: '' } }).setOptions({ dpdpErase: true });
    // Message log keeps what was sent (for the clinic's records) but not even the last digits of the number.
    await ClinicMessage.updateMany({ hospitalId, patientId: p._id }, { $unset: { to4: 1 } });
};

/** POST /data-requests/:id/reject  { note } */
export const rejectRequest = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const r = await loadRequest(req, res); if (!r) return;
        r.status = 'rejected'; r.handledBy = ctx.userId; r.handledAt = new Date();
        if (req.body?.note) r.note = String(req.body.note).slice(0, 500);
        await r.save();
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'update the request'); }
};
