import mongoose, { Schema, Document } from 'mongoose';

/**
 * Log of every WhatsApp message to or from a sales lead (collection: sales_messages).
 * `whatsappMessageId` is unique, which is what makes the webhook idempotent:
 * Meta can deliver the same incoming message more than once.
 */
export interface ISalesMessage extends Document {
    lead: mongoose.Types.ObjectId;               // lead_id
    direction: 'out' | 'in';
    /** template | text | button | interactive | other */
    type: string;
    /** Template name for outgoing templates (pillora_demo_invite_v1, pillora_followup_v1). */
    template?: string;
    /** Message text, or the button's text for button taps. */
    body?: string;
    whatsappMessageId?: string;                   // whatsapp_message_id
    /** Outgoing: accepted | sent | delivered | read | failed | error | dry_run */
    status?: string;
    error?: string;
    createdAt?: Date;
}

const SalesMessageSchema = new Schema(
    {
        lead: { type: Schema.Types.ObjectId, ref: 'SalesLead', required: true },
        direction: { type: String, enum: ['out', 'in'], required: true },
        type: { type: String, required: true },
        template: { type: String },
        body: { type: String, maxlength: 4000 },
        whatsappMessageId: { type: String },
        status: { type: String },
        error: { type: String, maxlength: 1000 },
    },
    { collection: 'sales_messages', timestamps: { createdAt: true, updatedAt: false } }
);

SalesMessageSchema.index({ whatsappMessageId: 1 }, { unique: true, sparse: true });
SalesMessageSchema.index({ lead: 1, createdAt: 1 });
// Daily cap counts today's outgoing templates.
SalesMessageSchema.index({ direction: 1, type: 1, createdAt: -1 });

export default mongoose.models.SalesMessage as mongoose.Model<ISalesMessage>
    || mongoose.model<ISalesMessage>('SalesMessage', SalesMessageSchema);
