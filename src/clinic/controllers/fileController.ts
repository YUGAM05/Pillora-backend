import { Request, Response } from 'express';
import { Types } from 'mongoose';
import multer from 'multer';
import PatientFile from '../models/PatientFile';
import Visit from '../models/Visit';
import { audit } from '../audit';
import { getStorage, validateUpload, MAX_UPLOAD_BYTES } from '../storage';
import { ctxOf, idParam, loadPatient, fail } from './patientController';

/**
 * Patient reports (PDF / photos).
 * - Upload: front desk and doctors (reception often scans reports in).
 * - List: anyone who can open the patient (titles and dates only).
 * - Open the file: clinical roles only, through a 5-minute signed link.
 */
export const reportUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5 },
}).single('file');

/** multer errors (too large etc.) as a 400 with a readable message. */
export const handleUpload = (req: Request, res: Response, next: () => void) => {
    reportUpload(req, res, (err: any) => {
        if (err) {
            res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.` : 'The upload could not be read.' });
            return;
        }
        next();
    });
};

const serializeFile = (f: any) => ({
    id: f._id, title: f.title || 'Report', mime: f.mime, bytes: f.bytes, visitId: f.visitId || null, createdAt: f.createdAt,
});

/** POST /patients/:id/files  multipart: file, title?, visitId? */
export const uploadReport = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) { res.status(400).json({ message: 'Choose a file to upload.' }); return; }
    const check = validateUpload(file.buffer, file.mimetype);
    if (check.ok === false) { res.status(400).json({ message: (check as any).reason }); return; }
    try {
        if (!(await loadPatient(req, res, id))) return;
        let visitId: Types.ObjectId | undefined;
        if (req.body?.visitId) {
            if (!Types.ObjectId.isValid(req.body.visitId)
                || !(await Visit.exists({ hospitalId: ctx.hospitalId, _id: req.body.visitId, patientId: id, deletedAt: null }))) {
                res.status(400).json({ message: 'That visit is not part of this patient\'s record.' }); return;
            }
            visitId = new Types.ObjectId(req.body.visitId);
        }
        const storage = getStorage();
        const stored = await storage.put({ folder: `${ctx.hospitalId}/reports`, data: file.buffer, mime: (check as any).mime });
        const title = String(req.body?.title || '').trim().slice(0, 200) || 'Report';
        const doc: any = await PatientFile.create({
            hospitalId: ctx.hospitalId, patientId: id, visitId, kind: 'report', title,
            storageProvider: stored.provider, storageKey: stored.key, mime: stored.mime, bytes: stored.bytes, sha256: stored.sha256,
            uploadedBy: ctx.userId,
        });
        await audit(req, { action: 'upload', entity: 'file', entityId: doc._id, patientId: id });
        res.status(201).json(serializeFile(doc.toObject()));
    } catch (err) { fail(res, err, 'upload the report'); }
};

/** GET /patients/:id/files */
export const listReports = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        if (!(await loadPatient(req, res, id))) return;
        const rows: any[] = await PatientFile.find({ hospitalId: ctx.hospitalId, patientId: id, kind: 'report', deletedAt: null }).sort({ createdAt: -1 }).limit(200).lean();
        res.json({ items: rows.map(serializeFile), canOpen: ctx.permissions.includes('clinicalRead') });
    } catch (err) { fail(res, err, 'load reports'); }
};

/** GET /files/:id/url  short-lived link to open the file (clinical roles). */
export const reportUrl = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const f: any = await PatientFile.findOne({ hospitalId: ctx.hospitalId, _id: id, deletedAt: null }).lean();
        if (!f) { res.status(404).json({ message: 'File not found' }); return; }
        const url = await getStorage().signedUrl(f.storageKey, f.mime, 300);
        await audit(req, { action: 'download', entity: 'file', entityId: f._id, patientId: f.patientId });
        res.json({ url, expiresIn: 300 });
    } catch (err) { fail(res, err, 'open the file'); }
};

/** DELETE /files/:id  soft delete (the stored file is kept for the record). */
export const deleteReport = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return;
    try {
        const f: any = await PatientFile.findOne({ hospitalId: ctx.hospitalId, _id: id, deletedAt: null });
        if (!f) { res.status(404).json({ message: 'File not found' }); return; }
        if (!ctx.permissions.includes('clinicalWrite') && String(f.uploadedBy) !== String(ctx.userId)) {
            res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'Only the person who uploaded it or a doctor can remove this file.' }); return;
        }
        f.deletedAt = new Date();
        await f.save();
        await audit(req, { action: 'update', entity: 'file', entityId: f._id, patientId: f.patientId, fieldsChanged: ['deletedAt'] });
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'remove the file'); }
};
