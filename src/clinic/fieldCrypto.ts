import crypto from 'crypto';
import { Schema } from 'mongoose';

/**
 * App-level encryption for sensitive patient fields (DPDP: encrypt at rest on
 * top of Atlas disk encryption).
 *
 * - AES-256-GCM, random 12-byte IV per value, auth tag checked on decrypt.
 * - Key: CLINIC_DATA_KEY = 32 random bytes, base64 (`openssl rand -base64 32`).
 *   There is NO fallback key: without it the clinic module refuses to run
 *   (clinicReady() -> 503) instead of storing data with a key from source code.
 * - Stored form: "enc:v1:<base64 iv|tag|ciphertext>" for strings and
 *   "enc:j1:..." for objects/arrays (JSON). Anything else is treated as plain
 *   text, so a field can be switched to encrypted later without a big-bang migration.
 * - lookupHash(): keyed HMAC for exact-match search on an encrypted or sensitive
 *   value (e.g. mobile), so the plain value never needs an index.
 */
export class ClinicConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ClinicConfigError';
    }
}

const PREFIX_STR = 'enc:v1:';
const PREFIX_JSON = 'enc:j1:';

let cachedKey: Buffer | null = null;
let cachedFrom: string | undefined;

const dataKey = (): Buffer => {
    const raw = process.env.CLINIC_DATA_KEY;
    if (cachedKey && cachedFrom === raw) return cachedKey;
    if (!raw) throw new ClinicConfigError('CLINIC_DATA_KEY is not set');
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new ClinicConfigError('CLINIC_DATA_KEY must be 32 bytes, base64-encoded');
    cachedKey = key;
    cachedFrom = raw;
    return key;
};

/** Separate sub-keys so the lookup HMAC never reuses the encryption key directly. */
const subKey = (label: string) => crypto.createHmac('sha256', dataKey()).update(label).digest();

/** True when CLINIC_DATA_KEY is present and valid. */
export const clinicCryptoReady = (): boolean => {
    try { dataKey(); return true; } catch { return false; }
};

export const isEncrypted = (v: unknown): boolean =>
    typeof v === 'string' && (v.startsWith(PREFIX_STR) || v.startsWith(PREFIX_JSON));

const seal = (plain: string): string => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', subKey('enc:v1'), iv);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
};

const open = (b64: string): string => {
    const buf = Buffer.from(b64, 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', subKey('enc:v1'), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
};

/** Encrypt a value. null/undefined/'' stay as they are; already-encrypted values are left alone. */
export const encryptValue = (v: any): any => {
    if (v === null || v === undefined || v === '') return v;
    if (isEncrypted(v)) return v;
    if (typeof v === 'string') return PREFIX_STR + seal(v);
    return PREFIX_JSON + seal(JSON.stringify(v));
};

/** Decrypt a value. Plain (unencrypted) values are returned unchanged. Tampered data throws. */
export const decryptValue = (v: any): any => {
    if (typeof v !== 'string') return v;
    if (v.startsWith(PREFIX_STR)) return open(v.slice(PREFIX_STR.length));
    if (v.startsWith(PREFIX_JSON)) return JSON.parse(open(v.slice(PREFIX_JSON.length)));
    return v;
};

/** Deterministic keyed hash for exact lookups (normalise the input first). */
export const lookupHash = (value: string): string =>
    crypto.createHmac('sha256', subKey('lookup:v1')).update(value).digest('hex');

/** Random URL-safe token for patient links, plus the hash we store. */
export const newLinkToken = (): { token: string; tokenHash: string } => {
    const token = crypto.randomBytes(32).toString('base64url');
    return { token, tokenHash: hashLinkToken(token) };
};
export const hashLinkToken = (token: string): string =>
    crypto.createHash('sha256').update(token).digest('hex');

// ─── Mongoose plugin ────────────────────────────────────────────────────────

const UPDATE_OPS = ['findOneAndUpdate', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndReplace'] as const;
const READ_OPS = ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'findOneAndReplace'] as const;

const decryptPlain = (obj: any, fields: string[]) => {
    if (!obj || typeof obj !== 'object') return;
    for (const f of fields) if (f in obj) obj[f] = decryptValue(obj[f]);
};

const encryptUpdate = (update: any, fields: string[]) => {
    if (!update || typeof update !== 'object') return;
    for (const f of fields) {
        if (f in update && !f.startsWith('$')) update[f] = encryptValue(update[f]);
        for (const op of ['$set', '$setOnInsert']) {
            if (update[op] && f in update[op]) update[op][f] = encryptValue(update[op][f]);
        }
    }
};

/**
 * encryptedFields(schema, { fields: ['address', 'allergies', ...] })
 * Top-level paths only. Use type String for text and Schema.Types.Mixed for objects.
 *
 * - save / update: values are encrypted before they reach MongoDB.
 * - load (hydrated or .lean()): values are decrypted, so controllers see plain text.
 * - Filters can't match encrypted fields; use a lookupHash() field for exact search.
 */
export const encryptedFields = (schema: Schema, opts: { fields: string[] }) => {
    const fields = opts.fields;

    schema.pre('save', function (this: any) {
        for (const f of fields) {
            if (this.isModified(f)) {
                const v = this.get(f, null, { getters: false });
                if (!isEncrypted(v)) this.set(f, encryptValue(v));
            }
        }
    });
    // Give the caller back plain values after saving.
    schema.post('save', function (this: any) {
        for (const f of fields) {
            if (this._doc && f in this._doc) this._doc[f] = decryptValue(this._doc[f]);
        }
    });
    // Hydrated documents: decrypt in place without marking the path modified.
    schema.post('init', function (this: any) {
        for (const f of fields) {
            if (this._doc && f in this._doc) this._doc[f] = decryptValue(this._doc[f]);
        }
    });

    for (const op of UPDATE_OPS) {
        schema.pre(op as any, function (this: any) {
            const update = this.getUpdate?.();
            encryptUpdate(update, fields);
        });
    }

    for (const op of READ_OPS) {
        schema.post(op as any, function (this: any, res: any) {
            if (!this.mongooseOptions?.().lean) return; // hydrated docs went through 'init'
            if (Array.isArray(res)) res.forEach((r) => decryptPlain(r, fields));
            else decryptPlain(res, fields);
        });
    }

    schema.pre('insertMany', function (this: any, docs: any) {
        const list = Array.isArray(docs) ? docs : [docs];
        for (const d of list) {
            if (!d || typeof d !== 'object') continue;
            const target = d._doc || d;
            for (const f of fields) if (f in target) target[f] = encryptValue(target[f]);
        }
    });
};
