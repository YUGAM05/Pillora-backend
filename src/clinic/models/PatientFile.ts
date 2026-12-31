import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** A stored file (report, generated PDF, signature, letterhead). The bytes live in private storage. */
const PatientFileSchema = new Schema({
    patientId: { type: Schema.Types.ObjectId },             // empty for clinic assets (letterhead, signature)
    visitId: { type: Schema.Types.ObjectId },
    kind: { type: String, enum: ['report', 'rx_pdf', 'invoice_pdf', 'signature', 'letterhead', 'export'], required: true },
    title: { type: String, maxlength: 200 },
    storageProvider: { type: String, required: true },
    storageKey: { type: String, required: true },
    mime: { type: String, required: true },
    bytes: { type: Number, required: true },
    sha256: { type: String },
    uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletedAt: { type: Date },
}, { collection: 'clinic_files', timestamps: true });

PatientFileSchema.plugin(tenantPlugin);
PatientFileSchema.index({ hospitalId: 1, patientId: 1, createdAt: -1 });

export default mongoose.models.PatientFile || mongoose.model('PatientFile', PatientFileSchema);
