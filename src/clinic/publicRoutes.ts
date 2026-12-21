import { sendBookingConfirmation } from './reminders';
import crypto from 'crypto';
import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { Types } from 'mongoose';
import Hospital from '../models/Hospital';
import Doctor from '../models/Doctor';
import Slot from '../models/Slot';
import Appointment from '../models/Appointment';
import ClinicSettings from './models/ClinicSettings';
import BookingOtp from './models/BookingOtp';
import Patient, { nameKeyOf } from './models/Patient';
import Consent from './models/Consent';
import { getJwtSecret, applyCorsHeaders } from '../config/security';
import { sendWhatsAppTemplate } from '../services/whatsappService';
import { sendSms } from '../services/sms.service';
import { claimSeat, liveSlotView } from '../utils/slotBooking';
import { effectiveCapacityForDoctor } from '../utils/slotCapacity';
import { clinicCryptoReady, hashLinkToken } from './fieldCrypto';
import { auditPublic } from './audit';
import { nextSeq, counterKeys, formatPatientCode, istDateKey } from './counters';
import { dayRange, isDayKey, addDays } from './scheduleRules';
import { parsePatientInput } from './patientRules';
import { normalizeMobile } from './staffOtp';
import { patientUserFor, istStrings } from './appointmentLink';
import { CONSENT_TEXT_VERSION } from './controllers/patientController';
import { safeErrorLabel } from './redact';
import Prescription from './models/Prescription';
import ShareLink from './models/ShareLink';
import { loadRxContext, rxPdfFor, rxFileName } from './rxDocs';
import { TIMING_LABEL, frequencyWords } from './rxRules';
import QRCode from 'qrcode';
import Invoice from './models/Invoice';
import { loadInvoiceContext, invoicePdfFor, invoiceFileName, taxSummaryOf } from './invoiceDocs';

/**
 * /api/clinic-public: no login.
 *   GET  /book/:slug                       clinic name + doctors (only when the owner switched online booking on)
 *   GET  /book/:slug/slots?doctorId&date   free times
 *   POST /book/:slug/otp     { mobile }    6-digit code on WhatsApp (SMS if WhatsApp fails)
 *   POST /book/:slug         { mobile, code, slotId, name, ageYears, sex, consent }
 *   GET  /queue/:token                     waiting-room TV (tokens + first name and initial only)
 */
const router = express.Router();

const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_SENDS = 3;
const SEND_WINDOW_MS = 15 * 60 * 1000;
const MAX_OPEN_BOOKINGS = 2;
const BOOK_DAYS_AHEAD = 30;

const limiter = (max: number) => rateLimit({
    windowMs: 15 * 60 * 1000, max, standardHeaders: true, legacyHeaders: false,
    handler: (req: Request, res: Response) => {
        applyCorsHeaders(req.headers.origin, res);
        res.status(429).json({ message: 'Too many tries. Please wait a few minutes.' });
    },
});

const fail = (res: Response, err: any, what: string) => {
    console.error(`[clinic-public] ${what} failed: ${safeErrorLabel(err)}`);
    res.status(500).json({ message: `Could not ${what}. Please try again.` });
};

const hashCode = (hospitalId: string, mobile: string, code: string) =>
    crypto.createHmac('sha256', getJwtSecret()).update(`booking-otp:${hospitalId}:${mobile}:${code}`).digest('hex');
const sameHash = (a: string, b: string) => {
    const x = Buffer.from(a || '', 'hex'); const y = Buffer.from(b, 'hex');
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const isDryRun = () => String(process.env.WHATSAPP_DRY_RUN || '').toLowerCase() === 'true' || process.env.NODE_ENV === 'test';
let lastDryRun: { mobile: string; code: string } | null = null;
/** Test hook: last code "sent" in dry-run mode. Never available in production. */
export const _lastBookingCode = () => (process.env.NODE_ENV === 'production' ? null : lastDryRun);

/** The clinic behind a booking link, or a 404 answer. Only clinics that switched online booking on. */
const clinicBySlug = async (req: Request, res: Response): Promise<any | null> => {
    const slug = String(req.params.slug || '').slice(0, 120);
    if (!clinicCryptoReady()) { res.status(503).json({ message: 'Online booking is not available right now.' }); return null; }
    const h: any = await Hospital.findOne({ slug, isTest: { $ne: true } }).select('name slug city address').lean();
    const s: any = h ? await ClinicSettings.findOne({ hospitalId: h._id }).select('publicBookingEnabled letterhead').lean() : null;
    if (!h || !s?.publicBookingEnabled) { res.status(404).json({ message: 'This booking page is not available.' }); return null; }
    return { ...h, settings: s };
};

const bookableDoctor = async (hospitalId: any, id: unknown) => {
    if (!Types.ObjectId.isValid(String(id || ''))) return null;
    return Doctor.findOne({ _id: id, hospital: hospitalId, is_active: { $ne: false } }).select('name specialty fee maxAppointmentsPerSlot').lean();
};

router.get('/book/:slug', limiter(120), async (req, res) => {
    try {
        const h = await clinicBySlug(req, res); if (!h) return;
        const doctors: any[] = await Doctor.find({ hospital: h._id, is_active: { $ne: false } }).select('name specialty fee').sort({ name: 1 }).lean();
        // Only doctors who have a free future slot in the booking window.
        const now = new Date();
        const withSlots = await Slot.distinct('doctor', {
            hospital: h._id, doctor: { $in: doctors.map((d) => d._id) }, status: { $in: ['available', 'locked'] },
            endTime: { $gt: now }, startTime: { $lt: dayRange(addDays(istDateKey(now), BOOK_DAYS_AHEAD)).end }, source: { $ne: 'walk_in' },
        });
        const open = new Set(withSlots.map(String));
        res.json({
            clinic: { name: h.settings?.letterhead?.clinicName || h.name, city: h.city || '', address: h.settings?.letterhead?.address || h.address || '' },
            doctors: doctors.filter((d) => open.has(String(d._id))).map((d) => ({ id: d._id, name: d.name, specialty: d.specialty, fee: d.fee || 0 })),
            today: istDateKey(now), daysAhead: BOOK_DAYS_AHEAD,
        });
    } catch (err) { fail(res, err, 'load the clinic'); }
});

router.get('/book/:slug/slots', limiter(300), async (req, res) => {
    try {
        const h = await clinicBySlug(req, res); if (!h) return;
        const doctor: any = await bookableDoctor(h._id, req.query.doctorId);
        if (!doctor) { res.status(404).json({ message: 'Doctor not found' }); return; }
        const now = new Date();
        const today = istDateKey(now);
        const day = isDayKey(req.query.date) ? String(req.query.date) : today;
        if (day < today || day > addDays(today, BOOK_DAYS_AHEAD)) { res.json({ date: day, items: [] }); return; }
        const { start, end } = dayRange(day);
        const rows: any[] = await Slot.find({
            hospital: h._id, doctor: doctor._id, status: { $in: ['available', 'locked'] },
            startTime: { $gte: start, $lt: end, $gt: now }, source: { $ne: 'walk_in' },
        }).sort({ startTime: 1 }).limit(200).lean();
        const items = rows.map((s) => {
            const v: any = liveSlotView(s, now);
            return { id: s._id, start: s.startTime, free: v.status === 'available' };
        }).filter((x) => x.free).map(({ id, start: st }) => ({ id, start: st }));
        res.json({ date: day, items });
    } catch (err) { fail(res, err, 'load times'); }
});

router.post('/book/:slug/otp', limiter(10), async (req, res) => {
    try {
        const h = await clinicBySlug(req, res); if (!h) return;
        const mobile = normalizeMobile(req.body?.mobile);
        if (!mobile) { res.status(400).json({ message: 'Enter a valid 10-digit mobile number.' }); return; }
        const now = Date.now();
        const existing: any = await BookingOtp.findOne({ hospitalId: h._id, mobile }).lean();
        const recent = (existing?.sentAt || []).filter((d: Date) => now - new Date(d).getTime() < SEND_WINDOW_MS);
        if (recent.length >= MAX_SENDS) { res.status(429).json({ message: 'Too many codes for this number. Please wait 15 minutes.' }); return; }
        const code = crypto.randomInt(100000, 1000000).toString();
        await BookingOtp.findOneAndUpdate(
            { hospitalId: h._id, mobile },
            { $set: { codeHash: hashCode(String(h._id), mobile, code), expiresAt: new Date(now + CODE_TTL_MS), attempts: 0, sentAt: [...recent, new Date(now)] } },
            { upsert: true },
        );
        let delivered = false;
        if (isDryRun()) {
            lastDryRun = { mobile, code }; delivered = true;
            if (process.env.NODE_ENV === 'development') console.log(`[booking-otp] DRY RUN code for ******${mobile.slice(-4)}: ${code}`);
        } else {
            const wa: any = await sendWhatsAppTemplate(`91${mobile}`, 'login_otp', 'en', [
                { type: 'body', parameters: [{ type: 'text', text: code }] },
                { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
            ]);
            delivered = !!wa?.success || !!(await sendSms(mobile, `${code} is your code to book at ${String(h.name).slice(0, 40)}. Valid for 5 minutes. Do not share it.`))?.success;
        }
        if (!delivered) { res.status(502).json({ message: 'We could not send the code right now. Please try again.' }); return; }
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'send the code'); }
});

router.post('/book/:slug', limiter(20), async (req, res) => {
    try {
        const h = await clinicBySlug(req, res); if (!h) return;
        const b = req.body || {};
        const mobile = normalizeMobile(b.mobile);
        const code = String(b.code || '').replace(/\D/g, '');
        if (!mobile || code.length !== 6) { res.status(400).json({ message: 'Enter the 6-digit code sent to your mobile.' }); return; }
        if (b.consent?.treatment !== true) { res.status(400).json({ code: 'CONSENT_REQUIRED', message: 'Please agree to the clinic keeping your health records.' }); return; }
        const parsed = parsePatientInput({ name: b.name, sex: b.sex, ageYears: b.ageYears, mobile }, false);
        if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }

        // Check the code (each try counted atomically first).
        const rec: any = await BookingOtp.findOneAndUpdate(
            { hospitalId: h._id, mobile, attempts: { $lt: MAX_ATTEMPTS }, expiresAt: { $gt: new Date() } },
            { $inc: { attempts: 1 } }, { new: true },
        ).lean();
        if (!rec || !sameHash(rec.codeHash, hashCode(String(h._id), mobile, code))) {
            res.status(400).json({ code: 'BAD_CODE', message: 'That code is not right or has expired. Please request a new one.' });
            return;
        }

        const doctor: any = await bookableDoctor(h._id, b.doctorId);
        if (!doctor || !Types.ObjectId.isValid(String(b.slotId || ''))) { res.status(400).json({ message: 'Choose a doctor and a time.' }); return; }
        const slotRow: any = await Slot.findOne({ _id: b.slotId, hospital: h._id, doctor: doctor._id, startTime: { $gt: new Date() }, source: { $ne: 'walk_in' } }).select('_id').lean();
        if (!slotRow) { res.status(404).json({ code: 'SLOT_GONE', message: 'That time is no longer available. Please choose another.' }); return; }

        // Find this person's record (same mobile and name) or register them.
        const data = parsed.data!;
        const sameNumber: any[] = await Patient.find({ hospitalId: h._id, mobile, deletedAt: null }).select('name nameKey patientCode').lean();
        let patient: any = sameNumber.find((p) => p.nameKey === nameKeyOf(data.name!));

        const open = patient ? await Appointment.countDocuments({
            hospital: h._id, patientRecordId: patient._id, status: { $in: ['confirmed', 'checked-in'] }, slotTime: { $gt: new Date() },
        }) : 0;
        if (open >= MAX_OPEN_BOOKINGS) {
            res.status(409).json({ code: 'TOO_MANY', message: 'You already have upcoming appointments here. Please call the clinic to book more.' });
            return;
        }

        const seat = await claimSeat(slotRow._id, { fallbackCap: await effectiveCapacityForDoctor(doctor) });
        if (!seat) { res.status(409).json({ code: 'SLOT_FULL', message: 'Sorry, that time was just taken. Please choose another.' }); return; }

        try {
            const now = new Date();
            if (!patient) {
                const seq = await nextSeq(h._id, counterKeys.patient());
                patient = (await Patient.create({
                    ...data, hospitalId: h._id, patientCode: formatPatientCode(seq), nameKey: nameKeyOf(data.name!),
                })).toObject();
                await auditPublic(req, h._id, { action: 'create', entity: 'patient', entityId: patient._id, patientId: patient._id, fieldsChanged: ['booking_page'] });
            }
            const activeQ = { hospitalId: h._id, patientId: patient._id, withdrawnAt: null };
            if (!(await Consent.exists({ ...activeQ, purpose: 'treatment' }))) {
                await Consent.create({ hospitalId: h._id, patientId: patient._id, purpose: 'treatment', textVersion: CONSENT_TEXT_VERSION, channel: 'booking_page', givenAt: now });
            }
            if (b.consent?.messages === true && !(await Consent.exists({ ...activeQ, purpose: 'messages' }))) {
                await Consent.create({ hospitalId: h._id, patientId: patient._id, purpose: 'messages', textVersion: CONSENT_TEXT_VERSION, channel: 'booking_page', givenAt: now });
            }
            const user = await patientUserFor({ _id: patient._id, name: patient.name, mobile });
            const fee = Number(doctor.fee) || 0;
            const s: any = seat;
            const appt: any = await Appointment.create({
                patient: user._id, doctor: doctor._id, hospital: h._id, slot: s._id, slotTime: s.startTime,
                status: 'confirmed', paymentStatus: 'unpaid', paymentSource: 'manual', bookingSource: 'online',
                consultationFee: fee, balanceDue: fee, patientName: patient.name, patientPhone: `+91${mobile}`,
                doctorName: `Dr. ${doctor.name}`, hospitalName: h.name, slotSeatHeld: true, patientRecordId: patient._id,
                ...istStrings(new Date(s.startTime)),
            });
            await Slot.updateOne({ _id: s._id, hospital: h._id }, { $set: { appointment: appt._id } });
            // Spend the code but keep the send history, so the 3-per-15-minutes limit still holds.
            await BookingOtp.updateOne({ hospitalId: h._id, mobile }, { $set: { codeHash: '', expiresAt: new Date(0) } });
            await auditPublic(req, h._id, { action: 'create', entity: 'appointment', entityId: appt._id, patientId: patient._id, fieldsChanged: ['booking_page'] });
            await sendBookingConfirmation(h._id, appt._id);   // never throws
            res.status(201).json({ ok: true, clinic: h.name, doctor: `Dr. ${doctor.name}`, slotTime: s.startTime, patientCode: patient.patientCode });
        } catch (err) {
            await Slot.updateOne({ _id: slotRow._id, hospital: h._id, booked_count: { $gt: 0 } },
                [{ $set: { booked_count: { $subtract: ['$booked_count', 1] }, status: { $cond: [{ $in: ['$status', ['cancelled', 'blocked']] }, '$status', 'available'] } } }],
                { updatePipeline: true } as any);
            throw err;
        }
    } catch (err) { fail(res, err, 'book the appointment'); }
});

/** "Ramesh Patel" -> "Ramesh P." (never the full name on a public screen) */
export const screenName = (name: string) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '';
    return parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
};

router.get('/queue/:token', limiter(400), async (req, res) => {
    try {
        const token = String(req.params.token || '');
        if (token.length < 20 || !clinicCryptoReady()) { res.status(404).json({ message: 'Not found' }); return; }
        const s: any = await ClinicSettings.findOne({ queueScreenToken: hashLinkToken(token) }).setOptions({ crossTenant: true }).select('hospitalId letterhead').lean();
        if (!s) { res.status(404).json({ message: 'This screen link is no longer valid.' }); return; }
        const h: any = await Hospital.findById(s.hospitalId).select('name').lean();
        const { start, end } = dayRange(istDateKey());
        const rows: any[] = await Appointment.find({
            hospital: s.hospitalId, slotTime: { $gte: start, $lt: end }, status: { $in: ['checked-in', 'in-consultation'] },
        }).select('doctor status clinicToken patientName checkedInAt').populate('doctor', 'name').sort({ clinicToken: 1 }).limit(300).lean();
        const byDoctor = new Map<string, { doctor: string; now: any[]; next: any[] }>();
        for (const r of rows) {
            const key = String(r.doctor?._id || r.doctor);
            if (!byDoctor.has(key)) byDoctor.set(key, { doctor: r.doctor?.name ? `Dr. ${r.doctor.name}` : 'Doctor', now: [], next: [] });
            const entry = { token: r.clinicToken || null, name: screenName(r.patientName) };
            byDoctor.get(key)![r.status === 'in-consultation' ? 'now' : 'next'].push(entry);
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            clinic: s.letterhead?.clinicName || h?.name || 'Clinic',
            doctors: [...byDoctor.values()].map((d) => ({ ...d, next: d.next.slice(0, 6) })),
            at: new Date(),
        });
    } catch (err) { fail(res, err, 'load the queue'); }
});

// ─── Prescription links (patients) and verification (anyone with the QR) ────

/** The prescription behind a patient link, or an answer saying why not. */
const rxFromLink = async (req: Request, res: Response): Promise<{ link: any; rx: any } | null> => {
    const token = String(req.params.token || '');
    if (token.length < 20 || !clinicCryptoReady()) { res.status(404).json({ message: 'This link is not valid.' }); return null; }
    const link: any = await ShareLink.findOne({ tokenHash: hashLinkToken(token), kind: 'rx' }).setOptions({ crossTenant: true }).lean();
    if (!link) { res.status(404).json({ message: 'This link is not valid.' }); return null; }
    if (link.revokedAt || link.expiresAt < new Date()) { res.status(410).json({ code: 'EXPIRED', message: 'This link has expired. Please ask the clinic to send it again.' }); return null; }
    const rx: any = await Prescription.findOne({ hospitalId: link.hospitalId, _id: link.docId, status: { $in: ['final', 'superseded'] } }).lean();
    if (!rx) { res.status(404).json({ message: 'This link is not valid.' }); return null; }
    return { link, rx };
};

const countView = async (req: Request, link: any, rx: any, what: string) => {
    await ShareLink.updateOne({ hospitalId: link.hospitalId, _id: link._id }, { $inc: { views: 1 }, $set: { lastViewedAt: new Date() } });
    await auditPublic(req, link.hospitalId, { action: what === 'pdf' ? 'print' : 'view', entity: 'prescription', entityId: rx._id, patientId: rx.patientId, fieldsChanged: ['patient_link'] });
};

router.get('/rx/:token', limiter(120), async (req, res) => {
    try {
        const found = await rxFromLink(req, res); if (!found) return;
        const { link, rx } = found;
        const c = await loadRxContext(rx);
        await countView(req, link, rx, 'view');
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            clinic: c.clinic, doctor: c.doctorView, patient: c.patientView,
            rxNumber: rx.rxNumber, version: rx.version, status: rx.status, date: rx.finalizedAt,
            diagnosis: c.diagnosis, followUpDate: c.visit?.followUpDate || null,
            items: (rx.items || []).map((i: any) => ({ ...i, timingLabel: TIMING_LABEL[i.timing as keyof typeof TIMING_LABEL] || '', frequencyWords: frequencyWords(i.frequency) })),
            investigations: rx.investigations || [], notes: rx.notes || '', expiresAt: link.expiresAt,
        });
    } catch (err) { fail(res, err, 'load the prescription'); }
});

router.get('/rx/:token/pdf', limiter(60), async (req, res) => {
    try {
        const found = await rxFromLink(req, res); if (!found) return;
        const pdf = await rxPdfFor(found.rx);
        await countView(req, found.link, found.rx, 'pdf');
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${rxFileName(found.rx)}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(pdf);
    } catch (err) { fail(res, err, 'make the PDF'); }
});

/* ── Patient invoice link (/inv/<token>): view, pay by UPI, download ── */
const invoiceFromLink = async (req: Request, res: Response): Promise<{ link: any; inv: any } | null> => {
    const token = String(req.params.token || '');
    if (token.length < 20 || !clinicCryptoReady()) { res.status(404).json({ message: 'This link is not valid.' }); return null; }
    const link: any = await ShareLink.findOne({ tokenHash: hashLinkToken(token), kind: 'invoice' }).setOptions({ crossTenant: true }).lean();
    if (!link) { res.status(404).json({ message: 'This link is not valid.' }); return null; }
    if (link.revokedAt || link.expiresAt < new Date()) { res.status(410).json({ code: 'EXPIRED', message: 'This link has expired. Please ask the clinic to send it again.' }); return null; }
    const inv: any = await Invoice.findOne({ hospitalId: link.hospitalId, _id: link.docId }).lean();
    if (!inv) { res.status(404).json({ message: 'This link is not valid.' }); return null; }
    return { link, inv };
};

router.get('/inv/:token', limiter(120), async (req, res) => {
    try {
        const found = await invoiceFromLink(req, res); if (!found) return;
        const { link, inv } = found;
        const c = await loadInvoiceContext(inv);
        await ShareLink.updateOne({ hospitalId: link.hospitalId, _id: link._id }, { $inc: { views: 1 }, $set: { lastViewedAt: new Date() } });
        await auditPublic(req, link.hospitalId, { action: 'view', entity: 'invoice', entityId: inv._id, patientId: inv.patientId, fieldsChanged: ['patient_link'] });
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            clinic: { ...c.clinic, gstin: inv.gstEnabled ? inv.gstin || '' : '' }, doctor: c.doctorName,
            billTo: { name: inv.billTo?.name || '', code: inv.billTo?.code || '' },
            invoiceNumber: inv.invoiceNumber, date: inv.invoiceDate, status: inv.status, gstEnabled: !!inv.gstEnabled,
            lines: (inv.lines || []).map((l: any) => ({ description: l.description, qty: l.qty, unitPaise: l.unitPaise, discountPaise: l.discountPaise, gstRate: l.gstRate, taxPaise: l.taxPaise, amountPaise: l.amountPaise })),
            subtotalPaise: inv.subtotalPaise, discountPaise: inv.discountPaise || 0, taxPaise: inv.taxPaise || 0, taxSummary: taxSummaryOf(inv.lines || []),
            totalPaise: inv.totalPaise, paidPaise: inv.paidPaise || 0, refundedPaise: inv.refundedPaise || 0, duePaise: inv.duePaise,
            upi: c.upi ? { uri: c.upi.uri, vpa: c.upi.vpa, qr: await QRCode.toDataURL(c.upi.uri, { margin: 1, width: 320 }) } : null, expiresAt: link.expiresAt,
        });
    } catch (err) { fail(res, err, 'load the bill'); }
});

router.get('/inv/:token/pdf', limiter(60), async (req, res) => {
    try {
        const found = await invoiceFromLink(req, res); if (!found) return;
        const pdf = await invoicePdfFor(found.inv);
        await auditPublic(req, found.link.hospitalId, { action: 'print', entity: 'invoice', entityId: found.inv._id, patientId: found.inv.patientId, fieldsChanged: ['patient_link'] });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${invoiceFileName(found.inv)}"`);
        res.setHeader('Cache-Control', 'private, no-store');
        res.send(pdf);
    } catch (err) { fail(res, err, 'make the PDF'); }
});

/** GET /verify/:code  "is this printed prescription genuine?" No medicines or patient details. */
router.get('/verify/:code', limiter(120), async (req, res) => {
    try {
        const code = String(req.params.code || '');
        if (!/^[A-Za-z0-9_-]{10,20}$/.test(code)) { res.status(404).json({ message: 'No prescription has this code.' }); return; }
        const rx: any = await Prescription.findOne({ verifyCode: code, status: { $in: ['final', 'superseded'] } })
            .setOptions({ crossTenant: true }).select('hospitalId doctorId patientId visitId rxNumber version status finalizedAt').lean();
        if (!rx) { res.status(404).json({ message: 'No prescription has this code.' }); return; }
        const c = await loadRxContext(rx);
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            valid: rx.status === 'final', status: rx.status, rxNumber: rx.rxNumber, version: rx.version, date: rx.finalizedAt,
            clinic: { name: c.clinic.name, address: c.clinic.address, phone: c.clinic.phone },
            doctor: { name: c.doctorView.name, qualification: c.doctorView.qualification, registrationNumber: c.doctorView.registrationNumber },
        });
    } catch (err) { fail(res, err, 'check the prescription'); }
});

export default router;
