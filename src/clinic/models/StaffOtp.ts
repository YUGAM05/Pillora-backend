import mongoose, { Schema } from 'mongoose';

/**
 * One-time login codes for hospital staff (mobile OTP login).
 * Separate from the customer OtpVerification collection, and the code is
 * stored only as a keyed hash. Rows expire on their own after an hour.
 */
const StaffOtpSchema = new Schema({
    phone: { type: String, required: true, unique: true },   // 10 digits
    codeHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
    sentAt: { type: [Date], default: [] },
}, { collection: 'staff_otps', timestamps: true });

StaffOtpSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 3600 });

export default mongoose.models.StaffOtp || mongoose.model('StaffOtp', StaffOtpSchema);
