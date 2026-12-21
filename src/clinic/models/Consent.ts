import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/**
 * A patient's consent for one purpose (DPDP Act). Withdrawing sets withdrawnAt;
 * a new consent is a new row, so the history is kept.
 *   treatment: storing and using health data to treat the patient
 *   messages:  WhatsApp/SMS reminders and links
 */
const ConsentSchema = new Schema({
    patientId: { type: Schema.Types.ObjectId, required: true },
    purpose: { type: String, enum: ['treatment', 'messages'], required: true },
    textVersion: { type: String, required: true },    // which consent wording was shown
    channel: { type: String, enum: ['desk', 'booking_page', 'voice_call'], required: true },
    givenBy: { type: String, enum: ['patient', 'guardian'], default: 'patient' },
    recordedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    givenAt: { type: Date, default: Date.now },
    withdrawnAt: { type: Date },
}, { collection: 'clinic_consents', timestamps: true });

ConsentSchema.plugin(tenantPlugin);
ConsentSchema.index({ hospitalId: 1, patientId: 1, purpose: 1, givenAt: -1 });

export default mongoose.models.Consent || mongoose.model('Consent', ConsentSchema);
