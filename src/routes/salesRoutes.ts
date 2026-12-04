import express from 'express';
import multer from 'multer';
import { protect, adminOnly } from '../middleware/authMiddleware';
import { importLeads, listLeads, sendInvite, updateLead, getLeadMessages, getStats } from '../controllers/salesController';

/**
 * WhatsApp sales outreach, admin only. Mounted at /api/admin/sales (adminRoutes.ts).
 */
const router = express.Router();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
        const ok = /\.csv$/i.test(file.originalname) || /csv|text\/plain|excel/i.test(file.mimetype);
        cb(null, ok);
    },
});

router.use(protect, adminOnly);

router.post('/leads/import', upload.single('file'), importLeads);
router.get('/leads', listLeads);
router.post('/leads/send-invite', sendInvite);
router.get('/leads/:id/messages', getLeadMessages);
router.patch('/leads/:id', updateLead);
router.get('/stats', getStats);

export default router;
