import { Schema } from 'mongoose';

/**
 * Money records never change after they are written, except for the few
 * running fields listed (an invoice's paid / due / status). Every update path
 * (query updates, document saves, replaces, deletes) goes through these hooks.
 */
export class ImmutableRecordError extends Error {
    constructor(what: string) { super(`${what} cannot be changed or deleted. Cancel or refund instead.`); this.name = 'ImmutableRecordError'; }
}

// $setOnInsert only counts when the update may insert (mongoose timestamps always add createdAt there).
const updatedKeys = (u: any, upsert: boolean): string[] => {
    if (!u) return [];
    if (Array.isArray(u)) return ['$pipeline'];
    const keys: string[] = [];
    for (const [k, v] of Object.entries(u)) {
        if (k === '$setOnInsert' && !upsert) continue;
        if (k.startsWith('$')) keys.push(...Object.keys(v as any).map((x) => x.split('.')[0]));
        else keys.push(k.split('.')[0]);
    }
    return keys;
};

/**
 * `erasable` fields may be overwritten only by a query run with the
 * `dpdpErase: true` option (a patient's DPDP deletion request), never otherwise.
 */
export const lockRecords = (schema: Schema, what: string, allowed: string[], erasable: string[] = []) => {
    const ok = new Set([...allowed, 'updatedAt']);
    const okErase = new Set([...erasable, 'updatedAt']);
    schema.pre(['updateOne', 'updateMany', 'findOneAndUpdate'], function (this: any) {
        const opts = this.getOptions() || {};
        const keys = updatedKeys(this.getUpdate(), !!opts.upsert);
        if (keys.length && keys.every((k) => ok.has(k))) return;
        if (opts.dpdpErase && erasable.length && keys.length && keys.every((k) => okErase.has(k))) return;
        throw new ImmutableRecordError(what);
    });
    schema.pre(['replaceOne', 'findOneAndReplace'], function () { throw new ImmutableRecordError(what); });
    schema.pre(['deleteOne', 'deleteMany', 'findOneAndDelete'], { document: false, query: true }, function () { throw new ImmutableRecordError(what); });
    schema.pre('deleteOne', { document: true, query: false }, function () { throw new ImmutableRecordError(what); });
    schema.pre('save', function (this: any) {
        if (this.isNew) return;
        const changed = this.modifiedPaths().map((p: string) => p.split('.')[0]);
        if (changed.every((k: string) => ok.has(k))) return;
        throw new ImmutableRecordError(what);
    });
};
