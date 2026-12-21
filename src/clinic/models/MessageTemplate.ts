import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { MESSAGE_KINDS, PLACEHOLDERS } from '../reminderRules';

/**
 * A clinic's own wording for one kind of patient message. No row = Pillora's
 * default (reminderRules.DEFAULT_TEMPLATES). Holds no patient data.
 */
const MessageTemplateSchema = new Schema({
    kind: { type: String, enum: MESSAGE_KINDS, required: true },
    waTemplate: { type: String, required: true, maxlength: 512 },
    waLanguage: { type: String, required: true, maxlength: 10 },
    waParams: [{ type: String, enum: PLACEHOLDERS }],
    smsText: { type: String, required: true, maxlength: 320 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_message_templates', timestamps: true });

MessageTemplateSchema.plugin(tenantPlugin);
MessageTemplateSchema.index({ hospitalId: 1, kind: 1 }, { unique: true });

export default mongoose.models.ClinicMessageTemplate || mongoose.model('ClinicMessageTemplate', MessageTemplateSchema);
