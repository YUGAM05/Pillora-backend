import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** Whole days a doctor is away ("2026-12-24" to "2026-12-26", India dates). */
const DoctorLeaveSchema = new Schema({
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor', required: true },
    from: { type: String, required: true },
    to: { type: String, required: true },
    reason: { type: String, maxlength: 120 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_doctor_leaves', timestamps: true });

DoctorLeaveSchema.plugin(tenantPlugin);
DoctorLeaveSchema.index({ hospitalId: 1, doctorId: 1, to: 1 });

export default mongoose.models.DoctorLeave || mongoose.model('DoctorLeave', DoctorLeaveSchema);
