import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseSchedule, parseLeave, planSlots, diffSlots, weekdayOf, addDays, istMoment, dayRange, minutesOf,
} from '../../src/clinic/scheduleRules';
import { screenName } from '../../src/clinic/publicRoutes';

const hhmm = (d: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

describe('slot generation rules', () => {
    test('India calendar helpers', () => {
        assert.equal(weekdayOf('2026-12-21'), 1);           // Monday
        assert.equal(weekdayOf('2026-12-27'), 0);           // Sunday
        assert.equal(addDays('2026-12-31', 1), '2027-01-01');
        assert.equal(addDays('2027-03-01', -1), '2027-02-28');
        assert.equal(istMoment('2026-12-21', '09:00').toISOString(), '2026-12-21T03:30:00.000Z');
        const r = dayRange('2026-12-21');
        assert.equal(r.start.toISOString(), '2026-12-20T18:30:00.000Z');
        assert.equal(r.end.getTime() - r.start.getTime(), 864e5);
        assert.equal(minutesOf('09:30'), 570);
        assert.ok(isNaN(minutesOf('9:30')));
    });

    test('schedule validation', () => {
        const ok = parseSchedule({ slotMinutes: 15, capacity: 2, days: [{ weekday: 1, sessions: [{ start: '17:00', end: '20:00' }, { start: '09:00', end: '13:00' }] }] });
        assert.ok(ok.data);
        assert.deepEqual(ok.data!.days[0].sessions.map((s) => s.start), ['09:00', '17:00'], 'sessions sorted');
        assert.equal(ok.data!.bookingDays, 30);
        assert.match(parseSchedule({ slotMinutes: 3, days: [] }).error!, /5 to 240/);
        assert.match(parseSchedule({ slotMinutes: 15, capacity: 0, days: [] }).error!, /1 to 100/);
        assert.match(parseSchedule({ slotMinutes: 15, days: [{ weekday: 1, sessions: [{ start: '09:00', end: '13:00' }, { start: '12:00', end: '14:00' }] }] }).error!, /overlap/);
        assert.match(parseSchedule({ slotMinutes: 30, days: [{ weekday: 2, sessions: [{ start: '09:00', end: '09:20' }] }] }).error!, /shorter than one slot/);
        assert.match(parseSchedule({ slotMinutes: 15, days: [{ weekday: 2, sessions: [{ start: '9am', end: '13:00' }] }] }).error!, /09:30/);
        assert.match(parseSchedule({ slotMinutes: 15, days: [{ weekday: 7, sessions: [] }] }).error!, /weekday/);
        assert.match(parseSchedule({ slotMinutes: 15, days: [{ weekday: 1, sessions: [] }, { weekday: 1, sessions: [] }] }).error!, /twice/);
        assert.equal(parseSchedule({ slotMinutes: 15, days: [{ weekday: 3, sessions: [] }] }).data!.days.length, 0, 'empty days dropped');
    });

    test('leave validation', () => {
        assert.deepEqual(parseLeave({ from: '2026-12-24', to: '2026-12-26', reason: ' Conference ' }, '2026-12-21').data, { from: '2026-12-24', to: '2026-12-26', reason: 'Conference' });
        assert.equal(parseLeave({ from: '2026-12-24' }, '2026-12-21').data!.to, '2026-12-24', 'one day');
        assert.match(parseLeave({ from: '2026-12-26', to: '2026-12-24' }, '2026-12-21').error!, /before it starts/);
        assert.match(parseLeave({ from: '2026-12-01', to: '2026-12-02' }, '2026-12-21').error!, /already over/);
        assert.match(parseLeave({ from: 'tomorrow' }, '2026-12-21').error!, /dates/);
    });

    const sched = { slotMinutes: 30, days: [{ weekday: 1, sessions: [{ start: '09:00', end: '11:00' }, { start: '17:00', end: '18:00' }] }, { weekday: 3, sessions: [{ start: '10:00', end: '11:00' }] }] };
    const sundayNight = new Date('2026-12-20T18:00:00Z'); // before Monday 21 Dec starts in India

    test('plan: sessions cut into slots, break respected, only working weekdays', () => {
        const p = planSlots(sched, [], '2026-12-21', 7, sundayNight);
        // Monday: 4 + 2, Wednesday: 2
        assert.equal(p.length, 8);
        assert.deepEqual(p.slice(0, 6).map((s) => hhmm(s.start)), ['09:00', '09:30', '10:00', '10:30', '17:00', '17:30']);
        assert.ok(!p.some((s) => hhmm(s.start) === '11:00' || hhmm(s.start) === '13:00'), 'nothing in the break');
        assert.ok(p.every((s) => s.end.getTime() - s.start.getTime() === 30 * 60000));
        assert.deepEqual([...new Set(p.map((s) => weekdayOf(new Date(s.start.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10))))], [1, 3]);
    });

    test('plan: leave days and past slots are skipped, end limit respected', () => {
        assert.equal(planSlots(sched, [{ from: '2026-12-21', to: '2026-12-21' }], '2026-12-21', 7, sundayNight).length, 2, 'Monday on leave');
        const at1005 = istMoment('2026-12-21', '10:05');
        const p = planSlots(sched, [], '2026-12-21', 1, at1005);
        assert.deepEqual(p.map((s) => hhmm(s.start)), ['10:00', '10:30', '17:00', '17:30'], 'the running 10:00 slot stays, ended ones go');
        assert.equal(planSlots(sched, [], '2026-12-21', 7, sundayNight, istMoment('2026-12-21', '17:00')).length, 4, 'stops at the subscription end');
        // A slot length that doesn't divide the session: the last partial piece is not made.
        assert.equal(planSlots({ slotMinutes: 25, days: [{ weekday: 1, sessions: [{ start: '09:00', end: '10:00' }] }] }, [], '2026-12-21', 1, sundayNight).length, 2);
    });

    test('diff: keeps booked, held and hand-made slots; adds only where free', () => {
        const at = (t: string) => istMoment('2026-12-21', t);
        const plan = planSlots(sched, [], '2026-12-21', 1, sundayNight); // 09:00..10:30, 17:00, 17:30
        const existing = [
            { id: 'a', start: at('09:00'), end: at('09:30'), fromSchedule: true, booked: 0, held: false },   // matches plan: stays
            { id: 'b', start: at('12:00'), end: at('12:30'), fromSchedule: true, booked: 0, held: false },   // not in plan, empty: removed
            { id: 'c', start: at('12:30'), end: at('13:00'), fromSchedule: true, booked: 1, held: false },   // not in plan, booked: stays
            { id: 'd', start: at('13:00'), end: at('13:30'), fromSchedule: true, booked: 0, held: true },    // someone checking out: stays
            { id: 'e', start: at('10:00'), end: at('10:20'), fromSchedule: false, booked: 0, held: false },  // made by hand: never touched
        ];
        const { add, remove } = diffSlots(plan, existing);
        assert.deepEqual(remove, ['b']);
        assert.deepEqual(add.map((s) => hhmm(s.start)), ['09:30', '10:30', '17:00', '17:30'], '10:00 overlaps the hand-made slot');
        // Running it again on the result changes nothing.
        const after = [...existing.filter((e) => e.id !== 'b'), ...add.map((s, i) => ({ id: `n${i}`, start: s.start, end: s.end, fromSchedule: true, booked: 0, held: false }))];
        const again = diffSlots(plan, after);
        assert.equal(again.add.length + again.remove.length, 0);
    });

    test('TV screen shows first name and initial only', () => {
        assert.equal(screenName('Ramesh Kumar Patel'), 'Ramesh P.');
        assert.equal(screenName('Asha'), 'Asha');
        assert.equal(screenName('  '), '');
    });
});
