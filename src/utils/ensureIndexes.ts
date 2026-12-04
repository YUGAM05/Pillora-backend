import mongoose from 'mongoose';

/**
 * Builds the indexes every Mongoose schema declares (unique, TTL, lookups).
 *
 * Why this exists: app.ts sets `bufferCommands: false` before connecting, so
 * Mongoose's automatic index build (which runs when each model is compiled,
 * before the connection is open) fails silently. Without this, unique indexes
 * (Session.sessionId, WhatsAppMessage.wamid, UsageMonth hospital+month, ...)
 * and TTL clean-ups (old sessions, OTPs, WhatsApp events) never exist.
 *
 * Uses createIndexes(): it only adds missing indexes and never drops one.
 * Runs once per process; a failure (e.g. duplicate values blocking a unique
 * index) is logged and retried on the next cold start, never fatal.
 */
export interface IndexBuildResult {
    model: string;
    ok: boolean;
    error?: string;
}

let running: Promise<IndexBuildResult[]> | null = null;

export const buildAllIndexes = async (): Promise<IndexBuildResult[]> => {
    const names = mongoose.modelNames();
    const results = await Promise.all(
        names.map(async (name): Promise<IndexBuildResult> => {
            const model = mongoose.model(name);
            if (!model.schema.indexes().length) return { model: name, ok: true };
            try {
                await model.createIndexes();
                return { model: name, ok: true };
            } catch (err: any) {
                return { model: name, ok: false, error: err?.message || String(err) };
            }
        })
    );
    return results;
};

/**
 * On Vercel the function is frozen as soon as the response is sent, so a
 * plain background promise never finishes. waitUntil keeps the function
 * alive until it settles (no-op outside Vercel).
 */
const keepAlive = (p: Promise<unknown>) => {
    try {
        const ctx = (globalThis as any)[Symbol.for('@vercel/request-context')]?.get?.();
        if (ctx?.waitUntil) ctx.waitUntil(p);
    } catch { /* not on Vercel */ }
};

/** Once per process, in the background. Safe to call on every connection. */
export const ensureIndexesOnce = (): Promise<IndexBuildResult[]> => {
    if (!running) {
        const started = Date.now();
        running = buildAllIndexes().then((results) => {
            const failed = results.filter((r) => !r.ok);
            if (failed.length) {
                for (const f of failed) console.error(`[DB] Index build failed for ${f.model}: ${f.error}`);
                running = null; // try again on the next connection / cold start
            } else {
                console.log(`[DB] Indexes checked for ${results.length} models in ${Date.now() - started} ms`);
            }
            return results;
        });
        keepAlive(running);
    }
    return running;
};
