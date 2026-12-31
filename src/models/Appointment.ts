import mongoose, { Schema, Document } from 'mongoose';

export interface IAppointment extends Document {
    patient: mongoose.Types.ObjectId;
    doctor: mongoose.Types.ObjectId;
    hospital: mongoose.Types.ObjectId;
    slot: mongoose.Types.ObjectId;
    slotTime: Date;
    status: 'pending' | 'confirmed' | 'checked-in' | 'in-consultation' | 'completed' | 'cancelled' | 'no-show';
    // Payment status enum — forward-compatible with gateway integration.
    // 'pending' kept as legacy alias for 'unpaid' (existing documents remain valid).
    // 'failed' kept for legacy compatibility.
    // paymentSource distinguishes manual staff entry from future gateway webhooks.
    paymentStatus: 'unpaid' | 'partial' | 'paid' | 'waived' | 'pending' | 'failed';
    paymentSource: 'manual' | 'gateway';
    // How the appointment was made. Optional: older documents don't have it.
    bookingSource?: 'ai_call' | 'online' | 'walk_in' | 'staff';
    paymentUpdatedAt?: Date;
    paymentUpdatedBy?: mongoose.Types.ObjectId;
    bookingDate: Date;
    notes?: string;
    prescriptionUrl?: string;
    prescriptionBase64?: string;
    prescriptionUploadedAt?: Date;
    invoiceUrl?: string;
    tokenNumber?: number;
    patientName?: string;
    patientPhone?: string;
    patientEmail?: string;
    patientAge?: number;
    doctorName?: string;
    hospitalName?: string;
    consultationFee?: number;
    advanceRequired?: number;
    advancePaid?: number;
    balanceDue?: number;
    balancePaid?: number;
    appointmentDate?: string;
    appointmentTime?: string;
    reminder24hSent?: boolean;
    reminder2hSent?: boolean;
    // true while this appointment occupies one seat of its slot (slot.booked_count).
    // Missing on older documents; see utils/slotBooking.ts releaseSeat for how those are treated.
    slotSeatHeld?: boolean;
    // Clinic module (queue): link to the clinic patient record and visit, arrival token, times.
    patientRecordId?: mongoose.Types.ObjectId;
    visitId?: mongoose.Types.ObjectId;
    clinicToken?: number;
    checkedInAt?: Date;
    consultStartedAt?: Date;
    completedAt?: Date;
    noShowAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
}

const AppointmentSchema: Schema = new Schema({
    patient: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    doctor: { type: Schema.Types.ObjectId, ref: 'Doctor', required: true },
    hospital: { type: Schema.Types.ObjectId, ref: 'Hospital', required: true },
    slot: { type: Schema.Types.ObjectId, ref: 'Slot', required: true },
    slotTime: { type: Date, required: true },
    status: {
        type: String,
        // 'no-show' is set only from the clinic queue screen.
        enum: ['pending', 'confirmed', 'checked-in', 'in-consultation', 'completed', 'cancelled', 'no-show'],
        default: 'pending'
    },
    paymentStatus: {
        type: String,
        // 'unpaid'/'partial'/'paid'/'waived'/'refunded' — canonical values.
        // 'pending'/'failed' — legacy values kept for backward compat with existing documents.
        enum: ['unpaid', 'partial', 'paid', 'waived', 'refunded', 'pending', 'failed'],
        default: 'unpaid'
    },
    // Source field: allows future gateway webhook to override without schema rewrite.
    paymentSource: {
        type: String,
        enum: ['manual', 'gateway'],
        default: 'manual'
    },
    // How the appointment was made ('ai_call' = booked by the AI phone receptionist).
    // No default, so existing appointments are unchanged.
    bookingSource: {
        type: String,
        enum: ['ai_call', 'online', 'walk_in', 'staff']
    },
    paymentUpdatedAt: { type: Date },
    paymentUpdatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    bookingDate: { type: Date, default: Date.now },
    notes: { type: String },
    prescriptionUrl: { type: String },
    prescriptionBase64: { type: String },
    prescriptionUploadedAt: { type: Date },
    invoiceUrl: { type: String },
    tokenNumber: { type: Number },
    patientName: { type: String },
    patientPhone: { type: String },
    patientEmail: { type: String },
    patientAge: { type: Number },
    doctorName: { type: String },
    hospitalName: { type: String },
    consultationFee: { type: Number },
    advanceRequired: { type: Number, default: 0 },
    advancePaid: { type: Number, default: 0 },
    balanceDue: { type: Number, default: 0 },
    balancePaid: { type: Number, default: 0 },
    appointmentDate: { type: String },
    appointmentTime: { type: String },
    reminder24hSent: { type: Boolean, default: false },
    reminder2hSent: { type: Boolean, default: false },
    slotSeatHeld: { type: Boolean },
    // Clinic module (queue). All optional, so older appointments are unchanged.
    patientRecordId: { type: Schema.Types.ObjectId, ref: 'ClinicPatient' },
    visitId: { type: Schema.Types.ObjectId, ref: 'ClinicVisit' },
    clinicToken: { type: Number },
    checkedInAt: { type: Date },
    consultStartedAt: { type: Date },
    completedAt: { type: Date },
    noShowAt: { type: Date }
}, { timestamps: true });

// Clinic queue: a clinic's appointments for a day.
AppointmentSchema.index({ hospital: 1, slotTime: 1 });

export default mongoose.model<IAppointment>('Appointment', AppointmentSchema);
