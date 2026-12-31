import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** One row per clinic: billing, letterhead, messaging and link settings. */
const ClinicSettingsSchema = new Schema({
    gstEnabled: { type: Boolean, default: false },
    gstin: { type: String, trim: true, maxlength: 15 },
    invoicePrefix: { type: String, default: 'INV', trim: true, maxlength: 10 },
    upiVpa: { type: String, trim: true, maxlength: 100 },
    upiPayeeName: { type: String, trim: true, maxlength: 100 },
    letterhead: {
        clinicName: { type: String, maxlength: 120 },
        tagline: { type: String, maxlength: 160 },
        address: { type: String, maxlength: 300 },
        phone: { type: String, maxlength: 40 },
        email: { type: String, maxlength: 120 },
        logoFileId: { type: Schema.Types.ObjectId },
    },
    smsFallback: { type: Boolean, default: false },   // SMS only when WhatsApp cannot deliver
    reminders: {                                      // which patient messages go out (Module 5)
        confirmation: { type: Boolean, default: true },
        before24h: { type: Boolean, default: true },
        before2h: { type: Boolean, default: true },
        followUp: { type: Boolean, default: true },
        followUpDaysBefore: { type: Number, default: 1, min: 0, max: 7 },
        followUpHour: { type: Number, default: 9, min: 7, max: 20 },
    },
    linkExpiryDays: { type: Number, default: 30, min: 1, max: 365 },
    defaultLanguage: { type: String, enum: ['en', 'hi', 'gu'], default: 'en' },
    queueScreenToken: { type: String },           // hash of the waiting-room TV link token (lookup)
    queueScreenTokenEnc: { type: String },        // the same token, encrypted, so the link can be shown again
    publicBookingEnabled: { type: Boolean, default: false },   // owner switches the online booking page on
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_settings', timestamps: true });

ClinicSettingsSchema.plugin(tenantPlugin);
ClinicSettingsSchema.index({ hospitalId: 1 }, { unique: true });
ClinicSettingsSchema.index({ queueScreenToken: 1 }, { sparse: true });

export default mongoose.models.ClinicSettings || mongoose.model('ClinicSettings', ClinicSettingsSchema);
