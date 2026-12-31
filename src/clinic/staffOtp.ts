import crypto from 'crypto';
import express, { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import User from '../models/User';
import Hospital from '../models/Hospital';
import LoginHistory from '../models/LoginHistory';
import StaffOtp from './models/StaffOtp';
import { getJwtSecret, applyCorsHeaders } from '../config/security';
import { sendWhatsAppTemplate } from '../services/whatsappService';
import { sendSms } from '../services/sms.service';
import { safeErrorLabel } from './redact';
import { clientIp } from './audit';

/**
 * Mobile-number OTP login for hospital staff and owners.
 *
 *   POST /api/auth/staff/otp/send    { phone }
 *   POST /api/auth/staff/otp/verify  { phone, code, accountId? }
 *
 * - Only hospital accounts (owner, or active staff) can log in this way;
 *   admins and customers can't.
 * - The answer to "send" is the same whether or not the number has an account,
 *   so nobody can use it to find out which numbers are staff.
 * - Codes: 6 digits, valid 5 minutes, 5 tries, at most 3 sends per 15 minutes
 *   per number, stored only as an HMAC. WhatsApp first ("login_otp" template),
 *   SMS (Fast2SMS) only if WhatsApp fails.
 * - One number on several staff accounts: verify answers 409 with the list and
 *   the app sends the chosen accountId with the same code.
 */
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_SENDS = 3;
const SEND_WINDOW_MS = 15 * 60 * 1000;
const GENERIC_SENT = 'If this number belongs to a Pillora hospital account, a 6-digit code has been sent to it.';

export const normalizeMobile = (raw: unknown): string | null => {
    const d = String(raw ?? '').replace(/\D/g, '');
    const ten = d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
    return /^[6-9]\d{9}$/.test(ten) ? ten : null;
};

const phoneVariants = (ten: string) => [ten, `91${ten}`, `+91${ten}`, `0${ten}`, `+91 ${ten}`];

const hashCode = (phone: string, code: string) =>
    crypto.createHmac('sha256', getJwtSecret()).update(`staff-otp:${phone}:${code}`).digest('hex');

const sameHash = (a: string, b: string) => {
    const x = Buffer.from(a, 'hex');
    const y = Buffer.from(b, 'hex');
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const isDryRun = () =>
    String(process.env.WHATSAPP_DRY_RUN || '').toLowerCase() === 'true' || process.env.NODE_ENV === 'test';

/** Test hook: the last code "sent" in dry-run mode. Never set in production. */
let lastDryRunCode: { phone: string; code: string } | null = null;
export const _lastDryRunCode = () => (process.env.NODE_ENV === 'production' ? null : lastDryRunCode);

interface StaffAccount { user: any; hospital: any; role: string }

/** Hospital accounts on this mobile that are allowed to log in. */
export const findStaffAccounts = async (ten: string): Promise<StaffAccount[]> => {
    const variants = phoneVariants(ten);
    const users = await User.find({
        role: 'hospital',
        status: 'approved',
        $or: [{ phone: { $in: variants } }, { phoneNumber: { $in: variants } }],
    }).select('-passwordHash').limit(10);

    const out: StaffAccount[] = [];
    for (const user of users) {
        const owned = await Hospital.findOne({ user: user._id }).select('name');
        if (owned) { out.push({ user, hospital: owned, role: 'owner' }); continue; }
        if (user.hospitalId && (user as any).isActiveStaff !== false) {
            const h = await Hospital.findById(user.hospitalId).select('name');
            if (h) out.push({ user, hospital: h, role: (user as any).hospitalStaffRole || 'administrator' });
        }
    }
    return out;
};

const deliverCode = async (ten: string, code: string): Promise<boolean> => {
    if (isDryRun()) {
        lastDryRunCode = { phone: ten, code };
        // Local development only, so the code can be typed in without WhatsApp.
        if (process.env.NODE_ENV === 'development') console.log(`[staff-otp] DRY RUN code for ******${ten.slice(-4)}: ${code}`);
        return true;
    }
    const wa: any = await sendWhatsAppTemplate(`91${ten}`, 'login_otp', 'en', [
        { type: 'body', parameters: [{ type: 'text', text: code }] },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
    ]);
    if (wa?.success) return true;
    const sms = await sendSms(ten, `${code} is your Pillora hospital login code. It is valid for 5 minutes. Do not share it with anyone.`);
    return !!sms?.success;
};

export const sendStaffOtp = async (req: Request, res: Response): Promise<void> => {
    try {
        const ten = normalizeMobile(req.body?.phone);
        if (!ten) { res.status(400).json({ message: 'Enter a valid 10-digit Indian mobile number.' }); return; }

        const accounts = await findStaffAccounts(ten);
        if (accounts.length === 0) { res.json({ success: true, message: GENERIC_SENT }); return; }

        const now = Date.now();
        const existing: any = await StaffOtp.findOne({ phone: ten });
        const recent = (existing?.sentAt || []).filter((d: Date) => now - new Date(d).getTime() < SEND_WINDOW_MS);
        if (recent.length >= MAX_SENDS) {
            res.status(429).json({ message: 'Too many codes requested for this number. Please wait 15 minutes.' });
            return;
        }

        const code = crypto.randomInt(100000, 1000000).toString();
        await StaffOtp.findOneAndUpdate(
            { phone: ten },
            { $set: { codeHash: hashCode(ten, code), expiresAt: new Date(now + CODE_TTL_MS), attempts: 0, sentAt: [...recent, new Date(now)] } },
            { upsert: true },
        );

        const delivered = await deliverCode(ten, code);
        if (!delivered) {
            res.status(502).json({ message: 'We could not send the code right now. Please try again or log in with your password.' });
            return;
        }
        res.json({ success: true, message: GENERIC_SENT });
    } catch (err) {
        console.error(`[staff-otp] send failed: ${safeErrorLabel(err)}`);
        res.status(500).json({ message: 'Could not send the code. Please try again.' });
    }
};

export const verifyStaffOtp = async (req: Request, res: Response): Promise<void> => {
    try {
        const ten = normalizeMobile(req.body?.phone);
        const code = String(req.body?.code ?? '').replace(/\D/g, '');
        if (!ten || code.length !== 6) { res.status(400).json({ message: 'Enter the 6-digit code.' }); return; }

        const record: any = await StaffOtp.findOne({ phone: ten });
        if (!record || record.expiresAt.getTime() < Date.now()) {
            res.status(400).json({ message: 'This code has expired. Please request a new one.' });
            return;
        }
        if (record.attempts >= MAX_ATTEMPTS) {
            await StaffOtp.deleteOne({ _id: record._id });
            res.status(400).json({ message: 'Too many wrong tries. Please request a new code.' });
            return;
        }
        // Count the try before comparing, atomically, so parallel guesses can't skip the limit.
        const counted: any = await StaffOtp.findOneAndUpdate(
            { _id: record._id, attempts: { $lt: MAX_ATTEMPTS } },
            { $inc: { attempts: 1 } },
            { new: true },
        );
        if (!counted || !sameHash(counted.codeHash, hashCode(ten, code))) {
            res.status(400).json({ message: 'That code is not right. Please check and try again.' });
            return;
        }

        const accounts = await findStaffAccounts(ten);
        if (accounts.length === 0) {
            await StaffOtp.deleteOne({ _id: record._id });
            res.status(403).json({ message: 'No active hospital account uses this number.' });
            return;
        }

        let chosen = accounts[0];
        if (accounts.length > 1) {
            const wanted = String(req.body?.accountId || '');
            const match = accounts.find((a) => String(a.user._id) === wanted);
            if (!match) {
                // Keep the code valid so the person can pick an account and resend it.
                res.status(409).json({
                    code: 'CHOOSE_ACCOUNT',
                    message: 'This number is on more than one account. Choose which one to open.',
                    accounts: accounts.map((a) => ({ accountId: a.user._id, name: a.user.name, hospitalName: a.hospital.name, role: a.role })),
                });
                return;
            }
            chosen = match;
        }

        await StaffOtp.deleteOne({ _id: record._id });
        const user = chosen.user;
        try {
            await LoginHistory.create({
                user: user._id,
                email: user.email || `staff-${ten.slice(-4)}`,
                ipAddress: clientIp(req) || 'unknown',
                userAgent: String(req.headers['user-agent'] || 'unknown'),
            });
        } catch { /* login history is best effort */ }

        const token = jwt.sign({ id: String(user._id), role: user.role }, getJwtSecret(), { expiresIn: '30d' });
        res.json({
            success: true,
            token,
            _id: user._id,
            name: user.name,
            email: user.email || '',
            phone: user.phone || user.phoneNumber,
            role: user.role,
            status: user.status,
            hospitalStaffRole: chosen.role,
            isPasswordResetRequired: !!user.isPasswordResetRequired,
        });
    } catch (err) {
        console.error(`[staff-otp] verify failed: ${safeErrorLabel(err)}`);
        res.status(500).json({ message: 'Could not verify the code. Please try again.' });
    }
};

const limiter = (max: number) => rateLimit({
    windowMs: 15 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req: express.Request, res: express.Response) => {
        applyCorsHeaders(req.headers.origin, res);
        res.status(429).json({ message: 'Too many attempts. Please try again in 15 minutes.' });
    },
});

export const staffOtpRouter = express.Router();
staffOtpRouter.post('/send', limiter(10), sendStaffOtp);
staffOtpRouter.post('/verify', limiter(20), verifyStaffOtp);
