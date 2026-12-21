import crypto from 'crypto';
import { v2 as cloudinary } from 'cloudinary';

/**
 * Private file storage for clinic files (reports, prescription/invoice PDFs,
 * signatures). Files are never public: callers get a short-lived signed URL.
 *
 * Drivers:
 *   cloudinary  Cloudinary "authenticated" delivery type (default; uses the existing account)
 *   memory      in-process, for tests only
 * An S3-compatible driver (Cloudflare R2 / AWS S3) can be added behind the same interface.
 */
export interface StoredObject {
    provider: string;
    key: string;
    bytes: number;
    mime: string;
    sha256: string;
}

export interface StorageProvider {
    name: string;
    put(opts: { folder: string; data: Buffer; mime: string }): Promise<StoredObject>;
    signedUrl(key: string, mime: string, ttlSeconds?: number): Promise<string>;
    /** The bytes (for embedding a signature or logo in a generated PDF). */
    read(key: string, mime: string): Promise<Buffer>;
    remove(key: string, mime: string): Promise<void>;
}

// ─── Upload validation ──────────────────────────────────────────────────────

// 4 MB per file: Vercel functions refuse request bodies over ~4.5 MB. The app
// shrinks large photos before upload; bigger PDFs need compressing first.
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

export const ALLOWED_TYPES: Record<string, { ext: string; check: (b: Buffer) => boolean }> = {
    'application/pdf': { ext: 'pdf', check: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
    'image/jpeg': { ext: 'jpg', check: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    'image/png': { ext: 'png', check: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
    'image/heic': {
        ext: 'heic',
        check: (b) => b.subarray(4, 8).toString('latin1') === 'ftyp'
            && ['heic', 'heix', 'mif1', 'msf1', 'hevc'].includes(b.subarray(8, 12).toString('latin1')),
    },
};

export type UploadCheck = { ok: true; mime: string } | { ok: false; reason: string };

/**
 * Check an upload by its first bytes (not its name or the browser's claim).
 * Returns the real MIME type when the file is allowed.
 */
export const validateUpload = (data: Buffer, claimedMime?: string, allowed = Object.keys(ALLOWED_TYPES)): UploadCheck => {
    if (!data || data.length === 0) return { ok: false, reason: 'The file is empty' };
    if (data.length > MAX_UPLOAD_BYTES) return { ok: false, reason: `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB` };
    const detected = allowed.find((m) => ALLOWED_TYPES[m]?.check(data));
    if (!detected) return { ok: false, reason: 'Only PDF, JPG, PNG or HEIC files can be uploaded' };
    if (claimedMime && claimedMime !== detected && !(claimedMime === 'image/heif' && detected === 'image/heic')) {
        return { ok: false, reason: 'The file type does not match its contents' };
    }
    return { ok: true, mime: detected };
};

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

// ─── Drivers ────────────────────────────────────────────────────────────────

const memoryStore = new Map<string, { data: Buffer; mime: string }>();

export const memoryStorage: StorageProvider = {
    name: 'memory',
    async put({ folder, data, mime }) {
        const key = `${folder}/${crypto.randomUUID()}`;
        memoryStore.set(key, { data, mime });
        return { provider: 'memory', key, bytes: data.length, mime, sha256: sha256(data) };
    },
    async signedUrl(key, _mime, ttl = 300) {
        return `memory://${key}?exp=${Math.floor(Date.now() / 1000) + ttl}`;
    },
    async read(key) {
        const f = memoryStore.get(key);
        if (!f) throw new Error('file not found');
        return f.data;
    },
    async remove(key) { memoryStore.delete(key); },
};
export const _memoryRead = (key: string) => memoryStore.get(key);

let cloudinaryConfigured = false;
const ensureCloudinary = () => {
    if (cloudinaryConfigured) return;
    if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
        throw new Error('Cloudinary is not configured');
    }
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET,
        secure: true,
    });
    cloudinaryConfigured = true;
};

// PDFs go up as "raw" so Cloudinary never transforms or previews them publicly.
const resourceType = (mime: string) => (mime.startsWith('image/') ? 'image' : 'raw');

export const cloudinaryStorage: StorageProvider = {
    name: 'cloudinary',
    async put({ folder, data, mime }) {
        ensureCloudinary();
        const res: any = await new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream({
                folder: `pillora-clinic/${folder}`,
                type: 'authenticated',            // not reachable without a signed URL
                resource_type: resourceType(mime),
                use_filename: false,
                unique_filename: true,
                overwrite: false,
            }, (err, result) => (err ? reject(err) : resolve(result)));
            stream.end(data);
        });
        // Key keeps the format so a signed URL can be built later without another lookup.
        const key = res.format ? `${res.public_id}.${res.format}` : res.public_id;
        return { provider: 'cloudinary', key, bytes: data.length, mime, sha256: sha256(data) };
    },
    async signedUrl(key, mime, ttl = 300) {
        ensureCloudinary();
        const dot = key.lastIndexOf('.');
        const hasFormat = resourceType(mime) === 'image' && dot > key.lastIndexOf('/');
        const publicId = hasFormat ? key.slice(0, dot) : key;
        const format = hasFormat ? key.slice(dot + 1) : '';
        return cloudinary.utils.private_download_url(publicId, format, {
            resource_type: resourceType(mime),
            type: 'authenticated',
            expires_at: Math.floor(Date.now() / 1000) + ttl,
            attachment: false,
        });
    },
    async read(key, mime) {
        const url = await this.signedUrl(key, mime, 60);
        const r = await fetch(url);
        if (!r.ok) throw new Error(`storage read failed (${r.status})`);
        return Buffer.from(await r.arrayBuffer());
    },
    async remove(key, mime) {
        ensureCloudinary();
        const dot = key.lastIndexOf('.');
        const publicId = resourceType(mime) === 'image' && dot > key.lastIndexOf('/') ? key.slice(0, dot) : key;
        await cloudinary.uploader.destroy(publicId, { type: 'authenticated', resource_type: resourceType(mime), invalidate: true });
    },
};

export const getStorage = (): StorageProvider => {
    const driver = process.env.CLINIC_STORAGE || 'cloudinary';
    if (driver === 'memory') {
        if (process.env.NODE_ENV === 'production') throw new Error('Memory storage is for tests only');
        return memoryStorage;
    }
    return cloudinaryStorage;
};
