import mongoose, { Schema } from 'mongoose';
import tenantPlugin from '../tenantPlugin';
import { encryptedFields } from '../fieldCrypto';
import { lockRecords } from '../immutable';

/**
 * Money in (payment) or out (refund) against an invoice. Written once, never
 * changed or deleted: a wrong entry is put right with a refund. The collection
 * report reads only this collection.
 */
const PaymentSchema = new Schema({
    invoiceId: { type: Schema.Types.ObjectId, required: true },
    patientId: { type: Schema.Types.ObjectId, required: true },
    doctorId: { type: Schema.Types.ObjectId, ref: 'Doctor' },   // copied from the invoice, for reports
    kind: { type: String, enum: ['payment', 'refund'], required: true },
    mode: { type: String, enum: ['cash', 'upi', 'card', 'online', 'other'], required: true },
    amountPaise: { type: Number, required: true, min: 1 },
    reference: { type: String, trim: true, maxlength: 60 },     // UPI / card reference number
    reason: { type: String },                                   // refunds (encrypted)
    gateway: { type: String, enum: ['none', 'razorpay'], default: 'none' },
    gatewayRef: { type: String },
    receivedAt: { type: Date, required: true },
    dateKey: { type: String, required: true },                  // "2026-12-21" (India time), for the day report
    receivedBy: { type: Schema.Types.ObjectId, ref: 'User' },
}, { collection: 'clinic_payments', timestamps: true });

lockRecords(PaymentSchema, 'A payment', []);
PaymentSchema.plugin(tenantPlugin);
PaymentSchema.plugin(encryptedFields, { fields: ['reason'] });
PaymentSchema.index({ hospitalId: 1, receivedAt: -1 });
PaymentSchema.index({ hospitalId: 1, dateKey: 1, doctorId: 1 });
PaymentSchema.index({ hospitalId: 1, invoiceId: 1, receivedAt: 1 });
PaymentSchema.index({ hospitalId: 1, gateway: 1, gatewayRef: 1 }, { unique: true, partialFilterExpression: { gatewayRef: { $type: 'string' } } });

export default mongoose.models.ClinicPayment || mongoose.model('ClinicPayment', PaymentSchema);
