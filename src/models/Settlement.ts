import mongoose, { Schema, Document } from 'mongoose';

export interface ISettlementTimeline {
    status: string;
    timestamp: Date;
    note?: string;
}

export interface ISettlementAudit {
    performedBy?: mongoose.Types.ObjectId;
    action: string;
    previousStatus: string;
    newStatus: string;
    notes?: string;
    timestamp: Date;
}

export interface ISettlement extends Document {
    settlementId: string; // SET-YYYYMMDD-XXXX
    hospitalId: mongoose.Types.ObjectId;
    status: 'Pending' | 'Processing' | 'Settled' | 'Failed' | 'Reversed' | 'Waiting for Razorpay Settlement' | 'Ready for Settlement' | 'Payment Initiated' | 'Awaiting Hospital Confirmation' | 'Settlement Completed' | 'On Hold' | 'Under Review';
    startDate?: Date;
    endDate?: Date;
    advanceCount?: number;
    grossCollection: number;
    razorpayCharges: number;
    gstCharges: number;
    netAmount: number;
    deductionAmount?: number; // hospital-cancellation charges taken from this payout (see HospitalDeduction)
    deductionIds?: mongoose.Types.ObjectId[];
    transferDate?: Date;
    transferMethod?: 'NEFT' | 'RTGS' | 'IMPS' | 'UPI';
    utrNumber?: string;
    notes?: string;
    confirmationDate?: Date;
    eligibleDate: Date;
    paymentIds: mongoose.Types.ObjectId[];
    appointmentIds: mongoose.Types.ObjectId[];
    timeline: ISettlementTimeline[];
    auditLogs: ISettlementAudit[];
    createdAt: Date;
    updatedAt: Date;
}

const SettlementTimelineSchema = new Schema({
    status: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
    note: { type: String }
}, { _id: false });

const SettlementAuditSchema = new Schema({
    performedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    action: { type: String, required: true },
    previousStatus: { type: String, required: true },
    newStatus: { type: String, required: true },
    notes: { type: String },
    timestamp: { type: Date, default: Date.now }
}, { _id: false });

const SettlementSchema: Schema = new Schema({
    // sparse: 4 legacy settlements (June 2026, status pending_settlement) have no
    // settlementId; a plain unique index counts them as duplicate nulls and can't be built.
    settlementId: { type: String, required: true, unique: true, sparse: true },
    hospitalId: { type: Schema.Types.ObjectId, ref: 'Hospital', required: true },
    status: { 
        type: String, 
        enum: [
            'Pending', 
            'Processing', 
            'Settled', 
            'Failed', 
            'Reversed',
            'Waiting for Razorpay Settlement', 
            'Ready for Settlement', 
            'Payment Initiated', 
            'Awaiting Hospital Confirmation', 
            'Settlement Completed', 
            'On Hold', 
            'Under Review'
        ],
        default: 'Pending',
        required: true 
    },
    startDate: { type: Date },
    endDate: { type: Date },
    advanceCount: { type: Number, default: 0 },
    grossCollection: { type: Number, required: true, default: 0 },
    razorpayCharges: { type: Number, required: true, default: 0 },
    gstCharges: { type: Number, required: true, default: 0 },
    netAmount: { type: Number, required: true, default: 0 },
    deductionAmount: { type: Number, default: 0 },
    deductionIds: [{ type: Schema.Types.ObjectId, ref: 'HospitalDeduction' }],
    transferDate: { type: Date },
    transferMethod: { type: String, enum: ['NEFT', 'RTGS', 'IMPS', 'UPI'] },
    utrNumber: { type: String },
    notes: { type: String },
    confirmationDate: { type: Date },
    eligibleDate: { type: Date, required: true },
    paymentIds: [{ type: Schema.Types.ObjectId, ref: 'Payment' }],
    appointmentIds: [{ type: Schema.Types.ObjectId, ref: 'Appointment' }],
    timeline: [SettlementTimelineSchema],
    auditLogs: [SettlementAuditSchema]
}, { timestamps: true });

export default mongoose.model<ISettlement>('Settlement', SettlementSchema);
