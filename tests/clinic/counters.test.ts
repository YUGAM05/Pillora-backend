import { mongoSkip, connectTestDb, disconnectTestDb, oid } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
    financialYear, istDateKey, formatInvoiceNumber, formatPatientCode, formatRxNumber, nextSeq, counterKeys,
} from '../../src/clinic/counters';
import Counter from '../../src/clinic/models/Counter';

describe('financial year and formats (India time)', () => {
    test('1 April 00:00 IST starts the new year; 31 March 23:59 IST is still the old one', () => {
        assert.equal(financialYear(new Date('2026-03-31T18:29:59Z')), '2025-26'); // 31 Mar 23:59:59 IST
        assert.equal(financialYear(new Date('2026-03-31T18:30:00Z')), '2026-27'); // 1 Apr 00:00 IST
        assert.equal(financialYear(new Date('2026-12-21T10:00:00Z')), '2026-27');
        assert.equal(financialYear(new Date('2099-06-01T00:00:00Z')), '2099-00');
    });
    test('date key uses India time, not UTC', () => {
        assert.equal(istDateKey(new Date('2026-12-21T19:00:00Z')), '2026-12-22');
        assert.equal(istDateKey(new Date('2026-12-21T18:29:00Z')), '2026-12-21');
    });
    test('number formats', () => {
        assert.equal(formatInvoiceNumber('INV', '2026-27', 123), 'INV/2026-27/000123');
        assert.equal(formatInvoiceNumber('', '2026-27', 1), 'INV/2026-27/000001');
        assert.equal(formatPatientCode(42), 'P-000042');
        assert.equal(formatRxNumber(new Date('2026-12-31T19:00:00Z'), 7), 'RX-2027-000007');
        assert.equal(formatInvoiceNumber('INV', '2026-27', 1234567), 'INV/2026-27/1234567');
    });
});

describe('nextSeq with MongoDB', { skip: mongoSkip }, () => {
    before(async () => { await connectTestDb('counters'); await Counter.createIndexes(); });
    after(disconnectTestDb);

    test('50 parallel requests get 1..50 with no gaps or repeats', async () => {
        const h = oid();
        const got = await Promise.all(Array.from({ length: 50 }, () => nextSeq(h, counterKeys.invoice('2026-27'))));
        assert.deepEqual([...got].sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i + 1));
    });

    test('each clinic and each financial year has its own sequence', async () => {
        const a = oid(); const b = oid();
        assert.equal(await nextSeq(a, counterKeys.invoice('2026-27')), 1);
        assert.equal(await nextSeq(a, counterKeys.invoice('2026-27')), 2);
        assert.equal(await nextSeq(b, counterKeys.invoice('2026-27')), 1);
        assert.equal(await nextSeq(a, counterKeys.invoice('2027-28')), 1);
    });
});
