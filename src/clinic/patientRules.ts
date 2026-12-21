import { normalizeMobile } from './staffOtp';

/**
 * Pure checks for patient and visit input, kept apart from the controllers so
 * they can be unit-tested. Each returns { data } or { error } (a message for staff).
 */
type Result<T> = { data: T; error?: undefined } | { data?: undefined; error: string };

const str = (v: unknown, max: number): string | undefined => {
    if (v === undefined || v === null) return undefined;
    const s = String(v).trim();
    return s ? s.slice(0, max) : '';
};

export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'unknown'];

export interface PatientInput {
    name?: string; sex?: string; dob?: Date | null; ageYears?: number | null; ageRecordedAt?: Date | null;
    mobile?: string | null; address?: string; abhaNumber?: string; abhaAddress?: string;
    emergencyContact?: { name?: string; relation?: string; phone?: string } | null;
    bloodGroup?: string; allergies?: string; chronicConditions?: string; preferredLanguage?: string;
}

/**
 * Validate registration / edit input. `partial` = edit (only fields sent are checked).
 * Age: send dob, or ageYears (when the date of birth isn't known).
 */
export const parsePatientInput = (body: any, partial = false, now = new Date()): Result<PatientInput> => {
    const b = body || {};
    const out: PatientInput = {};
    const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);

    if (!partial || has('name')) {
        const name = str(b.name, 120);
        if (!name || name.length < 2) return { error: 'Enter the patient\'s name.' };
        out.name = name.replace(/\s+/g, ' ');
    }
    if (!partial || has('sex')) {
        if (!['male', 'female', 'other'].includes(b.sex)) return { error: 'Choose male, female or other.' };
        out.sex = b.sex;
    }
    if (has('dob') && b.dob) {
        const d = new Date(b.dob);
        if (isNaN(d.getTime()) || d.getTime() > now.getTime()) return { error: 'Date of birth is not valid.' };
        if (now.getFullYear() - d.getFullYear() > 130) return { error: 'Date of birth is too far in the past.' };
        out.dob = d; out.ageYears = null; out.ageRecordedAt = null;
    } else if (has('ageYears') && b.ageYears !== '' && b.ageYears !== null && b.ageYears !== undefined) {
        const a = Number(b.ageYears);
        if (!Number.isFinite(a) || a < 0 || a > 130) return { error: 'Age must be between 0 and 130 years.' };
        out.ageYears = Math.floor(a); out.ageRecordedAt = now; out.dob = null;
    } else if (!partial) {
        return { error: 'Enter the age or date of birth.' };
    }
    if (has('mobile')) {
        if (b.mobile === '' || b.mobile === null) out.mobile = null;
        else {
            const m = normalizeMobile(b.mobile);
            if (!m) return { error: 'Mobile number must be a 10-digit Indian mobile.' };
            out.mobile = m;
        }
    }
    if (has('address')) out.address = str(b.address, 300);
    if (has('abhaNumber')) {
        const digits = String(b.abhaNumber || '').replace(/\D/g, '');
        if (digits && digits.length !== 14) return { error: 'ABHA number has 14 digits.' };
        out.abhaNumber = digits ? `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6, 10)}-${digits.slice(10)}` : '';
    }
    if (has('abhaAddress')) {
        const a = String(b.abhaAddress || '').trim().toLowerCase();
        if (a && !/^[a-z0-9._]{3,40}@(abdm|sbx)$/.test(a)) return { error: 'ABHA address looks like name@abdm.' };
        out.abhaAddress = a;
    }
    if (has('emergencyContact')) {
        const e = b.emergencyContact;
        if (!e || (!e.name && !e.phone)) out.emergencyContact = null;
        else {
            const phone = e.phone ? normalizeMobile(e.phone) : '';
            if (e.phone && !phone) return { error: 'Emergency contact number must be a 10-digit mobile.' };
            out.emergencyContact = { name: str(e.name, 80) || '', relation: str(e.relation, 40) || '', phone: phone || '' };
        }
    }
    if (has('bloodGroup')) {
        const g = b.bloodGroup || 'unknown';
        if (!BLOOD_GROUPS.includes(g)) return { error: 'Choose a valid blood group.' };
        out.bloodGroup = g;
    }
    if (has('allergies')) out.allergies = str(b.allergies, 500);
    if (has('chronicConditions')) out.chronicConditions = str(b.chronicConditions, 500);
    if (has('preferredLanguage')) {
        if (!['en', 'hi', 'gu'].includes(b.preferredLanguage)) return { error: 'Language must be English, Hindi or Gujarati.' };
        out.preferredLanguage = b.preferredLanguage;
    }
    return { data: out };
};

export interface Vitals {
    bpSystolic?: number; bpDiastolic?: number; pulse?: number; tempF?: number; spo2?: number;
    respRate?: number; weightKg?: number; heightCm?: number; bmi?: number;
}

const VITAL_RANGES: Record<keyof Omit<Vitals, 'bmi'>, [number, number, string]> = {
    bpSystolic: [50, 260, 'BP (upper)'],
    bpDiastolic: [30, 160, 'BP (lower)'],
    pulse: [20, 250, 'Pulse'],
    tempF: [90, 110, 'Temperature (°F)'],
    spo2: [50, 100, 'SpO2'],
    respRate: [5, 80, 'Respiratory rate'],
    weightKg: [0.5, 300, 'Weight'],
    heightCm: [30, 250, 'Height'],
};

/** BMI = kg / m², one decimal. Null when weight or height is missing. */
export const bmiOf = (weightKg?: number, heightCm?: number): number | undefined => {
    if (!weightKg || !heightCm) return undefined;
    const m = heightCm / 100;
    return Math.round((weightKg / (m * m)) * 10) / 10;
};

/**
 * Validate vitals. Empty fields are dropped; temperature given in °C (below 45)
 * is converted to °F; BMI is always recalculated, never taken from input.
 */
export const parseVitals = (v: any): Result<Vitals | undefined> => {
    if (!v || typeof v !== 'object') return { data: undefined };
    const out: Vitals = {};
    for (const k of Object.keys(VITAL_RANGES) as (keyof typeof VITAL_RANGES)[]) {
        const raw = v[k];
        if (raw === undefined || raw === null || raw === '') continue;
        let n = Number(raw);
        if (!Number.isFinite(n)) return { error: `${VITAL_RANGES[k][2]} must be a number.` };
        if (k === 'tempF' && n > 30 && n < 45) n = Math.round((n * 9 / 5 + 32) * 10) / 10;
        const [lo, hi, label] = VITAL_RANGES[k];
        if (n < lo || n > hi) return { error: `${label} should be between ${lo} and ${hi}.` };
        out[k] = Math.round(n * 10) / 10;
    }
    if (out.bpSystolic && out.bpDiastolic && out.bpDiastolic >= out.bpSystolic) {
        return { error: 'BP: the upper number must be higher than the lower one.' };
    }
    const bmi = bmiOf(out.weightKg, out.heightCm);
    if (bmi) out.bmi = bmi;
    return { data: Object.keys(out).length ? out : undefined };
};

/** ICD-10 picks: [{ code, title }], at most 10, codes checked for shape. */
export const parseIcd10 = (list: any): Result<{ code: string; title: string }[]> => {
    if (!Array.isArray(list)) return { data: [] };
    const out: { code: string; title: string }[] = [];
    for (const x of list.slice(0, 10)) {
        const code = String(x?.code || '').toUpperCase().trim();
        if (!/^[A-Z]\d{2}(\.[0-9A-Z]{1,4})?$/.test(code)) return { error: `"${code}" is not an ICD-10 code.` };
        out.push({ code, title: String(x?.title || '').slice(0, 200) });
    }
    return { data: out };
};

/** Escape text for use inside a RegExp. */
export const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What a search box string means: patient code, mobile digits, or a name. */
export const classifyQuery = (q: string): { kind: 'code' | 'mobile' | 'name' | 'none'; value: string } => {
    const s = String(q || '').trim();
    if (!s) return { kind: 'none', value: '' };
    const code = s.toUpperCase().replace(/\s+/g, '');
    if (/^P-?\d{1,7}$/.test(code)) return { kind: 'code', value: `P-${code.replace(/^P-?/, '').padStart(6, '0')}` };
    const digits = s.replace(/[\s+-]/g, '');
    if (/^\d{3,12}$/.test(digits)) {
        const d = digits.length > 10 ? digits.slice(-10) : digits;
        return { kind: 'mobile', value: d };
    }
    return { kind: 'name', value: s };
};
