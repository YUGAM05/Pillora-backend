import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFrequency, parseRxItems, parseRxBody, isEmptyRx, medicineKey, allergyHits, frequencyWords } from '../../src/clinic/rxRules';
import { pdfText, buildRxPdf } from '../../src/clinic/rxPdf';

describe('Prescription rules', () => {
    test('frequency: shorthand becomes 1-0-1, custom text is kept', () => {
        assert.equal(normalizeFrequency('101'), '1-0-1');
        assert.equal(normalizeFrequency('1 - 0 - 1'), '1-0-1');
        assert.equal(normalizeFrequency('1–1–1'), '1-1-1');
        assert.equal(normalizeFrequency('1111'), '1-1-1-1');
        assert.equal(normalizeFrequency('½-0-½'), '½-0-½');
        assert.equal(normalizeFrequency('SOS'), 'SOS');
        assert.equal(normalizeFrequency('every 6 hours'), 'every 6 hours');
        assert.equal(normalizeFrequency('  once   a week '), 'once a week');
    });

    test('items: empty lines skipped, a line without a name is an error, timing checked', () => {
        const ok = parseRxItems([
            { medicineName: ' Tab  Paracetamol 650 ', dose: '1 tab', frequency: '101', duration: '5 days', timing: 'after_food' },
            { medicineName: '', dose: '', frequency: '' },
            { medicineName: 'ORS' },
        ]);
        assert.equal(ok.error, undefined);
        assert.equal(ok.data!.length, 2);
        assert.equal(ok.data![0].medicineName, 'Tab Paracetamol 650');
        assert.equal(ok.data![0].frequency, '1-0-1');
        assert.equal(ok.data![1].timing, 'any');
        assert.match(parseRxItems([{ medicineName: 'A' }, { dose: '5 ml' }]).error!, /Line 2/);
        assert.match(parseRxItems([{ medicineName: 'A', timing: 'midnight' }]).error!, /when to take/);
        assert.match(parseRxItems('x').error!, /list/);
        assert.match(parseRxItems(Array.from({ length: 31 }, (_, i) => ({ medicineName: `M${i}` }))).error!, /At most 30/);
    });

    test('body: tests trimmed, empty check', () => {
        const b = parseRxBody({ items: [], investigations: [' CBC ', '', 'LFT'], notes: '  Drink water  ' });
        assert.deepEqual(b.data!.investigations, ['CBC', 'LFT']);
        assert.equal(b.data!.notes, 'Drink water');
        assert.equal(isEmptyRx(b.data!), false);
        assert.equal(isEmptyRx(parseRxBody({}).data!), true);
        assert.match(parseRxBody({ investigations: 'CBC' }).error!, /list/);
    });

    test('medicine key ignores case and spaces', () => {
        assert.equal(medicineKey('  Paracetamol   650 '), 'paracetamol 650');
    });

    test('allergy warning: whole words, case ignored, form words skipped', () => {
        assert.deepEqual(allergyHits(['Amoxicillin 500', 'Tab Pan 40'], 'Allergic to AMOXICILLIN'), ['Amoxicillin 500']);
        assert.deepEqual(allergyHits(['Amoxicillin 500'], 'Penicillin'), [], 'no drug knowledge: plain text only');
        assert.deepEqual(allergyHits(['Tab Crocin', 'Syrup Benadryl'], 'tablet syrup allergy'), [], 'form words never match');
        assert.deepEqual(allergyHits(['Sulfa drug'], ''), []);
        assert.deepEqual(allergyHits(['Aspirin', 'aspirin'], 'aspirin, peanuts'), ['Aspirin', 'aspirin']);
        assert.deepEqual(allergyHits(['Peanut oil'], 'peanuts'), [], 'whole words only');
    });

    test('frequency words for the patient', () => {
        assert.equal(frequencyWords('1-0-1'), 'Morning, Night');
        assert.equal(frequencyWords('0-2-0'), 'Afternoon ×2');
        assert.equal(frequencyWords('1-1-1-1'), 'Morning, Afternoon, Evening, Night');
        assert.equal(frequencyWords('SOS'), 'Only when needed');
        assert.equal(frequencyWords('weekly'), '');
    });

    test('PDF text stays printable; a PDF is made', async () => {
        assert.equal(pdfText('₹300 – 1×½ “ok”'), 'Rs.300 - 1x1/2 "ok"');
        assert.equal(pdfText('आशा'), '???');
        const pdf = await buildRxPdf({
            clinic: { name: 'Clinic A', tagline: '', address: 'Surat', phone: '', email: '', logo: null },
            doctor: { name: 'One', qualification: 'MBBS', registrationNumber: 'G-123', signature: null },
            patient: { name: 'Asha', code: 'P-000001', ageSex: '34 y / F' },
            visit: { vitals: '', diagnosis: 'Fever', followUpDate: null },
            rx: { number: 'RX-2026-000001', version: 1, status: 'final', date: new Date(), items: [{ medicineName: 'Paracetamol', dose: '1', frequency: '1-0-1', duration: '3 days', timing: 'after_food', notes: '' }], investigations: ['CBC'], notes: 'Rest' },
            verifyUrl: 'https://example.test/v/abc',
        } as any);
        assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
    });
});
