import { Request, Response } from 'express';
import QRCode from 'qrcode';
import Hospital from '../../models/Hospital';
import ClinicSettings from '../models/ClinicSettings';
import { encryptValue, decryptValue, newLinkToken } from '../fieldCrypto';
import { ctxOf, fail } from './patientController';

/** Address of the hospital panel (booking page and TV screen live there). */
export const panelUrl = () => (process.env.HOSPITAL_PANEL_URL || 'https://www.pillorahospital.in').replace(/\/+$/, '');

const qrSvg = (url: string) => QRCode.toString(url, { type: 'svg', margin: 1, width: 220, errorCorrectionLevel: 'M' });

/** GET /share-links  booking page link + QR (when switched on) and the waiting-room TV link. */
export const getShareLinks = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const [h, s]: any[] = await Promise.all([
            Hospital.findById(ctx.hospitalId).select('slug').lean(),
            ClinicSettings.findOne({ hospitalId: ctx.hospitalId }).select('publicBookingEnabled queueScreenTokenEnc').lean(),
        ]);
        const bookingUrl = h?.slug ? `${panelUrl()}/book/${encodeURIComponent(h.slug)}` : null;
        const token = s?.queueScreenTokenEnc ? decryptValue(s.queueScreenTokenEnc) : null;
        res.json({
            bookingEnabled: !!s?.publicBookingEnabled,
            bookingUrl,
            bookingQrSvg: bookingUrl ? await qrSvg(bookingUrl) : null,
            queueScreenUrl: token ? `${panelUrl()}/q/${token}` : null,
        });
    } catch (err) { fail(res, err, 'load the links'); }
};

/** POST /queue-screen-link  make a new TV link (the old one stops working). */
export const rotateQueueScreenLink = async (req: Request, res: Response) => {
    const ctx = ctxOf(req);
    try {
        const { token, tokenHash } = newLinkToken();
        await ClinicSettings.findOneAndUpdate(
            { hospitalId: ctx.hospitalId },
            { $set: { queueScreenToken: tokenHash, queueScreenTokenEnc: encryptValue(token), updatedBy: ctx.userId } },
            { upsert: true },
        );
        res.json({ queueScreenUrl: `${panelUrl()}/q/${token}` });
    } catch (err) { fail(res, err, 'make the link'); }
};
