import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';

/**
 * Who viewed or changed which patient's data, and when (DPDP / audit).
 * Never stores values: updates list changed FIELD NAMES only.
 * Rows are append-only: the model refuses updates and deletes.
 */
export type AccessAction =
    | 'view' | 'search' | 'create' | 'update' | 'finalize' | 'cancel' | 'print' | 'send'
    | 'upload' | 'download' | 'export' | 'delete_request' | 'anonymize' | 'consent' | 'payment' | 'refund';

const PatientAccessLogSchema = new Schema({
    actorId: { type: Schema.Types.ObjectId, ref: 'User' },        // null for public-link views
    actorRole: { type: String, required: true },                   // owner|administrator|...|patient_link|system
    patientId: { type: Schema.Types.ObjectId, index: true },
    action: { type: String, required: true },
    entity: { type: String, required: true },                      // patient|visit|prescription|invoice|file|...
    entityId: { type: Schema.Types.ObjectId },
    fieldsChanged: { type: [String], default: undefined },
    ip: { type: String },
    at: { type: Date, default: Date.now },
}, { collection: 'clinic_access_logs', versionKey: false });

PatientAccessLogSchema.plugin(tenantPlugin);
PatientAccessLogSchema.index({ hospitalId: 1, at: -1 });
PatientAccessLogSchema.index({ hospitalId: 1, patientId: 1, at: -1 });

const refuse = function () { throw new Error('Access log entries cannot be changed or deleted'); };
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace',
    'deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
    PatientAccessLogSchema.pre(op as any, refuse);
}
PatientAccessLogSchema.pre('save', function (this: any) { if (!this.isNew) refuse(); });

export default mongoose.models.PatientAccessLog || mongoose.model('PatientAccessLog', PatientAccessLogSchema);
