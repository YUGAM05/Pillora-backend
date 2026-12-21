import { Types } from 'mongoose';
import User from '../models/User';
import Patient, { nameKeyOf } from './models/Patient';
import { nextSeq, counterKeys, istDateKey } from './counters';

/**
 * Glue between the existing Appointment model (which points at a patient *user
 * account*) and the clinic's own patient records.
 */

/** The 10-digit mobile in an appointment's free-text phone ("+91 98...", "9198..."), or null. */
export const tenDigits = (raw: unknown): string | null => {
    const d = String(raw ?? '').replace(/\D/g, '');
    const ten = d.length > 10 ? d.slice(-10) : d;
    return /^[6-9]\d{9}$/.test(ten) ? ten : null;
};

/**
 * The user account an appointment for this clinic patient is filed under.
 * Same rule as the AI receptionist: find by phone, else by the placeholder
 * e-mail, else create a phone-only customer account (no password, can't log in
 * until the person signs up on the patient site with that number).
 */
export const patientUserFor = async (p: { _id: any; name: string; mobile?: string | null }) => {
    if (p.mobile) {
        const variants = [`+91${p.mobile}`, p.mobile, `91${p.mobile}`];
        const found = await User.findOne({ role: 'customer', $or: [{ phone: { $in: variants } }, { phoneNumber: { $in: variants } }] }).select('_id');
        if (found) return found;
        const email = `${p.mobile}@clinic.pillora.in`;
        const byEmail = await User.findOne({ email: { $in: [email, `${p.mobile}@voice.pillora.in`] } }).select('_id');
        if (byEmail) return byEmail;
        return User.create({ name: p.name, email, phone: `+91${p.mobile}`, role: 'customer', status: 'approved', agreedToTerms: true });
    }
    // No mobile: one placeholder account per clinic patient record.
    const email = `p-${String(p._id)}@clinic.pillora.in`;
    const existing = await User.findOne({ email }).select('_id');
    return existing || User.create({ name: p.name, email, role: 'customer', status: 'approved', agreedToTerms: true });
};

/** "2026-12-21" and "09:30" (India time), the strings the existing dashboard shows. */
export const istStrings = (d: Date) => ({
    appointmentDate: istDateKey(d),
    appointmentTime: new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(d),
});

/** Arrival token for the doctor's day: 1, 2, 3… (only given once per appointment). */
export const takeToken = async (hospitalId: Types.ObjectId, appt: any): Promise<number> => {
    if (appt.clinicToken) return appt.clinicToken;
    return nextSeq(hospitalId, counterKeys.token(istDateKey(new Date(appt.slotTime)), String(appt.doctor)));
};

/**
 * The clinic patient record an appointment most likely belongs to: same mobile
 * and same name. Only an exact single match is linked automatically; otherwise
 * the desk chooses.
 */
export const guessPatientRecord = async (hospitalId: Types.ObjectId, appt: any): Promise<any | null> => {
    const mobile = tenDigits(appt.patientPhone);
    if (!mobile) return null;
    const rows: any[] = await Patient.find({ hospitalId, mobile, deletedAt: null }).select('name nameKey').limit(10).lean();
    const key = nameKeyOf(String(appt.patientName || ''));
    const same = rows.filter((r) => r.nameKey === key);
    if (same.length === 1) return same[0];
    return rows.length === 1 && !appt.patientName ? rows[0] : null;
};
