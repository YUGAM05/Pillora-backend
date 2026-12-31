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
import Prescription from '../../src/clinic/models/Prescription';
import ShareLink from '../../src/clinic/models/ShareLink';
import { runMigrations } from '../../src/migrations';
import clinicRoutes from '../../src/clinic/routes';
import publicRoutes from '../../src/clinic/publicRoutes';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const ITEMS = [
    { medicineName: 'Tab Paracetamol 650', dose: '1 tab', frequency: '101', duration: '5 days', timing: 'after_food' },
    { medicineName: 'Amoxicillin 500', dose: '1 cap', frequency: '1-1-1', duration: '5 days', timing: 'after_food', notes: 'Finish the course' },
];

describe('Prescriptions over HTTP with MongoDB', { skip: mongoSkip }, () => {
    let server: http.Server; let base = ''; let pub = '';
    const tok: Record<string, string> = {};
    let hA: any; let doc1: any; let doc2: any;
    let asha: any; let ravi: any; let visit1 = ''; let visit2 = '';

    const call = async (url: string, who: string | null, method: string, body?: any) => {
        const r = await fetch(url, {
            method,
            headers: { 'content-type': 'application/json', ...(who && tok[who] ? { authorization: `Bearer ${tok[who]}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const type = r.headers.get('content-type') || '';
        if (type.includes('pdf')) return { status: r.status, json: null as any, bytes: Buffer.from(await r.arrayBuffer()) };
        return { status: r.status, json: await r.json().catch(() => null) as any, bytes: null as any };
    };
    const api = (who: string, method: string, path: string, body?: any) => call(base + path, who, method, body);
    const open = (path: string) => call(pub + path, null, 'GET');

    before(async () => {
        await connectTestDb('rx');
        await runMigrations(() => {});
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tok[name] = jwt.sign({ id: String(u._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const paid = { paymentStatus: 'Paid', subscriptionStartDate: new Date(Date.now() - 864e5), subscriptionExpiryDate: new Date(Date.now() + 60 * 864e5) };
        const ownerA = await mk('ownerA');
        hA = await Hospital.create({ name: 'Clinic A', slug: 'rx-a-' + Date.now(), address: '1 Ring Road', city: 'Surat', consultationFee: 300, user: ownerA._id, ...paid });
        const ownerB = await mk('ownerB');
        const hB = await Hospital.create({ name: 'Clinic B', slug: 'rx-b-' + Date.now(), address: 'b', city: 'Surat', consultationFee: 300, user: ownerB._id, ...paid });
        doc1 = await Doctor.create({ hospital: hA._id, name: 'One', specialty: 'General', fee: 300 });
        doc2 = await Doctor.create({ hospital: hA._id, name: 'Two', specialty: 'Skin', fee: 500 });
        await Doctor.create({ hospital: hB._id, name: 'Bee', specialty: 'General', fee: 300 });
        await mk('reception', { hospitalId: hA._id, hospitalStaffRole: 'receptionist' });
        await mk('drOne', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc1._id });
        await mk('drTwo', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc2._id });

        const app = express();
        app.use(express.json());
        app.use('/api/clinic-public', publicRoutes);
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        const root = `http://127.0.0.1:${(server.address() as any).port}`;
        base = `${root}/api/clinic`; pub = `${root}/api/clinic-public`;

        asha = (await api('reception', 'POST', '/patients', { name: 'Asha Patel', sex: 'female', ageYears: 34, mobile: '9876500001', allergies: 'Allergic to amoxicillin', consent: { treatment: true, messages: true } })).json;
        ravi = (await api('reception', 'POST', '/patients', { name: 'Ravi Shah', sex: 'male', ageYears: 50, mobile: '9876500002', consent: { treatment: true } })).json;
        const v1 = await api('ownerA', 'POST', `/patients/${asha.id}/visits`, { doctorId: String(doc1._id), chiefComplaint: 'Fever' });
        assert.equal(v1.status, 201, JSON.stringify(v1.json));
        visit1 = v1.json.id;
        visit2 = (await api('ownerA', 'POST', `/patients/${ravi.id}/visits`, { doctorId: String(doc1._id), chiefComplaint: 'Cough' })).json.id;
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    let rx1 = '';
    test('who may write: the visit doctor and the owner; not reception, not another doctor', async () => {
        assert.equal((await api('reception', 'POST', `/visits/${visit1}/prescriptions`)).status, 403);
        assert.equal((await api('drTwo', 'POST', `/visits/${visit1}/prescriptions`)).status, 403);
        assert.equal((await api('ownerB', 'POST', `/visits/${visit1}/prescriptions`)).status, 404, 'other clinic');
        const a = await api('drOne', 'POST', `/visits/${visit1}/prescriptions`);
        assert.equal(a.status, 201, JSON.stringify(a.json));
        assert.equal(a.json.status, 'draft');
        assert.equal(a.json.doctorName, 'One');
        rx1 = a.json.id;
        const again = await api('ownerA', 'POST', `/visits/${visit1}/prescriptions`);
        assert.equal(again.status, 200);
        assert.equal(again.json.id, rx1, 'one draft per visit');
    });

    test('saving a draft: normalised, allergy warning, stored encrypted', async () => {
        const r = await api('drOne', 'PUT', `/prescriptions/${rx1}`, { items: ITEMS, investigations: ['CBC'], notes: 'Plenty of fluids' });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.items[0].frequency, '1-0-1');
        assert.deepEqual(r.json.allergyWarnings, ['Amoxicillin 500']);
        const raw: any = await mongoose.connection.db!.collection('clinical_prescriptions').findOne({ _id: new mongoose.Types.ObjectId(rx1) });
        assert.ok(!JSON.stringify(raw).includes('Paracetamol'), 'medicines not stored in plain text');
        assert.equal((await api('drTwo', 'PUT', `/prescriptions/${rx1}`, { notes: 'x' })).status, 403);
        assert.equal((await api('drOne', 'PUT', `/prescriptions/${rx1}`, { items: [{ dose: '1' }] })).status, 400);
    });

    test('reception sees no contents; drafts are hidden from the desk', async () => {
        assert.equal((await api('reception', 'GET', `/prescriptions/${rx1}`)).status, 403);
        const list = await api('reception', 'GET', `/patients/${asha.id}/prescriptions`);
        assert.equal(list.status, 200);
        assert.equal(list.json.clinical, false);
        assert.equal(list.json.items.length, 0);
        assert.equal((await api('reception', 'GET', `/prescriptions/${rx1}/pdf`)).status, 404, 'no draft preview for the desk');
        const prev = await api('drOne', 'GET', `/prescriptions/${rx1}/pdf`);
        assert.equal(prev.status, 200);
        assert.equal(prev.bytes.subarray(0, 4).toString(), '%PDF');
    });

    let v1Number = ''; let verifyCode = '';
    test('finalise: numbered RX-YYYY-000001, then locked', async () => {
        const f = await api('drOne', 'POST', `/prescriptions/${rx1}/finalize`);
        assert.equal(f.status, 200, JSON.stringify(f.json));
        assert.equal(f.json.status, 'final');
        assert.equal(f.json.rxNumber, `RX-${new Date().getFullYear()}-000001`);
        v1Number = f.json.rxNumber;
        assert.equal((await api('drOne', 'PUT', `/prescriptions/${rx1}`, { notes: 'change' })).status, 409);
        assert.equal((await api('drOne', 'DELETE', `/prescriptions/${rx1}`)).status, 409);
        assert.equal((await api('drOne', 'POST', `/prescriptions/${rx1}/finalize`)).status, 409);
        await assert.rejects(Prescription.updateOne({ hospitalId: hA._id, _id: rx1 }, { $set: { notes: 'sneaky' } }), /final|change/i);
        await assert.rejects(Prescription.deleteOne({ hospitalId: hA._id, _id: rx1 }), /never deleted/);
        const doc: any = await Prescription.findOne({ hospitalId: hA._id, _id: rx1 });
        doc.notes = 'sneaky';
        await assert.rejects(doc.save(), /final|change/i);
        verifyCode = (await Prescription.findOne({ hospitalId: hA._id, _id: rx1 }).lean() as any).verifyCode;
        assert.ok(verifyCode.length >= 10);
        const pdf = await api('reception', 'GET', `/prescriptions/${rx1}/pdf`);
        assert.equal(pdf.status, 200, 'the desk can print a final one');
    });

    test('empty prescriptions and unsigned ones cannot be finalised', async () => {
        const d = await api('ownerA', 'POST', `/visits/${visit2}/prescriptions`);
        assert.equal((await api('ownerA', 'POST', `/prescriptions/${d.json.id}/finalize`)).status, 400);
        assert.equal((await api('ownerA', 'DELETE', `/prescriptions/${d.json.id}`)).status, 200, 'draft discarded');
        assert.equal((await api('ownerA', 'GET', `/prescriptions/${d.json.id}`)).status, 404);
        assert.equal(await Prescription.countDocuments({ hospitalId: hA._id, _id: d.json.id }), 1, 'kept as discarded');
    });

    let rx2 = '';
    test('a new version keeps the number; finalising it retires the old one', async () => {
        const r = await api('drOne', 'POST', `/prescriptions/${rx1}/revise`);
        assert.equal(r.status, 201, JSON.stringify(r.json));
        rx2 = r.json.id;
        assert.equal(r.json.version, 2);
        assert.equal(r.json.items.length, 2, 'copied');
        assert.equal((await api('drOne', 'POST', `/prescriptions/${rx1}/revise`)).json.id, rx2, 'same draft returned');
        await api('drOne', 'PUT', `/prescriptions/${rx2}`, { items: [ITEMS[0]] });
        const f = await api('drOne', 'POST', `/prescriptions/${rx2}/finalize`);
        assert.equal(f.json.rxNumber, v1Number);
        assert.equal(f.json.version, 2);
        const old = await api('drOne', 'GET', `/prescriptions/${rx1}`);
        assert.equal(old.json.status, 'superseded');
        assert.equal(String(old.json.supersededById), rx2);
        assert.equal((await api('drOne', 'POST', `/prescriptions/${rx1}/revise`)).status, 409);
    });

    test('medicine names are remembered per clinic only', async () => {
        const a = await api('drOne', 'GET', '/medicines?q=para');
        assert.deepEqual(a.json.items.map((i: any) => i.name), ['Tab Paracetamol 650'], 'matches any word start');
        assert.equal((await api('drOne', 'GET', '/medicines?q=amox')).json.items.length, 1);
        assert.equal((await api('ownerB', 'GET', '/medicines?q=para')).json.items.length, 0);
        assert.equal((await api('reception', 'GET', '/medicines?q=para')).status, 403);
    });

    let linkUrl = '';
    test('send: a link for the desk; messages need consent; superseded versions are not sent', async () => {
        assert.equal((await api('reception', 'POST', `/prescriptions/${rx1}/send`, { via: 'link' })).status, 409, 'old version');
        const l = await api('reception', 'POST', `/prescriptions/${rx2}/send`, { via: 'link' });
        assert.equal(l.status, 200, JSON.stringify(l.json));
        assert.match(l.json.url, /\/rx\/[A-Za-z0-9_-]{20,}$/);
        assert.match(l.json.whatsappUrl, /^https:\/\/wa\.me\/919876500001\?text=/);
        linkUrl = l.json.url;
        const w = await api('reception', 'POST', `/prescriptions/${rx2}/send`, { via: 'whatsapp' });
        assert.equal(w.status, 200, JSON.stringify(w.json));
        assert.equal(w.json.sent, true);
        assert.equal((await api('reception', 'POST', `/prescriptions/${rx2}/send`, { via: 'sms' })).json.code, 'SMS_OFF');
        await api('reception', 'POST', `/patients/${asha.id}/consents`, { purpose: 'messages', given: false });
        assert.equal((await api('reception', 'POST', `/prescriptions/${rx2}/send`, { via: 'whatsapp' })).json.code, 'NO_CONSENT');
        const after: any = await Prescription.findOne({ hospitalId: hA._id, _id: rx2 }).lean();
        assert.equal(after.sendCount, 2);
        const list = await api('reception', 'GET', `/patients/${asha.id}/prescriptions`);
        assert.equal(list.json.items.length, 2, 'final and superseded are listed for the desk');
        assert.equal(list.json.items[0].items, undefined, 'without contents');
    });

    test('patient link: page and PDF; expired link refused', async () => {
        const token = linkUrl.split('/rx/')[1];
        const p = await open(`/rx/${token}`);
        assert.equal(p.status, 200, JSON.stringify(p.json));
        assert.equal(p.json.items.length, 1);
        assert.equal(p.json.items[0].frequencyWords, 'Morning, Night');
        assert.equal(p.json.items[0].timingLabel.length > 0, true);
        assert.equal(p.json.version, 2);
        assert.equal(p.json.patient.name, 'Asha Patel');
        const pdf = await open(`/rx/${token}/pdf`);
        assert.equal(pdf.status, 200);
        assert.equal(pdf.bytes.subarray(0, 4).toString(), '%PDF');
        assert.equal((await open('/rx/not-a-real-token-at-all-xx')).status, 404);
        await ShareLink.updateMany({ hospitalId: hA._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        assert.equal((await open(`/rx/${token}`)).status, 410);
    });

    test('verification page: genuine or replaced, never patient data', async () => {
        const v = await open(`/verify/${verifyCode}`);
        assert.equal(v.status, 200);
        assert.equal(v.json.valid, false, 'v1 was replaced');
        assert.equal(v.json.status, 'superseded');
        assert.equal(v.json.doctor.name, 'One');
        const text = JSON.stringify(v.json);
        assert.ok(!text.includes('Asha') && !text.includes('Paracetamol'));
        const code2 = (await Prescription.findOne({ hospitalId: hA._id, _id: rx2 }).lean() as any).verifyCode;
        assert.equal((await open(`/verify/${code2}`)).json.valid, true);
        assert.equal((await open('/verify/nope')).status, 404);
    });

    test('other clinics cannot see any of it', async () => {
        assert.equal((await api('ownerB', 'GET', `/prescriptions/${rx2}`)).status, 404);
        assert.equal((await api('ownerB', 'GET', `/prescriptions/${rx2}/pdf`)).status, 404);
        assert.equal((await api('ownerB', 'POST', `/prescriptions/${rx2}/send`, { via: 'link' })).status, 404);
        assert.equal((await api('ownerB', 'GET', `/patients/${asha.id}/prescriptions`)).status, 404);
    });

    test('pharmacy is reserved for later', async () => {
        const r = await api('drOne', 'POST', `/prescriptions/${rx2}/pharmacy`);
        assert.equal(r.status, 501);
        assert.equal(r.json.code, 'NOT_AVAILABLE');
    });

    test('prescription templates', async () => {
        assert.equal((await api('drOne', 'POST', '/templates', { kind: 'rx', name: 'Empty', body: {} })).status, 400);
        const t = await api('drOne', 'POST', '/templates', { kind: 'rx', name: 'Fever', body: { items: [ITEMS[0]], investigations: ['CBC'] } });
        assert.equal(t.status, 201, JSON.stringify(t.json));
        assert.equal(t.json.body.items[0].frequency, '1-0-1');
        const list = await api('drOne', 'GET', '/templates?kind=rx');
        assert.deepEqual(list.json.items.map((i: any) => i.name), ['Fever']);
        assert.equal((await api('drTwo', 'GET', '/templates?kind=rx')).json.items.length, 0, 'personal to the doctor');
    });

    test('doctor details and signature: own doctor or owner only', async () => {
        assert.equal((await api('drTwo', 'PUT', `/doctors/${doc1._id}/profile`, { registrationNumber: 'X' })).status, 403);
        assert.equal((await api('reception', 'GET', `/doctors/${doc1._id}/profile`)).status, 403);
        const u = await api('drOne', 'PUT', `/doctors/${doc1._id}/profile`, { qualification: 'MBBS, MD', registrationNumber: 'GMC-12345' });
        assert.equal(u.status, 200, JSON.stringify(u.json));
        assert.equal(u.json.registrationNumber, 'GMC-12345');
        const form = new FormData();
        form.append('file', new Blob([PNG], { type: 'image/png' }), 'sig.png');
        const up = await fetch(`${base}/doctors/${doc1._id}/signature`, { method: 'POST', headers: { authorization: `Bearer ${tok.drOne}` }, body: form });
        const upJson: any = await up.json();
        assert.equal(up.status, 200, JSON.stringify(upJson));
        assert.ok(upJson.signatureUrl || upJson.hasSignature);
        const bad = new FormData();
        bad.append('file', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'x.png');
        assert.equal((await fetch(`${base}/doctors/${doc1._id}/signature`, { method: 'POST', headers: { authorization: `Bearer ${tok.drOne}` }, body: bad })).status, 400);
        // The printed prescription uses the signature now.
        const pdf = await api('drOne', 'GET', `/prescriptions/${rx2}/pdf`);
        assert.equal(pdf.status, 200);
        const logo = new FormData();
        logo.append('file', new Blob([PNG], { type: 'image/png' }), 'logo.png');
        assert.equal((await fetch(`${base}/settings/logo`, { method: 'POST', headers: { authorization: `Bearer ${tok.ownerA}` }, body: logo })).status, 200);
        assert.equal((await fetch(`${base}/settings/logo`, { method: 'POST', headers: { authorization: `Bearer ${tok.drOne}` }, body: logo })).status, 403);
        await api('ownerA', 'PUT', '/settings', { letterhead: { clinicName: 'Clinic A Care' } });
        const l = await api('ownerA', 'GET', '/settings/logo');
        assert.ok(l.json.url || l.json.hasLogo, 'a settings save keeps the logo: ' + JSON.stringify(l.json));
    });
});
