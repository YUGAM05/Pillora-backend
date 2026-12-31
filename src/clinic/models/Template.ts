import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/**
 * Reusable text for a clinic. kind:
 *   notes    visit notes (chief complaint, examination, advice...) per specialty
 *   rx       prescription templates (Prescriptions module)
 *   message  WhatsApp/SMS wording (Reminders module)
 * scope "clinic" = shared with everyone; "personal" = only its creator
 * (doctorId records which doctor, when the login is linked to one).
 */
const TemplateSchema = new Schema({
    kind: { type: String, enum: ['notes', 'rx', 'message'], required: true },
    scope: { type: String, enum: ['clinic', 'personal'], default: 'clinic' },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    specialty: { type: String, trim: true, maxlength: 60 },
    body: { type: Schema.Types.Mixed, required: true },
    language: { type: String, enum: ['en', 'hi', 'gu'], default: 'en' },
    useCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletedAt: { type: Date },
}, { collection: 'clinic_templates', timestamps: true });

TemplateSchema.plugin(tenantPlugin);
TemplateSchema.index({ hospitalId: 1, kind: 1, scope: 1, createdBy: 1 });

export default mongoose.models.ClinicTemplate || mongoose.model('ClinicTemplate', TemplateSchema);
