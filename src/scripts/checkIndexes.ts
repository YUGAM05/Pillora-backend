/**
 * READ-ONLY: compares the indexes every Mongoose schema declares with the
 * indexes that actually exist in the database. Writes nothing (autoIndex and
 * autoCreate are switched off before any model loads; only listIndexes and,
 * with --dups, aggregate are used).
 *
 *   npm run check:indexes             report missing / different indexes
 *   npm run check:indexes -- --dups   also count duplicate values that would
 *                                     make a missing unique index fail to build
 *
 * Uses MONGO_URI from .env (database e-pharmacy, or MONGO_DB_NAME).
 * Exit code 1 when an index is missing or different.
 */
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
import mongoose from 'mongoose';

mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

type Spec = { key: Record<string, any>; unique?: boolean; sparse?: boolean; expireAfterSeconds?: number; partialFilterExpression?: any };

const keyId = (key: Record<string, any>) => JSON.stringify(Object.entries(key));
const sameOptions = (want: Spec, have: any) =>
    !!want.unique === !!have.unique &&
    !!want.sparse === !!have.sparse &&
    (want.expireAfterSeconds ?? null) === (have.expireAfterSeconds ?? null) &&
    JSON.stringify(want.partialFilterExpression ?? null) === JSON.stringify(have.partialFilterExpression ?? null);
const describe = (s: any) =>
    `${JSON.stringify(s.key)}${s.unique ? ' unique' : ''}${s.sparse ? ' sparse' : ''}${s.expireAfterSeconds != null ? ` ttl=${s.expireAfterSeconds}s` : ''}`;

const loadModels = () => {
    const dir = path.resolve(__dirname, '../models');
    for (const f of fs.readdirSync(dir)) {
        if (/\.(ts|js)$/.test(f) && !f.endsWith('.d.ts')) require(path.join(dir, f));
    }
};

/** How many values appear more than once for a unique index (respects sparse). */
const countDuplicates = async (coll: any, spec: Spec): Promise<{ groups: number; sample: any[] }> => {
    const fields = Object.keys(spec.key);
    const match: any = {};
    if (spec.sparse) for (const f of fields) match[f] = { $exists: true };
    if (spec.partialFilterExpression) Object.assign(match, spec.partialFilterExpression);
    const groupId: any = {};
    fields.forEach((f, i) => { groupId[`k${i}`] = `$${f}`; });
    const rows = await coll.aggregate([
        { $match: match },
        { $group: { _id: groupId, n: { $sum: 1 } } },
        { $match: { n: { $gt: 1 } } },
        { $sort: { n: -1 } },
    ], { allowDiskUse: true }).toArray();
    return { groups: rows.length, sample: rows.slice(0, 3).map((r: any) => ({ value: r._id, count: r.n })) };
};

const run = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGO_URI is not set');
    const withDups = process.argv.includes('--dups');
    loadModels();
    await mongoose.connect(uri, { dbName: process.env.MONGO_DB_NAME || 'e-pharmacy', autoIndex: false, autoCreate: false });
    const db = mongoose.connection.db!;
    console.log(`Database: ${db.databaseName}\n`);

    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c: any) => c.name));
    let problems = 0;

    for (const name of mongoose.modelNames().sort()) {
        const model = mongoose.model(name);
        const collName = model.collection.collectionName;
        const wanted: Spec[] = model.schema.indexes().map(([key, opts]: any) => ({ key, ...opts }));
        if (!wanted.length) continue;

        if (!existing.has(collName)) {
            console.log(`- ${name} (${collName}): collection does not exist yet`);
            continue;
        }
        const actual: any[] = await db.collection(collName).listIndexes().toArray();
        const byKey = new Map(actual.map((i) => [keyId(i.key), i]));
        const lines: string[] = [];
        for (const w of wanted) {
            const have = byKey.get(keyId(w.key));
            if (!have) {
                problems++;
                let line = `   MISSING   ${describe(w)}`;
                if (withDups && w.unique) {
                    const d = await countDuplicates(db.collection(collName), w);
                    line += d.groups ? `  ⚠ ${d.groups} duplicate value(s), e.g. ${JSON.stringify(d.sample)}` : '  (no duplicates, safe to build)';
                }
                // A new TTL index deletes every already-expired document right away.
                if (w.expireAfterSeconds != null && Object.keys(w.key).length === 1) {
                    const field = Object.keys(w.key)[0];
                    const cutoff = new Date(Date.now() - w.expireAfterSeconds * 1000);
                    const expired = await db.collection(collName).countDocuments({ [field]: { $lt: cutoff } });
                    line += `  (building it deletes ${expired} doc(s) with ${field} before ${cutoff.toISOString().slice(0, 10)})`;
                }
                lines.push(line);
            } else if (!sameOptions(w, have)) {
                problems++;
                lines.push(`   DIFFERENT want ${describe(w)}  /  have ${describe(have)} (name ${have.name})`);
            }
        }
        const count = await db.collection(collName).estimatedDocumentCount();
        console.log(`${lines.length ? '✗' : '✓'} ${name} (${collName}, ~${count} docs): ${wanted.length} declared, ${actual.length - 1} built`);
        lines.forEach((l) => console.log(l));
    }

    console.log(`\n${problems ? `${problems} index problem(s) found.` : 'All declared indexes exist.'}`);
    await mongoose.disconnect();
    process.exit(problems ? 1 : 0);
};

run().catch(async (e) => {
    console.error('Index check failed:', e?.message || e);
    await mongoose.disconnect().catch(() => {});
    process.exit(2);
});
