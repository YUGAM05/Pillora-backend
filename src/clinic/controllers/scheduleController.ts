import { Request, Response } from 'express';
import { Types } from 'mongoose';
import Doctor from '../../models/Doctor';
import DoctorSchedule from '../models/DoctorSchedule';
import DoctorLeave from '../models/DoctorLeave';
import { effectiveCapacityForDoctor } from '../../utils/slotCapacity';
import { istDateKey } from '../counters';
import { parseSchedule, parseLeave } from '../scheduleRules';
import { syncDoctorSlots } from '../slotSync';
import { ctxOf, idParam, fail } from './patientController';

/**
 * Doctor schedules and leaves. Owner / administrator manage every doctor;
 * a doctor manages only their own (linked Doctor record).
 */
const mayManage = (req: Request, doctorId: string) => {
    const ctx = ctxOf(req);
    return ctx.role !== 'doctor' || (!!ctx.doctorId && String(ctx.doctorId) === doctorId);
};

const loadDoctor = async (req: Request, res: Response): Promise<any | null> => {
    const id = idParam(req, res, 'doctorId'); if (!id) return null;
    if (!mayManage(req, String(id))) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only change your own schedule.' }); return null; }
    const d: any = await Doctor.findOne({ _id: id, hospital: ctxOf(req).hospitalId }).select('name specialty fee maxAppointmentsPerSlot availability').lean();
    if (!d) { res.status(404).json({ message: 'Doctor not found' }); return null; }
    return d;
};

const serializeSchedule = (s: any) => s ? ({
    slotMinutes: s.slotMinutes, capacity: s.capacity, bookingDays: s.bookingDays, active: s.active,
    days: (s.days || []).map((d: any) => ({ weekday: d.weekday, sessions: d.sessions.map((x: any) => ({ start: x.start, end: x.end })) })),
    lastSyncAt: s.lastSyncAt || null,
}) : null;

/** GET /schedules  every doctor this user may manage, with a one-line summary. */
export const listSchedules = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const q: any = { hospital: ctx.hospitalId, is_active: { $ne: false } };
        if (ctx.role === 'doctor') q._id = ctx.doctorId || new Types.ObjectId();
        const doctors: any[] = await Doctor.find(q).select('name specialty').sort({ name: 1 }).lean();
        const rows: any[] = await DoctorSchedule.find({ hospitalId: ctx.hospitalId, doctorId: { $in: doctors.map((d) => d._id) } }).lean();
        const leaves: any[] = await DoctorLeave.find({ hospitalId: ctx.hospitalId, doctorId: { $in: doctors.map((d) => d._id) }, to: { $gte: istDateKey() } }).sort({ from: 1 }).lean();
        const byDoc = new Map(rows.map((r) => [String(r.doctorId), r]));
        res.json({
            items: doctors.map((d) => ({
                doctorId: d._id, name: d.name, specialty: d.specialty,
                schedule: serializeSchedule(byDoc.get(String(d._id))),
                leaves: leaves.filter((l) => String(l.doctorId) === String(d._id)).map((l) => ({ id: l._id, from: l.from, to: l.to, reason: l.reason || '' })),
            })),
        });
    } catch (err) { fail(res, err, 'load schedules'); }
};

/** GET /schedules/:doctorId  (a suggested starting point when none is saved yet) */
export const getSchedule = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        const s: any = await DoctorSchedule.findOne({ hospitalId: ctx.hospitalId, doctorId: d._id }).lean();
        const leaves: any[] = await DoctorLeave.find({ hospitalId: ctx.hospitalId, doctorId: d._id, to: { $gte: istDateKey() } }).sort({ from: 1 }).lean();
        const dayIndex: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
        const suggested = {
            slotMinutes: 15, capacity: await effectiveCapacityForDoctor(d), bookingDays: 30, active: true,
            // From the doctor's existing "availability" (set on the Doctors page), when there is one.
            days: (d.availability || []).filter((a: any) => dayIndex[String(a.day).toLowerCase()] !== undefined)
                .map((a: any) => ({ weekday: dayIndex[String(a.day).toLowerCase()], sessions: [{ start: a.startTime, end: a.endTime }] })),
        };
        res.json({
            doctor: { id: d._id, name: d.name, specialty: d.specialty },
            schedule: serializeSchedule(s), suggested,
            leaves: leaves.map((l) => ({ id: l._id, from: l.from, to: l.to, reason: l.reason || '' })),
        });
    } catch (err) { fail(res, err, 'load the schedule'); }
};

/** PUT /schedules/:doctorId  save and regenerate the doctor's slots. */
export const saveSchedule = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const parsed = parseSchedule(req.body);
    if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        await DoctorSchedule.findOneAndUpdate(
            { hospitalId: ctx.hospitalId, doctorId: d._id },
            { $set: { ...parsed.data, updatedBy: ctx.userId } },
            { upsert: true, new: true, runValidators: true },
        );
        const sync = await syncDoctorSlots(ctx.hospitalId, d._id);
        const s = await DoctorSchedule.findOne({ hospitalId: ctx.hospitalId, doctorId: d._id }).lean();
        res.json({ schedule: serializeSchedule(s), sync });
    } catch (err) { fail(res, err, 'save the schedule'); }
};

/** POST /schedules/:doctorId/leaves { from, to, reason } */
export const addLeave = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const parsed = parseLeave(req.body, istDateKey());
    if (parsed.error) { res.status(400).json({ message: parsed.error }); return; }
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        const l: any = await DoctorLeave.create({ hospitalId: ctx.hospitalId, doctorId: d._id, ...parsed.data, createdBy: ctx.userId });
        const sync = await syncDoctorSlots(ctx.hospitalId, d._id);
        res.status(201).json({ leave: { id: l._id, from: l.from, to: l.to, reason: l.reason || '' }, sync });
    } catch (err) { fail(res, err, 'save the leave'); }
};

/** DELETE /leaves/:id  (slots come back for those days) */
export const deleteLeave = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const l: any = await DoctorLeave.findOne({ hospitalId: ctx.hospitalId, _id: id }).lean();
        if (!l) { res.status(404).json({ message: 'Leave not found' }); return; }
        if (!mayManage(req, String(l.doctorId))) { res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only change your own leaves.' }); return; }
        await DoctorLeave.deleteOne({ hospitalId: ctx.hospitalId, _id: id });
        const sync = await syncDoctorSlots(ctx.hospitalId, l.doctorId);
        res.json({ ok: true, sync });
    } catch (err) { fail(res, err, 'remove the leave'); }
};
