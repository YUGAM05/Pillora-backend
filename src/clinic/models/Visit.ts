import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { encryptedFields } from '../fieldCrypto';

/**
 * One consultation. Clinical text, vitals and diagnosis codes are encrypted.
 * Never hard-deleted: removing a visit sets deletedAt.
 */
export const VISIT_ENCRYPTED = ['chiefComplaint', 'vitals', 'examination', 'diagnosisText', 'icd10', 'advice', 'notes'];
export const VISIT_CLINICAL = ['chiefComplaint', 'examination', 'diagnosisText', 'icd10', 'advice', 'notes', 'followUpDate'];

const VisitSchema = new Schema({
    patientId: { type: Schema.Types.ObjectId, required: true },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },
    appointmentId: { type: Schema.Types.ObjectId, ref: 'Appointment' },
    visitDate: { type: Date, required: true, default: Date.now },
    chiefComplaint: { type: String },
    // { bpSystolic, bpDiastolic, pulse, tempF, spo2, respRate, weightKg, heightCm, bmi }
    vitals: { type: Schema.Types.Mixed },
    examination: { type: String },
    diagnosisText: { type: String },
    icd10: { type: Schema.Types.Mixed },                        // [{ code, title }]
    advice: { type: String },
    notes: { type: String },
    followUpDate: { type: Date },
    status: { type: String, enum: ['open', 'closed'], default: 'open' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletedAt: { type: Date },
}, { collection: 'clinic_visits', timestamps: true });

VisitSchema.plugin(tenantPlugin);
VisitSchema.plugin(encryptedFields, { fields: VISIT_ENCRYPTED });
VisitSchema.index({ hospitalId: 1, patientId: 1, visitDate: -1 });
VisitSchema.index({ hospitalId: 1, doctorId: 1, visitDate: -1 });
VisitSchema.index({ hospitalId: 1, followUpDate: 1 });

export default mongoose.models.ClinicVisit || mongoose.model('ClinicVisit', VisitSchema);
