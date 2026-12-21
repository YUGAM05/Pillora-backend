/**
 * Patient reminders: what can be sent, the default wording, and the rules for
 * editing it. Pure functions (no database), so they are unit-tested.
 *
 * WhatsApp business messages must use a template Meta has approved, so a clinic
 * edits the template NAME, its language and which value fills each {{n}} slot;
 * the words themselves live in Meta's template. The SMS text (used when
 * WhatsApp cannot deliver) is free text with {placeholders}.
 */

export const MESSAGE_KINDS = ['confirmation', 'reminder_24h', 'reminder_2h', 'followup'] as const;
export type MessageKind = typeof MESSAGE_KINDS[number];

/** Values a message can use. Each is filled from the booking / visit at send time. */
export const PLACEHOLDERS = ['patient', 'doctor', 'clinic', 'date', 'time', 'token', 'clinicPhone', 'bookingLink'] as const;
export type Placeholder = typeof PLACEHOLDERS[number];
export type Vars = Partial<Record<Placeholder, string>>;

export interface TemplateDef { waTemplate: string; waLanguage: string; waParams: Placeholder[]; smsText: string }

const FIVE: Placeholder[] = ['patient', 'doctor', 'clinic', 'date', 'time'];

/** Pillora's Meta-approved templates (the same ones the booking site and AI receptionist use). */
export const DEFAULT_TEMPLATES: Record<MessageKind, TemplateDef> = {
    confirmation: {
        waTemplate: 'appointment_confirmation', waLanguage: 'en', waParams: FIVE,
        smsText: 'Hi {patient}, your appointment with {doctor} at {clinic} is booked for {date} at {time}.',
    },
    reminder_24h: {
        waTemplate: 'appointment_reminder', waLanguage: 'en', waParams: FIVE,
        smsText: 'Reminder: Hi {patient}, your appointment with {doctor} at {clinic} is tomorrow, {date} at {time}.',
    },
    reminder_2h: {
        waTemplate: 'appointment_reminder', waLanguage: 'en', waParams: FIVE,
        smsText: 'Reminder: Hi {patient}, your appointment with {doctor} at {clinic} is today at {time}.',
    },
    followup: {
        waTemplate: 'appointment_reminder', waLanguage: 'en', waParams: FIVE,
        smsText: 'Hi {patient}, {doctor} asked to see you again on {date}. Please call {clinic} to book a time.',
    },
};

export const LIMITS = { smsText: 320, waParams: 10, waTemplate: 512 };

const PLACEHOLDER_RE = /\{([a-zA-Z]+)\}/g;

/** "{patient}" etc. replaced; unknown or missing values become empty. Never leaves a "{...}" behind. */
export const fill = (text: string, vars: Vars) =>
    String(text || '').replace(PLACEHOLDER_RE, (_, k) => (PLACEHOLDERS as readonly string[]).includes(k) ? String(vars[k as Placeholder] ?? '') : '')
        .replace(/[ \t]{2,}/g, ' ').trim();

/** WhatsApp rejects empty template values, so an empty one is sent as "-". */
export const waValues = (params: Placeholder[], vars: Vars) =>
    params.map((p) => (String(vars[p] ?? '').trim() || '-').slice(0, 200));

type Result<T> = { data?: T; error?: string };

/** Checks a clinic's edit of one template. Anything missing keeps the default. */
export const parseTemplate = (kind: MessageKind, b: any): Result<TemplateDef> => {
    const d = DEFAULT_TEMPLATES[kind];
    const waTemplate = b?.waTemplate === undefined ? d.waTemplate : String(b.waTemplate).trim();
    if (!/^[a-z0-9_]{1,512}$/.test(waTemplate)) return { error: 'WhatsApp template name: lower-case letters, numbers and _ only, as approved in Meta.' };
    const waLanguage = b?.waLanguage === undefined ? d.waLanguage : String(b.waLanguage).trim();
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(waLanguage)) return { error: 'Language code like en, hi, gu or en_US.' };
    const rawParams = b?.waParams === undefined ? d.waParams : b.waParams;
    if (!Array.isArray(rawParams) || rawParams.length > LIMITS.waParams) return { error: `Choose up to ${LIMITS.waParams} values.` };
    const waParams = rawParams.map(String);
    const bad = waParams.find((p) => !(PLACEHOLDERS as readonly string[]).includes(p));
    if (bad) return { error: `Unknown value "${bad}".` };
    const smsText = b?.smsText === undefined ? d.smsText : String(b.smsText).replace(/\s+/g, ' ').trim();
    if (!smsText) return { error: 'Write the SMS text.' };
    if (smsText.length > LIMITS.smsText) return { error: `SMS text: at most ${LIMITS.smsText} characters.` };
    const unknown = Array.from(smsText.matchAll(PLACEHOLDER_RE)).map((m) => m[1]).find((k) => !(PLACEHOLDERS as readonly string[]).includes(k));
    if (unknown) return { error: `Unknown placeholder {${unknown}}. Use: ${PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}` };
    return { data: { waTemplate, waLanguage, waParams: waParams as Placeholder[], smsText } };
};

/** On/off switches and timing per clinic. */
export interface ReminderSwitches {
    confirmation: boolean; before24h: boolean; before2h: boolean; followUp: boolean;
    followUpDaysBefore: number; followUpHour: number;
}
export const DEFAULT_SWITCHES: ReminderSwitches = {
    confirmation: true, before24h: true, before2h: true, followUp: true, followUpDaysBefore: 1, followUpHour: 9,
};

export const parseSwitches = (b: any, current: ReminderSwitches): Result<ReminderSwitches> => {
    const out = { ...current };
    for (const k of ['confirmation', 'before24h', 'before2h', 'followUp'] as const) if (b?.[k] !== undefined) out[k] = !!b[k];
    if (b?.followUpDaysBefore !== undefined) {
        const n = Number(b.followUpDaysBefore);
        if (!Number.isInteger(n) || n < 0 || n > 7) return { error: 'Follow-up reminder: 0 to 7 days before.' };
        out.followUpDaysBefore = n;
    }
    if (b?.followUpHour !== undefined) {
        const h = Number(b.followUpHour);
        if (!Number.isInteger(h) || h < 7 || h > 20) return { error: 'Send follow-up reminders between 7 am and 8 pm.' };
        out.followUpHour = h;
    }
    return { data: out };
};

export const switchFor = (kind: MessageKind): keyof ReminderSwitches =>
    ({ confirmation: 'confirmation', reminder_24h: 'before24h', reminder_2h: 'before2h', followup: 'followUp' } as const)[kind];

/**
 * When the follow-up reminder for a visit goes out: `daysBefore` days before the
 * follow-up day, at `hour` o'clock India time. The follow-up day is the date the
 * doctor picked (stored as that day's UTC midnight).
 */
export const followUpDueAt = (followUpDate: Date, daysBefore: number, hour: number): Date => {
    const day = new Date(followUpDate).toISOString().slice(0, 10);
    const due = new Date(`${day}T${String(hour).padStart(2, '0')}:00:00+05:30`);
    due.setUTCDate(due.getUTCDate() - daysBefore);
    return due;
};

/** Too late to remind once the follow-up day itself is over (India time). */
export const followUpExpired = (followUpDate: Date, now: Date) => {
    const day = new Date(followUpDate).toISOString().slice(0, 10);
    return now.getTime() > new Date(`${day}T23:59:59+05:30`).getTime();
};

/** Keys that make each message go out at most once. */
export const dedupeKey = (kind: MessageKind, ref: string, extra = '') => `${kind}:${ref}${extra ? `:${extra}` : ''}`;
