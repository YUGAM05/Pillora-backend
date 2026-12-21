import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    fill, waValues, parseTemplate, parseSwitches, DEFAULT_SWITCHES, DEFAULT_TEMPLATES, followUpDueAt, followUpExpired, dedupeKey, switchFor, MESSAGE_KINDS,
} from '../../src/clinic/reminderRules';

describe('reminder rules', () => {
    test('fill replaces known placeholders and drops unknown ones', () => {
        assert.equal(fill('Hi {patient}, see {doctor} {nope}at {time}.', { patient: 'Asha', doctor: 'Dr. One', time: '10:30 AM' }), 'Hi Asha, see Dr. One at 10:30 AM.');
        assert.equal(fill('{token}', {}), '');
    });

    test('WhatsApp values: never empty, capped', () => {
        assert.deepEqual(waValues(['patient', 'token'], { patient: 'Asha' }), ['Asha', '-']);
        assert.equal(waValues(['patient'], { patient: 'x'.repeat(500) })[0].length, 200);
    });

    test('every kind has a default that passes its own checks', () => {
        for (const k of MESSAGE_KINDS) {
            assert.deepEqual(parseTemplate(k, {}).data, DEFAULT_TEMPLATES[k]);
            assert.ok(switchFor(k));
        }
    });

    test('template edits are checked', () => {
        assert.match(parseTemplate('confirmation', { waTemplate: 'Bad Name' }).error!, /lower-case/);
        assert.match(parseTemplate('confirmation', { waLanguage: 'english' }).error!, /Language/);
        assert.match(parseTemplate('confirmation', { waParams: ['patient', 'aadhaar'] }).error!, /Unknown value/);
        assert.match(parseTemplate('confirmation', { waParams: Array(11).fill('patient') }).error!, /up to 10/);
        assert.match(parseTemplate('confirmation', { smsText: '' }).error!, /Write/);
        assert.match(parseTemplate('confirmation', { smsText: 'x'.repeat(321) }).error!, /320/);
        assert.match(parseTemplate('confirmation', { smsText: 'Hi {name}' }).error!, /\{name\}/);
        const ok = parseTemplate('reminder_2h', { waTemplate: 'clinic_reminder_hi', waLanguage: 'hi', waParams: ['patient', 'time', 'token'], smsText: '  Hi {patient},\n token {token}  ' });
        assert.deepEqual(ok.data, { waTemplate: 'clinic_reminder_hi', waLanguage: 'hi', waParams: ['patient', 'time', 'token'], smsText: 'Hi {patient}, token {token}' });
    });

    test('switches: booleans and checked ranges', () => {
        assert.deepEqual(parseSwitches({ before2h: false, followUpDaysBefore: 2 }, DEFAULT_SWITCHES).data, { ...DEFAULT_SWITCHES, before2h: false, followUpDaysBefore: 2 });
        assert.ok(parseSwitches({ followUpDaysBefore: 8 }, DEFAULT_SWITCHES).error);
        assert.ok(parseSwitches({ followUpDaysBefore: 1.5 }, DEFAULT_SWITCHES).error);
        assert.ok(parseSwitches({ followUpHour: 22 }, DEFAULT_SWITCHES).error);
        assert.ok(parseSwitches({ followUpHour: 6 }, DEFAULT_SWITCHES).error);
    });

    test('follow-up timing is in India time', () => {
        const day = new Date('2027-01-10T00:00:00Z');       // as stored for 10 Jan
        assert.equal(followUpDueAt(day, 1, 9).toISOString(), '2027-01-09T03:30:00.000Z');   // 9 Jan, 9:00 IST
        assert.equal(followUpDueAt(day, 0, 18).toISOString(), '2027-01-10T12:30:00.000Z');
        assert.equal(followUpExpired(day, new Date('2027-01-10T18:00:00Z')), false);          // 11:30 pm IST
        assert.equal(followUpExpired(day, new Date('2027-01-10T18:31:00Z')), true);           // past midnight IST
    });

    test('dedupe keys', () => {
        assert.equal(dedupeKey('followup', 'v1', '2027-01-10'), 'followup:v1:2027-01-10');
        assert.equal(dedupeKey('reminder_2h', 'a1'), 'reminder_2h:a1');
    });
});
