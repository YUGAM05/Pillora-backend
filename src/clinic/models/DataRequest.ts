import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/** A patient's DPDP request to export or delete their data. Handled by the clinic owner. */
const DataRequestSchema = new Schema({
    patientId: { type: Schema.Types.ObjectId, required: true },
    kind: { type: String, enum: ['export', 'delete'], required: true },
    status: { type: String, enum: ['open', 'done', 'rejected'], default: 'open' },
    note: { type: String, maxlength: 500 },
    requestedVia: { type: String, enum: ['desk', 'phone', 'email', 'link'], default: 'desk' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    handledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    handledAt: { type: Date },
}, { collection: 'clinic_data_requests', timestamps: true });

DataRequestSchema.plugin(tenantPlugin);
DataRequestSchema.index({ hospitalId: 1, status: 1, createdAt: -1 });

export default mongoose.models.DataRequest || mongoose.model('DataRequest', DataRequestSchema);
