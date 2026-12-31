import { Types } from 'mongoose';
import Slot from '../models/Slot';
import Appointment from '../models/Appointment';
import Hospital from '../models/Hospital';
import DoctorSchedule from './models/DoctorSchedule';
import DoctorLeave from './models/DoctorLeave';
import { computeSubscriptionStatus } from '../services/subscriptionService';
import { istDateKey } from './counters';
import { planSlots, diffSlots, addDays, dayRange, onLeave, LeaveRange } from './scheduleRules';
import { safeErrorLabel } from './redact';

/**
 * Make a doctor's future slots match their schedule and leaves.
 *
 * - Adds missing slots (source "schedule") for the booking window.
 * - Removes slots it made earlier that no longer fit, only while nobody has
 *   booked or is holding them (checked again inside the delete itself).
 * - Never touches slots made by hand on the existing Slots page.
 * - Stops at the end of the paid subscription, like the existing slot generator.
 * - Returns booked appointments that now fall on a leave day or outside the
 *   hours, so the desk can call those patients. They are not cancelled here.
 */
export interface SyncResult {
    created: number;
    removed: number;
    skipped?: 'NO_SCHEDULE' | 'SUBSCRIPTION' | 'BUSY';
    until?: string | null;
    attention: { id: string; slotTime: Date; patientName: string; reason: 'leave' | 'hours' }[];
}

const ACTIVE_STATUSES = ['pending', 'confirmed', 'checked-in'];
const LOCK_MS = 60 * 1000;

export const syncDoctorSlots = async (hospitalId: Types.ObjectId, doctorId: Types.ObjectId, now = new Date()): Promise<SyncResult> => {
    // One sync per doctor at a time (two saves in a row, or the daily job).
    const locked: any = await DoctorSchedule.findOneAndUpdate(
        { hospitalId, doctorId, $or: [{ syncLockUntil: null }, { syncLockUntil: { $lt: now } }] },
        { $set: { syncLockUntil: new Date(now.getTime() + LOCK_MS) } },
        { new: true },
    ).lean();
    if (!locked) {
        const exists = await DoctorSchedule.exists({ hospitalId, doctorId });
        return { created: 0, removed: 0, skipped: exists ? 'BUSY' : 'NO_SCHEDULE', attention: [] };
    }
    try {
        return await syncLocked(hospitalId, doctorId, locked, now);
    } finally {
        await DoctorSchedule.updateOne({ hospitalId, doctorId }, { $set: { syncLockUntil: null } });
    }
};

const syncLocked = async (hospitalId: Types.ObjectId, doctorId: Types.ObjectId, schedule: any, now: Date): Promise<SyncResult> => {
    const today = istDateKey(now);
    const windowEnd = dayRange(addDays(today, schedule.bookingDays - 1)).end;
    const hospital: any = await Hospital.findById(hospitalId).select('paymentStatus subscriptionStartDate subscriptionExpiryDate joiningDate createdAt lastPaymentDate').lean();
    const sub = computeSubscriptionStatus(hospital || {});
    const leaves: LeaveRange[] = (await DoctorLeave.find({ hospitalId, doctorId, to: { $gte: today } }).select('from to').lean()) as any;

    const result: SyncResult = { created: 0, removed: 0, attention: [], until: sub.subscriptionExpiryDate ? istDateKey(sub.subscriptionExpiryDate) : null };

    // Existing slots of this doctor that haven't ended, inside the window.
    const existing: any[] = await Slot.find({
        hospital: hospitalId, doctor: doctorId, status: { $ne: 'cancelled' },
        endTime: { $gt: now }, startTime: { $lt: windowEnd },
    }).select('startTime endTime source booked_count holds max_appointments').lean();

    if (!sub.canGenerateSlots) {
        result.skipped = 'SUBSCRIPTION';
    } else {
        const plan = schedule.active ? planSlots(schedule, leaves, today, schedule.bookingDays, now, sub.subscriptionExpiryDate) : [];
        const { add, remove } = diffSlots(plan, existing.map((s) => ({
            id: String(s._id), start: s.startTime, end: s.endTime, fromSchedule: s.source === 'schedule',
            booked: Number(s.booked_count) || 0, held: (s.holds || []).some((h: any) => new Date(h.expiresAt) > now),
        })));

        if (remove.length) {
            const del = await Slot.deleteMany({
                _id: { $in: remove.map((id) => new Types.ObjectId(id)) },
                hospital: hospitalId, source: 'schedule',
                $or: [{ booked_count: 0 }, { booked_count: null }],
                holds: { $not: { $elemMatch: { expiresAt: { $gt: now } } } },
            });
            result.removed = del.deletedCount || 0;
        }
        if (add.length) {
            await Slot.insertMany(add.map((p) => ({
                doctor: doctorId, hospital: hospitalId, startTime: p.start, endTime: p.end, status: 'available',
                max_appointments: schedule.capacity, booked_count: 0, hold_count: 0, source: 'schedule',
            })));
            result.created = add.length;
        }
        // A changed "patients per slot" applies to the schedule's own future slots (never below what is booked).
        await Slot.updateMany(
            { hospital: hospitalId, doctor: doctorId, source: 'schedule', endTime: { $gt: now }, max_appointments: { $ne: schedule.capacity } },
            [{ $set: { max_appointments: { $max: [schedule.capacity, { $ifNull: ['$booked_count', 0] }] } } }],
            { updatePipeline: true } as any,
        );

        // Bookings the desk should look at.
        const plannedRanges = schedule.active ? planSlots(schedule, [], today, schedule.bookingDays, now, null) : [];
        const appts: any[] = await Appointment.find({
            hospital: hospitalId, doctor: doctorId, status: { $in: ACTIVE_STATUSES },
            slotTime: { $gte: now, $lt: windowEnd },
        }).select('slotTime patientName').sort({ slotTime: 1 }).limit(200).lean();
        for (const a of appts) {
            const t = new Date(a.slotTime);
            const day = istDateKey(t);
            if (onLeave(day, leaves)) result.attention.push({ id: String(a._id), slotTime: t, patientName: a.patientName || 'Patient', reason: 'leave' });
            else if (!plannedRanges.some((p) => p.start <= t && t < p.end)) result.attention.push({ id: String(a._id), slotTime: t, patientName: a.patientName || 'Patient', reason: 'hours' });
        }
    }
    await DoctorSchedule.updateOne({ hospitalId, doctorId }, { $set: { lastSyncAt: now } });
    return result;
};

/**
 * Daily job: roll every active schedule's window forward by a day.
 * POST /api/cron/clinic-slots (daily, after midnight India time).
 */
export const runClinicSlotSync = async (now = new Date()) => {
    const rows: any[] = await DoctorSchedule.find({ active: true }).setOptions({ crossTenant: true }).select('hospitalId doctorId').lean();
    let created = 0; let removed = 0; let failed = 0;
    for (const r of rows) {
        try {
            const res = await syncDoctorSlots(r.hospitalId, r.doctorId, now);
            created += res.created; removed += res.removed;
        } catch (err) {
            failed++;
            console.error(`[clinic-slots] sync failed for a schedule: ${safeErrorLabel(err)}`);
        }
    }
    return { schedules: rows.length, created, removed, failed };
};
