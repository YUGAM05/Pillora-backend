import { Response, NextFunction } from 'express';
import { Types } from 'mongoose';
import { protect, AuthRequest } from '../middleware/authMiddleware';
import { attachHospital, requireHospitalPermission } from '../middleware/hospitalMiddleware';
import { HospitalPermission } from '../utils/hospitalAccess';
import { clinicCryptoReady } from './fieldCrypto';

/**
 * What every clinic controller can rely on: req.clinic.
 * hospitalId always comes from the logged-in account, never from the request.
 */
export interface ClinicContext {
    hospitalId: Types.ObjectId;
    hospitalName: string;
    userId: Types.ObjectId;
    role: string;                 // owner | administrator | receptionist | doctor | accounts
    doctorId?: Types.ObjectId;    // set for doctor-role staff linked to a Doctor record
    permissions: HospitalPermission[];
}

export type ClinicRequest = AuthRequest & { clinic: ClinicContext };

/** 503 until CLINIC_DATA_KEY is configured, so nothing is stored unencrypted. */
export const requireClinicReady = (_req: AuthRequest, res: Response, next: NextFunction) => {
    if (!clinicCryptoReady()) {
        res.status(503).json({ code: 'CLINIC_NOT_CONFIGURED', message: 'The clinic module is not set up on the server yet.' });
        return;
    }
    next();
};

const buildContext = (req: AuthRequest, _res: Response, next: NextFunction) => {
    const hospital = (req as any).hospital;
    (req as any).clinic = {
        hospitalId: hospital._id,
        hospitalName: hospital.name,
        userId: req.user._id,
        role: (req as any).staffRole,
        doctorId: (req as any).staffRole === 'doctor' ? req.user.doctorId || undefined : undefined,
        permissions: (req as any).hospitalPermissions || [],
    } as ClinicContext;
    next();
};

/** Hospital users only (owner or active staff). Platform admins don't get clinic data. */
const hospitalOnly = (req: AuthRequest, res: Response, next: NextFunction) => {
    if (req.user?.role !== 'hospital') {
        res.status(403).json({ message: 'Clinic records are only available to hospital accounts.' });
        return;
    }
    next();
};

/** Middleware chain for every /api/clinic route. */
export const clinicAuth = [requireClinicReady, protect, hospitalOnly, attachHospital, buildContext];

/** Permission check (any of the listed permissions passes). */
export const can = (...perms: HospitalPermission[]) => requireHospitalPermission(...perms);
