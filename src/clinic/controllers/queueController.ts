import { sendBookingConfirmation } from '../reminders';
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import Appointment from '../../models/Appointment';
import Slot from '../../models/Slot';
import Doctor from '../../models/Doctor';
import Patient from '../models/Patient';
import Visit from '../models/Visit';
import DoctorSchedule from '../models/DoctorSchedule';
import { audit } from '../audit';
import { istDateKey } from '../counters';
import { dayRange, isDayKey } from '../scheduleRules';
import { claimSeat, liveSlotView } from '../../utils/slotBooking';
import { effectiveCapacityForDoctor } from '../../utils/slotCapacity';
import { cancelAppointmentWithPolicy } from '../../utils/bookingCancellation';
import { patientUserFor, istStrings, takeToken, guessPatientRecord } from '../appointmentLink';
import { ctxOf, idParam, fail } from './patientController';

/**
 * Front desk: the day's list, arrivals, walk-ins, desk bookings.
 *
 * Statuses on screen ↔ stored Appointment.status (unchanged for the rest of the app):
 *   booked = confirmed · arrived = checked-in · consulting = in-consultation
 *   done = completed · no_show = no-show · cancelled = cancelled
 * Unpaid online checkouts ('pending') are not on the list: they hold no seat yet.
 */
export const SCREEN_STATUS: Record<string, string> = {
    confirmed: 'booked', 'checked-in': 'arrived', 'in-consultation': 'consulting',
    completed: 'done', 'no-show': 'no_show', cancelled: 'cancelled',
};
const STORED: Record<string, string> = Object.fromEntries(Object.entries(SCREEN_STATUS).map(([k, v]) => [v, k]));

/** Allowed moves on the queue screen (stored statuses). */
const MOVES: Record<string, string[]> = {
    confirmed: ['checked-in', 'no-show', 'cancelled', 'completed'],
    'checked-in': ['in-consultation', 'completed', 'confirmed', 'cancelled'],
    'in-consultation': ['completed', 'checked-in'],
    'no-show': ['confirmed', 'checked-in'],
    completed: ['in-consultation'],
};

export const canMove = (from: string, to: string) => (MOVES[from] || []).includes(to);

const serialize = (a: any, patientCodes: Map<string, string>) => ({
    id: a._id,
    status: SCREEN_STATUS[a.status] || a.status,
    slotTime: a.slotTime,
    token: a.clinicToken || null,
    doctorId: a.doctor?._id || a.doctor,
    doctorName: a.doctor?.name || a.doctorName || '',
    patientName: a.patientName || a.patient?.name || 'Patient',
    patientPhone: a.patientPhone || a.patient?.phone || a.patient?.phoneNumber || '',
    patientRecordId: a.patientRecordId || null,
    patientCode: a.patientRecordId ? patientCodes.get(String(a.patientRecordId)) || null : null,
    visitId: a.visitId || null,
    source: a.bookingSource || 'online',
    paymentStatus: a.paymentStatus,
    balanceDue: a.balanceDue || 0,
    checkedInAt: a.checkedInAt || null,
    consultStartedAt: a.consultStartedAt || null,
    completedAt: a.completedAt || null,
});

/** Doctor-role staff see only their own list unless they ask for all. */
const doctorFilter = (req: Request): Types.ObjectId | null => {
    const q = String(req.query.doctorId || '');
    if (q && Types.ObjectId.isValid(q)) return new Types.ObjectId(q);
    return null;
};

/** GET /queue?date=YYYY-MM-DD&doctorId= */
export const getQueue = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const day = isDayKey(req.query.date) ? String(req.query.date) : istDateKey();
    const { start, end } = dayRange(day);
    const filter: any = { hospital: ctx.hospitalId, slotTime: { $gte: start, $lt: end }, status: { $ne: 'pending' } };
    const doc = doctorFilter(req);
    if (doc) filter.doctor = doc;
    try {
        const rows: any[] = await Appointment.find(filter)
            .populate('doctor', 'name').populate('patient', 'name phone phoneNumber')
            .sort({ slotTime: 1, clinicToken: 1, createdAt: 1 }).limit(500).lean();
        const ids = rows.map((r) => r.patientRecordId).filter(Boolean);
        const pats: any[] = ids.length ? await Patient.find({ hospitalId: ctx.hospitalId, _id: { $in: ids } }).select('patientCode').lean() : [];
        const codes = new Map(pats.map((p) => [String(p._id), p.patientCode]));
        const items = rows.map((r) => serialize(r, codes));
        const counts: Record<string, number> = {};
        for (const i of items) counts[i.status] = (counts[i.status] || 0) + 1;
        await audit(req, { action: 'view', entity: 'queue' });
        res.json({ date: day, today: istDateKey(), items, counts });
    } catch (err) { fail(res, err, 'load the queue'); }
};

const loadAppt = async (req: Request, res: Response): Promise<any | null> => {
    const id = idParam(req, res); if (!id) return null;
    const a: any = await Appointment.findOne({ _id: id, hospital: ctxOf(req).hospitalId });
    if (!a) { res.status(404).json({ message: 'Appointment not found' }); return null; }
    return a;
};

const respondOne = async (req: Request, res: Response, a: any) => {
    const fresh: any = await Appointment.findOne({ _id: a._id, hospital: ctxOf(req).hospitalId })
        .populate('doctor', 'name').populate('patient', 'name phone phoneNumber').lean();
    const code = fresh?.patientRecordId
        ? ((await Patient.findOne({ hospitalId: ctxOf(req).hospitalId, _id: fresh.patientRecordId }).select('patientCode').lean()) as any)?.patientCode
        : null;
    res.json(serialize(fresh, new Map(code ? [[String(fresh.patientRecordId), code]] : [])));
};

/**
 * POST /appointments/:id/status { status: arrived|consulting|done|no_show|booked|cancelled, reason? }
 * - arrived: gives the day's token; links the patient record when it is an exact match.
 * - consulting: needs a linked patient record; opens (or reuses) the visit.
 * - cancelled: same rules as the dashboard (frees the seat, refunds a paid online advance).
 */
export const setStatus = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const to = STORED[String(req.body?.status || '')];
    if (!to) { res.status(400).json({ message: 'Unknown status.' }); return; }
    try {
        const a = await loadAppt(req, res); if (!a) return;
        if (a.status === to) { await respondOne(req, res, a); return; }
        if (!canMove(a.status, to)) {
            res.status(409).json({ code: 'BAD_MOVE', message: `Can't change from ${SCREEN_STATUS[a.status] || a.status} to ${req.body.status}.` });
            return;
        }
        if (ctx.role === 'doctor' && ctx.doctorId && String(a.doctor) !== String(ctx.doctorId) && to === 'in-consultation') {
            res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'This patient is in another doctor\'s queue.' });
            return;
        }

        if (to === 'cancelled') {
            const r = await cancelAppointmentWithPolicy(a._id, 'hospital', String(req.body?.reason || '').slice(0, 300) || undefined);
            if (!r.ok) { res.status(r.status || 400).json({ message: r.message }); return; }
            await audit(req, { action: 'cancel', entity: 'appointment', entityId: a._id, patientId: a.patientRecordId });
            await respondOne(req, res, a);
            return;
        }

        const now = new Date();
        if (to === 'no-show' && istDateKey(new Date(a.slotTime)) > istDateKey(now)) {
            res.status(409).json({ code: 'BAD_MOVE', message: 'A future appointment can\'t be marked as no-show.' });
            return;
        }
        if (to === 'checked-in') {
            if (!a.clinicToken) a.clinicToken = await takeToken(ctx.hospitalId, a);
            if (!a.checkedInAt) a.checkedInAt = now;
            if (!a.patientRecordId) {
                const p = await guessPatientRecord(ctx.hospitalId, a);
                if (p) a.patientRecordId = p._id;
            }
            a.noShowAt = undefined;
        }
        if (to === 'in-consultation') {
            if (!a.patientRecordId) {
                res.status(409).json({ code: 'NEEDS_PATIENT', message: 'Link this appointment to a patient record first.' });
                return;
            }
            if (!a.clinicToken) a.clinicToken = await takeToken(ctx.hospitalId, a);
            if (!a.checkedInAt) a.checkedInAt = now;
            a.consultStartedAt = now;
            if (!a.visitId) {
                const v: any = await Visit.create({
                    hospitalId: ctx.hospitalId, patientId: a.patientRecordId, doctorId: a.doctor, appointmentId: a._id,
                    visitDate: now, createdBy: ctx.userId, updatedBy: ctx.userId,
                });
                await Patient.updateOne({ hospitalId: ctx.hospitalId, _id: a.patientRecordId }, { $max: { lastVisitAt: now } });
                a.visitId = v._id;
                await audit(req, { action: 'create', entity: 'visit', entityId: v._id, patientId: a.patientRecordId, fieldsChanged: ['appointmentId'] });
            }
        }
        if (to === 'completed') a.completedAt = now;
        if (to === 'no-show') a.noShowAt = now;
        if (to === 'confirmed') { a.checkedInAt = undefined; a.noShowAt = undefined; }
        a.status = to;
        await a.save();
        await audit(req, { action: 'update', entity: 'appointment', entityId: a._id, patientId: a.patientRecordId, fieldsChanged: [`status:${req.body.status}`] });
        await respondOne(req, res, a);
    } catch (err) { fail(res, err, 'update the appointment'); }
};

/** POST /appointments/:id/patient { patientId }  link the appointment to a clinic patient record. */
export const linkPatient = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const pid = String(req.body?.patientId || '');
    if (!Types.ObjectId.isValid(pid)) { res.status(400).json({ message: 'Choose a patient.' }); return; }
    try {
        const a = await loadAppt(req, res); if (!a) return;
        const p: any = await Patient.findOne({ hospitalId: ctx.hospitalId, _id: pid, deletedAt: null }).lean();
        if (!p) { res.status(404).json({ message: 'Patient not found' }); return; }
        if (a.visitId && String(a.patientRecordId) !== String(p._id)) {
            res.status(409).json({ message: 'The visit has already started for another patient record.' });
            return;
        }
        a.patientRecordId = p._id;
        if (!a.patientName) a.patientName = p.name;
        if (!a.patientPhone && p.mobile) a.patientPhone = `+91${p.mobile}`;
        await a.save();
        await audit(req, { action: 'update', entity: 'appointment', entityId: a._id, patientId: p._id, fieldsChanged: ['patientRecordId'] });
        await respondOne(req, res, a);
    } catch (err) { fail(res, err, 'link the patient'); }
};

const loadDoctor = async (req: Request, res: Response, id: unknown) => {
    if (!Types.ObjectId.isValid(String(id || ''))) { res.status(400).json({ message: 'Choose a doctor.' }); return null; }
    const d: any = await Doctor.findOne({ _id: id, hospital: ctxOf(req).hospitalId, is_active: { $ne: false } }).lean();
    if (!d) { res.status(400).json({ message: 'Choose a doctor of this clinic.' }); return null; }
    return d;
};

const loadPatientRecord = async (req: Request, res: Response, id: unknown) => {
    if (!Types.ObjectId.isValid(String(id || ''))) { res.status(400).json({ message: 'Choose a patient.' }); return null; }
    const p: any = await Patient.findOne({ hospitalId: ctxOf(req).hospitalId, _id: id, deletedAt: null }).lean();
    if (!p) { res.status(404).json({ message: 'Patient not found' }); return null; }
    return p;
};

/** Create the appointment after a seat was taken; gives the seat back if saving fails. */
const createWithSeat = async (req: Request, slot: any, doctor: any, patient: any, extra: Record<string, any>) => {
    const ctx = ctxOf(req);
    const user = await patientUserFor(patient);
    const fee = Number(doctor.fee) || 0;
    try {
        const a: any = await Appointment.create({
            patient: user._id, doctor: doctor._id, hospital: ctx.hospitalId, slot: slot._id, slotTime: slot.startTime,
            paymentStatus: 'unpaid', paymentSource: 'manual', consultationFee: fee, balanceDue: fee,
            patientName: patient.name, patientPhone: patient.mobile ? `+91${patient.mobile}` : '',
            doctorName: `Dr. ${doctor.name}`, hospitalName: ctx.hospitalName, slotSeatHeld: true,
            patientRecordId: patient._id, ...istStrings(new Date(slot.startTime)), ...extra,
        });
        await Slot.updateOne({ _id: slot._id, hospital: ctx.hospitalId }, { $set: { appointment: a._id } });
        return a;
    } catch (err) {
        await Slot.updateOne({ _id: slot._id, hospital: ctx.hospitalId, booked_count: { $gt: 0 } },
            [{ $set: { booked_count: { $subtract: ['$booked_count', 1] }, status: { $cond: [{ $in: ['$status', ['cancelled', 'blocked']] }, '$status', 'available'] } } }],
            { updatePipeline: true } as any);
        throw err;
    }
};

/**
 * POST /walk-in { patientId, doctorId }
 * Takes a seat in the doctor's current or next free slot today; if there is
 * none, opens a one-off slot now (a walk-in is never turned away). The patient
 * is marked arrived and gets the next token.
 */
export const walkIn = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const doctor = await loadDoctor(req, res, req.body?.doctorId); if (!doctor) return;
        const patient = await loadPatientRecord(req, res, req.body?.patientId); if (!patient) return;
        const now = new Date();
        const todayEnd = dayRange(istDateKey(now)).end;
        const already = await Appointment.findOne({
            hospital: ctx.hospitalId, doctor: doctor._id, patientRecordId: patient._id,
            slotTime: { $gte: dayRange(istDateKey(now)).start, $lt: todayEnd }, status: { $in: ['confirmed', 'checked-in', 'in-consultation'] },
        }).select('_id status').lean();
        if (already && req.body?.force !== true) {
            res.status(409).json({ code: 'ALREADY_BOOKED', message: 'This patient already has an appointment with this doctor today.', appointmentId: already._id });
            return;
        }

        const fallbackCap = await effectiveCapacityForDoctor(doctor);
        const candidates: any[] = await Slot.find({
            hospital: ctx.hospitalId, doctor: doctor._id, status: { $in: ['available', 'locked', 'booked'] },
            endTime: { $gt: now }, startTime: { $lt: todayEnd },
        }).sort({ startTime: 1 }).limit(40).lean();
        let slot: any = null;
        for (const c of candidates) {
            slot = await claimSeat(c._id, { fallbackCap });
            if (slot) break;
        }
        if (!slot) {
            const sched: any = await DoctorSchedule.findOne({ hospitalId: ctx.hospitalId, doctorId: doctor._id }).select('slotMinutes').lean();
            const minutes = sched?.slotMinutes || 15;
            const created: any = await Slot.create({
                doctor: doctor._id, hospital: ctx.hospitalId, startTime: now, endTime: new Date(now.getTime() + minutes * 60000),
                status: 'available', max_appointments: 1, booked_count: 0, hold_count: 0, source: 'walk_in',
            });
            slot = await claimSeat(created._id, { fallbackCap: 1 });
            if (!slot) throw new Error('walk-in slot could not be taken');
        }
        const a = await createWithSeat(req, slot, doctor, patient, {
            status: 'checked-in', bookingSource: 'walk_in', checkedInAt: now,
            clinicToken: await takeToken(ctx.hospitalId, { slotTime: slot.startTime, doctor: doctor._id }),
        });
        await audit(req, { action: 'create', entity: 'appointment', entityId: a._id, patientId: patient._id, fieldsChanged: ['walk_in'] });
        res.status(201);
        await respondOne(req, res, a);
    } catch (err) { fail(res, err, 'add the walk-in'); }
};

/** GET /slots?doctorId=&date=  free slots for a desk booking. */
export const listSlots = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const day = isDayKey(req.query.date) ? String(req.query.date) : istDateKey();
    try {
        const doctor = await loadDoctor(req, res, req.query.doctorId); if (!doctor) return;
        const { start, end } = dayRange(day);
        const now = new Date();
        const rows: any[] = await Slot.find({
            hospital: ctx.hospitalId, doctor: doctor._id, status: { $nin: ['cancelled', 'blocked'] },
            startTime: { $gte: start, $lt: end }, endTime: { $gt: now }, source: { $ne: 'walk_in' },
        }).sort({ startTime: 1 }).limit(200).lean();
        res.json({
            date: day,
            items: rows.map((s) => {
                const v: any = liveSlotView(s, now);
                return { id: s._id, start: s.startTime, end: s.endTime, left: Math.max(0, v.max_appointments - (Number(s.booked_count) || 0) - v.hold_count), capacity: v.max_appointments };
            }),
        });
    } catch (err) { fail(res, err, 'load slots'); }
};

/** POST /appointments { patientId, doctorId, slotId }  book a future slot from the desk. */
export const deskBook = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const doctor = await loadDoctor(req, res, req.body?.doctorId); if (!doctor) return;
        const patient = await loadPatientRecord(req, res, req.body?.patientId); if (!patient) return;
        const sid = String(req.body?.slotId || '');
        if (!Types.ObjectId.isValid(sid)) { res.status(400).json({ message: 'Choose a time.' }); return; }
        const own: any = await Slot.findOne({ _id: sid, hospital: ctx.hospitalId, doctor: doctor._id, endTime: { $gt: new Date() } }).select('_id').lean();
        if (!own) { res.status(404).json({ message: 'That time is not available for this doctor.' }); return; }
        const slot = await claimSeat(sid, { fallbackCap: await effectiveCapacityForDoctor(doctor) });
        if (!slot) {
            res.status(409).json({ code: 'SLOT_FULL', message: 'That time was just taken. Please choose another.' });
            return;
        }
        const a = await createWithSeat(req, slot, doctor, patient, { status: 'confirmed', bookingSource: 'staff' });
        await audit(req, { action: 'create', entity: 'appointment', entityId: a._id, patientId: patient._id, fieldsChanged: ['staff_booking'] });
        await sendBookingConfirmation(ctx.hospitalId, a._id);   // never throws
        res.status(201);
        await respondOne(req, res, a);
    } catch (err) { fail(res, err, 'book the appointment'); }
};

/** GET /patients/:id/appointments  a patient's upcoming and recent appointments. */
export const patientAppointments = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const rows: any[] = await Appointment.find({ hospital: ctx.hospitalId, patientRecordId: id, status: { $ne: 'pending' } })
            .populate('doctor', 'name').sort({ slotTime: -1 }).limit(30).lean();
        res.json({ items: rows.map((r) => serialize(r, new Map())) });
    } catch (err) { fail(res, err, 'load appointments'); }
};
