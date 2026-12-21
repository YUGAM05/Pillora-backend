/**
 * Doctor schedules and slot planning (pure functions, unit-tested).
 *
 * All clock times are India time. A schedule says, per weekday, which sessions
 * a doctor works ("09:00-13:00", "17:00-20:00"); the gap between sessions is
 * the break. Leaves are whole days. The plan for a date range is:
 *
 *   slots = sessions of that weekday, cut into slotMinutes pieces,
 *           minus leave days, minus slots that have already ended.
 */
type Result<T> = { data: T; error?: undefined } | { data?: undefined; error: string };

export interface Session { start: string; end: string }
export interface DaySchedule { weekday: number; sessions: Session[] }
export interface ScheduleInput {
    slotMinutes: number;
    capacity: number;
    bookingDays: number;
    active: boolean;
    days: DaySchedule[];
}
export interface LeaveRange { from: string; to: string }
export interface PlannedSlot { start: Date; end: Date }

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** "09:30" -> 570 */
export const minutesOf = (hhmm: string) => {
    const m = TIME.exec(hhmm);
    return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};

/** The moment "2026-12-21" + "09:30" happens in India. */
export const istMoment = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

/** "2026-12-21" -> 0..6 (Sunday = 0), for that calendar day in India. */
export const weekdayOf = (day: string) => new Date(`${day}T12:00:00+05:30`).getUTCDay();

/** Calendar day key n days after `day`. */
export const addDays = (day: string, n: number) => {
    const d = new Date(`${day}T12:00:00+05:30`);
    d.setUTCDate(d.getUTCDate() + n);
    return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
};

export const isDayKey = (s: unknown): s is string => typeof s === 'string' && DAY.test(s) && !isNaN(new Date(`${s}T00:00:00Z`).getTime());

/** Start and end (exclusive) of a calendar day in India, as UTC moments. */
export const dayRange = (day: string) => ({ start: new Date(`${day}T00:00:00+05:30`), end: new Date(`${addDays(day, 1)}T00:00:00+05:30`) });

/**
 * Check a schedule from the screen. Sessions must be "HH:MM", start before end,
 * at least one slot long, and not overlap on the same day.
 */
export const parseSchedule = (b: any): Result<ScheduleInput> => {
    const slotMinutes = Number(b?.slotMinutes);
    if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 240) return { error: 'Slot length must be 5 to 240 minutes.' };
    const capacity = Number(b?.capacity ?? 1);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) return { error: 'Patients per slot must be 1 to 100.' };
    const bookingDays = Number(b?.bookingDays ?? 30);
    if (!Number.isInteger(bookingDays) || bookingDays < 1 || bookingDays > 90) return { error: 'Booking can open 1 to 90 days ahead.' };

    const days: DaySchedule[] = [];
    const seen = new Set<number>();
    for (const d of Array.isArray(b?.days) ? b.days : []) {
        const weekday = Number(d?.weekday);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return { error: 'Unknown weekday.' };
        if (seen.has(weekday)) return { error: `${WEEKDAYS[weekday]} is listed twice.` };
        seen.add(weekday);
        const raw = Array.isArray(d?.sessions) ? d.sessions : [];
        if (raw.length > 4) return { error: `${WEEKDAYS[weekday]}: at most 4 sessions a day.` };
        const sessions: Session[] = [];
        for (const s of raw) {
            const start = String(s?.start || ''); const end = String(s?.end || '');
            const a = minutesOf(start); const z = minutesOf(end);
            if (isNaN(a) || isNaN(z)) return { error: `${WEEKDAYS[weekday]}: times must look like 09:30.` };
            if (z - a < slotMinutes) return { error: `${WEEKDAYS[weekday]} ${start}-${end}: the session is shorter than one slot.` };
            sessions.push({ start, end });
        }
        sessions.sort((x, y) => minutesOf(x.start) - minutesOf(y.start));
        for (let i = 1; i < sessions.length; i++) {
            if (minutesOf(sessions[i].start) < minutesOf(sessions[i - 1].end)) {
                return { error: `${WEEKDAYS[weekday]}: sessions ${sessions[i - 1].start}-${sessions[i - 1].end} and ${sessions[i].start}-${sessions[i].end} overlap.` };
            }
        }
        if (sessions.length) days.push({ weekday, sessions });
    }
    days.sort((x, y) => x.weekday - y.weekday);
    return { data: { slotMinutes, capacity, bookingDays, active: b?.active !== false, days } };
};

/** Check a leave: whole days, from <= to, at most 180 days long. */
export const parseLeave = (b: any, today: string): Result<{ from: string; to: string; reason: string }> => {
    const from = String(b?.from || ''); const to = String(b?.to || b?.from || '');
    if (!isDayKey(from) || !isDayKey(to)) return { error: 'Choose the leave dates.' };
    if (to < from) return { error: 'The leave ends before it starts.' };
    if (to < today) return { error: 'This leave is already over.' };
    const span = (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 864e5;
    if (span > 180) return { error: 'A leave can be at most 180 days.' };
    return { data: { from, to, reason: String(b?.reason || '').trim().slice(0, 120) } };
};

export const onLeave = (day: string, leaves: LeaveRange[]) => leaves.some((l) => l.from <= day && day <= l.to);

/**
 * The slots a schedule gives from `fromDay` for `days` days, skipping leave
 * days and slots that ended before `now`, and stopping at `until` (e.g. the end
 * of the paid subscription).
 */
export const planSlots = (
    s: Pick<ScheduleInput, 'slotMinutes' | 'days'>,
    leaves: LeaveRange[],
    fromDay: string,
    days: number,
    now: Date,
    until?: Date | null,
): PlannedSlot[] => {
    const out: PlannedSlot[] = [];
    const byDay = new Map(s.days.map((d) => [d.weekday, d.sessions]));
    for (let i = 0; i < days; i++) {
        const day = addDays(fromDay, i);
        if (onLeave(day, leaves)) continue;
        for (const ses of byDay.get(weekdayOf(day)) || []) {
            const sessionEnd = istMoment(day, ses.end).getTime();
            for (let t = istMoment(day, ses.start).getTime(); t + s.slotMinutes * 60000 <= sessionEnd; t += s.slotMinutes * 60000) {
                const end = new Date(t + s.slotMinutes * 60000);
                if (end <= now) continue;
                if (until && end > until) continue;
                out.push({ start: new Date(t), end });
            }
        }
    }
    return out;
};

export const slotKey = (start: Date, end: Date) => `${new Date(start).getTime()}-${new Date(end).getTime()}`;

/**
 * What to change so the stored slots match the plan.
 * - `existing`: the doctor's slots in the window (not cancelled).
 * - Remove: slots this generator made earlier that are no longer in the plan and nobody booked.
 * - Add: planned slots that don't overlap any slot that stays (manual slots are never touched).
 */
export const diffSlots = (
    plan: PlannedSlot[],
    existing: { id: string; start: Date; end: Date; fromSchedule: boolean; booked: number; held: boolean }[],
) => {
    const planned = new Set(plan.map((p) => slotKey(p.start, p.end)));
    const remove = existing.filter((e) => e.fromSchedule && e.booked === 0 && !e.held && !planned.has(slotKey(e.start, e.end)));
    const removedIds = new Set(remove.map((r) => r.id));
    const kept = existing.filter((e) => !removedIds.has(e.id));
    const add = plan.filter((p) => !kept.some((k) => new Date(k.start) < p.end && new Date(k.end) > p.start));
    return { add, remove: remove.map((r) => r.id) };
};
