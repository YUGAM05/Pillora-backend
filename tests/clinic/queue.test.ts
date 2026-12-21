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
import Slot from '../../src/models/Slot';
import Appointment from '../../src/models/Appointment';
import Visit from '../../src/clinic/models/Visit';
import Consent from '../../src/clinic/models/Consent';
import Patient from '../../src/clinic/models/Patient';
import { runMigrations } from '../../src/migrations';
import clinicRoutes from '../../src/clinic/routes';
import publicRoutes, { _lastBookingCode } from '../../src/clinic/publicRoutes';
import { istDateKey } from '../../src/clinic/counters';
import { addDays, istMoment } from '../../src/clinic/scheduleRules';
import { runClinicSlotSync } from '../../src/clinic/slotSync';

// Works all day long: sessions cover the whole day, except the last quarter hour.
const ALL_DAY = { slotMinutes: 15, capacity: 2, bookingDays: 3, days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, sessions: [{ start: '00:00', end: '23:45' }] })) };
const nearMidnight = () => new Date() > istMoment(istDateKey(), '23:30');

describe('Queue, schedules and booking over HTTP with MongoDB', { skip: mongoSkip }, () => {
    let server: http.Server; let base = ''; let pub = '';
    const tok: Record<string, string> = {};
    let hA: any; let hB: any; let doc1: any; let doc2: any;
    const pat: Record<string, any> = {};

    const call = async (url: string, who: string | null, method: string, body?: any) => {
        const r = await fetch(url, {
            method,
            headers: { 'content-type': 'application/json', ...(who && tok[who] ? { authorization: `Bearer ${tok[who]}` } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, json: await r.json().catch(() => null) as any };
    };
    const api = (who: string, method: string, path: string, body?: any) => call(base + path, who, method, body);
    const open = (method: string, path: string, body?: any) => call(pub + path, null, method, body);

    before(async () => {
        await connectTestDb('queue');
        await runMigrations(() => {});
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tok[name] = jwt.sign({ id: String(u._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const paid = { paymentStatus: 'Paid', subscriptionStartDate: new Date(Date.now() - 864e5), subscriptionExpiryDate: new Date(Date.now() + 60 * 864e5) };
        const ownerA = await mk('ownerA');
        hA = await Hospital.create({ name: 'Clinic A', slug: 'clinic-a-' + Date.now(), address: 'a', city: 'Surat', consultationFee: 300, user: ownerA._id, ...paid });
        const ownerB = await mk('ownerB');
        hB = await Hospital.create({ name: 'Clinic B', slug: 'clinic-b-' + Date.now(), address: 'b', city: 'Surat', consultationFee: 300, user: ownerB._id, ...paid });
        doc1 = await Doctor.create({ hospital: hA._id, name: 'One', specialty: 'General', fee: 300 });
        doc2 = await Doctor.create({ hospital: hA._id, name: 'Two', specialty: 'Skin', fee: 500 });
        await mk('reception', { hospitalId: hA._id, hospitalStaffRole: 'receptionist' });
        await mk('drOne', { hospitalId: hA._id, hospitalStaffRole: 'doctor', doctorId: doc1._id });
        await mk('accounts', { hospitalId: hA._id, hospitalStaffRole: 'accounts' });

        const app = express();
        app.use(express.json());
        app.use('/api/clinic-public', publicRoutes);
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        const root = `http://127.0.0.1:${(server.address() as any).port}`;
        base = `${root}/api/clinic`; pub = `${root}/api/clinic-public`;

        for (const [key, body] of Object.entries({
            asha: { name: 'Asha Patel', sex: 'female', ageYears: 34, mobile: '9876500001' },
            ravi: { name: 'Ravi Shah', sex: 'male', ageYears: 50, mobile: '9876500002' },
            meena: { name: 'Meena Joshi', sex: 'female', ageYears: 28 },
        })) {
            const r = await api('reception', 'POST', '/patients', { ...body, consent: { treatment: true } });
            assert.equal(r.status, 201, JSON.stringify(r.json));
            pat[key] = r.json;
        }
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    test('permissions: schedules for owner and own doctor only; queue not for accounts', async () => {
        assert.equal((await api('reception', 'PUT', `/schedules/${doc1._id}`, ALL_DAY)).status, 403, 'reception has no schedules permission');
        assert.equal((await api('drOne', 'PUT', `/schedules/${doc2._id}`, ALL_DAY)).status, 403, 'doctor: not another doctor');
        assert.equal((await api('accounts', 'GET', '/queue')).status, 403);
        assert.equal((await api('ownerB', 'PUT', `/schedules/${doc1._id}`, ALL_DAY)).status, 404, 'other clinic');
        const list = await api('drOne', 'GET', '/schedules');
        assert.deepEqual(list.json.items.map((i: any) => i.name), ['One'], 'a doctor lists only themself');
    });

    test('saving a schedule creates slots; saving again changes nothing', async () => {
        const r = await api('drOne', 'PUT', `/schedules/${doc1._id}`, ALL_DAY);
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.ok(r.json.sync.created > 150, `created ${r.json.sync.created}`);
        const n = await Slot.countDocuments({ doctor: doc1._id, source: 'schedule' });
        assert.equal(n, r.json.sync.created);
        assert.ok((await Slot.findOne({ doctor: doc1._id }).lean() as any).max_appointments === 2);
        const again = await api('ownerA', 'PUT', `/schedules/${doc1._id}`, ALL_DAY);
        assert.equal(again.json.sync.created, 0);
        assert.equal(again.json.sync.removed, 0);
        assert.equal(await Slot.countDocuments({ doctor: doc1._id }), n);
        assert.match((await api('ownerA', 'PUT', `/schedules/${doc1._id}`, { ...ALL_DAY, slotMinutes: 2 })).json.message, /5 to 240/);
    });

    test('daily job is safe to run again', async () => {
        const before = await Slot.countDocuments({ doctor: doc1._id });
        const r = await runClinicSlotSync();
        assert.equal(r.failed, 0);
        assert.equal(r.created, 0);
        assert.equal(await Slot.countDocuments({ doctor: doc1._id }), before);
    });

    let walkA = '';
    test('walk-ins: arrived at once with tokens 1, 2; no duplicate for the same doctor and day', { skip: nearMidnight() ? 'too close to midnight' : false }, async () => {
        const a = await api('reception', 'POST', '/walk-in', { patientId: pat.asha.id, doctorId: doc1._id });
        assert.equal(a.status, 201, JSON.stringify(a.json));
        assert.equal(a.json.status, 'arrived');
        assert.equal(a.json.token, 1);
        assert.equal(a.json.patientCode, pat.asha.code);
        walkA = a.json.id;
        const b = await api('reception', 'POST', '/walk-in', { patientId: pat.ravi.id, doctorId: doc1._id });
        assert.equal(b.json.token, 2);
        const dup = await api('reception', 'POST', '/walk-in', { patientId: pat.asha.id, doctorId: doc1._id });
        assert.equal(dup.status, 409);
        assert.equal(dup.json.code, 'ALREADY_BOOKED');
        const stored: any = await Appointment.findById(walkA).lean();
        assert.equal(stored.bookingSource, 'walk_in');
        assert.equal(stored.slotSeatHeld, true);
        assert.ok(stored.patient, 'filed under a patient account like other bookings');
        const slot: any = await Slot.findById(stored.slot).lean();
        assert.ok(slot.booked_count >= 1);
    });

    test('a walk-in for a doctor without free slots gets a one-off slot', async () => {
        const r = await api('reception', 'POST', '/walk-in', { patientId: pat.meena.id, doctorId: doc2._id });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        const s: any = await Slot.findById((await Appointment.findById(r.json.id).lean() as any).slot).lean();
        assert.equal(s.source, 'walk_in');
        assert.equal(s.booked_count, 1);
        assert.equal(r.json.token, 1, 'tokens count per doctor');
        const user: any = await User.findById((await Appointment.findById(r.json.id).lean() as any).patient).lean();
        assert.match(user.email, /^p-.*@clinic\.pillora\.in$/, 'no mobile: placeholder account');
    });

    test('status flow: consulting opens a visit, done; bad moves refused', { skip: nearMidnight() ? 'too close to midnight' : false }, async () => {
        const q = await api('reception', 'GET', `/queue?doctorId=${doc1._id}`);
        assert.equal(q.status, 200);
        assert.equal(q.json.counts.arrived, 2);
        assert.equal((await api('reception', 'POST', `/appointments/${walkA}/status`, { status: 'no_show' })).status, 409, 'arrived can not be no-show');
        const c = await api('drOne', 'POST', `/appointments/${walkA}/status`, { status: 'consulting' });
        assert.equal(c.status, 200, JSON.stringify(c.json));
        assert.equal(c.json.status, 'consulting');
        assert.ok(c.json.visitId);
        const v: any = await Visit.findOne({ _id: c.json.visitId, hospitalId: hA._id }).lean();
        assert.equal(String(v.appointmentId), walkA);
        assert.equal(String(v.patientId), pat.asha.id);
        // Back to waiting and forward again reuses the same visit.
        await api('drOne', 'POST', `/appointments/${walkA}/status`, { status: 'arrived' });
        const again = await api('drOne', 'POST', `/appointments/${walkA}/status`, { status: 'consulting' });
        assert.equal(again.json.visitId, c.json.visitId);
        assert.equal(await Visit.countDocuments({ hospitalId: hA._id, appointmentId: new mongoose.Types.ObjectId(walkA) }), 1);
        const done = await api('drOne', 'POST', `/appointments/${walkA}/status`, { status: 'done' });
        assert.equal(done.json.status, 'done');
        assert.equal((await api('reception', 'POST', `/appointments/${walkA}/status`, { status: 'cancelled' })).status, 409, 'done can not be cancelled');
        assert.equal((await api('reception', 'POST', `/appointments/${walkA}/status`, { status: 'flying' })).status, 400);
    });

    let futureSlot: any; let booked = '';
    test('desk booking takes a seat; a full slot is refused; cancelling frees the seat', async () => {
        const tomorrow = addDays(istDateKey(), 1);
        const slots = await api('reception', 'GET', `/slots?doctorId=${doc1._id}&date=${tomorrow}`);
        assert.equal(slots.status, 200);
        futureSlot = slots.json.items[10];
        assert.equal(futureSlot.left, 2);
        const r1 = await api('reception', 'POST', '/appointments', { patientId: pat.asha.id, doctorId: doc1._id, slotId: futureSlot.id });
        assert.equal(r1.status, 201, JSON.stringify(r1.json));
        assert.equal(r1.json.status, 'booked');
        booked = r1.json.id;
        assert.equal((await api('reception', 'POST', '/appointments', { patientId: pat.ravi.id, doctorId: doc1._id, slotId: futureSlot.id })).status, 201);
        const full = await api('reception', 'POST', '/appointments', { patientId: pat.meena.id, doctorId: doc1._id, slotId: futureSlot.id });
        assert.equal(full.status, 409);
        assert.equal(full.json.code, 'SLOT_FULL');
        assert.equal((await api('reception', 'POST', `/appointments/${booked}/status`, { status: 'no_show' })).status, 409, 'future: not a no-show');
        const c = await api('reception', 'POST', `/appointments/${booked}/status`, { status: 'cancelled', reason: 'Patient called' });
        assert.equal(c.status, 200, JSON.stringify(c.json));
        assert.equal(c.json.status, 'cancelled');
        assert.equal((await Slot.findById(futureSlot.id).lean() as any).booked_count, 1, 'seat given back');
    });

    test('leave and shorter hours: empty slots go, booked ones stay and are reported', async () => {
        const tomorrow = addDays(istDateKey(), 1);
        const leave = await api('ownerA', 'POST', `/schedules/${doc1._id}/leaves`, { from: tomorrow, to: tomorrow, reason: 'Conference' });
        assert.equal(leave.status, 201, JSON.stringify(leave.json));
        assert.ok(leave.json.sync.removed > 80);
        assert.deepEqual(leave.json.sync.attention.map((x: any) => x.reason), ['leave'], 'Ravi is still booked on the leave day');
        assert.ok(await Slot.exists({ _id: futureSlot.id }), 'booked slot kept');
        const { start, end } = { start: istMoment(tomorrow, '00:00'), end: istMoment(addDays(tomorrow, 1), '00:00') };
        assert.equal(await Slot.countDocuments({ doctor: doc1._id, startTime: { $gte: start, $lt: end } }), 1);
        // Removing the leave brings the slots back.
        const del = await api('ownerA', 'DELETE', `/leaves/${leave.json.leave.id}`);
        assert.ok(del.json.sync.created > 80);
        assert.equal((await api('reception', 'POST', `/schedules/${doc1._id}/leaves`, { from: tomorrow })).status, 403);
    });

    test('expired subscription: schedule saved, no slots made', async () => {
        await Hospital.updateOne({ _id: hA._id }, { $set: { subscriptionExpiryDate: new Date(Date.now() - 1000) } });
        const r = await api('ownerA', 'PUT', `/schedules/${doc2._id}`, ALL_DAY);
        assert.equal(r.status, 200);
        assert.equal(r.json.sync.skipped, 'SUBSCRIPTION');
        assert.equal(await Slot.countDocuments({ doctor: doc2._id, source: 'schedule' }), 0);
        await Hospital.updateOne({ _id: hA._id }, { $set: { subscriptionExpiryDate: new Date(Date.now() + 60 * 864e5) } });
    });

    test('clinics never see each other\'s appointments', async () => {
        assert.equal((await api('ownerB', 'GET', '/queue')).json.items.length, 0);
        assert.equal((await api('ownerB', 'POST', `/appointments/${booked}/status`, { status: 'arrived' })).status, 404);
        assert.equal((await api('ownerB', 'POST', `/appointments/${booked}/patient`, { patientId: pat.asha.id })).status, 404);
        assert.equal((await api('ownerB', 'POST', '/walk-in', { patientId: pat.asha.id, doctorId: doc1._id })).status, 400, 'not their doctor');
    });

    test('online booking page: off by default, OTP, consent, record and appointment', async () => {
        const slug = hA.slug;
        assert.equal((await open('GET', `/book/${slug}`)).status, 404, 'switched off by default');
        assert.equal((await api('ownerA', 'PUT', '/settings', { publicBookingEnabled: true })).status, 200);
        const page = await open('GET', `/book/${slug}`);
        assert.equal(page.status, 200);
        assert.deepEqual(page.json.doctors.map((d: any) => d.name), ['One'], 'only doctors with free slots');
        const day = addDays(istDateKey(), 2);
        const slots = await open('GET', `/book/${slug}/slots?doctorId=${doc1._id}&date=${day}`);
        assert.ok(slots.json.items.length > 50);
        assert.equal(Object.keys(slots.json.items[0]).sort().join(), 'id,start', 'no counts or ids of others');

        assert.equal((await open('POST', `/book/${slug}/otp`, { mobile: '12345' })).status, 400);
        assert.equal((await open('POST', `/book/${slug}/otp`, { mobile: '9898900011' })).status, 200);
        const code = _lastBookingCode()!.code;
        const form = { mobile: '9898900011', doctorId: String(doc1._id), slotId: slots.json.items[0].id, name: 'Kiran Desai', sex: 'male', ageYears: 41, consent: { treatment: true, messages: true } };
        const wrong = await open('POST', `/book/${slug}`, { ...form, code: code === '111111' ? '222222' : '111111' });
        assert.equal(wrong.status, 400);
        assert.equal(wrong.json.code, 'BAD_CODE');
        assert.equal((await open('POST', `/book/${slug}`, { ...form, code, consent: {} })).json.code, 'CONSENT_REQUIRED');
        const ok = await open('POST', `/book/${slug}`, { ...form, code });
        assert.equal(ok.status, 201, JSON.stringify(ok.json));
        assert.match(ok.json.patientCode, /^P-\d{6}$/);
        const p: any = await Patient.findOne({ hospitalId: hA._id, mobile: '9898900011' }).lean();
        assert.equal(p.name, 'Kiran Desai');
        assert.equal(await Consent.countDocuments({ hospitalId: hA._id, patientId: p._id, channel: 'booking_page' }), 2);
        const a: any = await Appointment.findOne({ patientRecordId: p._id }).lean();
        assert.equal(a.status, 'confirmed');
        assert.equal(a.bookingSource, 'online');
        assert.equal(String(a.hospital), String(hA._id));
        assert.equal((await open('POST', `/book/${slug}`, { ...form, code })).json.code, 'BAD_CODE', 'a code works once');

        // Same person books again (record reused), then the limit of 2 open bookings applies.
        await open('POST', `/book/${slug}/otp`, { mobile: '9898900011' });
        const second = await open('POST', `/book/${slug}`, { ...form, slotId: slots.json.items[4].id, code: _lastBookingCode()!.code });
        assert.equal(second.status, 201);
        assert.equal(await Patient.countDocuments({ hospitalId: hA._id, mobile: '9898900011' }), 1);
        await open('POST', `/book/${slug}/otp`, { mobile: '9898900011' });
        const third = await open('POST', `/book/${slug}`, { ...form, slotId: slots.json.items[8].id, code: _lastBookingCode()!.code });
        assert.equal(third.status, 409);
        assert.equal(third.json.code, 'TOO_MANY', 'at most 2 open bookings per patient');
        assert.equal((await open('POST', `/book/${slug}/otp`, { mobile: '9898900011' })).status, 429, 'at most 3 codes in 15 minutes');
        assert.equal((await open('GET', `/book/${hB.slug}`)).status, 404, 'clinic B never switched it on');
    });

    test('waiting-room TV: token link, first names only, old link stops working', { skip: nearMidnight() ? 'too close to midnight' : false }, async () => {
        assert.equal((await api('reception', 'POST', '/queue-screen-link')).status, 403, 'only the owner/admin makes the link');
        const l1 = await api('ownerA', 'POST', '/queue-screen-link');
        const t1 = l1.json.queueScreenUrl.split('/q/')[1];
        const tv = await open('GET', `/queue/${t1}`);
        assert.equal(tv.status, 200);
        const names = JSON.stringify(tv.json);
        assert.ok(names.includes('Ravi S.'), names);
        assert.ok(!names.includes('Shah') && !names.includes('98765'), 'no surname or mobile on screen');
        const links = await api('reception', 'GET', '/share-links');
        assert.equal(links.json.queueScreenUrl, l1.json.queueScreenUrl);
        assert.match(links.json.bookingQrSvg, /^<svg/);
        const l2 = await api('ownerA', 'POST', '/queue-screen-link');
        assert.notEqual(l2.json.queueScreenUrl, l1.json.queueScreenUrl);
        assert.equal((await open('GET', `/queue/${t1}`)).status, 404);
        assert.equal((await open('GET', '/queue/short')).status, 404);
    });

    test('linking an online booking to the right record at arrival', async () => {
        // An AI-call style booking: name + phone, no record link.
        const slot: any = await Slot.findOne({ doctor: doc1._id, startTime: { $gt: new Date() }, booked_count: 0 }).lean();
        const user = await User.create({ name: 'Asha Patel', email: 'asha-ai@voice.pillora.in', role: 'customer', status: 'approved' });
        const a: any = await Appointment.create({
            patient: user._id, doctor: doc1._id, hospital: hA._id, slot: slot._id, slotTime: slot.startTime, status: 'confirmed',
            bookingSource: 'ai_call', patientName: 'asha  patel', patientPhone: '+919876500001',
        });
        const r = await api('reception', 'POST', `/appointments/${a._id}/status`, { status: 'arrived' });
        assert.equal(r.json.patientRecordId, pat.asha.id, 'same mobile and name: linked automatically');
        assert.ok(r.json.token >= 1);
        // A booking that can't be matched needs the desk to pick the record before consulting.
        const b: any = await Appointment.create({
            patient: user._id, doctor: doc1._id, hospital: hA._id, slot: slot._id, slotTime: slot.startTime, status: 'checked-in', patientName: 'Unknown Caller',
        });
        const c = await api('drOne', 'POST', `/appointments/${b._id}/status`, { status: 'consulting' });
        assert.equal(c.status, 409);
        assert.equal(c.json.code, 'NEEDS_PATIENT');
        const link = await api('reception', 'POST', `/appointments/${b._id}/patient`, { patientId: pat.meena.id });
        assert.equal(link.json.patientCode, pat.meena.code);
        assert.equal((await api('drOne', 'POST', `/appointments/${b._id}/status`, { status: 'consulting' })).status, 200);
    });
});
