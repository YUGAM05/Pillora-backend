/**
 * Patient reminders for clinics that use the clinic panel: booking
 * confirmation, 24-hour and 2-hour reminders, and follow-up reminders.
 *
 * - WhatsApp first, through the hospital's counted allowance (usageService).
 * - SMS only as a fallback, and only when the clinic switched it on: when
 *   WhatsApp could not be sent, the allowance is used up, or Meta reports the
 *   message failed.
 * - Every attempt is logged in clinic_messages (no name or number in the log).
 * - Each message is claimed in the log BEFORE it is sent, so overlapping cron
 *   runs or retries never send it twice.
 * - Patients with a clinic record get messages only with their messages
 *   consent; deleted or anonymised patients never get any.
 *
 * Hospitals without clinic settings (not using the clinic panel) keep the old
 * behaviour in cron/appointmentReminders.ts, unchanged.
 */
import { Types } from 'mongoose';
import Appointment from '../models/Appointment';
import Hospital from '../models/Hospital';
import Doctor from '../models/Doctor';
import ClinicSettings from './models/ClinicSettings';
import MessageTemplate from './models/MessageTemplate';
import ClinicMessage from './models/ClinicMessage';
import Patient from './models/Patient';
import Consent from './models/Consent';
import Visit from './models/Visit';
import { sendHospitalWhatsApp } from '../services/usageService';
import { sendSms } from '../services/sms.service';
import { formatDateIST, formatTimeIST } from '../utils/dateHelper';
import { panelUrl } from './controllers/linksController';
import {
    MessageKind, MESSAGE_KINDS, DEFAULT_TEMPLATES, DEFAULT_SWITCHES, TemplateDef, ReminderSwitches, Vars,
    fill, waValues, switchFor, followUpDueAt, followUpExpired, dedupeKey,
} from './reminderRules';

const isDryRun = () => String(process.env.WHATSAPP_DRY_RUN || '').toLowerCase() === 'true' || process.env.NODE_ENV === 'test';

/** Kind names the usage counter knows. */
const USAGE_KIND: Record<MessageKind, 'confirmation' | 'reminder' | 'followup'> = {
    confirmation: 'confirmation', reminder_24h: 'reminder', reminder_2h: 'reminder', followup: 'followup',
};

/** Shown as {time} in a follow-up reminder (there is no booked time yet). */
export const FOLLOWUP_TIME_TEXT = 'a time that suits you';

// ---------------------------------------------------------------- setup per clinic

export interface ClinicSetup {
    hospitalId: Types.ObjectId;
    switches: ReminderSwitches;
    smsFallback: boolean;
    templates: Record<MessageKind, TemplateDef & { isDefault: boolean }>;
    clinicName: string;
    clinicPhone: string;
    bookingLink: string;
}

/** The clinic's switches, wording and names. null = this hospital does not use the clinic panel. */
export const loadSetup = async (hospitalId: any): Promise<ClinicSetup | null> => {
    const hid = new Types.ObjectId(String(hospitalId));
    const s: any = await ClinicSettings.findOne({ hospitalId: hid }).lean();
    if (!s) return null;
    const [h, rows]: [any, any[]] = await Promise.all([
        Hospital.findById(hid).select('name slug contactNumber phoneNumbers').lean(),
        MessageTemplate.find({ hospitalId: hid }).lean(),
    ]);
    const templates = {} as ClinicSetup['templates'];
    for (const k of MESSAGE_KINDS) {
        const r = rows.find((x) => x.kind === k);
        templates[k] = r
            ? { waTemplate: r.waTemplate, waLanguage: r.waLanguage, waParams: r.waParams || [], smsText: r.smsText, isDefault: false }
            : { ...DEFAULT_TEMPLATES[k], isDefault: true };
    }
    return {
        hospitalId: hid,
        switches: { ...DEFAULT_SWITCHES, ...(s.reminders || {}) },
        smsFallback: !!s.smsFallback,
        templates,
        clinicName: String(s.letterhead?.clinicName || h?.name || 'the clinic').trim(),
        clinicPhone: String(s.letterhead?.phone || h?.contactNumber || h?.phoneNumbers?.[0] || '').trim(),
        bookingLink: s.publicBookingEnabled && h?.slug ? `${panelUrl()}/book/${h.slug}` : '',
    };
};

const drName = (name?: string) => {
    const n = String(name || '').trim();
    if (!n) return 'the doctor';
    return /^dr\b/i.test(n) ? n : `Dr. ${n}`;
};

const tenDigits = (p?: string) => {
    const d = String(p || '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : '';
};

// ---------------------------------------------------------------- who gets it, with what values

type Reach = { ok: true; mobile: string; patientId?: Types.ObjectId; vars: Vars };
type Skip = { ok: false; status: 'skipped_consent' | 'skipped_no_mobile' | 'skipped_booked'; patientId?: Types.ObjectId };
type Target = Reach | Skip;

/** A clinic patient may be messaged: not deleted, and messages consent given. */
const patientAllowed = async (hospitalId: Types.ObjectId, patientId: any): Promise<{ ok: boolean; patient?: any }> => {
    const p: any = await Patient.findOne({ hospitalId, _id: patientId }).select('name mobile deletedAt anonymizedAt').lean();
    if (!p || p.deletedAt || p.anonymizedAt) return { ok: false, patient: p };
    const consent = await Consent.exists({ hospitalId, patientId, purpose: 'messages', withdrawnAt: null });
    return { ok: !!consent, patient: p };
};

export const appointmentTarget = async (setup: ClinicSetup, appt: any): Promise<Target> => {
    let name = appt.patientName;
    let mobile = tenDigits(appt.patientPhone || appt.patient?.phone);
    let patientId: Types.ObjectId | undefined;
    if (appt.patientRecordId) {
        patientId = appt.patientRecordId;
        const r = await patientAllowed(setup.hospitalId, appt.patientRecordId);
        if (!r.ok) return { ok: false, status: 'skipped_consent', patientId };
        name = r.patient.name || name;
        mobile = tenDigits(r.patient.mobile) || mobile;
    }
    // Bookings without a clinic record (AI receptionist, patient site) keep the old
    // rule: the patient gave the number to book, so booking messages go to it.
    if (!mobile) return { ok: false, status: 'skipped_no_mobile', patientId };
    let doctor = appt.doctorName;
    if (!doctor) {
        const d: any = appt.doctor?.name ? appt.doctor : await Doctor.findById(appt.doctor).select('name').lean();
        doctor = d?.name;
    }
    return {
        ok: true, mobile, patientId,
        vars: {
            patient: String(name || 'Patient').trim(), doctor: drName(doctor), clinic: setup.clinicName,
            date: formatDateIST(appt.slotTime), time: formatTimeIST(appt.slotTime),
            token: appt.clinicToken ? String(appt.clinicToken) : '',
            clinicPhone: setup.clinicPhone, bookingLink: setup.bookingLink,
        },
    };
};

export const visitTarget = async (setup: ClinicSetup, visit: any): Promise<Target> => {
    const patientId = visit.patientId;
    const r = await patientAllowed(setup.hospitalId, patientId);
    if (!r.ok) return { ok: false, status: 'skipped_consent', patientId };
    const mobile = tenDigits(r.patient.mobile);
    if (!mobile) return { ok: false, status: 'skipped_no_mobile', patientId };
    const d: any = visit.doctorId ? await Doctor.findById(visit.doctorId).select('name').lean() : null;
    return {
        ok: true, mobile, patientId,
        vars: {
            patient: r.patient.name, doctor: drName(d?.name), clinic: setup.clinicName,
            date: formatDateIST(visit.followUpDate), time: FOLLOWUP_TIME_TEXT, token: '',
            clinicPhone: setup.clinicPhone, bookingLink: setup.bookingLink,
        },
    };
};

// ---------------------------------------------------------------- sending

export type SendOutcome = 'off' | 'duplicate' | 'sent' | 'dry_run' | 'sms' | 'failed' | 'skipped';

interface SendInput {
    setup: ClinicSetup;
    kind: MessageKind;
    key: string;                       // dedupe key
    appointmentId?: any;
    visitId?: any;
    doctorId?: any;
    target: Target;
}

const errText = (e: any): string => {
    const m = e?.error ?? e;
    if (typeof m === 'string') return m.slice(0, 300);
    const x = m?.error || m;
    return String(x?.code ? `${x.code}: ${x.title || x.message || ''}` : x?.message || 'send failed').slice(0, 300);
};

/** Claim the log row for this message and channel. false = already sent (or being sent). */
const claim = async (row: any): Promise<any | null> => {
    try {
        return await ClinicMessage.create({ ...row, status: 'sending' });
    } catch (e: any) {
        if (e?.code === 11000) return null;
        throw e;
    }
};

/** SMS fallback for a WhatsApp message that could not go out. */
const sendSmsFallback = async (setup: ClinicSetup, kind: MessageKind, base: any, mobile: string, vars: Vars, fallbackFrom: any): Promise<boolean> => {
    if (!setup.smsFallback) return false;
    const row = await claim({ ...base, channel: 'sms', fallbackFrom, template: undefined });
    if (!row) return false;
    if (isDryRun()) {
        await ClinicMessage.updateOne({ hospitalId: setup.hospitalId, _id: row._id }, { $set: { status: 'dry_run', statusAt: new Date() } });
        return true;
    }
    const text = fill(setup.templates[kind].smsText, vars);
    const r: any = await sendSms(mobile, text).catch((e: any) => ({ success: false, error: e?.message }));
    await ClinicMessage.updateOne({ hospitalId: setup.hospitalId, _id: row._id }, {
        $set: r?.success
            ? { status: 'sent', providerRef: r.messageId ? String(r.messageId).slice(0, 100) : undefined, statusAt: new Date() }
            : { status: 'send_error', error: errText(r?.error), statusAt: new Date() },
    });
    return !!r?.success;
};

/** Send one patient message: WhatsApp, SMS if that fails and the clinic allows it. Never throws. */
export const sendClinicMessage = async (input: SendInput): Promise<SendOutcome> => {
    const { setup, kind, key, target } = input;
    try {
        if (!setup.switches[switchFor(kind)]) return 'off';
        const tpl = setup.templates[kind];
        const base = {
            hospitalId: setup.hospitalId, kind, dedupeKey: key,
            appointmentId: input.appointmentId, visitId: input.visitId, doctorId: input.doctorId,
            patientId: target.patientId,
        };
        if (!target.ok) {
            // Recorded once, so the clinic can see why a patient was not reminded.
            const row = await claim({ ...base, channel: 'whatsapp', template: tpl.waTemplate });
            if (!row) return 'duplicate';
            await ClinicMessage.updateOne({ hospitalId: setup.hospitalId, _id: row._id }, { $set: { status: (target as Skip).status, statusAt: new Date() } });
            return 'skipped';
        }
        const reach = target as Reach;
        const to4 = reach.mobile.slice(-4);
        const row = await claim({ ...base, channel: 'whatsapp', template: tpl.waTemplate, to4 });
        if (!row) return 'duplicate';
        const set = (s: any) => ClinicMessage.updateOne({ hospitalId: setup.hospitalId, _id: row._id }, { $set: { ...s, statusAt: new Date() } });

        if (isDryRun()) { await set({ status: 'dry_run' }); return 'dry_run'; }

        const r = await sendHospitalWhatsApp({
            hospitalId: setup.hospitalId, kind: USAGE_KIND[kind], phone: `91${reach.mobile}`,
            template: tpl.waTemplate, language: tpl.waLanguage, appointmentId: input.appointmentId,
            components: tpl.waParams.length ? [{ type: 'body', parameters: waValues(tpl.waParams, reach.vars).map((text) => ({ type: 'text', text })) }] : [],
        });
        if (r.success) {
            await set({ status: 'sent', wamid: r.data?.messages?.[0]?.id });
            return 'sent';
        }
        await set(r.skipped ? { status: 'skipped_quota' } : { status: 'send_error', error: errText(r.error) });
        const viaSms = await sendSmsFallback(setup, kind, { ...base, to4 }, reach.mobile, reach.vars, row._id);
        return viaSms ? 'sms' : r.skipped ? 'skipped' : 'failed';
    } catch (e: any) {
        console.error(`[Clinic reminders] ${kind} could not be sent:`, e?.message || e);
        return 'failed';
    }
};

// ---------------------------------------------------------------- booking confirmation

/** Right after a desk or online booking. Never throws; returns what happened. */
export const sendBookingConfirmation = async (hospitalId: any, appointmentId: any): Promise<SendOutcome> => {
    try {
        const setup = await loadSetup(hospitalId);
        if (!setup) return 'off';
        const appt: any = await Appointment.findOne({ _id: appointmentId, hospital: setup.hospitalId }).lean();
        if (!appt || appt.status !== 'confirmed') return 'off';
        return await sendClinicMessage({
            setup, kind: 'confirmation', key: dedupeKey('confirmation', String(appt._id)),
            appointmentId: appt._id, doctorId: appt.doctor, target: await appointmentTarget(setup, appt),
        });
    } catch (e: any) {
        console.error('[Clinic reminders] confirmation failed:', e?.message || e);
        return 'failed';
    }
};

// ---------------------------------------------------------------- 24-hour / 2-hour reminders

/**
 * Called by the appointment-reminder cron after it has claimed the appointment.
 * Returns null when the hospital does not use the clinic panel (the cron then
 * sends the old way).
 */
export const remindClinicAppointment = async (which: '24h' | '2h', appt: any): Promise<SendOutcome | null> => {
    const hid = appt.hospital?._id ?? appt.hospital;
    const setup = await loadSetup(hid);
    if (!setup) return null;
    const kind: MessageKind = which === '24h' ? 'reminder_24h' : 'reminder_2h';
    return sendClinicMessage({
        setup, kind, key: dedupeKey(kind, String(appt._id)),
        appointmentId: appt._id, doctorId: appt.doctor?._id ?? appt.doctor, target: await appointmentTarget(setup, appt),
    });
};

// ---------------------------------------------------------------- follow-up reminders

/** How far ahead follow-up dates are looked at (covers the 7-days-before setting). */
const FOLLOWUP_LOOKAHEAD_DAYS = 8;
/** A visit counts as already booked when the patient has an appointment until this many days after the follow-up date. */
const BOOKED_GRACE_DAYS = 3;
const FOLLOWUP_BATCH = 200;

/**
 * Sends due follow-up reminders for visits with a follow-up date. Safe to call
 * often (each goes out once per visit and date). Skips a patient who already
 * has an upcoming appointment. Runs inside the follow-up cron job.
 */
export const runClinicFollowUps = async (now = new Date(), deadline = Date.now() + 4000) => {
    const stats = { found: 0, sent: 0, skipped: 0, failed: 0, notDue: 0, deferred: 0 };
    const todayUtc = new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
    const from = new Date(todayUtc.getTime() - 864e5);   // yesterday: the IST day may still be running
    const to = new Date(todayUtc.getTime() + FOLLOWUP_LOOKAHEAD_DAYS * 864e5);
    const visits: any[] = await Visit.find({ followUpDate: { $gte: from, $lte: to }, deletedAt: null })
        .setOptions({ crossTenant: true })
        .select('hospitalId patientId doctorId followUpDate').sort({ followUpDate: 1 }).limit(FOLLOWUP_BATCH).lean();
    stats.found = visits.length;
    if (!visits.length) return stats;

    const keyOf = (v: any) => dedupeKey('followup', String(v._id), new Date(v.followUpDate).toISOString().slice(0, 10));
    const done = new Set((await ClinicMessage.find({ dedupeKey: { $in: visits.map(keyOf) }, channel: 'whatsapp' })
        .setOptions({ crossTenant: true }).select('hospitalId dedupeKey').lean() as any[]).map((m) => `${m.hospitalId}|${m.dedupeKey}`));

    const setups = new Map<string, ClinicSetup | null>();
    for (const v of visits) {
        if (done.has(`${v.hospitalId}|${keyOf(v)}`)) continue;
        if (Date.now() > deadline) { stats.deferred++; continue; }
        const hk = String(v.hospitalId);
        if (!setups.has(hk)) setups.set(hk, await loadSetup(v.hospitalId));
        const setup = setups.get(hk);
        if (!setup || !setup.switches.followUp) continue;
        if (followUpExpired(v.followUpDate, now)) continue;
        if (now < followUpDueAt(v.followUpDate, setup.switches.followUpDaysBefore, setup.switches.followUpHour)) { stats.notDue++; continue; }

        const until = new Date(new Date(v.followUpDate).getTime() + (BOOKED_GRACE_DAYS + 1) * 864e5);
        const booked = await Appointment.exists({
            hospital: setup.hospitalId, patientRecordId: v.patientId,
            status: { $in: ['confirmed', 'checked-in'] }, slotTime: { $gte: now, $lte: until },
        });
        const base = { setup, kind: 'followup' as const, key: keyOf(v), visitId: v._id, doctorId: v.doctorId };
        const outcome = booked
            ? await sendClinicMessage({ ...base, target: { ok: false, status: 'skipped_booked', patientId: v.patientId } })
            : await sendClinicMessage({ ...base, target: await visitTarget(setup, v) });
        if (outcome === 'sent' || outcome === 'dry_run' || outcome === 'sms') stats.sent++;
        else if (outcome === 'failed') stats.failed++;
        else if (outcome === 'skipped') stats.skipped++;
    }
    return stats;
};

// ---------------------------------------------------------------- delivery reports (Meta webhook)

const RANK: Record<string, number> = { sending: 0, sent: 1, delivered: 2, read: 3 };

/**
 * Meta's delivery report for one message: moves the log row forward
 * (sent → delivered → read; failed always wins) and, on failure, sends the SMS
 * fallback when the clinic allows it. No-op for messages that are not ours.
 */
export const applyClinicStatus = async (statusItem: any) => {
    const wamid = statusItem?.id;
    const status = statusItem?.status;
    if (!wamid || !(status in RANK || status === 'failed')) return;
    const at = statusItem.timestamp ? new Date(Number(statusItem.timestamp) * 1000) : new Date();
    const e0 = statusItem.errors?.[0];
    const error = e0 ? `${e0.code}: ${e0.title || e0.message || ''}`.trim().slice(0, 300) : undefined;
    const lower = Object.keys(RANK).filter((s) => RANK[s] < (RANK[status] ?? 99));
    const row: any = await ClinicMessage.findOneAndUpdate(
        { wamid, channel: 'whatsapp', status: status === 'failed' ? { $nin: ['failed'] } : { $in: lower } },
        { $set: { status, statusAt: at, ...(error ? { error } : {}) } },
        { new: true },
    ).setOptions({ crossTenant: true }).lean();
    if (!row || status !== 'failed') return;

    const setup = await loadSetup(row.hospitalId);
    if (!setup?.smsFallback) return;
    let target: Target | null = null;
    if (row.appointmentId) {
        const appt: any = await Appointment.findOne({ _id: row.appointmentId, hospital: setup.hospitalId }).lean();
        if (appt && appt.status === 'confirmed' && new Date(appt.slotTime) > new Date()) {
            target = await appointmentTarget(setup, appt);
        }
    } else if (row.visitId) {
        const v: any = await Visit.findOne({ hospitalId: setup.hospitalId, _id: row.visitId, deletedAt: null }).lean();
        if (v?.followUpDate && !followUpExpired(v.followUpDate, new Date())) target = await visitTarget(setup, v);
    }
    if (!target?.ok) return;
    const reach = target as Reach;
    const base = {
        hospitalId: setup.hospitalId, kind: row.kind, dedupeKey: row.dedupeKey, appointmentId: row.appointmentId,
        visitId: row.visitId, doctorId: row.doctorId, patientId: row.patientId, to4: reach.mobile.slice(-4),
    };
    await sendSmsFallback(setup, row.kind, base, reach.mobile, reach.vars, row._id);
};
