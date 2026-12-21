import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** One-time codes for the public booking page (per clinic + mobile). Code stored as an HMAC only. */
const BookingOtpSchema = new Schema({
    mobile: { type: String, required: true },
    codeHash: { type: String },
    expiresAt: { type: Date },
    attempts: { type: Number, default: 0 },
    sentAt: { type: [Date], default: [] },
}, { collection: 'clinic_booking_otps', timestamps: true });

BookingOtpSchema.plugin(tenantPlugin);
BookingOtpSchema.index({ hospitalId: 1, mobile: 1 }, { unique: true });
BookingOtpSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 24 * 3600 });

export default mongoose.models.BookingOtp || mongoose.model('BookingOtp', BookingOtpSchema);
