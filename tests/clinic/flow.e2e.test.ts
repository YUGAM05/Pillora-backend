import { mongoSkip, connectTestDb, disconnectTestDb } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../../src/models/User';
import Hospital from '../../src/models/Hospital';
import Doctor from '../../src/models/Doctor';
import Appointment from '../../src/models/Appointment';
import { runMigrations } from '../../src/migrations';
import clinicRoutes from '../../src/clinic/routes';
import publicRoutes from '../../src/clinic/publicRoutes';

/**
 * End to end, as a clinic day runs: register → book at the desk (walk-in) →
 * doctor starts the consultation (visit) → prescription finalised → bill from
 * the visit → paid → queue shows it paid; the patient opens both links.
 */
describe('Booking to prescription to invoice', { skip: mongoSkip }, () => {
    let server: http.Server; let base = ''; let pub = '';
    const tok: Record<string, string> = {};
    let doc: any;

    const call = async (url: string, who: string | null, method: string, body?: any) => {
        const r = await fetch(url, {
            method,
            headers: { 'content-type': 'application/json', ...(who && tok[who] ? { authorization: `Bearer ${tok[who]}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, json: await r.json().catch(() => null) as any };
    };
    const api = (who: string, method: string, path: string, body?: any) => call(base + path, who, method, body);

    before(async () => {
        await connectTestDb('flow');
        await runMigrations(() => {});
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tok[name] = jwt.sign({ id: String(u._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const owner = await mk('owner');
        const h = await Hospital.create({
            name: 'Flow Clinic', slug: 'flow-' + Date.now(), address: '1 Main Road', city: 'Ahmedabad', consultationFee: 400, user: owner._id,
            paymentStatus: 'Paid', subscriptionStartDate: new Date(Date.now() - 864e5), subscriptionExpiryDate: new Date(Date.now() + 60 * 864e5),
        });
        doc = await Doctor.create({ hospital: h._id, name: 'Meera Shah', specialty: 'General', fee: 400 });
        await mk('desk', { hospitalId: h._id, hospitalStaffRole: 'receptionist' });
        await mk('dr', { hospitalId: h._id, hospitalStaffRole: 'doctor', doctorId: doc._id });
        const app = express();
        app.use(express.json());
        app.use('/api/clinic-public', publicRoutes);
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        const root = `http://127.0.0.1:${(server.address() as any).port}`;
        base = `${root}/api/clinic`; pub = `${root}/api/clinic-public`;
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    test('one patient through the whole day', async () => {
        const p = await api('desk', 'POST', '/patients', { name: 'Kiran Desai', sex: 'male', ageYears: 41, mobile: '9898000011', consent: { treatment: true, messages: true } });
        assert.equal(p.status, 201, JSON.stringify(p.json));

        const w = await api('desk', 'POST', '/walk-in', { patientId: p.json.id, doctorId: doc._id });
        assert.equal(w.status, 201, JSON.stringify(w.json));
        assert.equal(w.json.status, 'arrived');

        const c = await api('dr', 'POST', `/appointments/${w.json.id}/status`, { status: 'consulting' });
        assert.equal(c.status, 200, JSON.stringify(c.json));
        const visitId = c.json.visitId;
        assert.ok(visitId);

        const rx = await api('dr', 'POST', `/visits/${visitId}/prescriptions`, {});
        assert.equal(rx.status, 201, JSON.stringify(rx.json));
        const put = await api('dr', 'PUT', `/prescriptions/${rx.json.id}`, {
            items: [{ medicineName: 'Tab Paracetamol 650', dose: '1 tab', frequency: '1-0-1', duration: '3 days', timing: 'after_food' }],
        });
        assert.equal(put.status, 200, JSON.stringify(put.json));
        const fin = await api('dr', 'POST', `/prescriptions/${rx.json.id}/finalize`);
        assert.equal(fin.status, 200, JSON.stringify(fin.json));
        assert.equal(fin.json.status, 'final');
        assert.equal((await api('dr', 'POST', `/appointments/${w.json.id}/status`, { status: 'done' })).status, 200);

        // The desk bills the visit: the consultation comes prefilled from the doctor's fee.
        const pre = await api('desk', 'GET', `/billing/prefill?visitId=${visitId}`);
        assert.equal(pre.status, 200, JSON.stringify(pre.json));
        assert.equal(String(pre.json.appointmentId), w.json.id, 'the visit knows its booking');
        assert.equal(pre.json.lines[0].unitPaise, 40000);
        const inv = await api('desk', 'POST', '/invoices', {
            patientId: p.json.id, visitId, appointmentId: pre.json.appointmentId, doctorId: pre.json.doctorId,
            lines: pre.json.lines, payment: { mode: 'upi', amountPaise: 40000, reference: 'UTR42' },
        });
        assert.equal(inv.status, 201, JSON.stringify(inv.json));
        assert.equal(inv.json.status, 'paid');
        assert.equal(inv.json.duePaise, 0);
        assert.match(inv.json.invoiceNumber, /^INV\/\d{4}-\d{2}\/000001$/);

        const a: any = await Appointment.findById(w.json.id).lean();
        assert.equal(a.paymentStatus, 'paid', 'the queue shows it paid');
        assert.equal(a.balanceDue, 0);
        assert.equal((await api('desk', 'GET', `/billing/prefill?visitId=${visitId}`)).json.existing.length, 1, 'a second bill would be flagged');

        // The patient gets both links.
        const rxLink = await api('desk', 'POST', `/prescriptions/${rx.json.id}/send`, { via: 'link' });
        assert.equal(rxLink.status, 200, JSON.stringify(rxLink.json));
        const invLink = await api('desk', 'POST', `/invoices/${inv.json.id}/send`, { via: 'link' });
        assert.equal(invLink.status, 200, JSON.stringify(invLink.json));
        const view = await call(`${pub}/inv/${invLink.json.url.split('/inv/')[1]}`, null, 'GET');
        assert.equal(view.status, 200);
        assert.equal(view.json.status, 'paid');

        const day = await api('owner', 'GET', '/reports/collections');
        assert.equal(day.json.total.netPaise, 40000);
        assert.equal(day.json.byMode[0].mode, 'upi');
        assert.equal(day.json.byDoctor[0].name, 'Meera Shah');
    });
});
