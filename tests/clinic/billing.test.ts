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
import Appointment from '../../src/models/Appointment';
import Patient from '../../src/clinic/models/Patient';
import Invoice from '../../src/clinic/models/Invoice';
import ClinicPayment from '../../src/clinic/models/Payment';
import { anonymizePatient } from '../../src/clinic/controllers/dataRequestController';
import { financialYear } from '../../src/clinic/counters';
import { runMigrations } from '../../src/migrations';
import clinicRoutes from '../../src/clinic/routes';
import publicRoutes from '../../src/clinic/publicRoutes';

describe('Billing over HTTP with MongoDB', { skip: mongoSkip }, () => {
    let server: http.Server; let base = ''; let pub = '';
    const tok: Record<string, string> = {};
    let hA: any; let doc1: any; let doc2: any;
    let asha: any; let ravi: any;
    const FY = financialYear();
    const num = (n: number) => `INV/${FY}/${String(n).padStart(6, '0')}`;

    const call = async (url: string, who: string | null, method: string, body?: any) => {
        const r = await fetch(url, {
            method,
            headers: { 'content-type': 'application/json', ...(who && tok[who] ? { authorization: `Bearer ${tok[who]}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const type = r.headers.get('content-type') || '';
        if (type.includes('pdf')) return { status: r.status, json: null as any, bytes: Buffer.from(await r.arrayBuffer()), text: '', type };
        if (type.includes('csv')) return { status: r.status, json: null as any, bytes: null as any, text: await r.text(), type };
        return { status: r.status, json: await r.json().catch(() => null) as any, bytes: null as any, text: '', type };
    };
    const api = (who: string, method: string, path: string, body?: any) => call(base + path, who, method, body);
    const open = (path: string) => call(pub + path, null, 'GET');

    before(async () => {
        await connectTestDb('billing');
        await runMigrations(() => {});
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tok[name] = jwt.sign({ id: String(u._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const paid = { paymentStatus: 'Paid', subscriptionStartDate: new Date(Date.now() - 864e5), subscriptionExpiryDate: new Date(Date.now() + 60 * 864e5) };
        const ownerA = await mk('ownerA');
        hA = await Hospital.create({ name: 'Clinic A', slug: 'bill-a-' + Date.now(), address: '1 Ring Road', city: 'Surat', consultationFee: 300, user: ownerA._id, ...paid });
        const ownerB = await mk('ownerB');
        const hB = await Hospital.create({ name: 'Clinic B', slug: 'bill-b-' + Date.now(), address: 'b', city: 'Surat', consultationFee: 300, user: ownerB._id, ...paid });
        doc1 = await Doctor.create({ hospital: hA._id, name: 'One', specialty: 'General', fee: 300 });
        doc2 = await Doctor.create({ hospital: hA._id, name: 'Two', specialty: 'Skin', fee: 500 });
        await Doctor.create({ hospital: hB._id, name: 'Bee', specialty: 'General', fee: 300 });
        await mk('reception', { hospitalId: hA._id, hospitalStaffRole: 'receptionist' });
        await mk('accounts', { hospitalId: hA._id, hospitalStaffRole: 'accounts' });
        await mk('drOne', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc1._id });
        await mk('drTwo', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc2._id });

        const app = express();
        app.use(express.json());
        app.use('/api/clinic-public', publicRoutes);
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        const root = `http://127.0.0.1:${(server.address() as any).port}`;
        base = `${root}/api/clinic`; pub = `${root}/api/clinic-public`;

        asha = (await api('reception', 'POST', '/patients', { name: 'Asha Patel', sex: 'female', ageYears: 34, mobile: '9876500001', consent: { treatment: true, messages: true } })).json;
        ravi = (await api('reception', 'POST', '/patients', { name: 'Ravi Shah', sex: 'male', ageYears: 50, mobile: '9876500002', consent: { treatment: true } })).json;
        assert.ok(asha?.id && ravi?.id);
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    let consult = '';
    test('price list: the owner edits it, the desk only reads it, names are unique per clinic', async () => {
        assert.equal((await api('reception', 'POST', '/services', { name: 'X-ray', pricePaise: 30000 })).status, 403);
        const c = await api('ownerA', 'POST', '/services', { name: 'Consultation - Dr. One', kind: 'consultation', pricePaise: 40000, doctorId: String(doc1._id) });
        assert.equal(c.status, 201, JSON.stringify(c.json));
        consult = c.json.id;
        assert.equal((await api('ownerA', 'POST', '/services', { name: 'consultation - dr. one', pricePaise: 1 })).json.code, 'EXISTS');
        assert.equal((await api('ownerA', 'POST', '/services', { name: 'Dressing', pricePaise: 15000, sacCode: '12' })).status, 400);
        assert.equal((await api('ownerA', 'POST', '/services', { name: 'Dressing', kind: 'procedure', pricePaise: 15000, sacCode: '9993' })).status, 201);
        const off = await api('ownerA', 'POST', '/services', { name: 'Old package', kind: 'package', pricePaise: 99900 });
        assert.equal((await api('ownerA', 'PUT', `/services/${off.json.id}`, { active: false })).status, 200);
        const list = await api('reception', 'GET', '/services');
        assert.equal(list.status, 200);
        assert.deepEqual(list.json.items.map((s: any) => s.name).sort(), ['Consultation - Dr. One', 'Dressing'], 'inactive hidden from the desk list');
        assert.equal((await api('ownerA', 'GET', '/services?all=1')).json.items.length, 3);
        assert.equal((await api('ownerB', 'GET', '/services')).json.items.length, 0, 'other clinic sees nothing');
        assert.equal((await api('ownerB', 'PUT', `/services/${consult}`, { pricePaise: 1 })).status, 404);
    });

    let appt = ''; let inv1 = ''; let inv1Total = 0;
    test('bill from a booking: prefilled consultation, discount, part payment, numbered, encrypted', async () => {
        const w = await api('reception', 'POST', '/walk-in', { patientId: asha.id, doctorId: doc1._id });
        assert.equal(w.status, 201, JSON.stringify(w.json));
        appt = w.json.id;
        const pre = await api('reception', 'GET', `/billing/prefill?appointmentId=${appt}`);
        assert.equal(pre.status, 200, JSON.stringify(pre.json));
        assert.equal(String(pre.json.patient.id), asha.id);
        assert.equal(String(pre.json.doctorId), String(doc1._id));
        assert.equal(pre.json.lines[0].unitPaise, 40000, "the doctor's own consultation price");

        const lines = [pre.json.lines[0], { description: 'Dressing', qty: 2, unitPaise: 15000 }];
        const r = await api('reception', 'POST', '/invoices', {
            patientId: asha.id, appointmentId: appt, doctorId: String(doc1._id), lines, discountPercent: 10,
            payment: { mode: 'cash', amountPaise: 20000 },
        });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        inv1 = r.json.id; inv1Total = r.json.totalPaise;
        assert.equal(r.json.invoiceNumber, num(1));
        assert.equal(r.json.subtotalPaise, 70000);
        assert.equal(r.json.discountPaise, 7000);
        assert.equal(r.json.taxPaise, 0, 'GST off by default');
        assert.equal(r.json.totalPaise, 63000);
        assert.equal(r.json.paidPaise, 20000);
        assert.equal(r.json.duePaise, 43000);
        assert.equal(r.json.status, 'partially_paid');
        assert.equal(r.json.payments.length, 1);
        assert.equal(r.json.canRefund, false, 'reception may not refund');

        const a: any = await Appointment.findById(appt).lean();
        assert.equal(a.paymentStatus, 'partial');
        assert.equal(a.balanceDue, 430);
        const raw: any = await mongoose.connection.db!.collection('clinic_invoices').findOne({ _id: new mongoose.Types.ObjectId(inv1) });
        const s = JSON.stringify(raw);
        assert.ok(!s.includes('Asha') && !s.includes('Dressing'), 'names and items not stored in plain text');

        const dup = await api('reception', 'POST', '/invoices', { patientId: asha.id, appointmentId: appt, lines });
        assert.equal(dup.status, 409);
        assert.equal(dup.json.code, 'ALREADY_BILLED');
        assert.equal((await api('reception', 'POST', '/invoices', { patientId: asha.id, lines: [] })).status, 400);
        assert.equal((await api('reception', 'POST', '/invoices', { patientId: asha.id, lines, payment: { mode: 'cash', amountPaise: 99999999 } })).status, 400, 'overpayment refused');
    });

    let inv2 = '';
    test('standalone bill numbers follow on; the desk can find bills by number, patient ID and "due"', async () => {
        const r = await api('reception', 'POST', '/invoices', { patientId: ravi.id, lines: [{ description: 'ECG', qty: 1, unitPaise: 25000 }] });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        inv2 = r.json.id;
        assert.equal(r.json.invoiceNumber, num(2));
        assert.equal(r.json.status, 'issued');
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
        const all = await api('reception', 'GET', `/invoices?from=${today}&to=${today}`);
        assert.equal(all.json.items.length, 2);
        assert.equal((await api('reception', 'GET', '/invoices?q=2')).json.items[0].invoiceNumber, num(2));
        assert.equal((await api('reception', 'GET', `/invoices?q=${ravi.code}`)).json.items.length, 1);
        assert.equal((await api('reception', 'GET', '/invoices?status=due')).json.items.length, 2);
        assert.equal((await api('reception', 'GET', `/patients/${asha.id}/invoices`)).json.items.length, 1);
    });

    test('payments: two at once cannot both take the same balance; then nothing is due', async () => {
        const [a, b] = await Promise.all([
            api('reception', 'POST', `/invoices/${inv1}/payments`, { mode: 'upi', amountPaise: 43000, reference: 'UTR1' }),
            api('reception', 'POST', `/invoices/${inv1}/payments`, { mode: 'upi', amountPaise: 43000, reference: 'UTR2' }),
        ]);
        assert.deepEqual([a.status, b.status].sort(), [200, 409]);
        const inv = (await api('reception', 'GET', `/invoices/${inv1}`)).json;
        assert.equal(inv.status, 'paid');
        assert.equal(inv.duePaise, 0);
        assert.equal(inv.paidPaise, 63000);
        assert.equal(await ClinicPayment.countDocuments({ hospitalId: hA._id, invoiceId: inv1 }), 2);
        assert.equal((await api('reception', 'POST', `/invoices/${inv1}/payments`, { mode: 'cash', amountPaise: 100 })).json.code, 'PAID');
        assert.equal(((await Appointment.findById(appt).lean()) as any).paymentStatus, 'paid');
    });

    test('refunds: owner / accounts only, with a reason, never more than was paid', async () => {
        assert.equal((await api('reception', 'POST', `/invoices/${inv1}/refunds`, { mode: 'cash', amountPaise: 5000, reason: 'Dressing not done' })).status, 403);
        assert.equal((await api('accounts', 'POST', `/invoices/${inv1}/refunds`, { mode: 'cash', amountPaise: 5000, reason: '' })).status, 400);
        assert.equal((await api('accounts', 'POST', `/invoices/${inv1}/refunds`, { mode: 'cash', amountPaise: 63001, reason: 'Too much' })).status, 400);
        assert.equal((await api('accounts', 'POST', `/invoices/${inv2}/refunds`, { mode: 'cash', amountPaise: 100, reason: 'Nothing paid' })).json.code, 'NOTHING_PAID');
        const r = await api('accounts', 'POST', `/invoices/${inv1}/refunds`, { mode: 'cash', amountPaise: 5000, reason: 'Dressing not done' });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(r.json.refundedPaise, 5000);
        assert.equal(r.json.duePaise, 5000, 'a refund on a live bill puts that amount back as due');
        assert.equal(r.json.status, 'partially_paid');
        assert.equal(r.json.payments.at(-1).kind, 'refund');
    });

    let inv3 = '';
    test('cancel: needs a reason and returns all money paid; then it can be billed again once', async () => {
        assert.equal((await api('reception', 'POST', `/invoices/${inv1}/cancel`, { reason: 'Wrong patient' })).status, 403);
        assert.equal((await api('ownerA', 'POST', `/invoices/${inv1}/cancel`, {})).status, 400);
        const need = await api('ownerA', 'POST', `/invoices/${inv1}/cancel`, { reason: 'Wrong items' });
        assert.equal(need.status, 409);
        assert.equal(need.json.code, 'NEEDS_REFUND');
        assert.equal(need.json.netPaise, 58000);
        const c = await api('ownerA', 'POST', `/invoices/${inv1}/cancel`, { reason: 'Wrong items', refundMode: 'cash' });
        assert.equal(c.status, 200, JSON.stringify(c.json));
        assert.equal(c.json.status, 'cancelled');
        assert.equal(c.json.duePaise, 0);
        assert.equal(c.json.refundedPaise, 63000);
        assert.equal(c.json.cancelReason, 'Wrong items');
        assert.equal(((await Appointment.findById(appt).lean()) as any).paymentStatus, 'waived');
        assert.equal((await api('reception', 'POST', `/invoices/${inv1}/payments`, { mode: 'cash', amountPaise: 100 })).json.code, 'CANCELLED');
        assert.equal((await api('ownerA', 'POST', `/invoices/${inv1}/cancel`, { reason: 'again' })).json.code, 'CANCELLED');

        const again = await api('reception', 'POST', '/invoices', {
            patientId: asha.id, appointmentId: appt, replacesId: inv1, lines: [{ description: 'Consultation', qty: 1, unitPaise: 40000 }],
        });
        assert.equal(again.status, 201, JSON.stringify(again.json));
        inv3 = again.json.id;
        assert.equal(again.json.invoiceNumber, num(3), 'a cancelled number is never reused');
        assert.equal(String(again.json.replacesId), inv1);
        assert.equal(String((await api('ownerA', 'GET', `/invoices/${inv1}`)).json.replacedById), inv3);
        assert.equal((await api('reception', 'POST', '/invoices', { patientId: asha.id, replacesId: inv1, lines: [{ description: 'x', qty: 1, unitPaise: 1 }] })).status, 400);
        assert.equal(((await Appointment.findById(appt).lean()) as any).paymentStatus, 'unpaid', 'the booking follows the new bill');
    });

    test('money records cannot be edited or deleted directly', async () => {
        await assert.rejects(Invoice.updateOne({ hospitalId: hA._id, _id: inv2 }, { $set: { totalPaise: 1 } }), /cannot be changed/);
        await assert.rejects(Invoice.deleteOne({ hospitalId: hA._id, _id: inv2 }), /cannot be changed/);
        await assert.rejects(ClinicPayment.updateMany({ hospitalId: hA._id }, { $set: { amountPaise: 1 } }), /cannot be changed/);
        await assert.rejects(ClinicPayment.deleteMany({ hospitalId: hA._id }), /cannot be changed/);
        const doc: any = await Invoice.findOne({ hospitalId: hA._id, _id: inv2 });
        doc.lines[0].unitPaise = 1;
        doc.markModified("lines");
        await assert.rejects(doc.save(), /cannot be changed/);
        await assert.rejects(Invoice.updateOne({ hospitalId: hA._id, _id: inv2 }, { $set: { billTo: { name: 'x' } } }), /cannot be changed/, 'bill-to only for DPDP deletion');
    });

    test('PDF, UPI QR, and patient link', async () => {
        const pdf = await api('reception', 'GET', `/invoices/${inv2}/pdf`);
        assert.equal(pdf.status, 200);
        assert.equal(pdf.bytes.subarray(0, 4).toString(), '%PDF');
        assert.equal((await api('ownerA', 'GET', `/invoices/${inv1}/pdf`)).status, 200, 'cancelled bills still print');

        assert.equal((await api('reception', 'GET', `/invoices/${inv2}/pay`)).json.code, 'NO_UPI');
        assert.equal((await api('ownerA', 'PUT', '/settings', { upiVpa: 'clinica@okaxis', upiPayeeName: 'Clinic A' })).status, 200);
        const pay = await api('reception', 'GET', `/invoices/${inv2}/pay`);
        assert.equal(pay.status, 200, JSON.stringify(pay.json));
        assert.match(pay.json.url, /^upi:\/\/pay\?pa=clinica%40okaxis.*am=250\.00/);
        assert.ok(pay.json.qr.startsWith('data:image/png;base64,'));
        assert.equal((await api('reception', 'GET', `/invoices/${inv1}/pay`)).json.code, 'NOTHING_DUE');
        assert.equal((await api('reception', 'POST', `/invoices/${inv2}/payment-link`)).status, 501);

        assert.equal((await api('reception', 'POST', `/invoices/${inv2}/send`, { via: 'whatsapp' })).json.code, 'NO_CONSENT');
        const s = await api('reception', 'POST', `/invoices/${inv2}/send`, { via: 'link' });
        assert.equal(s.status, 200, JSON.stringify(s.json));
        assert.match(s.json.url, /\/inv\/[A-Za-z0-9_-]{20,}$/);
        assert.ok(s.json.whatsappUrl.startsWith('https://wa.me/919876500002'));
        const token = s.json.url.split('/inv/')[1];
        const v = await open(`/inv/${token}`);
        assert.equal(v.status, 200, JSON.stringify(v.json));
        assert.equal(v.json.invoiceNumber, num(2));
        assert.equal(v.json.billTo.name, 'Ravi Shah');
        assert.equal(v.json.duePaise, 25000);
        assert.ok(v.json.upi.uri.startsWith('upi://pay'));
        assert.equal(v.json.billTo.mobile, undefined, 'no phone number on the public page');
        const vp = await open(`/inv/${token}/pdf`);
        assert.equal(vp.bytes.subarray(0, 4).toString(), '%PDF');
        assert.equal((await open('/inv/not-a-real-token-at-all-xxxxxxxx')).status, 404);
        assert.equal((await api('ownerA', 'POST', `/invoices/${inv1}/send`, { via: 'link' })).json.code, 'CANCELLED');
    });

    test('GST clinics: tax per line, CGST + SGST', async () => {
        assert.equal((await api('ownerA', 'PUT', '/settings', { gstEnabled: true, gstin: '24ABCDE1234F1Z5' })).status, 200);
        const r = await api('reception', 'POST', '/invoices', {
            patientId: ravi.id, doctorId: String(doc2._id),
            lines: [{ description: 'Consultation', qty: 1, unitPaise: 50000, gstRate: 0 }, { description: 'Cosmetic peel', qty: 1, unitPaise: 200000, gstRate: 18, sacCode: '9993' }],
            discountPaise: 10000, payment: { mode: 'card', amountPaise: 50000 },
        });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        assert.equal(r.json.gstin, '24ABCDE1234F1Z5');
        assert.equal(r.json.taxPaise, 34560, '18% of (2000 - 80) rupees');
        assert.equal(r.json.totalPaise, 240000 + 34560);
        assert.deepEqual(r.json.taxSummary.map((t: any) => [t.rate, t.cgstPaise, t.sgstPaise]), [[18, 17280, 17280]]);
        const pdf = await api('reception', 'GET', `/invoices/${r.json.id}/pdf`);
        assert.equal(pdf.bytes.subarray(0, 4).toString(), '%PDF');
        await api('ownerA', 'PUT', '/settings', { gstEnabled: false });
    });

    test('other clinics see nothing', async () => {
        assert.equal((await api('ownerB', 'GET', `/invoices/${inv2}`)).status, 404);
        assert.equal((await api('ownerB', 'POST', `/invoices/${inv2}/payments`, { mode: 'cash', amountPaise: 100 })).status, 404);
        assert.equal((await api('ownerB', 'GET', '/invoices')).json.items.length, 0);
        assert.equal((await api('ownerB', 'GET', '/reports/collections')).json.total.count, 0);
    });

    test('collections report: by mode and doctor; doctors see their own; CSV for Excel', async () => {
        assert.equal((await api('reception', 'GET', '/reports/collections')).status, 403);
        const r = await api('accounts', 'GET', '/reports/collections');
        assert.equal(r.status, 200, JSON.stringify(r.json));
        // In: 200 + 430 (inv1) + 500 (GST bill) = 1130 rupees. Out: 50 + 580 refunds on inv1.
        assert.equal(r.json.total.inPaise, 113000);
        assert.equal(r.json.total.outPaise, 63000);
        assert.equal(r.json.total.netPaise, 50000);
        const mode = Object.fromEntries(r.json.byMode.map((m: any) => [m.mode, m.netPaise]));
        assert.equal(mode.card, 50000);
        assert.equal(mode.cash + mode.upi, 0);
        const doc = Object.fromEntries(r.json.byDoctor.map((d: any) => [d.name, d.netPaise]));
        assert.equal(doc.One, 0);
        assert.equal(doc.Two, 50000);
        assert.equal(r.json.billed.cancelled, 1);
        const mine = await api('drTwo', 'GET', `/reports/collections?doctorId=${doc1._id}`);
        assert.equal(mine.status, 200);
        assert.deepEqual(mine.json.byDoctor.map((d: any) => d.name), ['Two'], 'a doctor only sees their own, whatever they ask for');
        assert.equal((await api('accounts', 'GET', '/reports/collections?from=2026-01-01&to=2026-12-31')).status, 400, 'at most 92 days');

        const csv = await api('accounts', 'GET', '/reports/collections.csv');
        assert.equal(csv.status, 200);
        assert.match(csv.type, /text\/csv/);
        const rows = csv.text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
        assert.equal(rows[0], 'Date,Time,Invoice,Patient ID,Patient,Doctor,Type,Mode,Reference,Amount (Rs)');
        assert.equal(rows.length, 1 + 5);
        assert.ok(rows.some((l) => l.includes(num(1)) && l.includes('Refund') && l.endsWith('-580.00')));
    });

    test('DPDP deletion keeps bills for the accounts but erases who they were for', async () => {
        const p: any = await Patient.findOne({ hospitalId: hA._id, _id: ravi.id });
        await anonymizePatient(hA._id, p);
        const bills: any[] = await Invoice.find({ hospitalId: hA._id, patientId: ravi.id }).lean();
        assert.equal(bills.length, 2);
        for (const b of bills) {
            assert.equal(b.billTo.name, 'Deleted patient');
            assert.equal(b.billTo.mobile, '');
            assert.ok(b.totalPaise > 0, 'amounts kept');
        }
    });
});
