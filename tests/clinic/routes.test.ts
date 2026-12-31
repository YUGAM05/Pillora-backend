import { mongoSkip, connectTestDb, disconnectTestDb } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../../src/models/User';
import Hospital from '../../src/models/Hospital';
import ClinicSettings from '../../src/clinic/models/ClinicSettings';
import PatientAccessLog from '../../src/clinic/models/PatientAccessLog';
import clinicRoutes from '../../src/clinic/routes';

describe('/api/clinic over HTTP with MongoDB', { skip: mongoSkip }, () => {
    let server: http.Server; let base = '';
    const tokens: Record<string, string> = {};
    let hospitalA: any; let hospitalB: any;

    const api = async (who: string, method: string, path: string, body?: any) => {
        const r = await fetch(base + path, {
            method,
            headers: { 'content-type': 'application/json', ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, json: await r.json().catch(() => null) };
    };

    before(async () => {
        await connectTestDb('routes');
        await ClinicSettings.createIndexes();
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tokens[name] = jwt.sign({ id: String(u._id), role: u.role }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const ownerA = await mk('ownerA');
        hospitalA = await Hospital.create({ name: 'Clinic A', slug: 'test-' + Math.random().toString(36).slice(2), address: 'a', city: 'Ahmedabad', consultationFee: 300, user: ownerA._id });
        const ownerB = await mk('ownerB');
        hospitalB = await Hospital.create({ name: 'Clinic B', slug: 'test-' + Math.random().toString(36).slice(2), address: 'b', city: 'Surat', consultationFee: 300, user: ownerB._id });
        await mk('receptionA', { hospitalId: hospitalA._id, hospitalStaffRole: 'receptionist' });
        await mk('doctorA', { hospitalId: hospitalA._id, hospitalStaffRole: 'doctor' });
        await mk('accountsA', { hospitalId: hospitalA._id, hospitalStaffRole: 'accounts' });
        await mk('deactivatedA', { hospitalId: hospitalA._id, hospitalStaffRole: 'administrator', isActiveStaff: false });
        const cust = await User.create({ name: 'cust', email: 'cust@test.local', role: 'customer', status: 'approved' });
        tokens.customer = jwt.sign({ id: String(cust._id), role: 'customer' }, process.env.JWT_SECRET!);

        const app = express();
        app.use(express.json());
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        base = `http://127.0.0.1:${(server.address() as any).port}`;
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    test('no token, customer, and deactivated staff are refused', async () => {
        assert.equal((await api('nobody', 'GET', '/api/clinic/me')).status, 401);
        assert.equal((await api('customer', 'GET', '/api/clinic/me')).status, 403);
        assert.equal((await api('deactivatedA', 'GET', '/api/clinic/me')).status, 403);
    });

    test('/me returns the clinic from the login and the role permissions', async () => {
        const r = await api('receptionA', 'GET', '/api/clinic/me');
        assert.equal(r.status, 200);
        assert.equal(r.json.hospital.name, 'Clinic A');
        assert.equal(r.json.role, 'receptionist');
        assert.ok(r.json.permissions.includes('billing'));
        assert.ok(!r.json.permissions.includes('clinicalRead'));
    });

    test('settings: owner can change, receptionist can read but not change, doctor cannot read', async () => {
        const put = await api('ownerA', 'PUT', '/api/clinic/settings', { gstin: '24abcde1234f1z5', gstEnabled: true, upiVpa: 'clinic@okhdfc', invoicePrefix: 'CA' });
        assert.equal(put.status, 200, JSON.stringify(put.json));
        assert.equal(put.json.gstin, '24ABCDE1234F1Z5');
        assert.equal((await api('receptionA', 'GET', '/api/clinic/settings')).json.invoicePrefix, 'CA');
        assert.equal((await api('receptionA', 'PUT', '/api/clinic/settings', { invoicePrefix: 'X' })).status, 403);
        assert.equal((await api('doctorA', 'GET', '/api/clinic/settings')).status, 403);
    });

    test('settings are per clinic: clinic B never sees clinic A values', async () => {
        const b = await api('ownerB', 'GET', '/api/clinic/settings');
        assert.equal(b.status, 200);
        assert.equal(b.json.invoicePrefix, 'INV');
        assert.equal(b.json.gstEnabled, false);
        // Sending another clinic's id in the body changes nothing about which clinic is used.
        await api('ownerB', 'PUT', '/api/clinic/settings', { hospitalId: String(hospitalA._id), invoicePrefix: 'BB' });
        assert.equal((await api('ownerA', 'GET', '/api/clinic/settings')).json.invoicePrefix, 'CA');
        assert.equal((await api('ownerB', 'GET', '/api/clinic/settings')).json.invoicePrefix, 'BB');
    });

    test('bad settings are refused', async () => {
        assert.equal((await api('ownerA', 'PUT', '/api/clinic/settings', { gstin: 'NOTAGSTIN' })).status, 400);
        assert.equal((await api('ownerA', 'PUT', '/api/clinic/settings', { upiVpa: 'not a vpa' })).status, 400);
        assert.equal((await api('ownerB', 'PUT', '/api/clinic/settings', { gstEnabled: true })).status, 400, 'GST needs a GSTIN');
    });

    test('access log: owner sees own clinic only; reception and accounts cannot open it', async () => {
        await PatientAccessLog.create({ hospitalId: hospitalA._id, actorRole: 'doctor', action: 'view', entity: 'patient' });
        await PatientAccessLog.create({ hospitalId: hospitalB._id, actorRole: 'doctor', action: 'view', entity: 'patient' });
        const a = await api('ownerA', 'GET', '/api/clinic/audit');
        assert.equal(a.status, 200);
        assert.equal(a.json.items.length, 1);
        assert.equal((await api('receptionA', 'GET', '/api/clinic/audit')).status, 403);
        assert.equal((await api('accountsA', 'GET', '/api/clinic/audit')).status, 403);
    });

    test('without CLINIC_DATA_KEY the module answers 503 instead of storing plain data', async () => {
        const saved = process.env.CLINIC_DATA_KEY;
        delete process.env.CLINIC_DATA_KEY;
        try {
            const r = await api('ownerA', 'GET', '/api/clinic/me');
            assert.equal(r.status, 503);
            assert.equal(r.json.code, 'CLINIC_NOT_CONFIGURED');
        } finally { process.env.CLINIC_DATA_KEY = saved; }
    });
});

test('route module loads without a database', () => { assert.ok(clinicRoutes); });
