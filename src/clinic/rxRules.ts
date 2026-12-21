/**
 * Prescription rules (pure, no database): what a prescription line may hold,
 * how it prints, and the simple allergy check.
 *
 * There is no drug database in this phase: medicine names are free text.
 */

export interface RxItem {
    medicineName: string;
    dose: string;          // "500 mg", "1 tab", "5 ml"
    frequency: string;     // "1-0-1" style or custom text ("SOS", "every 6 hours")
    duration: string;      // "5 days", "1 month", "continue"
    timing: RxTiming;
    notes: string;
}

export interface RxBody { items: RxItem[]; investigations: string[]; notes: string }

export const TIMINGS = ['after_food', 'before_food', 'with_food', 'empty_stomach', 'bedtime', 'any'] as const;
export type RxTiming = typeof TIMINGS[number];

export const TIMING_LABEL: Record<RxTiming, string> = {
    after_food: 'After food', before_food: 'Before food', with_food: 'With food',
    empty_stomach: 'Empty stomach', bedtime: 'At bedtime', any: '',
};

/** The usual morning-afternoon-night patterns (custom text is allowed too). */
export const FREQUENCY_PRESETS = ['1-0-0', '0-1-0', '0-0-1', '1-0-1', '1-1-0', '0-1-1', '1-1-1', '1-1-1-1', 'SOS'];

export const LIMITS = { items: 30, name: 120, short: 40, itemNotes: 200, investigations: 20, investigation: 120, notes: 2000 };

type Result<T> = { data?: T; error?: string };

const clean = (v: any, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** "1 - 0 - 1", "1–0–1" or "101" → "1-0-1"; anything else is kept as typed. */
export const normalizeFrequency = (v: any): string => {
    const s = clean(v, LIMITS.short);
    const compact = s.replace(/[\s–—]+/g, '').replace(/-/g, '');
    if (/^[0-4½]{3,4}$/.test(compact) && !/[a-z]/i.test(s)) return compact.split('').join('-');
    if (/^\d(\s*[-–—]\s*\d){2,3}$/.test(s)) return s.replace(/\s*[-–—]\s*/g, '-');
    return s;
};

export const parseRxItems = (list: any): Result<RxItem[]> => {
    if (list == null) return { data: [] };
    if (!Array.isArray(list)) return { error: 'Medicines must be a list.' };
    const out: RxItem[] = [];
    for (const [i, raw] of list.entries()) {
        const medicineName = clean(raw?.medicineName, LIMITS.name);
        const rest = [raw?.dose, raw?.frequency, raw?.duration, raw?.notes].some((x) => clean(x, 5));
        if (!medicineName) {
            if (rest) return { error: `Line ${i + 1}: type the medicine name.` };
            continue; // an empty line left in the form
        }
        const timing = (raw?.timing || 'any') as RxTiming;
        if (!TIMINGS.includes(timing)) return { error: `Line ${i + 1}: choose when to take it.` };
        out.push({
            medicineName,
            dose: clean(raw?.dose, LIMITS.short),
            frequency: normalizeFrequency(raw?.frequency),
            duration: clean(raw?.duration, LIMITS.short),
            timing,
            notes: clean(raw?.notes, LIMITS.itemNotes),
        });
    }
    if (out.length > LIMITS.items) return { error: `At most ${LIMITS.items} medicines on one prescription.` };
    return { data: out };
};

export const parseRxBody = (b: any): Result<RxBody> => {
    const items = parseRxItems(b?.items);
    if (items.error) return { error: items.error };
    if (b?.investigations != null && !Array.isArray(b.investigations)) return { error: 'Tests must be a list.' };
    const investigations = (b?.investigations || []).map((x: any) => clean(x, LIMITS.investigation)).filter(Boolean);
    if (investigations.length > LIMITS.investigations) return { error: `At most ${LIMITS.investigations} tests.` };
    const notes = String(b?.notes ?? '').trim().slice(0, LIMITS.notes);
    return { data: { items: items.data!, investigations, notes } };
};

export const isEmptyRx = (b: RxBody) => !b.items.length && !b.investigations.length && !b.notes;

/** Lower-case key for the per-clinic medicine name list ("Paracetamol  650" = "paracetamol 650"). */
export const medicineKey = (name: string) => clean(name, LIMITS.name).toLowerCase();

const words = (s: string) => (String(s || '').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) || []);

// Words that say nothing about the drug, so "Tab", "Syrup" or "500mg" never raise a warning.
const IGNORE = new Set(['tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule', 'capsules', 'syp', 'syrup', 'inj', 'injection',
    'drops', 'drop', 'cream', 'gel', 'ointment', 'oint', 'spray', 'sachet', 'powder', 'solution', 'suspension', 'and', 'with', 'plus',
    'forte', 'mg', 'mcg', 'ml', 'kid', 'kids', 'adult', 'allergy', 'allergic', 'none', 'nil', 'known']);

/**
 * Allergy warning: a medicine whose name shares a whole word (case ignored)
 * with the patient's recorded allergies. Plain text only, never blocking:
 * "Amoxicillin 500" vs "allergic to amoxicillin" → warn; "Penicillin" vs "Amoxicillin" → no
 * (no drug knowledge in this phase).
 */
export const allergyHits = (medicineNames: string[], allergyText: string): string[] => {
    const allergyWords = new Set(words(allergyText).filter((w) => !IGNORE.has(w)));
    if (!allergyWords.size) return [];
    const hits: string[] = [];
    for (const name of medicineNames) {
        if (words(name).some((w) => !IGNORE.has(w) && allergyWords.has(w)) && !hits.includes(name)) hits.push(name);
    }
    return hits;
};

/** "1-0-1" → "Morning, Night" (for the patient page and the PDF legend). */
export const frequencyWords = (f: string): string => {
    const parts = f.split('-');
    if (parts.length === 3 && parts.every((p) => /^[0-4½]$/.test(p))) {
        const slot = ['Morning', 'Afternoon', 'Night'];
        return parts.map((p, i) => (p === '0' ? '' : p === '1' ? slot[i] : `${slot[i]} ×${p}`)).filter(Boolean).join(', ');
    }
    if (parts.length === 4 && parts.every((p) => /^[0-4½]$/.test(p))) {
        const slot = ['Morning', 'Afternoon', 'Evening', 'Night'];
        return parts.map((p, i) => (p === '0' ? '' : p === '1' ? slot[i] : `${slot[i]} ×${p}`)).filter(Boolean).join(', ');
    }
    if (f.toUpperCase() === 'SOS') return 'Only when needed';
    return '';
};
