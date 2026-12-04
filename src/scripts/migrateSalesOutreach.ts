/**
 * Migration for WhatsApp sales outreach: creates the sales_leads, sales_messages,
 * sales_daily_counts and sales_locks collections and their indexes (unique
 * phone, unique whatsappMessageId, ...). Safe to run more than once.
 *
 * MongoDB has no schema migrations; Mongoose would also build these indexes on
 * first use, but running this first makes sure the unique indexes exist before
 * any lead is imported.
 *
 *   npm run migrate:sales            (uses MONGO_URI from .env, database e-pharmacy)
 */
import path from 'path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
import mongoose from 'mongoose';
import SalesLead from '../models/SalesLead';
import SalesMessage from '../models/SalesMessage';
import SalesDailyCount from '../models/SalesDailyCount';

const run = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGO_URI is not set');
    await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME || 'e-pharmacy' });
    console.log(`Connected to ${mongoose.connection.name}`);
    for (const model of [SalesLead, SalesMessage, SalesDailyCount] as mongoose.Model<any>[]) {
        await model.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
        await model.syncIndexes();
        const idx = await model.collection.indexes();
        console.log(`  ${model.collection.collectionName}: ${idx.map((i) => i.name).join(', ')}`);
    }
    await mongoose.connection.createCollection('sales_locks').catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
    console.log('  sales_locks: ready');
    await mongoose.disconnect();
    console.log('Sales outreach migration done.');
};

run().catch(async (e) => {
    console.error('Migration failed:', e?.message || e);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
