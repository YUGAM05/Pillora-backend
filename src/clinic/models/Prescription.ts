import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { encryptedFields } from '../fieldCrypto';

/**
 * A prescription written in a visit. Collection "clinical_prescriptions" (the
 * older Prescription model, for patients' uploaded paper prescriptions, is untouched).
 *
 * Life cycle: draft → final → (superseded by a newer version).
 * - A final prescription never changes. "Edit" makes a new draft (version + 1)
 *   that keeps the Rx number; finalising it marks the old one superseded.
 * - A draft can be thrown away (status "discarded"); nothing is ever deleted.
 * The hooks below refuse any other change, whichever code path tries it.
 */
export const RX_ENCRYPTED = ['items', 'investigations', 'notes'];

/** The only fields that may still change once a prescription is final. */
export const RX_AFTER_FINAL = new Set(['status', 'supersededById', 'lastSentAt', 'sendCount', 'updatedAt']);

const PrescriptionSchema = new Schema({
    patientId: { type: Schema.Types.ObjectId, required: true },
    visitId: { type: Schema.Types.ObjectId, required: true },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },          // the signing doctor
    rxNumber: { type: String },                                          // set when first finalised; kept by later versions
    version: { type: Number, default: 1, min: 1 },
    supersedesId: { type: Schema.Types.ObjectId },
    supersededById: { type: Schema.Types.ObjectId },
    status: { type: String, enum: ['draft', 'final', 'superseded', 'discarded'], default: 'draft' },
    items: { type: Schema.Types.Mixed },              // RxItem[] (encrypted)
    investigations: { type: Schema.Types.Mixed },     // string[] (encrypted)
    notes: { type: String },                          // advice for the patient (encrypted)
    allergyWarnings: [{ type: String }],              // medicine names that matched the allergy text at finalising
    finalizedAt: { type: Date },
    finalizedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    verifyCode: { type: String },                     // public verification page code (QR on the print)
    pdfFileId: { type: Schema.Types.ObjectId },       // reserved: PDFs are made on request from the final record
    sendToPharmacy: { type: Boolean, default: false },// reserved for the pharmacy marketplace; always false now
    lastSentAt: { type: Date },
    sendCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinical_prescriptions', timestamps: true });

export class RxImmutableError extends Error {
    constructor() { super('A final prescription cannot be changed. Make a new version instead.'); this.name = 'RxImmutableError'; }
}

// $setOnInsert only counts when the update may insert (mongoose timestamps always add createdAt there).
const updatedKeys = (u: any, upsert: boolean): string[] => {
    if (!u) return [];
    if (Array.isArray(u)) return ['$pipeline'];
    const keys: string[] = [];
    for (const [k, v] of Object.entries(u)) {
        if (k === '$setOnInsert' && !upsert) continue;
        if (k.startsWith('$')) keys.push(...Object.keys(v as any).map((x) => x.split('.')[0]));
        else keys.push(k.split('.')[0]);
    }
    return keys;
};

// Updates by query: allowed on drafts (the filter must say status "draft"), or
// only the few after-final fields, and only to mark a prescription superseded.
PrescriptionSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], function (this: any) {
    const filter = this.getFilter() || {};
    if (filter.status === 'draft') return;
    const u = this.getUpdate();
    const keys = updatedKeys(u, !!this.getOptions()?.upsert);
    const newStatus = u?.$set?.status ?? u?.status;
    if (keys.every((k) => RX_AFTER_FINAL.has(k)) && (newStatus === undefined || newStatus === 'superseded')) return;
    throw new RxImmutableError();
});
PrescriptionSchema.pre(['replaceOne', 'findOneAndReplace'], function () { throw new RxImmutableError(); });
PrescriptionSchema.pre(['deleteOne', 'deleteMany', 'findOneAndDelete'], { document: false, query: true }, function () {
    throw new Error('Prescriptions are never deleted.');
});
PrescriptionSchema.pre('deleteOne', { document: true, query: false }, function () {
    throw new Error('Prescriptions are never deleted.');
});

// Saving a loaded document: same rule.
PrescriptionSchema.post('init', function (this: any) { this.$locals.loadedStatus = this.status; });
PrescriptionSchema.pre('save', function (this: any) {
    if (this.isNew || this.$locals.loadedStatus === 'draft') return;
    const changed = this.modifiedPaths().map((p: string) => p.split('.')[0]);
    if (changed.every((k: string) => RX_AFTER_FINAL.has(k)) && (!this.isModified('status') || this.status === 'superseded')) return;
    throw new RxImmutableError();
});

PrescriptionSchema.plugin(tenantPlugin);
PrescriptionSchema.plugin(encryptedFields, { fields: RX_ENCRYPTED });
PrescriptionSchema.index({ hospitalId: 1, patientId: 1, createdAt: -1 });
PrescriptionSchema.index({ hospitalId: 1, visitId: 1, createdAt: -1 });
// One open draft per visit (a new version is also a draft of that visit).
PrescriptionSchema.index({ hospitalId: 1, visitId: 1 }, { unique: true, partialFilterExpression: { status: 'draft' }, name: 'one_draft_per_visit' });
PrescriptionSchema.index({ hospitalId: 1, rxNumber: 1, version: 1 }, { unique: true, partialFilterExpression: { rxNumber: { $type: 'string' }, status: { $in: ['final', 'superseded'] } }, name: 'rx_number_version' });
PrescriptionSchema.index({ verifyCode: 1 }, { unique: true, partialFilterExpression: { verifyCode: { $type: 'string' } }, name: 'verify_code' });

export default mongoose.models.ClinicPrescription || mongoose.model('ClinicPrescription', PrescriptionSchema);
