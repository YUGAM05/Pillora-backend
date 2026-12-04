import mongoose, { Schema, Document } from 'mongoose';

/**
 * Outreach templates sent per India day (collection: sales_daily_counts).
 * A slot is reserved atomically before each send ($inc only while below the
 * cap), so two workers running at once can never go over SALES_DAILY_CAP.
 * A failed send gives its slot back.
 */
export interface ISalesDailyCount extends Document {
    day: string; // YYYY-MM-DD in Asia/Kolkata
    sent: number;
}

const SalesDailyCountSchema = new Schema(
    {
        day: { type: String, required: true, unique: true },
        sent: { type: Number, default: 0 },
    },
    { collection: 'sales_daily_counts', timestamps: true }
);

// Old days are not needed after two months.
SalesDailyCountSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 3600 });

export default mongoose.models.SalesDailyCount as mongoose.Model<ISalesDailyCount>
    || mongoose.model<ISalesDailyCount>('SalesDailyCount', SalesDailyCountSchema);
