import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { encryptedFields } from '../fieldCrypto';
import { lockRecords } from '../immutable';

/**
 * A bill. Numbered INV/2026-27/000123 (per clinic, per financial year) when made.
 * Lines and totals never change after that; only the running money fields and
 * the status move as payments, refunds and a cancellation come in. Mistakes are
 * fixed by cancelling (with a reason) and billing again. Money is whole paise.
 */
export const INVOICE_ENCRYPTED = ['billTo', 'lines', 'notes', 'cancelReason'];
export const INVOICE_RUNNING = ['paidPaise', 'refundedPaise', 'duePaise', 'status', 'cancelledAt', 'cancelledBy', 'cancelReason', 'replacedById', 'lastSentAt', 'sendCount'];

const InvoiceSchema = new Schema({
    invoiceNumber: { type: String, required: true },
    fy: { type: String, required: true },                   // "2026-27"
    seq: { type: Number, required: true },
    invoiceDate: { type: Date, required: true },
    patientId: { type: Schema.Types.ObjectId, required: true },
    visitId: { type: Schema.Types.ObjectId },
    appointmentId: { type: Schema.Types.ObjectId },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },   // for collections by doctor
    billTo: { type: Schema.Types.Mixed },                  // { name, code, mobile } as at billing (encrypted)
    lines: { type: Schema.Types.Mixed },                   // Line[] (encrypted: what was done can be sensitive)
    notes: { type: String },
    gstEnabled: { type: Boolean, default: false },         // the clinic's setting when billed
    gstin: { type: String },
    subtotalPaise: { type: Number, required: true },
    discountPaise: { type: Number, default: 0 },
    discountPercent: { type: Number },
    taxablePaise: { type: Number, required: true },
    taxPaise: { type: Number, default: 0 },
    totalPaise: { type: Number, required: true },
    paidPaise: { type: Number, default: 0 },               // all payments in
    refundedPaise: { type: Number, default: 0 },           // all refunds out
    duePaise: { type: Number, required: true },
    status: { type: String, enum: ['issued', 'partially_paid', 'paid', 'cancelled'], default: 'issued' },
    cancelledAt: { type: Date },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancelReason: { type: String },
    replacesId: { type: Schema.Types.ObjectId },           // "cancel and bill again": the cancelled bill
    replacedById: { type: Schema.Types.ObjectId },
    lastSentAt: { type: Date },
    sendCount: { type: Number, default: 0 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_invoices', timestamps: true });

lockRecords(InvoiceSchema, 'An invoice', INVOICE_RUNNING, ['billTo', 'notes']);
InvoiceSchema.plugin(tenantPlugin);
InvoiceSchema.plugin(encryptedFields, { fields: INVOICE_ENCRYPTED });
InvoiceSchema.index({ hospitalId: 1, invoiceNumber: 1 }, { unique: true });
InvoiceSchema.index({ hospitalId: 1, invoiceDate: -1 });
InvoiceSchema.index({ hospitalId: 1, patientId: 1, invoiceDate: -1 });
InvoiceSchema.index({ hospitalId: 1, visitId: 1 }, { partialFilterExpression: { visitId: { $type: 'objectId' } } });
InvoiceSchema.index({ hospitalId: 1, appointmentId: 1 }, { partialFilterExpression: { appointmentId: { $type: 'objectId' } } });
InvoiceSchema.index({ hospitalId: 1, status: 1, invoiceDate: -1 });

export default mongoose.models.ClinicInvoice || mongoose.model('ClinicInvoice', InvoiceSchema);
