import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/**
 * A link a patient opens without logging in (prescription now, invoice later).
 * Only the hash of the random token is stored; links expire and can be revoked,
 * and every view is counted (and written to the access log).
 */
const ShareLinkSchema = new Schema({
    kind: { type: String, enum: ['rx', 'invoice'], required: true },
    docId: { type: Schema.Types.ObjectId, required: true },
    patientId: { type: Schema.Types.ObjectId, required: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    views: { type: Number, default: 0 },
    lastViewedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_share_links', timestamps: true });

ShareLinkSchema.plugin(tenantPlugin);
ShareLinkSchema.index({ tokenHash: 1 }, { unique: true });
ShareLinkSchema.index({ hospitalId: 1, kind: 1, docId: 1 });

export default mongoose.models.ClinicShareLink || mongoose.model('ClinicShareLink', ShareLinkSchema);
