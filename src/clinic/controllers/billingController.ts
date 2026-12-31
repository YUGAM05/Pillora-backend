import { Request, Response } from 'express';
import { Types } from 'mongoose';
import QRCode from 'qrcode';
import Invoice from '../models/Invoice';
import Payment from '../models/Payment';
import Service from '../models/Service';
import ShareLink from '../models/ShareLink';
import Patient from '../models/Patient';
import Visit from '../models/Visit';
import Consent from '../models/Consent';
import ClinicSettings from '../models/ClinicSettings';
import Doctor from '../../models/Doctor';
import Appointment from '../../models/Appointment';
import { audit } from '../audit';
import { nextSeq, counterKeys, financialYear, formatInvoiceNumber, istDateKey } from '../counters';
import { newLinkToken } from '../fieldCrypto';
import { escapeRegex } from '../patientRules';
import {
    parseLines, parseDiscount, computeInvoice, statusFor, parsePayment, rupees, LIMITS, SERVICE_KINDS, GST_RATES,
} from '../billingRules';
import { invoicePdfFor, invoiceFileName, loadInvoiceContext, taxSummaryOf } from '../invoiceDocs';
import { gatewayFor } from '../paymentGateway';
import { panelUrl } from './linksController';
import { ctxOf, idParam, loadPatient, fail } from './patientController';
import { sendWhatsAppTemplate } from '../../services/whatsappService';
import { sendSms } from '../../services/sms.service';

/**
 * Billing: price list, invoices, payments, refunds and cancellations.
 * - billing (owner, admin, reception, accounts): bills and takes payments.
 * - refunds (owner, admin, accounts): refunds and cancels, always with a reason.
 * - clinicSettings (owner, admin): the price list.
 * Nothing is deleted. Money is whole paise.
 */
const perms = (req: Request) => ctxOf(req).permissions;
const isId = (v: any) => !!v && Types.ObjectId.isValid(String(v));

/* ───────────────────────────── Price list ───────────────────────────── */

const serviceView = (s: any) => ({
    id: s._id, name: s.name, kind: s.kind, pricePaise: s.pricePaise, gstRate: s.gstRate || 0, sacCode: s.sacCode || '',
    doctorId: s.doctorId || null, active: s.active !== false,
});

/** GET /services?all=1  active ones (all=1 for the price list screen) */
export const listServices = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const q: any = { hospitalId: ctx.hospitalId };
        if (req.query.all !== '1') q.active = true;
        const rows: any[] = await Service.find(q).sort({ active: -1, kind: 1, name: 1 }).limit(500).lean();
        res.json({ items: rows.map(serviceView) });
    } catch (err) { fail(res, err, 'load the price list'); }
};

const parseService = async (hospitalId: Types.ObjectId, b: any, partial: boolean): Promise<{ data?: any; error?: string }> => {
    const out: any = {};
    if (!partial || b.name !== undefined) {
        const name = String(b.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!name) return { error: 'Give the service a name.' };
        out.name = name; out.nameKey = name.toLowerCase();
    }
    if (!partial || b.pricePaise !== undefined) {
        const p = Number(b.pricePaise);
        if (!Number.isInteger(p) || p < 0 || p > LIMITS.unitPaise) return { error: 'Check the price.' };
        out.pricePaise = p;
    }
    if (b.kind !== undefined) {
        if (!SERVICE_KINDS.includes(b.kind)) return { error: 'Unknown service type.' };
        out.kind = b.kind;
    }
    if (b.gstRate !== undefined) {
        const g = Number(b.gstRate || 0);
        if (!GST_RATES.includes(g as any)) return { error: 'GST must be 0, 5, 12, 18 or 28%.' };
        out.gstRate = g;
    }
    if (b.sacCode !== undefined) {
        const sac = String(b.sacCode || '').trim();
        if (sac && !/^\d{4,8}$/.test(sac)) return { error: 'SAC code: 4 to 8 digits (health care is usually 9993).' };
        out.sacCode = sac;
    }
    if (b.doctorId !== undefined) {
        if (b.doctorId && (!isId(b.doctorId) || !(await Doctor.exists({ _id: b.doctorId, hospital: hospitalId })))) return { error: 'Choose a doctor of this clinic.' };
        out.doctorId = b.doctorId || null;
    }
    if (b.active !== undefined) out.active = !!b.active;
    return { data: out };
};

/** POST /services */
export const createService = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const p = await parseService(ctx.hospitalId, req.body || {}, false);
        if (p.error) { res.status(400).json({ message: p.error }); return; }
        const s: any = await Service.create({ ...p.data, hospitalId: ctx.hospitalId, createdBy: ctx.userId, updatedBy: ctx.userId });
        res.status(201).json(serviceView(s.toObject()));
    } catch (err: any) {
        if (err?.code === 11000) { res.status(409).json({ code: 'EXISTS', message: 'A service with this name already exists.' }); return; }
        fail(res, err, 'save the service');
    }
};

/** PUT /services/:id  (also switches a service off: { active:false }) */
export const updateService = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const p = await parseService(ctx.hospitalId, req.body || {}, true);
        if (p.error) { res.status(400).json({ message: p.error }); return; }
        const s: any = await Service.findOneAndUpdate({ hospitalId: ctx.hospitalId, _id: id }, { $set: { ...p.data, updatedBy: ctx.userId } }, { new: true, lean: true });
        if (!s) { res.status(404).json({ message: 'Service not found' }); return; }
        res.json(serviceView(s));
    } catch (err: any) {
        if (err?.code === 11000) { res.status(409).json({ code: 'EXISTS', message: 'A service with this name already exists.' }); return; }
        fail(res, err, 'save the service');
    }
};

/* ───────────────────────────── Invoices ───────────────────────────── */

const doctorNames = async (hospitalId: Types.ObjectId, ids: any[]) => {
    const list = [...new Set(ids.filter(Boolean).map(String))];
    if (!list.length) return new Map<string, string>();
    const rows: any[] = await Doctor.find({ _id: { $in: list }, hospital: hospitalId }).select('name').lean();
    return new Map(rows.map((d) => [String(d._id), d.name]));
};

const summary = (inv: any, names: Map<string, string>) => ({
    id: inv._id, invoiceNumber: inv.invoiceNumber, invoiceDate: inv.invoiceDate, status: inv.status,
    patientId: inv.patientId, patientName: inv.billTo?.name || '', patientCode: inv.billTo?.code || '',
    doctorId: inv.doctorId || null, doctorName: inv.doctorId ? names.get(String(inv.doctorId)) || null : null,
    visitId: inv.visitId || null, appointmentId: inv.appointmentId || null,
    totalPaise: inv.totalPaise, paidPaise: inv.paidPaise || 0, refundedPaise: inv.refundedPaise || 0, duePaise: inv.duePaise,
});

const full = (inv: any, names: Map<string, string>, payments: any[], req: Request) => ({
    ...summary(inv, names),
    billTo: inv.billTo || {}, lines: inv.lines || [], notes: inv.notes || '',
    gstEnabled: !!inv.gstEnabled, gstin: inv.gstin || '',
    subtotalPaise: inv.subtotalPaise, discountPaise: inv.discountPaise || 0, discountPercent: inv.discountPercent ?? null,
    taxablePaise: inv.taxablePaise, taxPaise: inv.taxPaise || 0, taxSummary: taxSummaryOf(inv.lines || []),
    cancelledAt: inv.cancelledAt || null, cancelReason: inv.cancelReason || '',
    replacesId: inv.replacesId || null, replacedById: inv.replacedById || null,
    lastSentAt: inv.lastSentAt || null, sendCount: inv.sendCount || 0,
    payments: payments.map((p) => ({
        id: p._id, kind: p.kind, mode: p.mode, amountPaise: p.amountPaise, reference: p.reference || '', reason: p.reason || '',
        receivedAt: p.receivedAt, gateway: p.gateway,
    })),
    canRefund: perms(req).includes('refunds'),
});

const loadInvoice = async (req: Request, res: Response): Promise<any | null> => {
    const id = idParam(req, res); if (!id) return null;
    const inv: any = await Invoice.findOne({ hospitalId: ctxOf(req).hospitalId, _id: id }).lean();
    if (!inv) { res.status(404).json({ message: 'Invoice not found' }); return null; }
    return inv;
};

const respondFull = async (req: Request, res: Response, id: any, status = 200) => {
    const ctx = ctxOf(req);
    const inv: any = await Invoice.findOne({ hospitalId: ctx.hospitalId, _id: id }).lean();
    const [names, payments] = await Promise.all([
        doctorNames(ctx.hospitalId, [inv.doctorId]),
        Payment.find({ hospitalId: ctx.hospitalId, invoiceId: inv._id }).sort({ receivedAt: 1 }).lean(),
    ]);
    res.status(status).json(full(inv, names, payments, req));
};

/** Recompute the status from the stored money (safe to run any number of times, in any order). */
const refreshStatus = async (hospitalId: Types.ObjectId, id: any) => {
    const net = { $subtract: ['$paidPaise', '$refundedPaise'] };
    const live = { hospitalId, _id: id, status: { $ne: 'cancelled' } };
    await Invoice.updateOne({ ...live, duePaise: { $lte: 0 } }, { $set: { status: 'paid' } });
    await Invoice.updateOne({ ...live, duePaise: { $gt: 0 }, $expr: { $gt: [net, 0] } }, { $set: { status: 'partially_paid' } });
    await Invoice.updateOne({ ...live, duePaise: { $gt: 0 }, $expr: { $lte: [net, 0] } }, { $set: { status: 'issued' } });
};

/** Keep the queue's "Rs. due" (on the appointment, read by the old dashboard too) in step with the bill. */
const syncAppointment = async (hospitalId: Types.ObjectId, invId: any, userId: any) => {
    try {
        const inv: any = await Invoice.findOne({ hospitalId, _id: invId }).select('appointmentId status duePaise paidPaise refundedPaise').lean();
        if (!inv?.appointmentId) return;
        const net = (inv.paidPaise || 0) - (inv.refundedPaise || 0);
        const paymentStatus = inv.status === 'cancelled' ? 'waived' : inv.status === 'paid' ? 'paid' : net > 0 ? 'partial' : 'unpaid';
        await Appointment.updateOne({ _id: inv.appointmentId, hospital: hospitalId }, {
            $set: { paymentStatus, paymentSource: 'manual', balanceDue: (inv.duePaise || 0) / 100, balancePaid: net / 100, paymentUpdatedAt: new Date(), paymentUpdatedBy: userId },
        });
    } catch (err: any) { console.error(`[clinic] appointment payment sync failed: ${err?.name || 'Error'}`); }
};

/** Payment in: claim the amount against what is due first, then write the entry (undo the claim if that fails). */
const applyPayment = async (req: Request, inv: any, pay: { mode: string; amountPaise: number; reference: string }) => {
    const ctx = ctxOf(req);
    const claimed: any = await Invoice.findOneAndUpdate(
        { hospitalId: ctx.hospitalId, _id: inv._id, status: { $ne: 'cancelled' }, duePaise: { $gte: pay.amountPaise } },
        { $inc: { paidPaise: pay.amountPaise, duePaise: -pay.amountPaise } },
        { new: true, lean: true },
    );
    if (!claimed) return false;
    const now = new Date();
    try {
        await Payment.create({
            hospitalId: ctx.hospitalId, invoiceId: inv._id, patientId: inv.patientId, doctorId: inv.doctorId, kind: 'payment',
            mode: pay.mode, amountPaise: pay.amountPaise, reference: pay.reference || undefined, gateway: 'none',
            receivedAt: now, dateKey: istDateKey(now), receivedBy: ctx.userId,
        });
    } catch (e) {
        await Invoice.updateOne({ hospitalId: ctx.hospitalId, _id: inv._id }, { $inc: { paidPaise: -pay.amountPaise, duePaise: pay.amountPaise } });
        throw e;
    }
    await refreshStatus(ctx.hospitalId, inv._id);
    await audit(req, { action: 'payment', entity: 'invoice', entityId: inv._id, patientId: inv.patientId, fieldsChanged: [pay.mode] });
    return true;
};

/** What a bill for this visit / appointment / patient would start with. */
const suggestConsultation = async (hospitalId: Types.ObjectId, doctorId: any, apptFee?: number) => {
    if (!doctorId) return null;
    const own: any = await Service.findOne({ hospitalId, active: true, kind: 'consultation', doctorId }).lean();
    const doc: any = await Doctor.findOne({ _id: doctorId, hospital: hospitalId }).select('name fee').lean();
    const label = `Consultation${doc?.name ? ` - Dr. ${doc.name}` : ''}`;
    if (own) return { serviceId: own._id, description: own.name, qty: 1, unitPaise: own.pricePaise, gstRate: own.gstRate || 0, sacCode: own.sacCode || '' };
    if (apptFee && apptFee > 0) return { description: label, qty: 1, unitPaise: Math.round(apptFee * 100), gstRate: 0 };
    const generic: any = await Service.findOne({ hospitalId, active: true, kind: 'consultation', doctorId: null }).lean();
    if (generic) return { serviceId: generic._id, description: label, qty: 1, unitPaise: generic.pricePaise, gstRate: generic.gstRate || 0, sacCode: generic.sacCode || '' };
    if (doc?.fee > 0) return { description: label, qty: 1, unitPaise: Math.round(doc.fee * 100), gstRate: 0 };
    return null;
};

/** GET /billing/prefill?appointmentId=|visitId=|patientId= */
export const billingPrefill = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const { appointmentId, visitId, patientId } = req.query as Record<string, string>;
    try {
        let appt: any = null; let visit: any = null; let pid: any = isId(patientId) ? patientId : null; let doctorId: any = null;
        if (isId(appointmentId)) {
            appt = await Appointment.findOne({ _id: appointmentId, hospital: ctx.hospitalId }).select('doctor patientRecordId visitId consultationFee').lean();
            if (!appt) { res.status(404).json({ message: 'Appointment not found' }); return; }
            if (!appt.patientRecordId) { res.status(409).json({ code: 'NO_RECORD', message: 'Link this booking to a patient record first.' }); return; }
            pid = appt.patientRecordId; doctorId = appt.doctor;
            if (appt.visitId) visit = await Visit.findOne({ hospitalId: ctx.hospitalId, _id: appt.visitId, deletedAt: null }).select('patientId doctorId').lean();
        } else if (isId(visitId)) {
            visit = await Visit.findOne({ hospitalId: ctx.hospitalId, _id: visitId, deletedAt: null }).select('patientId doctorId').lean();
            if (!visit) { res.status(404).json({ message: 'Visit not found' }); return; }
            pid = visit.patientId; doctorId = visit.doctorId;
            appt = await Appointment.findOne({ hospital: ctx.hospitalId, visitId: visit._id }).select('_id consultationFee').lean();
        }
        if (!pid) { res.status(400).json({ message: 'Choose the patient.' }); return; }
        const patient: any = await Patient.findOne({ hospitalId: ctx.hospitalId, _id: pid, deletedAt: null }).lean();
        if (!patient) { res.status(404).json({ message: 'Patient not found' }); return; }
        doctorId = doctorId || visit?.doctorId || null;
        const line = await suggestConsultation(ctx.hospitalId, doctorId, appt?.consultationFee);
        const links: any[] = [];
        if (visit) links.push({ visitId: visit._id });
        if (appt) links.push({ appointmentId: appt._id });
        const existing: any[] = links.length
            ? await Invoice.find({ hospitalId: ctx.hospitalId, status: { $ne: 'cancelled' }, $or: links }).select('invoiceNumber status totalPaise duePaise').lean()
            : [];
        res.json({
            patient: { id: patient._id, name: patient.name, code: patient.patientCode, mobile: patient.mobile || null },
            doctorId, visitId: visit?._id || null, appointmentId: appt?._id || null,
            lines: line ? [line] : [],
            existing: existing.map((e) => ({ id: e._id, invoiceNumber: e.invoiceNumber, status: e.status, totalPaise: e.totalPaise, duePaise: e.duePaise })),
        });
    } catch (err) { fail(res, err, 'start the bill'); }
};

/**
 * POST /invoices
 * { patientId, visitId?, appointmentId?, doctorId?, lines, discountPaise? | discountPercent?, notes?,
 *   payment?: { mode, amountPaise, reference }, replacesId?, allowDuplicate? }
 * Numbered at once (INV/2026-27/000123). With "payment" it is paid in the same step.
 */
export const createInvoice = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const b = req.body || {};
    if (!isId(b.patientId)) { res.status(400).json({ message: 'Choose the patient.' }); return; }
    try {
        const patient = await loadPatient(req, res, new Types.ObjectId(String(b.patientId))); if (!patient) return;
        let visitId: any = null; let appointmentId: any = null; let doctorId: any = b.doctorId || null;
        if (b.visitId) {
            const v: any = isId(b.visitId) && await Visit.findOne({ hospitalId: ctx.hospitalId, _id: b.visitId, patientId: patient._id, deletedAt: null }).select('doctorId').lean();
            if (!v) { res.status(400).json({ message: 'That visit is not this patient\'s.' }); return; }
            visitId = v._id; doctorId = doctorId || v.doctorId || null;
        }
        if (b.appointmentId) {
            const a: any = isId(b.appointmentId) && await Appointment.findOne({ _id: b.appointmentId, hospital: ctx.hospitalId }).select('doctor patientRecordId visitId').lean();
            if (!a || (a.patientRecordId && String(a.patientRecordId) !== String(patient._id))) { res.status(400).json({ message: 'That booking is not this patient\'s.' }); return; }
            appointmentId = a._id; doctorId = doctorId || a.doctor; visitId = visitId || a.visitId || null;
        }
        if (doctorId && (!isId(doctorId) || !(await Doctor.exists({ _id: doctorId, hospital: ctx.hospitalId })))) {
            res.status(400).json({ message: 'Choose a doctor of this clinic.' }); return;
        }
        const settings: any = (await ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).lean()) || {};
        const gstEnabled = !!settings.gstEnabled;
        const pl = parseLines(b.lines, gstEnabled);
        if (pl.error) { res.status(400).json({ message: pl.error }); return; }
        const gross = pl.data!.reduce((a, l) => a + l.qty * l.unitPaise, 0);
        const pd = parseDiscount(b, gross);
        if (pd.error) { res.status(400).json({ message: pd.error }); return; }
        const { lines, totals } = computeInvoice(pl.data!, pd.data!.discountPaise);
        let pay: any = null;
        if (b.payment && Number(b.payment.amountPaise) > 0) {
            const pp = parsePayment(b.payment, totals.totalPaise, 'payment');
            if (pp.error) { res.status(400).json({ message: pp.error }); return; }
            pay = pp.data;
        }
        // One live bill per visit / booking, unless the desk says "bill again".
        if ((visitId || appointmentId) && !b.allowDuplicate && !b.replacesId) {
            const or: any[] = [];
            if (visitId) or.push({ visitId });
            if (appointmentId) or.push({ appointmentId });
            const dup: any = await Invoice.findOne({ hospitalId: ctx.hospitalId, status: { $ne: 'cancelled' }, $or: or }).select('invoiceNumber').lean();
            if (dup) { res.status(409).json({ code: 'ALREADY_BILLED', invoiceId: dup._id, invoiceNumber: dup.invoiceNumber, message: `This visit is already billed (${dup.invoiceNumber}).` }); return; }
        }
        let replaces: any = null;
        if (b.replacesId) {
            replaces = isId(b.replacesId) && await Invoice.findOne({ hospitalId: ctx.hospitalId, _id: b.replacesId, patientId: patient._id }).select('status replacedById').lean();
            if (!replaces || replaces.status !== 'cancelled' || replaces.replacedById) { res.status(400).json({ message: 'Only a cancelled bill can be billed again, once.' }); return; }
        }

        const now = new Date();
        const fy = financialYear(now);
        const seq = await nextSeq(ctx.hospitalId, counterKeys.invoice(fy));
        const inv: any = (await Invoice.create({
            hospitalId: ctx.hospitalId, invoiceNumber: formatInvoiceNumber(settings.invoicePrefix || 'INV', fy, seq), fy, seq, invoiceDate: now,
            patientId: patient._id, visitId: visitId || undefined, appointmentId: appointmentId || undefined, doctorId: doctorId || undefined,
            billTo: { name: patient.name, code: patient.patientCode, mobile: patient.mobile || '' },
            lines, notes: String(b.notes || '').trim().slice(0, LIMITS.notes),
            gstEnabled, gstin: gstEnabled ? settings.gstin || '' : '',
            subtotalPaise: totals.subtotalPaise, discountPaise: totals.discountPaise, discountPercent: pd.data!.discountPercent ?? undefined,
            taxablePaise: totals.taxablePaise, taxPaise: totals.taxPaise, totalPaise: totals.totalPaise,
            paidPaise: 0, refundedPaise: 0, duePaise: totals.totalPaise, status: statusFor(totals.totalPaise, 0),
            replacesId: replaces?._id, createdBy: ctx.userId,
        })).toObject();
        if (replaces) await Invoice.updateOne({ hospitalId: ctx.hospitalId, _id: replaces._id, replacedById: null }, { $set: { replacedById: inv._id } });
        await audit(req, { action: 'create', entity: 'invoice', entityId: inv._id, patientId: patient._id });
        if (pay) await applyPayment(req, inv, pay);
        await syncAppointment(ctx.hospitalId, inv._id, ctx.userId);
        await respondFull(req, res, inv._id, 201);
    } catch (err) { fail(res, err, 'make the bill'); }
};

/** GET /invoices?from=&to=&status=&q=&patientId=&page=  (dates YYYY-MM-DD, India time) */
export const listInvoices = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const { from, to, status, q, patientId } = req.query as Record<string, string>;
    const page = Math.max(1, Math.min(200, Number(req.query.page) || 1));
    const PER = 50;
    try {
        const filter: any = { hospitalId: ctx.hospitalId };
        const day = /^\d{4}-\d{2}-\d{2}$/;
        if (from && day.test(from)) filter.invoiceDate = { ...(filter.invoiceDate || {}), $gte: new Date(`${from}T00:00:00+05:30`) };
        if (to && day.test(to)) filter.invoiceDate = { ...(filter.invoiceDate || {}), $lte: new Date(`${to}T23:59:59.999+05:30`) };
        if (status === 'due') filter.status = { $in: ['issued', 'partially_paid'] };
        else if (['issued', 'partially_paid', 'paid', 'cancelled'].includes(status)) filter.status = status;
        if (isId(patientId)) filter.patientId = patientId;
        const term = String(q || '').trim().slice(0, 40);
        if (term) {
            // Invoice number (or its last digits), or a patient ID like P-000012.
            const pat: any = /^p-?\d+$/i.test(term) ? await Patient.findOne({ hospitalId: ctx.hospitalId, patientCode: `P-${term.replace(/\D/g, '').padStart(6, '0')}` }).select('_id').lean() : null;
            filter.$or = [{ invoiceNumber: { $regex: `${escapeRegex(/^\d+$/.test(term) ? term.padStart(6, '0') : term)}$`, $options: 'i' } }];
            if (pat) filter.$or.push({ patientId: pat._id });
        }
        const rows: any[] = await Invoice.find(filter).sort({ invoiceDate: -1 }).skip((page - 1) * PER).limit(PER + 1).lean();
        const names = await doctorNames(ctx.hospitalId, rows.map((r) => r.doctorId));
        res.json({ items: rows.slice(0, PER).map((r) => summary(r, names)), more: rows.length > PER });
    } catch (err) { fail(res, err, 'load bills'); }
};

/** GET /patients/:id/invoices */
export const patientInvoices = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        if (!(await loadPatient(req, res, id))) return;
        const rows: any[] = await Invoice.find({ hospitalId: ctx.hospitalId, patientId: id }).sort({ invoiceDate: -1 }).limit(100).lean();
        const names = await doctorNames(ctx.hospitalId, rows.map((r) => r.doctorId));
        res.json({ items: rows.map((r) => summary(r, names)) });
    } catch (err) { fail(res, err, 'load bills'); }
};

/** GET /invoices/:id */
export const getInvoice = async (req: Request, res: Response) => {
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        await audit(req, { action: 'view', entity: 'invoice', entityId: inv._id, patientId: inv.patientId });
        await respondFull(req, res, inv._id);
    } catch (err) { fail(res, err, 'load the bill'); }
};

/** POST /invoices/:id/payments { mode, amountPaise, reference } */
export const addPayment = async (req: Request, res: Response) => {
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        if (inv.status === 'cancelled') { res.status(409).json({ code: 'CANCELLED', message: 'This bill is cancelled.' }); return; }
        if (inv.duePaise <= 0) { res.status(409).json({ code: 'PAID', message: 'Nothing is due on this bill.' }); return; }
        const pp = parsePayment(req.body, inv.duePaise, 'payment');
        if (pp.error) { res.status(400).json({ message: pp.error }); return; }
        if (!(await applyPayment(req, inv, pp.data!))) { res.status(409).json({ code: 'CHANGED', message: 'The amount due changed just now. Reload the bill.' }); return; }
        await syncAppointment(ctxOf(req).hospitalId, inv._id, ctxOf(req).userId);
        await respondFull(req, res, inv._id);
    } catch (err) { fail(res, err, 'record the payment'); }
};

const parseReason = (v: any) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.reason);

/** Money out: claim it against what was paid, then write the refund entry. */
const applyRefund = async (req: Request, inv: any, r: { mode: string; amountPaise: number; reference: string }, reason: string, extra: any = {}, filter: any = {}) => {
    const ctx = ctxOf(req);
    const net = { $subtract: ['$paidPaise', '$refundedPaise'] };
    const claimed: any = await Invoice.findOneAndUpdate(
        { hospitalId: ctx.hospitalId, _id: inv._id, $expr: { $gte: [net, r.amountPaise] }, ...filter },
        { $inc: extra.$set?.status === 'cancelled' ? { refundedPaise: r.amountPaise } : { refundedPaise: r.amountPaise, duePaise: r.amountPaise }, ...extra },
        { new: true, lean: true },
    );
    if (!claimed) return false;
    const now = new Date();
    try {
        await Payment.create({
            hospitalId: ctx.hospitalId, invoiceId: inv._id, patientId: inv.patientId, doctorId: inv.doctorId, kind: 'refund',
            mode: r.mode, amountPaise: r.amountPaise, reference: r.reference || undefined, reason, gateway: 'none',
            receivedAt: now, dateKey: istDateKey(now), receivedBy: ctx.userId,
        });
    } catch (e) {
        console.error(`[clinic] refund entry failed after the invoice was updated: ${(e as any)?.name || 'Error'}`);
        throw e;
    }
    return true;
};

/** POST /invoices/:id/refunds { mode, amountPaise, reference, reason }  (refunds permission) */
export const addRefund = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        if (inv.status === 'cancelled') { res.status(409).json({ code: 'CANCELLED', message: 'This bill is cancelled; its refund was recorded then.' }); return; }
        const reason = parseReason(req.body?.reason);
        if (reason.length < 3) { res.status(400).json({ message: 'Write the reason for the refund.' }); return; }
        const net = (inv.paidPaise || 0) - (inv.refundedPaise || 0);
        if (net <= 0) { res.status(409).json({ code: 'NOTHING_PAID', message: 'Nothing has been paid on this bill.' }); return; }
        const pp = parsePayment(req.body, net, 'refund');
        if (pp.error) { res.status(400).json({ message: pp.error }); return; }
        if (!(await applyRefund(req, inv, pp.data!, reason, {}, { status: { $ne: 'cancelled' } }))) { res.status(409).json({ code: 'CHANGED', message: 'The bill changed just now. Reload it.' }); return; }
        await refreshStatus(ctx.hospitalId, inv._id);
        await audit(req, { action: 'refund', entity: 'invoice', entityId: inv._id, patientId: inv.patientId, fieldsChanged: [pp.data!.mode] });
        await syncAppointment(ctx.hospitalId, inv._id, ctx.userId);
        await respondFull(req, res, inv._id);
    } catch (err) { fail(res, err, 'record the refund'); }
};

/**
 * POST /invoices/:id/cancel { reason, refundMode? }  (refunds permission)
 * The bill keeps its number. Money already taken must go back in the same step
 * (refundMode), so a cancelled bill never holds money.
 */
export const cancelInvoice = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        if (inv.status === 'cancelled') { res.status(409).json({ code: 'CANCELLED', message: 'This bill is already cancelled.' }); return; }
        const reason = parseReason(req.body?.reason);
        if (reason.length < 3) { res.status(400).json({ message: 'Write why the bill is cancelled.' }); return; }
        const net = (inv.paidPaise || 0) - (inv.refundedPaise || 0);
        const $set = { status: 'cancelled', duePaise: 0, cancelledAt: new Date(), cancelledBy: ctx.userId, cancelReason: reason };
        // Only if nothing moved since it was loaded.
        const same = { status: { $ne: 'cancelled' }, paidPaise: inv.paidPaise || 0, refundedPaise: inv.refundedPaise || 0 };
        if (net > 0) {
            const mode = String(req.body?.refundMode || '');
            if (!mode) { res.status(409).json({ code: 'NEEDS_REFUND', netPaise: net, message: `${rupees(net)} was paid on this bill. Choose how it is returned.` }); return; }
            const pp = parsePayment({ mode, amountPaise: net, reference: req.body?.refundReference }, net, 'refund');
            if (pp.error) { res.status(400).json({ message: pp.error }); return; }
            if (!(await applyRefund(req, inv, pp.data!, `Bill cancelled: ${reason}`, { $set }, same))) {
                res.status(409).json({ code: 'CHANGED', message: 'The bill changed just now. Reload it.' }); return;
            }
        } else {
            const done = await Invoice.findOneAndUpdate({ hospitalId: ctx.hospitalId, _id: inv._id, ...same }, { $set }, { new: true, lean: true });
            if (!done) { res.status(409).json({ code: 'CHANGED', message: 'The bill changed just now. Reload it.' }); return; }
        }
        await audit(req, { action: 'cancel', entity: 'invoice', entityId: inv._id, patientId: inv.patientId, fieldsChanged: net > 0 ? ['refund'] : [] });
        await syncAppointment(ctx.hospitalId, inv._id, ctx.userId);
        await respondFull(req, res, inv._id);
    } catch (err) { fail(res, err, 'cancel the bill'); }
};

/** GET /invoices/:id/pdf */
export const invoicePdf = async (req: Request, res: Response) => {
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        const pdf = await invoicePdfFor(inv);
        await audit(req, { action: 'print', entity: 'invoice', entityId: inv._id, patientId: inv.patientId });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${invoiceFileName(inv)}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(pdf);
    } catch (err) { fail(res, err, 'make the PDF'); }
};

/** GET /invoices/:id/pay  UPI link + QR for the amount due (desk screen or patient's phone). */
export const payLink = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        if (inv.status === 'cancelled' || inv.duePaise <= 0) { res.status(409).json({ code: 'NOTHING_DUE', message: 'Nothing is due on this bill.' }); return; }
        const settings: any = await ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).lean();
        const gw = gatewayFor(settings);
        if (!gw) { res.status(409).json({ code: 'NO_UPI', message: 'Add the clinic\'s UPI ID in Clinic setup to show a QR code.' }); return; }
        const c = await loadInvoiceContext(inv);
        const link = await gw.createLink(settings, { invoiceNumber: inv.invoiceNumber, amountPaise: inv.duePaise, clinicName: c.clinic.name });
        res.json({ ...link, amountPaise: inv.duePaise, payee: settings.upiPayeeName || c.clinic.name, vpa: settings.upiVpa, qr: await QRCode.toDataURL(link.qrPayload, { margin: 1, width: 320 }) });
    } catch (err) { fail(res, err, 'make the payment QR'); }
};

const isDryRun = () => String(process.env.WHATSAPP_DRY_RUN || '').toLowerCase() === 'true' || process.env.NODE_ENV === 'test';

/** POST /invoices/:id/send { via: 'link' | 'whatsapp' | 'sms' } (same rules as prescriptions) */
export const sendInvoice = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const via = String(req.body?.via || 'link');
    if (!['link', 'whatsapp', 'sms'].includes(via)) { res.status(400).json({ message: 'Choose how to send it.' }); return; }
    try {
        const inv = await loadInvoice(req, res); if (!inv) return;
        if (inv.status === 'cancelled') { res.status(409).json({ code: 'CANCELLED', message: 'This bill is cancelled.' }); return; }
        const patient: any = await Patient.findOne({ hospitalId: ctx.hospitalId, _id: inv.patientId }).lean();
        const settings: any = (await ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).lean()) || {};
        if (via !== 'link') {
            if (!patient?.mobile) { res.status(400).json({ code: 'NO_MOBILE', message: 'This patient has no mobile number on file.' }); return; }
            const consented = await Consent.exists({ hospitalId: ctx.hospitalId, patientId: inv.patientId, purpose: 'messages', withdrawnAt: null });
            if (!consented) { res.status(409).json({ code: 'NO_CONSENT', message: 'The patient has not agreed to messages. Print it, or share the link by hand.' }); return; }
            if (via === 'whatsapp' && !process.env.WA_TEMPLATE_INVOICE_LINK && !isDryRun()) {
                res.status(409).json({ code: 'NOT_SET_UP', message: 'Sending from Pillora\'s WhatsApp number needs an approved template. Use "Open WhatsApp" for now.' }); return;
            }
            if (via === 'sms' && !settings.smsFallback) { res.status(409).json({ code: 'SMS_OFF', message: 'SMS is switched off in Clinic setup.' }); return; }
        }
        const c = await loadInvoiceContext(inv);
        const { token, tokenHash } = newLinkToken();
        const expiresAt = new Date(Date.now() + (Number(settings.linkExpiryDays) || 30) * 864e5);
        await ShareLink.create({ hospitalId: ctx.hospitalId, kind: 'invoice', docId: inv._id, patientId: inv.patientId, tokenHash, expiresAt, createdBy: ctx.userId });
        const url = `${panelUrl()}/inv/${token}`;
        const text = `${c.clinic.name}: your bill ${inv.invoiceNumber} for ${rupees(inv.totalPaise)}.${inv.duePaise > 0 ? ` Due: ${rupees(inv.duePaise)}.` : ' Paid, thank you.'} View${inv.duePaise > 0 && c.upi ? ' or pay' : ''}: ${url}`;
        let sent = false;
        if (via === 'whatsapp') {
            sent = isDryRun() ? true : !!(await sendWhatsAppTemplate(`91${patient.mobile}`, String(process.env.WA_TEMPLATE_INVOICE_LINK), process.env.WA_TEMPLATE_LANG || 'en', [
                { type: 'body', parameters: [{ type: 'text', text: c.clinic.name.slice(0, 60) }, { type: 'text', text: rupees(inv.duePaise > 0 ? inv.duePaise : inv.totalPaise) }, { type: 'text', text: url }] },
            ]) as any)?.success;
        } else if (via === 'sms') {
            sent = isDryRun() ? true : !!(await sendSms(patient.mobile, text) as any)?.success;
        }
        if (via !== 'link' && !sent) { res.status(502).json({ code: 'SEND_FAILED', message: 'The message could not be sent. Try "Open WhatsApp" or print it.', url }); return; }
        await Invoice.updateOne({ hospitalId: ctx.hospitalId, _id: inv._id }, { $set: { lastSentAt: new Date() }, $inc: { sendCount: 1 } });
        await audit(req, { action: 'send', entity: 'invoice', entityId: inv._id, patientId: inv.patientId, fieldsChanged: [via] });
        const mobile = patient?.mobile || null;
        res.json({ via, sent, url, expiresAt, text, whatsappUrl: mobile ? `https://wa.me/91${mobile}?text=${encodeURIComponent(text)}` : null });
    } catch (err) { fail(res, err, 'send the bill'); }
};

/** POST /invoices/:id/payment-link  reserved: a gateway's hosted payment page (Razorpay etc.). */
export const gatewayPaymentLink = (_req: Request, res: Response) => {
    res.status(501).json({ code: 'NOT_AVAILABLE', message: 'Online payment links are not set up yet. Use the UPI QR code.' });
};
