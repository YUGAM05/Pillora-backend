import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middleware/authMiddleware';
import SalesLead, { SALES_LEAD_STATUSES } from '../models/SalesLead';
import SalesMessage from '../models/SalesMessage';
import {
    importLeadsFromCsv,
    queueInvites,
    kickSalesQueue,
    salesStats,
    SalesError,
} from '../services/salesOutreachService';

const fail = (res: Response, err: any, what: string) => {
    if (err instanceof SalesError) {
        res.status(err.status).json({ message: err.message });
        return;
    }
    console.error(`[Sales] ${what} failed:`, err?.message || err);
    res.status(500).json({ message: `Could not ${what}` });
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** POST /api/admin/sales/leads/import (multipart, field "file"): CSV name, clinic_name, city, phone. */
export const importLeads = async (req: AuthRequest, res: Response): Promise<void> => {
    try {
        const file = (req as any).file;
        if (!file?.buffer?.length) {
            res.status(400).json({ message: 'Choose a CSV file to upload.' });
            return;
        }
        const report = await importLeadsFromCsv(file.buffer.toString('utf8'));
        res.json(report);
    } catch (err) {
        fail(res, err, 'import leads');
    }
};

/** GET /api/admin/sales/leads?status=&search=&page=&limit= */
export const listLeads = async (req: AuthRequest, res: Response): Promise<void> => {
    try {
        const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '25'), 10) || 25));
        const filter: any = {};
        const status = String(req.query.status || '');
        if (status === 'unread') filter.unreadReply = true;
        else if (status === 'queued') filter.queuedKind = { $ne: null };
        else if ((SALES_LEAD_STATUSES as readonly string[]).includes(status)) filter.status = status;
        const search = String(req.query.search || '').trim().slice(0, 80);
        if (search) {
            const rx = new RegExp(escapeRegex(search), 'i');
            const digits = search.replace(/\D/g, '');
            filter.$or = [{ name: rx }, { clinicName: rx }, { city: rx }, ...(digits.length >= 3 ? [{ phone: new RegExp(digits) }] : [])];
        }
        const [leads, total] = await Promise.all([
            SalesLead.find(filter).sort({ unreadReply: -1, lastReplyAt: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            SalesLead.countDocuments(filter),
        ]);
        res.json({ leads, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit });
    } catch (err) {
        fail(res, err, 'load leads');
    }
};

/** POST /api/admin/sales/leads/send-invite { leadIds: string[] } (also accepts lead_ids) */
export const sendInvite = async (req: AuthRequest, res: Response): Promise<void> => {
    try {
        const ids = req.body?.leadIds ?? req.body?.lead_ids;
        if (!Array.isArray(ids)) {
            res.status(400).json({ message: 'leadIds must be a list of lead ids.' });
            return;
        }
        const result = await queueInvites(ids);
        // Sends happen one by one with a 3-8 s gap; don't hold the reply for them.
        if (result.queued > 0) kickSalesQueue();
        res.status(202).json(result);
    } catch (err) {
        fail(res, err, 'send invites');
    }
};

/** PATCH /api/admin/sales/leads/:id { notes?, status? } */
export const updateLead = async (req: AuthRequest, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            res.status(400).json({ message: 'Invalid lead id' });
            return;
        }
        const set: any = {};
        const body = req.body || {};
        if (body.notes !== undefined) set.notes = String(body.notes ?? '').slice(0, 4000);
        if (body.status !== undefined) {
            if (!(SALES_LEAD_STATUSES as readonly string[]).includes(body.status)) {
                res.status(400).json({ message: `Status must be one of: ${SALES_LEAD_STATUSES.join(', ')}` });
                return;
            }
            set.status = body.status;
            // Opted out or booked: nothing more should be sent to them.
            if (body.status === 'opted_out' || body.status === 'booked') set.queuedKind = null;
        }
        if (body.unreadReply === false) set.unreadReply = false;
        if (!Object.keys(set).length) {
            res.status(400).json({ message: 'Nothing to update' });
            return;
        }
        const lead = await SalesLead.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true }).lean();
        if (!lead) {
            res.status(404).json({ message: 'Lead not found' });
            return;
        }
        res.json(lead);
    } catch (err) {
        fail(res, err, 'update the lead');
    }
};

/** GET /api/admin/sales/leads/:id/messages : the conversation; marks the lead's reply as read. */
export const getLeadMessages = async (req: AuthRequest, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            res.status(400).json({ message: 'Invalid lead id' });
            return;
        }
        const lead = await SalesLead.findByIdAndUpdate(id, { $set: { unreadReply: false } }, { new: true }).lean();
        if (!lead) {
            res.status(404).json({ message: 'Lead not found' });
            return;
        }
        const messages = await SalesMessage.find({ lead: id }).sort({ createdAt: 1 }).limit(500).lean();
        res.json({ lead, messages });
    } catch (err) {
        fail(res, err, 'load the conversation');
    }
};

/** GET /api/admin/sales/stats */
export const getStats = async (_req: AuthRequest, res: Response): Promise<void> => {
    try {
        res.json(await salesStats());
    } catch (err) {
        fail(res, err, 'load sales stats');
    }
};
