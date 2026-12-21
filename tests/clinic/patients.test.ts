import { mongoSkip, connectTestDb, disconnectTestDb } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User from '../../src/models/User';
import Hospital from '../../src/models/Hospital';
import Doctor from '../../src/models/Doctor';
import Patient from '../../src/clinic/models/Patient';
import PatientAccessLog from '../../src/clinic/models/PatientAccessLog';
import { isEncrypted } from '../../src/clinic/fieldCrypto';
import { runMigrations } from '../../src/migrations';
import clinicRoutes from '../../src/clinic/routes';

const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF');

describe('Patients module over HTTP with MongoDB', { skip: mongoSkip }, () => {
    let server: http.Server; let base = '';
    const tok: Record<string, string> = {};
    let hA: any; let doc1: any; let doc2: any;

    const api = async (who: string, method: string, path: string, body?: any) => {
        const isForm = body instanceof FormData;
        const r = await fetch(base + path, {
            method,
            headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), ...(tok[who] ? { authorization: `Bearer ${tok[who]}` } : {}) },
            body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
        });
        return { status: r.status, json: await r.json().catch(() => null) as any };
    };

    before(async () => {
        await connectTestDb('patients');
        await runMigrations(() => {});
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tok[name] = jwt.sign({ id: String(u._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const ownerA = await mk('ownerA');
        hA = await Hospital.create({ name: 'Clinic A', slug: 'a-' + Date.now(), address: 'a', city: 'Surat', consultationFee: 300, user: ownerA._id });
        const ownerB = await mk('ownerB');
        await Hospital.create({ name: 'Clinic B', slug: 'b-' + Date.now(), address: 'b', city: 'Surat', consultationFee: 300, user: ownerB._id });
        doc1 = await Doctor.create({ hospital: hA._id, name: 'Dr One', specialty: 'General', fee: 300 });
        doc2 = await Doctor.create({ hospital: hA._id, name: 'Dr Two', specialty: 'General', fee: 300 });
        await mk('reception', { hospitalId: hA._id, hospitalStaffRole: 'receptionist' });
        await mk('drOne', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc1._id });
        await mk('drTwo', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc2._id });
        await mk('accounts', { hospitalId: hA._id, hospitalStaffRole: 'accounts' });

        const app = express();
        app.use(express.json());
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        base = `http://127.0.0.1:${(server.address() as any).port}/api/clinic`;
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    const asha = { name: 'Asha Patel', sex: 'female', ageYears: 34, mobile: '9876500001', allergies: 'Penicillin, sulfa', address: '12 MG Road', consent: { treatment: true, messages: true } };
    let ashaId = '';

    test('registration needs treatment consent; then gets P-000001 and is encrypted at rest', async () => {
        const noConsent = await api('reception', 'POST', '/patients', { ...asha, consent: {} });
        assert.equal(noConsent.status, 400);
        assert.equal(noConsent.json.code, 'CONSENT_REQUIRED');

        const r = await api('reception', 'POST', '/patients', asha);
        assert.equal(r.status, 201, JSON.stringify(r.json));
        assert.equal(r.json.code, 'P-000001');
        assert.equal(r.json.allergies, 'Penicillin, sulfa');
        ashaId = r.json.id;

        const raw: any = await mongoose.connection.db!.collection('clinic_patients').findOne({ _id: new mongoose.Types.ObjectId(ashaId) });
        assert.ok(isEncrypted(raw.allergies) && isEncrypted(raw.address));
        assert.equal(raw.mobile, '9876500001');
        assert.equal(await mongoose.connection.db!.collection('clinic_consents').countDocuments({ patientId: raw._id }), 2);
    });

    test('same mobile warns; staff can confirm a family member', async () => {
        const dup = await api('reception', 'POST', '/patients', { ...asha, name: 'Ravi Patel', sex: 'male' });
        assert.equal(dup.status, 409);
        assert.equal(dup.json.code, 'POSSIBLE_DUPLICATE');
        assert.equal(dup.json.matches[0].name, 'Asha Patel');
        const check = await api('reception', 'GET', '/patients/check-mobile?mobile=98765%2000001');
        assert.equal(check.json.matches.length, 1);
        const ok = await api('reception', 'POST', '/patients', { ...asha, name: 'Ravi Patel', sex: 'male', confirmDuplicate: true });
        assert.equal(ok.status, 201);
        assert.equal(ok.json.code, 'P-000002');
    });

    test('search by name, mobile and patient ID', async () => {
        assert.equal((await api('reception', 'GET', '/patients?q=pat')).json.items.length, 2);
        assert.equal((await api('reception', 'GET', '/patients?q=asha%20pa')).json.items.length, 1);
        assert.equal((await api('reception', 'GET', '/patients?q=ravi')).json.items[0].code, 'P-000002');
        assert.equal((await api('reception', 'GET', '/patients?q=98765')).json.items.length, 2);
        assert.equal((await api('reception', 'GET', '/patients?q=p-1')).json.items[0].name, 'Asha Patel');
        assert.equal((await api('reception', 'GET', '/patients?q=.*')).json.items.length, 0, 'regex characters are literal');
    });

    test('another clinic cannot find or open these patients', async () => {
        assert.equal((await api('ownerB', 'GET', '/patients?q=asha')).json.items.length, 0);
        assert.equal((await api('ownerB', 'GET', `/patients/${ashaId}`)).status, 404);
        assert.equal((await api('ownerB', 'PUT', `/patients/${ashaId}`, { name: 'Hacked' })).status, 404);
        assert.equal((await api('ownerB', 'GET', `/patients/${ashaId}/visits`)).status, 404);
        assert.equal((await api('accounts', 'GET', '/patients?q=asha')).status, 403, 'accounts role has no patient access');
    });

    test('edit records changed field names only in the access log', async () => {
        const r = await api('reception', 'PUT', `/patients/${ashaId}`, { allergies: 'Penicillin, sulfa, peanuts', bloodGroup: 'B+' });
        assert.equal(r.status, 200);
        assert.equal(r.json.bloodGroup, 'B+');
        const logs: any[] = await PatientAccessLog.find({ hospitalId: hA._id, entity: 'patient', action: 'update' }).lean();
        assert.deepEqual(logs[0].fieldsChanged.sort(), ['allergies', 'bloodGroup']);
        assert.ok(!JSON.stringify(await PatientAccessLog.find({ hospitalId: hA._id }).lean()).includes('peanuts'));
    });

    let visitId = '';
    test('reception records vitals but no clinical notes, and sees no clinical text', async () => {
        const v = await api('reception', 'POST', `/patients/${ashaId}/visits`, { doctorId: String(doc1._id), vitals: { weightKg: 60, heightCm: 160, bpSystolic: 130, bpDiastolic: 85 } });
        assert.equal(v.status, 201, JSON.stringify(v.json));
        assert.equal(v.json.vitals.bmi, 23.4);
        assert.equal(v.json.doctorName, 'Dr One');
        assert.equal(v.json.diagnosisText, undefined);
        visitId = v.json.id;
        assert.equal((await api('reception', 'PUT', `/visits/${visitId}`, { diagnosisText: 'x' })).status, 403);
        assert.equal((await api('reception', 'POST', `/patients/${ashaId}/visits`, { chiefComplaint: 'fever' })).status, 403);
    });

    test('doctor writes the consultation; reception timeline hides it; other doctor cannot edit', async () => {
        const u = await api('drOne', 'PUT', `/visits/${visitId}`, {
            chiefComplaint: 'Headache 3 days', diagnosisText: 'Hypertension', icd10: [{ code: 'I10', title: 'Essential hypertension' }],
            advice: 'Low salt', followUpDate: '2027-01-05',
        });
        assert.equal(u.status, 200, JSON.stringify(u.json));
        assert.equal(u.json.diagnosisText, 'Hypertension');
        const recTimeline = await api('reception', 'GET', `/patients/${ashaId}/visits`);
        assert.equal(recTimeline.json.clinical, false);
        assert.equal(recTimeline.json.items[0].diagnosisText, undefined);
        assert.ok(recTimeline.json.items[0].followUpDate);
        const docTimeline = await api('drTwo', 'GET', `/patients/${ashaId}/visits`);
        assert.equal(docTimeline.json.items[0].icd10[0].code, 'I10');
        assert.equal((await api('drTwo', 'PUT', `/visits/${visitId}`, { advice: 'changed' })).status, 403);
        assert.equal((await api('ownerA', 'PUT', `/visits/${visitId}`, { notes: 'owner note' })).status, 200);
        const raw: any = await mongoose.connection.db!.collection('clinic_visits').findOne({ _id: new mongoose.Types.ObjectId(visitId) });
        assert.ok(isEncrypted(raw.diagnosisText) && isEncrypted(raw.vitals) && isEncrypted(raw.icd10));
        assert.equal((await api('drOne', 'PUT', `/visits/${visitId}`, { icd10: [{ code: 'bad code' }] })).status, 400);
    });

    test('doctor visit defaults to the logged-in doctor; soft delete hides it', async () => {
        const v = await api('drTwo', 'POST', `/patients/${ashaId}/visits`, { chiefComplaint: 'Cough' });
        assert.equal(v.status, 201);
        assert.equal(v.json.doctorName, 'Dr Two');
        assert.equal((await api('drTwo', 'DELETE', `/visits/${v.json.id}`)).status, 200);
        assert.equal((await api('drTwo', 'GET', `/visits/${v.json.id}`)).status, 404);
        assert.equal(await mongoose.connection.db!.collection('clinic_visits').countDocuments({ _id: new mongoose.Types.ObjectId(v.json.id) }), 1, 'kept in the database');
        const p = await api('drOne', 'GET', `/patients/${ashaId}`);
        assert.equal(p.json.counts.visits, 1);
        assert.ok(p.json.lastVisitAt);
    });

    test('reports: checked by content, listed for reception, opened only by clinical roles', async () => {
        const fd = new FormData();
        fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'cbc.pdf');
        fd.append('title', 'CBC report');
        const up = await api('reception', 'POST', `/patients/${ashaId}/files`, fd);
        assert.equal(up.status, 201, JSON.stringify(up.json));
        const bad = new FormData();
        bad.append('file', new Blob([Buffer.from('MZ this is an exe')], { type: 'application/pdf' }), 'virus.pdf');
        assert.equal((await api('reception', 'POST', `/patients/${ashaId}/files`, bad)).status, 400);
        const list = await api('reception', 'GET', `/patients/${ashaId}/files`);
        assert.equal(list.json.items[0].title, 'CBC report');
        assert.equal(list.json.canOpen, false);
        assert.equal((await api('reception', 'GET', `/files/${up.json.id}/url`)).status, 403);
        assert.match((await api('drOne', 'GET', `/files/${up.json.id}/url`)).json.url, /^memory:\/\//);
        assert.equal((await api('ownerB', 'GET', `/files/${up.json.id}/url`)).status, 404);
    });

    test('ICD-10 search is for clinical roles', async () => {
        assert.equal((await api('drOne', 'GET', '/icd10?q=hyperten')).json.items[0].code, 'I10');
        assert.equal((await api('reception', 'GET', '/icd10?q=fever')).status, 403);
    });

    test('templates: doctors keep personal ones, owners share; reception has none', async () => {
        const mine = await api('drOne', 'POST', '/templates', { name: 'Fever adult', specialty: 'General', body: { chiefComplaint: 'Fever since', advice: 'Fluids' } });
        assert.equal(mine.status, 201);
        assert.equal(mine.json.shared, false);
        const shared = await api('ownerA', 'POST', '/templates', { name: 'BP review', body: { advice: 'Low salt diet' } });
        assert.equal(shared.json.shared, true);
        const two = await api('drTwo', 'GET', '/templates?kind=notes');
        assert.deepEqual(two.json.items.map((t: any) => t.name), ['BP review']);
        assert.equal(two.json.items[0].canEdit, false);
        assert.equal((await api('drTwo', 'PUT', `/templates/${shared.json.id}`, { name: 'x' })).status, 403);
        assert.equal((await api('drTwo', 'PUT', `/templates/${mine.json.id}`, { name: 'x' })).status, 404);
        assert.equal((await api('reception', 'GET', '/templates')).status, 403);
        assert.equal((await api('drOne', 'POST', '/templates', { name: 'Empty', body: {} })).status, 400);
    });

    test('consent can be withdrawn and given again', async () => {
        assert.equal((await api('reception', 'POST', `/patients/${ashaId}/consents`, { purpose: 'messages', given: false })).status, 200);
        assert.equal((await api('reception', 'GET', `/patients/${ashaId}`)).json.consent.messages, false);
        await api('reception', 'POST', `/patients/${ashaId}/consents`, { purpose: 'messages', given: true });
        assert.equal((await api('reception', 'GET', `/patients/${ashaId}`)).json.consent.messages, true);
    });

    test('DPDP: desk logs requests; only the owner exports and deletes', async () => {
        const exp = await api('reception', 'POST', `/patients/${ashaId}/data-requests`, { kind: 'export' });
        assert.equal(exp.status, 201);
        assert.equal((await api('reception', 'POST', `/patients/${ashaId}/data-requests`, { kind: 'export' })).status, 409);
        assert.equal((await api('reception', 'GET', '/data-requests')).status, 403);
        assert.equal((await api('ownerB', 'POST', `/data-requests/${exp.json.id}/export`)).status, 404, 'other clinic owner cannot see it');
        const data = await api('ownerA', 'POST', `/data-requests/${exp.json.id}/export`);
        assert.equal(data.status, 200);
        assert.equal(data.json.patient.allergies, 'Penicillin, sulfa, peanuts');
        assert.equal(data.json.visits[0].diagnosis, 'Hypertension');

        const del = await api('reception', 'POST', `/patients/${ashaId}/data-requests`, { kind: 'delete' });
        assert.equal((await api('ownerA', 'POST', `/data-requests/${del.json.id}/delete`, { confirmCode: 'P-000002' })).status, 400);
        assert.equal((await api('ownerA', 'POST', `/data-requests/${del.json.id}/delete`, { confirmCode: 'p-000001' })).status, 200);
        assert.equal((await api('reception', 'GET', `/patients/${ashaId}`)).status, 404);
        assert.equal((await api('reception', 'GET', '/patients?q=asha')).json.items.length, 0);
        const raw: any = await Patient.findOne({ hospitalId: hA._id, _id: ashaId }).lean();
        assert.equal(raw.name, 'Deleted patient');
        assert.equal(raw.mobile, undefined);
        assert.equal(raw.allergies, undefined);
        assert.equal((await api('ownerA', 'POST', `/data-requests/${del.json.id}/delete`, { confirmCode: 'P-000001' })).status, 409);
    });
});
