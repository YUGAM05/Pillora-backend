import express from 'express';
import { clinicAuth, can } from './context';
import { getMe, getSettings, updateSettings, listAudit } from './controllers/coreController';

/**
 * /api/clinic: EMR, prescriptions, billing, queue (Phase 1).
 * Every route goes through clinicAuth (logged-in hospital user, clinic resolved
 * from the account) and a permission check. Module routers are added here as
 * they are built.
 */
const router = express.Router();
router.use(...clinicAuth);

router.get('/me', getMe);
router.get('/settings', can('clinicSettings', 'billing'), getSettings);
router.put('/settings', can('clinicSettings'), updateSettings);
router.get('/audit', can('auditView'), listAudit);

export default router;
