/**
 * Builds every index the Mongoose schemas declare (createIndexes: adds missing
 * indexes, never drops any). The app also does this by itself after it
 * connects (utils/ensureIndexes.ts); this script is for doing it once, on
 * purpose, and seeing the result.
 *
 * Run `npm run check:indexes -- --dups` FIRST: it shows which unique indexes
 * are blocked by duplicate values and how many old documents each new TTL
 * index will delete straight away.
 *
 *   npm run build:indexes -- --yes
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
import mongoose from 'mongoose';
import { buildAllIndexes } from '../utils/ensureIndexes';

mongoose.set('autoIndex', false);

const run = async () => {
    if (!process.argv.includes('--yes')) {
        console.log('This adds indexes to the database (and new TTL indexes delete expired documents).');
        console.log('Check first with: npm run check:indexes -- --dups');
        console.log('Then run again with --yes.');
        process.exit(1);
    }
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGO_URI is not set');
    const dir = path.resolve(__dirname, '../models');
    for (const f of fs.readdirSync(dir)) if (/\.(ts|js)$/.test(f) && !f.endsWith('.d.ts')) require(path.join(dir, f));

    await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME || 'e-pharmacy', autoIndex: false });
    console.log(`Database: ${mongoose.connection.name}`);
    const results = await buildAllIndexes();
    for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.model}${r.error ? `: ${r.error}` : ''}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(failed ? `\n${failed} model(s) failed (see above).` : '\nAll indexes built.');
    await mongoose.disconnect();
    process.exit(failed ? 1 : 0);
};

run().catch(async (e) => {
    console.error('Index build failed:', e?.message || e);
    await mongoose.disconnect().catch(() => {});
    process.exit(2);
});
