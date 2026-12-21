import { Schema } from 'mongoose';

/**
 * Multi-tenant guard for clinic collections.
 *
 * Every clinic document carries `hospitalId` (the clinic). This plugin makes
 * any query, update, delete, count or aggregate that does NOT filter on
 * hospitalId throw, so one clinic can never read or change another clinic's
 * data by mistake. Saving a new document without hospitalId fails too.
 *
 * Code that truly needs to cross clinics (migrations, the reminder worker
 * scanning due jobs) must say so explicitly with `.setOptions({ crossTenant: true })`
 * (or `{ crossTenant: true }` as aggregate options).
 */
export class TenantScopeError extends Error {
    constructor(op: string, model: string) {
        super(`Clinic query without hospitalId refused (${model}.${op})`);
        this.name = 'TenantScopeError';
    }
}

const QUERY_OPS = [
    'find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace',
    'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
    'countDocuments', 'distinct',
] as const;

/** True when a filter pins hospitalId to a concrete value (not $exists / $ne tricks). */
export const filterHasTenant = (filter: any): boolean => {
    if (!filter || typeof filter !== 'object') return false;
    if ('hospitalId' in filter) {
        const v = filter.hospitalId;
        if (v === undefined || v === null) return false;
        if (typeof v === 'object' && !(v as any)._bsontype && !Array.isArray(v)) {
            // Operator object: only $eq and $in pin the tenant.
            if ('$eq' in v) return v.$eq != null;
            if ('$in' in v) return Array.isArray(v.$in) && v.$in.length > 0 && v.$in.every((x: any) => x != null);
            return false;
        }
        return true;
    }
    // { $and: [ { hospitalId }, ... ] } also counts.
    if (Array.isArray(filter.$and)) return filter.$and.some(filterHasTenant);
    return false;
};

const updateTouchesTenant = (update: any): boolean => {
    if (Array.isArray(update)) return true; // pipeline updates are not used on clinic data
    if ('hospitalId' in update) return true;
    return Object.keys(update).some((k) => k.startsWith('$') && update[k] && typeof update[k] === 'object'
        && 'hospitalId' in update[k] && k !== '$setOnInsert');
};

export const tenantPlugin = (schema: Schema) => {
    if (!schema.path('hospitalId')) {
        // No single-field index here: each model declares compound indexes that start with hospitalId.
        schema.add({ hospitalId: { type: Schema.Types.ObjectId, ref: 'Hospital', required: true } });
    } else {
        (schema.path('hospitalId') as any).required(true);
    }

    for (const op of QUERY_OPS) {
        schema.pre(op as any, function (this: any) {
            if (this.getOptions?.().crossTenant) return;
            if (!filterHasTenant(this.getFilter())) {
                throw new TenantScopeError(op, this.model?.modelName || 'unknown');
            }
            // An update may never move a document to another clinic.
            const update = this.getUpdate?.();
            if (update && updateTouchesTenant(update)) {
                throw new Error('hospitalId cannot be changed');
            }
        });
    }

    schema.pre('aggregate', function (this: any) {
        if (this.options?.crossTenant) return;
        const first = this.pipeline()[0];
        if (!first || !first.$match || !filterHasTenant(first.$match)) {
            throw new TenantScopeError('aggregate', this._model?.modelName || 'unknown');
        }
    });

    schema.pre('insertMany', function (this: any, docs: any) {
        const list = Array.isArray(docs) ? docs : [docs];
        if (list.some((d: any) => !d || d.hospitalId == null)) {
            throw new TenantScopeError('insertMany', this.modelName || 'unknown');
        }
    });

    // A document's clinic never changes after it is created.
    schema.pre('save', function (this: any) {
        if (!this.isNew && this.isModified('hospitalId')) {
            throw new Error('hospitalId cannot be changed');
        }
    });
};

export default tenantPlugin;
