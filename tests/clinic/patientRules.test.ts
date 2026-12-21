import './helpers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePatientInput, parseVitals, parseIcd10, classifyQuery, bmiOf } from '../../src/clinic/patientRules';
import { ageOf, nameKeyOf } from '../../src/clinic/models/Patient';
import { searchIcd10 } from '../../src/clinic/data/icd10';

const NOW = new Date('2026-12-21T10:00:00Z');

test('registration needs name, sex and age or DOB', () => {
    assert.match(parsePatientInput({ sex: 'male', ageYears: 30 }, false, NOW).error!, /name/);
    assert.match(parsePatientInput({ name: 'Asha', ageYears: 30 }, false, NOW).error!, /male, female/);
    assert.match(parsePatientInput({ name: 'Asha', sex: 'female' }, false, NOW).error!, /age or date of birth/);
    const ok = parsePatientInput({ name: '  Asha   Patel ', sex: 'female', ageYears: '34', mobile: '+91 98765 43210' }, false, NOW);
    assert.equal(ok.data!.name, 'Asha Patel');
    assert.equal(ok.data!.ageYears, 34);
    assert.equal(ok.data!.mobile, '9876543210');
});

test('date of birth and age checks', () => {
    assert.match(parsePatientInput({ name: 'A B', sex: 'male', dob: '2027-01-01' }, false, NOW).error!, /not valid/);
    assert.match(parsePatientInput({ name: 'A B', sex: 'male', ageYears: 140 }, false, NOW).error!, /between 0 and 130/);
    const d = parsePatientInput({ name: 'A B', sex: 'male', dob: '1990-05-01' }, false, NOW);
    assert.equal(d.data!.ageYears, null, 'DOB replaces a recorded age');
});

test('mobile, ABHA, emergency contact, blood group', () => {
    assert.match(parsePatientInput({ mobile: '12345' }, true).error!, /10-digit/);
    assert.equal(parsePatientInput({ mobile: '' }, true).data!.mobile, null);
    assert.equal(parsePatientInput({ abhaNumber: '91 1234 5678 9012' }, true).data!.abhaNumber, '91-1234-5678-9012');
    assert.match(parsePatientInput({ abhaNumber: '1234' }, true).error!, /14 digits/);
    assert.equal(parsePatientInput({ abhaAddress: 'Asha.P@abdm' }, true).data!.abhaAddress, 'asha.p@abdm');
    assert.match(parsePatientInput({ abhaAddress: 'asha@gmail.com' }, true).error!, /ABHA address/);
    assert.match(parsePatientInput({ emergencyContact: { name: 'Ravi', phone: '111' } }, true).error!, /Emergency/);
    assert.equal(parsePatientInput({ emergencyContact: { name: '', phone: '' } }, true).data!.emergencyContact, null);
    assert.match(parsePatientInput({ bloodGroup: 'C+' }, true).error!, /blood group/);
});

test('age from DOB counts birthdays; recorded age grows with time', () => {
    assert.equal(ageOf({ dob: new Date('1990-12-22') }, new Date('2026-12-21')), 35);
    assert.equal(ageOf({ dob: new Date('1990-12-21') }, new Date('2026-12-21')), 36);
    assert.equal(ageOf({ ageYears: 30, ageRecordedAt: new Date('2024-12-21') }, new Date('2026-12-22')), 32);
    assert.equal(ageOf({}), null);
});

test('vitals: ranges, BMI always recalculated, °C converted', () => {
    const v = parseVitals({ bpSystolic: '120', bpDiastolic: 80, pulse: 72, weightKg: 70, heightCm: 175, bmi: 99, tempF: '' });
    assert.deepEqual(v.data, { bpSystolic: 120, bpDiastolic: 80, pulse: 72, weightKg: 70, heightCm: 175, bmi: 22.9 });
    assert.equal(parseVitals({ tempF: 38.5 }).data!.tempF, 101.3);
    assert.match(parseVitals({ spo2: 101 }).error!, /SpO2/);
    assert.match(parseVitals({ pulse: 'fast' }).error!, /number/);
    assert.match(parseVitals({ bpSystolic: 80, bpDiastolic: 90 }).error!, /upper number/);
    assert.equal(parseVitals({}).data, undefined);
    assert.equal(bmiOf(70, undefined), undefined);
    assert.equal(bmiOf(50, 150), 22.2);
});

test('ICD-10 picks are checked; search finds by code and words', () => {
    assert.deepEqual(parseIcd10([{ code: 'i10', title: 'Hypertension' }]).data, [{ code: 'I10', title: 'Hypertension' }]);
    assert.match(parseIcd10([{ code: 'DROP TABLE' }]).error!, /not an ICD-10/);
    assert.equal(searchIcd10('I10')[0].code, 'I10');
    assert.ok(searchIcd10('type 2 diab').some((x) => x.code === 'E11.9'));
    assert.ok(searchIcd10('fever').length > 0);
    assert.deepEqual(searchIcd10(''), []);
});

test('search box understands codes, mobiles and names', () => {
    assert.deepEqual(classifyQuery('p-12'), { kind: 'code', value: 'P-000012' });
    assert.deepEqual(classifyQuery('P000123'), { kind: 'code', value: 'P-000123' });
    assert.deepEqual(classifyQuery('98765 43210'), { kind: 'mobile', value: '9876543210' });
    assert.deepEqual(classifyQuery('+919876543210'), { kind: 'mobile', value: '9876543210' });
    assert.deepEqual(classifyQuery('9876'), { kind: 'mobile', value: '9876' });
    assert.deepEqual(classifyQuery('asha pat'), { kind: 'name', value: 'asha pat' });
    assert.equal(nameKeyOf('  Dr. Asha-Patel  '), 'dr asha patel');
});
