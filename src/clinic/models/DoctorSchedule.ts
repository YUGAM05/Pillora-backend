import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/**
 * A doctor's weekly working hours (one row per doctor). Slots for the next
 * `bookingDays` days are generated from it into the existing `slots`
 * collection, so the patient site, AI calls and the dashboard see them as usual.
 */
const SessionSchema = new Schema({ start: { type: String, required: true }, end: { type: String, required: true } }, { _id: false });

const DoctorScheduleSchema = new Schema({
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor', required: true },
    slotMinutes: { type: Number, required: true, min: 5, max: 240 },
    capacity: { type: Number, default: 1, min: 1, max: 100 },
    bookingDays: { type: Number, default: 30, min: 1, max: 90 },
    active: { type: Boolean, default: true },
    days: [{ _id: false, weekday: { type: Number, min: 0, max: 6, required: true }, sessions: [SessionSchema] }],
    lastSyncAt: { type: Date },
    syncLockUntil: { type: Date },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_doctor_schedules', timestamps: true });

DoctorScheduleSchema.plugin(tenantPlugin);
DoctorScheduleSchema.index({ hospitalId: 1, doctorId: 1 }, { unique: true });
DoctorScheduleSchema.index({ active: 1, lastSyncAt: 1 });

export default mongoose.models.DoctorSchedule || mongoose.model('DoctorSchedule', DoctorScheduleSchema);
