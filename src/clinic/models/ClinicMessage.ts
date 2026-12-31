import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { MESSAGE_KINDS } from '../reminderRules';

/**
 * Delivery log of reminders and confirmations sent to clinic patients, one row
 * per attempt per channel. Holds no name or phone number (only its last 4
 * digits); the patient is found through patientId. Meta's delivery reports
 * update `status` by `wamid`. Rows are removed after 400 days.
 *
 * `dedupeKey` (+ channel) is unique per clinic: the row is written BEFORE the
 * message goes out, so two overlapping runs can never send the same reminder.
 */
export const MESSAGE_STATUSES = [
    'sending', 'sent', 'delivered', 'read', 'failed', 'send_error',
    'skipped_quota', 'skipped_consent', 'skipped_no_mobile', 'skipped_booked', 'dry_run',
] as const;

const ClinicMessageSchema = new Schema({
    kind: { type: String, enum: MESSAGE_KINDS, required: true },
    channel: { type: String, enum: ['whatsapp', 'sms'], required: true },
    status: { type: String, enum: MESSAGE_STATUSES, required: true },
    dedupeKey: { type: String, required: true },
    patientId: { type: Schema.Types.ObjectId },
    appointmentId: { type: Schema.Types.ObjectId },
    visitId: { type: Schema.Types.ObjectId },
    doctorId: { type: Schema.Types.ObjectId },
    template: { type: String },
    to4: { type: String, maxlength: 4 },
    wamid: { type: String },
    providerRef: { type: String },
    error: { type: String, maxlength: 300 },          // provider error code / title, never message text
    fallbackFrom: { type: Schema.Types.ObjectId },     // the WhatsApp row an SMS replaced
    statusAt: { type: Date },
}, { collection: 'clinic_messages', timestamps: true });

ClinicMessageSchema.plugin(tenantPlugin);
ClinicMessageSchema.index({ hospitalId: 1, dedupeKey: 1, channel: 1 }, { unique: true });
ClinicMessageSchema.index({ hospitalId: 1, createdAt: -1 });
ClinicMessageSchema.index({ hospitalId: 1, patientId: 1, createdAt: -1 });
ClinicMessageSchema.index({ wamid: 1 }, { sparse: true });
ClinicMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 400 * 24 * 3600 });

export default mongoose.models.ClinicMessage || mongoose.model('ClinicMessage', ClinicMessageSchema);
