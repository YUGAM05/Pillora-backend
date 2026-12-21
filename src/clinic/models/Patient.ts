import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { encryptedFields } from '../fieldCrypto';

/**
 * A patient of one clinic (EMR). Same person at two clinics = two records.
 * Name and mobile stay plain so the front desk can search them; the rest of
 * the personal and health details are encrypted (see ENCRYPTED).
 * ABHA fields are stored for later ABDM linking; there is no ABDM call yet.
 */
export const PATIENT_ENCRYPTED = ['abhaNumber', 'abhaAddress', 'address', 'emergencyContact', 'allergies', 'chronicConditions'];

const PatientSchema = new Schema({
    patientCode: { type: String, required: true },             // P-000123, per clinic
    name: { type: String, required: true, trim: true, maxlength: 120 },
    nameKey: { type: String, required: true },                 // lower-case, single spaces, for search
    dob: { type: Date },
    ageYears: { type: Number, min: 0, max: 130 },              // when only age is known
    ageRecordedAt: { type: Date },
    sex: { type: String, enum: ['male', 'female', 'other'], required: true },
    mobile: { type: String, match: /^[6-9]\d{9}$/ },           // 10 digits; optional (e.g. infants use a parent's)
    abhaNumber: { type: String },
    abhaAddress: { type: String },
    address: { type: String },
    emergencyContact: { type: Schema.Types.Mixed },            // { name, relation, phone }
    bloodGroup: { type: String, enum: ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'unknown'], default: 'unknown' },
    allergies: { type: String },                                // free text, used for the Rx allergy warning
    chronicConditions: { type: String },
    preferredLanguage: { type: String, enum: ['en', 'hi', 'gu'], default: 'en' },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },      // pillora.in account, when known
    lastVisitAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletedAt: { type: Date },
    anonymizedAt: { type: Date },
}, { collection: 'clinic_patients', timestamps: true });

PatientSchema.plugin(tenantPlugin);
PatientSchema.plugin(encryptedFields, { fields: PATIENT_ENCRYPTED });
PatientSchema.index({ hospitalId: 1, patientCode: 1 }, { unique: true });
PatientSchema.index({ hospitalId: 1, mobile: 1 });
PatientSchema.index({ hospitalId: 1, nameKey: 1 });
PatientSchema.index({ hospitalId: 1, updatedAt: -1 });

export const nameKeyOf = (name: string) => String(name || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();

/** Age in whole years today, from DOB or the recorded age. */
export const ageOf = (p: { dob?: Date | null; ageYears?: number | null; ageRecordedAt?: Date | null }, now = new Date()): number | null => {
    if (p.dob) {
        const d = new Date(p.dob);
        let a = now.getFullYear() - d.getFullYear();
        const m = now.getMonth() - d.getMonth();
        if (m < 0 || (m === 0 && now.getDate() < d.getDate())) a--;
        return Math.max(0, a);
    }
    if (p.ageYears != null) {
        const since = p.ageRecordedAt ? (now.getTime() - new Date(p.ageRecordedAt).getTime()) / (365.25 * 864e5) : 0;
        return Math.floor(p.ageYears + Math.max(0, since));
    }
    return null;
};

export default mongoose.models.ClinicPatient || mongoose.model('ClinicPatient', PatientSchema);
