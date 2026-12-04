import mongoose, { Schema, Document } from 'mongoose';

/**
 * A doctor/clinic Pillora reaches out to on WhatsApp (sales outreach, admin panel
 * > Sales leads). Not a patient and not a hospital account.
 *
 * Collection: sales_leads. Field names follow the rest of the codebase
 * (camelCase); the matching spec names are noted next to each field.
 */
export const SALES_LEAD_STATUSES = ['new', 'sent', 'interested', 'warm', 'opted_out', 'booked'] as const;
export type SalesLeadStatus = typeof SALES_LEAD_STATUSES[number];

export interface ISalesLead extends Document {
    name: string;
    clinicName?: string;            // clinic_name
    city?: string;
    /** Digits with country code, no '+', e.g. 919876543210. Unique. */
    phone: string;
    source?: string;
    status: SalesLeadStatus;
    lastSentAt?: Date;              // last_sent_at: when the demo invite went out
    followupSentAt?: Date;          // followup_sent_at
    lastReplyText?: string;         // last_reply_text
    lastReplyAt?: Date;             // last_reply_at
    notes?: string;
    /** Waiting in the send queue: which template to send next. */
    queuedKind?: 'invite' | 'followup' | null;
    queuedAt?: Date;
    /** Last send error from the WhatsApp API (no automatic retry). */
    lastError?: string;
    lastErrorAt?: Date;
    /** A typed reply the admin hasn't opened yet (in-app indicator). */
    unreadReply?: boolean;
    createdAt?: Date;
    updatedAt?: Date;
}

const SalesLeadSchema = new Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 120 },
        clinicName: { type: String, trim: true, maxlength: 160 },
        city: { type: String, trim: true, maxlength: 80 },
        phone: { type: String, required: true, unique: true, match: /^\d{8,15}$/ },
        source: { type: String, trim: true, maxlength: 60, default: 'csv_import' },
        status: { type: String, enum: SALES_LEAD_STATUSES, default: 'new', index: true },
        lastSentAt: { type: Date },
        followupSentAt: { type: Date },
        lastReplyText: { type: String, maxlength: 2000 },
        lastReplyAt: { type: Date },
        notes: { type: String, maxlength: 4000 },
        queuedKind: { type: String, enum: ['invite', 'followup', null], default: null },
        queuedAt: { type: Date },
        lastError: { type: String, maxlength: 1000 },
        lastErrorAt: { type: Date },
        unreadReply: { type: Boolean, default: false },
    },
    { collection: 'sales_leads', timestamps: true }
);

SalesLeadSchema.index({ queuedKind: 1, queuedAt: 1 });
SalesLeadSchema.index({ status: 1, lastSentAt: 1 });
SalesLeadSchema.index({ createdAt: -1 });

export default mongoose.models.SalesLead as mongoose.Model<ISalesLead>
    || mongoose.model<ISalesLead>('SalesLead', SalesLeadSchema);
