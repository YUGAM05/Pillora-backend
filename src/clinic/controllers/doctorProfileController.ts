import { Request, Response } from 'express';
import multer from 'multer';
import Doctor from '../../models/Doctor';
import PatientFile from '../models/PatientFile';
import ClinicSettings from '../models/ClinicSettings';
import { audit } from '../audit';
import { getStorage, validateUpload } from '../storage';
import { ctxOf, idParam, fail } from './patientController';

/**
 * What prints on a prescription: each doctor's degrees, registration number and
 * signature image, and the clinic's letterhead logo.
 * - Owner / administrator manage every doctor; a doctor manages only their own.
 */
const IMAGE_TYPES = ['image/png', 'image/jpeg'];
const MAX_IMAGE = 1024 * 1024;

const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMAGE, files: 1, fields: 2 } }).single('file');

export const handleImage = (req: Request, res: Response, next: () => void) => {
    imageUpload(req, res, (err: any) => {
        if (err) { res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'The picture is larger than 1 MB.' : 'The upload could not be read.' }); return; }
        next();
    });
};

const readImage = (req: Request, res: Response): { data: Buffer; mime: string } | null => {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) { res.status(400).json({ message: 'Choose a picture to upload.' }); return null; }
    const check = validateUpload(file.buffer, file.mimetype, IMAGE_TYPES);
    if (check.ok === false) { res.status(400).json({ message: 'Use a PNG or JPG picture.' }); return null; }
    return { data: file.buffer, mime: (check as any).mime };
};

const fileUrl = async (hospitalId: any, fileId: any): Promise<string | null> => {
    if (!fileId) return null;
    const f: any = await PatientFile.findOne({ hospitalId, _id: fileId, deletedAt: null }).lean();
    if (!f) return null;
    try { return await getStorage().signedUrl(f.storageKey, f.mime, 300); } catch { return null; }
};

const loadDoctor = async (req: Request, res: Response): Promise<any | null> => {
    const ctx = ctxOf(req);
    const id = idParam(req, res); if (!id) return null;
    const isAdmin = ctx.permissions.includes('clinicSettings');
    if (!isAdmin && !(ctx.role === 'doctor' && String(ctx.doctorId || '') === String(id))) {
        res.status(403).json({ code: 'ROLE_FORBIDDEN', message: 'You can only change your own prescription details.' }); return null;
    }
    const d: any = await Doctor.findOne({ _id: id, hospital: ctx.hospitalId }).select('name specialty qualification registrationNumber signatureFileId').lean();
    if (!d) { res.status(404).json({ message: 'Doctor not found' }); return null; }
    return d;
};

const profileOf = async (hospitalId: any, d: any) => ({
    id: d._id, name: d.name, specialty: d.specialty || '', qualification: d.qualification || '',
    registrationNumber: d.registrationNumber || '', signatureUrl: await fileUrl(hospitalId, d.signatureFileId),
});

/** GET /doctors/:id/profile */
export const getDoctorProfile = async (req: Request, res: Response) => {
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        res.json(await profileOf(ctxOf(req).hospitalId, d));
    } catch (err) { fail(res, err, 'load the doctor'); }
};

/** PUT /doctors/:id/profile { qualification, registrationNumber } */
export const updateDoctorProfile = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        const b = req.body || {};
        const $set: any = {};
        if (b.qualification !== undefined) $set.qualification = String(b.qualification).trim().slice(0, 120);
        if (b.registrationNumber !== undefined) $set.registrationNumber = String(b.registrationNumber).trim().slice(0, 60);
        await Doctor.updateOne({ _id: d._id, hospital: ctx.hospitalId }, { $set });
        await audit(req, { action: 'update', entity: 'doctor', entityId: d._id, fieldsChanged: Object.keys($set) });
        res.json(await profileOf(ctx.hospitalId, { ...d, ...$set }));
    } catch (err) { fail(res, err, 'save the doctor'); }
};

/** POST /doctors/:id/signature  multipart "file" (PNG/JPG, 1 MB) */
export const uploadSignature = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        const img = readImage(req, res); if (!img) return;
        const stored = await getStorage().put({ folder: `${ctx.hospitalId}/signatures`, data: img.data, mime: img.mime });
        const f: any = await PatientFile.create({
            hospitalId: ctx.hospitalId, kind: 'signature', title: `Signature: Dr. ${d.name}`.slice(0, 200),
            storageProvider: stored.provider, storageKey: stored.key, mime: stored.mime, bytes: stored.bytes, sha256: stored.sha256, uploadedBy: ctx.userId,
        });
        if (d.signatureFileId) await PatientFile.updateOne({ hospitalId: ctx.hospitalId, _id: d.signatureFileId }, { $set: { deletedAt: new Date() } });
        await Doctor.updateOne({ _id: d._id, hospital: ctx.hospitalId }, { $set: { signatureFileId: f._id } });
        await audit(req, { action: 'upload', entity: 'doctor_signature', entityId: d._id });
        res.json(await profileOf(ctx.hospitalId, { ...d, signatureFileId: f._id }));
    } catch (err) { fail(res, err, 'save the signature'); }
};

/** DELETE /doctors/:id/signature */
export const removeSignature = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const d = await loadDoctor(req, res); if (!d) return;
        if (d.signatureFileId) await PatientFile.updateOne({ hospitalId: ctx.hospitalId, _id: d.signatureFileId }, { $set: { deletedAt: new Date() } });
        await Doctor.updateOne({ _id: d._id, hospital: ctx.hospitalId }, { $unset: { signatureFileId: 1 } });
        await audit(req, { action: 'update', entity: 'doctor_signature', entityId: d._id, fieldsChanged: ['removed'] });
        res.json(await profileOf(ctx.hospitalId, { ...d, signatureFileId: null }));
    } catch (err) { fail(res, err, 'remove the signature'); }
};

/** GET /settings/logo  → { url } */
export const getLogo = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const s: any = await ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).select('letterhead').lean();
        res.json({ url: await fileUrl(ctx.hospitalId, s?.letterhead?.logoFileId) });
    } catch (err) { fail(res, err, 'load the logo'); }
};

/** POST /settings/logo  multipart "file" (PNG/JPG, 1 MB) */
export const uploadLogo = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const img = readImage(req, res); if (!img) return;
        const stored = await getStorage().put({ folder: `${ctx.hospitalId}/letterhead`, data: img.data, mime: img.mime });
        const f: any = await PatientFile.create({
            hospitalId: ctx.hospitalId, kind: 'letterhead', title: 'Letterhead logo',
            storageProvider: stored.provider, storageKey: stored.key, mime: stored.mime, bytes: stored.bytes, sha256: stored.sha256, uploadedBy: ctx.userId,
        });
        const old: any = await ClinicSettings.findOneAndUpdate(
            { hospitalId: ctx.hospitalId }, { $set: { 'letterhead.logoFileId': f._id, updatedBy: ctx.userId } },
            { upsert: true, new: false, lean: true, setDefaultsOnInsert: true },
        );
        if (old?.letterhead?.logoFileId) await PatientFile.updateOne({ hospitalId: ctx.hospitalId, _id: old.letterhead.logoFileId }, { $set: { deletedAt: new Date() } });
        await audit(req, { action: 'upload', entity: 'letterhead_logo' });
        res.json({ url: await fileUrl(ctx.hospitalId, f._id) });
    } catch (err) { fail(res, err, 'save the logo'); }
};

/** DELETE /settings/logo */
export const removeLogo = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const old: any = await ClinicSettings.findOneAndUpdate({ hospitalId: ctx.hospitalId }, { $unset: { 'letterhead.logoFileId': 1 } }, { new: false, lean: true });
        if (old?.letterhead?.logoFileId) await PatientFile.updateOne({ hospitalId: ctx.hospitalId, _id: old.letterhead.logoFileId }, { $set: { deletedAt: new Date() } });
        await audit(req, { action: 'update', entity: 'letterhead_logo', fieldsChanged: ['removed'] });
        res.json({ url: null });
    } catch (err) { fail(res, err, 'remove the logo'); }
};
