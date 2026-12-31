/**
 * Run pending migrations against MONGO_URI (or MONGODB_URI), database MONGO_DB_NAME
 * (default e-pharmacy, the same as the app).
 *   npm run migrate              run pending
 *   npm run migrate -- --list    list status only
 * Prints the database name and asks for --yes before touching a non-local database.
 */
import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
import mongoose from 'mongoose';
import { MIGRATIONS, pendingMigrations, runMigrations } from '../migrations';

const main = async () => {
    const uri = process.env.MIGRATE_MONGO_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) throw new Error('Set MIGRATE_MONGO_URI (or MONGO_URI)');
    // Same database name rule as the app (src/app.ts connectDB).
    await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME || 'e-pharmacy' });
    const db = mongoose.connection.db!.databaseName;
    const host = mongoose.connection.host;
    const local = /^(localhost|127\.0\.0\.1)$/.test(host);
    console.log(`Database: ${db} on ${local ? host : 'remote cluster'}`);

    const pending = await pendingMigrations();
    console.log(`${MIGRATIONS.length - pending.length} done, ${pending.length} pending: ${pending.map((m) => m.name).join(', ') || 'none'}`);
    if (process.argv.includes('--list') || pending.length === 0) return;
    if (!local && !process.argv.includes('--yes')) {
        console.log('Remote database: re-run with --yes to apply.');
        return;
    }
    await runMigrations();
};

main().then(() => mongoose.disconnect()).catch(async (e) => {
    console.error(`Migration failed: ${e?.name || 'Error'}: ${e?.message || ''}`);
    await mongoose.disconnect();
    process.exit(1);
});
