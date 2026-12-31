import { mongoSkip, connectTestDb, disconnectTestDb, oid } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../../src/models/User';
import Hospital from '../../src/models/Hospital';
import Doctor from '../../src/models/Doctor';
import Appointment from '../../src/models/Appointment';
import Slot from '../../src/models/Slot';
import Visit from '../../src/clinic/models/Visit';
import ClinicMessage from '../../src/clinic/models/ClinicMessage';
import { runMigrations } from '../../src/migrations';
import { buildExport, anonymizePatient } from '../../src/clinic/controllers/dataRequestController';
import { runAppointmentReminders } from '../../src/cron/appointmentReminders';
import { runClinicFollowUps, applyClinicStatus, sendBookingConfirmation } from '../../src/clinic/reminders';
import { followUpDueAt } from '../../src/clinic/reminderRules';
import { istDateKey } from '../../src/clinic/counters';
import { addDays } from '../../src/clinic/scheduleRules';
import clinicRoutes from '../../src/clinic/routes';

const ALL_DAY = { slotMinutes: 15, capacity: 2, bookingDays: 3, days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, sessions: [{ start: '00:00', end: '23:45' }] })) };

describe('Reminders over HTTP with MongoDB', { skip: mongoSkip }, () => {
    let server: http.Server; let base = '';
    const tok: Record<string, string> = {};
    let hA: any; let hB: any; let hLegacy: any; let doc1: any; let docL: any; let patientUser: any;
    let asha: any; let ravi: any; let meena: any;

    const api = async (who: string, method: string, path: string, body?: any) => {
        const r = await fetch(base + path, {
            method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok[who]}` }, body: body ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, json: await r.json().catch(() => null) as any };
    };
    const rows = (q: any = {}) => ClinicMessage.find({ hospitalId: hA._id, ...q }).sort({ createdAt: 1 }).lean() as Promise<any[]>;

    /** An appointment straight in the database, `hours` from now (like the AI receptionist would make). */
    const apptAt = async (hospital: any, doctor: any, hours: number, extra: any = {}) => {
        const at = new Date(Date.now() + hours * 3600e3);
        const slot = await Slot.create({ hospital, doctor, startTime: at, endTime: new Date(at.getTime() + 15 * 60e3), max_appointments: 2 } as any);
        return Appointment.create({ patient: patientUser._id, doctor, hospital, slot: slot._id, slotTime: at, status: 'confirmed', bookingSource: 'ai_call', ...extra });
    };

    before(async () => {
        await connectTestDb('reminders');
        await runMigrations(() => {});
        const mk = async (name: string, extra: any = {}) => {
            const u = await User.create({ name, email: `${name}@test.local`, role: 'hospital', status: 'approved', ...extra });
            tok[name] = jwt.sign({ id: String(u._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '1h' });
            return u;
        };
        const paid = { paymentStatus: 'Paid', subscriptionStartDate: new Date(Date.now() - 864e5), subscriptionExpiryDate: new Date(Date.now() + 60 * 864e5) };
        const ownerA = await mk('ownerA');
        hA = await Hospital.create({ name: 'Clinic A', slug: 'rem-a-' + Date.now(), address: 'a', city: 'Surat', consultationFee: 300, contactNumber: '9825000000', user: ownerA._id, ...paid });
        const ownerB = await mk('ownerB');
        hB = await Hospital.create({ name: 'Clinic B', slug: 'rem-b-' + Date.now(), address: 'b', city: 'Surat', consultationFee: 300, user: ownerB._id, ...paid });
        const ownerL = await mk('ownerL');
        hLegacy = await Hospital.create({ name: 'Old Hospital', slug: 'rem-l-' + Date.now(), address: 'l', city: 'Surat', consultationFee: 300, user: ownerL._id, ...paid });
        doc1 = await Doctor.create({ hospital: hA._id, name: 'Meera Shah', specialty: 'General', fee: 300 });
        docL = await Doctor.create({ hospital: hLegacy._id, name: 'Old Doc', specialty: 'General', fee: 300 });
        await mk('reception', { hospitalId: hA._id, hospitalStaffRole: 'receptionist' });
        await mk('accounts', { hospitalId: hA._id, hospitalStaffRole: 'accounts' });
        patientUser = await User.create({ name: 'Caller', email: 'caller@test.local', role: 'customer', status: 'approved' });

        const app = express();
        app.use(express.json());
        app.use('/api/clinic', clinicRoutes);
        server = app.listen(0);
        base = `http://127.0.0.1:${(server.address() as any).port}/api/clinic`;

        // Clinics A and B use the clinic panel (settings exist); "Old Hospital" does not.
        assert.equal((await api('ownerA', 'GET', '/settings')).status, 200);
        assert.equal((await api('ownerB', 'GET', '/settings')).status, 200);
        assert.equal((await api('ownerA', 'PUT', `/schedules/${doc1._id}`, ALL_DAY)).status, 200);
        asha = (await api('reception', 'POST', '/patients', { name: 'Asha Patel', sex: 'female', ageYears: 34, mobile: '9876500001', consent: { treatment: true, messages: true } })).json;
        ravi = (await api('reception', 'POST', '/patients', { name: 'Ravi Shah', sex: 'male', ageYears: 50, mobile: '9876500002', consent: { treatment: true } })).json;
        meena = (await api('reception', 'POST', '/patients', { name: 'Meena Joshi', sex: 'female', ageYears: 41, mobile: '9876500003', consent: { treatment: true, messages: true } })).json;
        assert.ok(asha?.id && ravi?.id && meena?.id);
    });
    after(async () => { server?.close(); await disconnectTestDb(); });

    test('settings: owner edits switches and wording; the desk cannot; each clinic has its own', async () => {
        assert.equal((await api('reception', 'GET', '/reminders/settings')).status, 403);
        const s = await api('ownerA', 'GET', '/reminders/settings');
        assert.equal(s.status, 200);
        assert.equal(s.json.switches.before24h, true);
        assert.equal(s.json.templates.length, 4);
        assert.ok(s.json.templates.every((t: any) => t.isDefault));
        assert.equal(s.json.sample.clinicPhone, '9825000000');

        assert.equal((await api('ownerA', 'PUT', '/reminders/settings', { switches: { followUpHour: 23 } })).status, 400);
        const sw = await api('ownerA', 'PUT', '/reminders/settings', { switches: { before2h: false, followUpDaysBefore: 1 } });
        assert.equal(sw.status, 200);
        assert.equal(sw.json.switches.before2h, false);

        assert.equal((await api('ownerA', 'PUT', '/reminders/templates/confirmation', { smsText: 'Hi {name}' })).status, 400);
        assert.equal((await api('ownerA', 'PUT', '/reminders/templates/birthday', {})).status, 404);
        const t = await api('ownerA', 'PUT', '/reminders/templates/confirmation', { smsText: 'Booked: {patient}, token {token}, {date} {time}. {clinic}' });
        assert.equal(t.status, 200);
        const conf = t.json.templates.find((x: any) => x.kind === 'confirmation');
        assert.equal(conf.isDefault, false);
        assert.equal(conf.waTemplate, 'appointment_confirmation', 'untouched parts keep the default');

        const b = await api('ownerB', 'GET', '/reminders/settings');
        assert.ok(b.json.templates.every((x: any) => x.isDefault), 'clinic B unaffected');
        assert.equal(b.json.switches.before2h, true);

        const reset = await api('ownerA', 'DELETE', '/reminders/templates/reminder_2h');
        assert.equal(reset.status, 200);
    });

    let deskAppt = '';
    test('desk booking sends a confirmation once; no messages consent means no message', async () => {
        const slots = await api('reception', 'GET', `/slots?doctorId=${doc1._id}&date=${addDays(istDateKey(), 1)}`);
        const r = await api('reception', 'POST', '/appointments', { patientId: asha.id, doctorId: doc1._id, slotId: slots.json.items[5].id });
        assert.equal(r.status, 201, JSON.stringify(r.json));
        deskAppt = r.json.id;
        let log = await rows({ kind: 'confirmation' });
        assert.equal(log.length, 1);
        assert.equal(log[0].status, 'dry_run');
        assert.equal(log[0].to4, '0001');
        assert.equal(String(log[0].patientId), asha.id);
        assert.equal(log[0].to, undefined, 'no phone number stored');

        assert.equal(await sendBookingConfirmation(hA._id, deskAppt), 'duplicate', 'never twice');

        const r2 = await api('reception', 'POST', '/appointments', { patientId: ravi.id, doctorId: doc1._id, slotId: slots.json.items[6].id });
        assert.equal(r2.status, 201);
        log = await rows({ kind: 'confirmation' });
        assert.equal(log.length, 2);
        assert.equal(log[1].status, 'skipped_consent');
        assert.equal(log[1].to4, undefined);

        await api('ownerA', 'PUT', '/reminders/settings', { switches: { confirmation: false } });
        const r3 = await api('reception', 'POST', '/appointments', { patientId: meena.id, doctorId: doc1._id, slotId: slots.json.items[7].id });
        assert.equal(r3.status, 201);
        assert.equal((await rows({ kind: 'confirmation' })).length, 2, 'switched off');
        await api('ownerA', 'PUT', '/reminders/settings', { switches: { confirmation: true } });
    });

    let a24: any;
    test('24-hour and 2-hour reminders: clinic wording for clinic hospitals, old path for others', async () => {
        a24 = await apptAt(hA._id, doc1._id, 24, { patientRecordId: asha.id, patientName: 'Asha Patel', patientPhone: '+919876500001', clinicToken: 7 });
        const a2 = await apptAt(hA._id, doc1._id, 2, { patientRecordId: asha.id, patientName: 'Asha Patel', patientPhone: '+919876500001' });
        const aRavi = await apptAt(hA._id, doc1._id, 24.1, { patientRecordId: ravi.id, patientName: 'Ravi', patientPhone: '+919876500002' });
        const aCaller = await apptAt(hA._id, doc1._id, 23.9, { patientName: 'Phone Caller', patientPhone: '+919876500009' });
        const aLegacy = await apptAt(hLegacy._id, docL._id, 24, { patientName: 'Old Patient', patientPhone: '+919876500008' });

        const out = await runAppointmentReminders();
        assert.ok(out['24h'].found >= 4);
        const r24 = await rows({ kind: 'reminder_24h' });
        const byAppt = new Map(r24.map((r) => [String(r.appointmentId), r]));
        assert.equal(byAppt.get(String(a24._id))?.status, 'dry_run');
        assert.equal(byAppt.get(String(aRavi._id))?.status, 'skipped_consent');
        assert.equal(byAppt.get(String(aCaller._id))?.status, 'dry_run', 'no clinic record: booking number is used, as before');
        assert.equal(byAppt.get(String(aCaller._id))?.to4, '0009');
        assert.equal((await rows({ kind: 'reminder_2h' })).length, 0, '2-hour reminders switched off for clinic A');
        assert.equal((await Appointment.findById(a2._id).lean() as any).reminder2hSent, true, 'claimed even when off');
        assert.equal(await ClinicMessage.countDocuments({ hospitalId: hLegacy._id }), 0, 'old hospitals: no clinic log');
        assert.equal((await Appointment.findById(aLegacy._id).lean() as any).reminder24hSent, true, 'old path still runs');

        await runAppointmentReminders();
        assert.equal((await rows({ kind: 'reminder_24h' })).length, r24.length, 'never twice');
    });

    test('follow-up reminders: due day and hour, skip if already booked, once only', async () => {
        const fu = new Date(`${addDays(istDateKey(), 3)}T00:00:00Z`);
        const due = followUpDueAt(fu, 1, 9);
        const vAsha = await Visit.create({ hospitalId: hA._id, patientId: asha.id, doctorId: doc1._id, followUpDate: fu });
        const vRavi = await Visit.create({ hospitalId: hA._id, patientId: ravi.id, doctorId: doc1._id, followUpDate: fu });
        const vMeena = await Visit.create({ hospitalId: hA._id, patientId: meena.id, doctorId: doc1._id, followUpDate: fu });
        await Visit.create({ hospitalId: hA._id, patientId: meena.id, doctorId: doc1._id, followUpDate: fu, deletedAt: new Date() });
        await apptAt(hA._id, doc1._id, (fu.getTime() + 864e5 - Date.now()) / 3600e3, { patientRecordId: meena.id, patientName: 'Meena' });

        const early = await runClinicFollowUps(new Date(due.getTime() - 60e3));
        assert.equal(early.sent, 0);
        assert.equal((await rows({ kind: 'followup' })).length, 0, 'not before the due time');

        const run = await runClinicFollowUps(new Date(due.getTime() + 60e3));
        assert.equal(run.sent, 1);
        const log = await rows({ kind: 'followup' });
        const byVisit = new Map(log.map((r) => [String(r.visitId), r.status]));
        assert.equal(byVisit.get(String(vAsha._id)), 'dry_run');
        assert.equal(byVisit.get(String(vRavi._id)), 'skipped_consent');
        assert.equal(byVisit.get(String(vMeena._id)), 'skipped_booked');
        assert.equal(log.length, 3, 'deleted visits are ignored');

        await runClinicFollowUps(new Date(due.getTime() + 120e3));
        assert.equal((await rows({ kind: 'followup' })).length, 3, 'never twice');

        // Doctor moves the follow-up date: a new reminder for the new date.
        const fu2 = new Date(fu.getTime() + 2 * 864e5);
        await Visit.updateOne({ hospitalId: hA._id, _id: vAsha._id }, { $set: { followUpDate: fu2 } });
        await runClinicFollowUps(new Date(followUpDueAt(fu2, 1, 9).getTime() + 60e3));
        assert.equal((await rows({ kind: 'followup', visitId: vAsha._id })).length, 2);

        assert.equal((await runClinicFollowUps(new Date(fu.getTime() + 2 * 864e5))).sent, 0, 'too late once the day is over');
    });

    test('Meta delivery reports move the status forward; a failure falls back to SMS when allowed', async () => {
        const [conf] = await rows({ kind: 'confirmation', status: 'dry_run' });
        await ClinicMessage.updateOne({ hospitalId: hA._id, _id: conf._id }, { $set: { status: 'sent', wamid: 'wamid.T1' } });
        await applyClinicStatus({ id: 'wamid.T1', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) });
        assert.equal((await ClinicMessage.findOne({ hospitalId: hA._id, _id: conf._id }).lean() as any).status, 'delivered');
        await applyClinicStatus({ id: 'wamid.T1', status: 'sent' });
        assert.equal((await ClinicMessage.findOne({ hospitalId: hA._id, _id: conf._id }).lean() as any).status, 'delivered', 'never backwards');
        await applyClinicStatus({ id: 'wamid.T1', status: 'read' });
        assert.equal((await ClinicMessage.findOne({ hospitalId: hA._id, _id: conf._id }).lean() as any).status, 'read');
        await applyClinicStatus({ id: 'wamid.unknown', status: 'read' });   // someone else's message: ignored

        // SMS fallback off: just marked failed.
        const r24 = (await rows({ kind: 'reminder_24h', appointmentId: a24._id }))[0];
        await ClinicMessage.updateOne({ hospitalId: hA._id, _id: r24._id }, { $set: { status: 'sent', wamid: 'wamid.T2' } });
        await applyClinicStatus({ id: 'wamid.T2', status: 'failed', errors: [{ code: 131026, title: 'Message undeliverable' }] });
        const failed: any = await ClinicMessage.findOne({ hospitalId: hA._id, _id: r24._id }).lean();
        assert.equal(failed.status, 'failed');
        assert.match(failed.error, /131026/);
        assert.equal((await rows({ channel: 'sms' })).length, 0);

        // SMS fallback on: the next failure sends an SMS instead, once.
        await api('ownerA', 'PUT', '/reminders/settings', { smsFallback: true });
        await ClinicMessage.updateOne({ hospitalId: hA._id, _id: r24._id }, { $set: { status: 'sent' } });
        await applyClinicStatus({ id: 'wamid.T2', status: 'failed' });
        await applyClinicStatus({ id: 'wamid.T2', status: 'failed' });
        const sms = await rows({ channel: 'sms' });
        assert.equal(sms.length, 1);
        assert.equal(sms[0].status, 'dry_run');
        assert.equal(String(sms[0].fallbackFrom), String(r24._id));
        assert.equal(sms[0].kind, 'reminder_24h');
    });

    test('when WhatsApp cannot send, the error is logged and SMS is tried (no network used)', async () => {
        const env = { NODE_ENV: process.env.NODE_ENV, DRY: process.env.WHATSAPP_DRY_RUN, ID: process.env.WHATSAPP_PHONE_NUMBER_ID, SMS: process.env.FAST2SMS_API_KEY };
        process.env.NODE_ENV = 'development'; process.env.WHATSAPP_DRY_RUN = 'false';
        delete process.env.WHATSAPP_PHONE_NUMBER_ID; delete process.env.FAST2SMS_API_KEY;
        try {
            const a = await apptAt(hA._id, doc1._id, 30, { patientRecordId: asha.id, patientName: 'Asha', patientPhone: '+919876500001' });
            assert.equal(await sendBookingConfirmation(hA._id, a._id), 'failed');
            const log = await rows({ appointmentId: a._id });
            assert.deepEqual(log.map((r) => `${r.channel}:${r.status}`).sort(), ['sms:send_error', 'whatsapp:send_error']);
            assert.ok(log.every((r) => !/98765/.test(r.error || '')), 'no number in the error');
        } finally {
            process.env.NODE_ENV = env.NODE_ENV; process.env.WHATSAPP_DRY_RUN = env.DRY;
            if (env.ID) process.env.WHATSAPP_PHONE_NUMBER_ID = env.ID;
            if (env.SMS) process.env.FAST2SMS_API_KEY = env.SMS;
        }
    });

    test('delivery log: desk and owner can read it, filtered, without phone numbers; per clinic', async () => {
        assert.equal((await api('accounts', 'GET', '/reminders/log')).status, 403);
        const from = addDays(istDateKey(), -1); const to = addDays(istDateKey(), 1);
        const all = await api('reception', 'GET', `/reminders/log?from=${from}&to=${to}`);
        assert.equal(all.status, 200, JSON.stringify(all.json));
        assert.ok(all.json.items.length >= 8);
        assert.ok(!JSON.stringify(all.json).includes('9876500001'), 'no full number anywhere');
        assert.equal(all.json.summary.total, all.json.items.length);
        assert.ok(all.json.summary.skipped >= 3);
        const asha1 = all.json.items.find((i: any) => i.patient?.code && i.patient.name === 'Asha Patel');
        assert.ok(asha1);

        const skipped = await api('reception', 'GET', `/reminders/log?from=${from}&to=${to}&status=skipped`);
        assert.ok(skipped.json.items.every((i: any) => i.status.startsWith('skipped_')));
        const fu = await api('reception', 'GET', `/reminders/log?from=${from}&to=${to}&kind=followup`);
        assert.ok(fu.json.items.length >= 3 && fu.json.items.every((i: any) => i.kind === 'followup'));
        const byName = await api('reception', 'GET', `/reminders/log?from=${from}&to=${to}&q=ravi`);
        assert.ok(byName.json.items.length >= 2 && byName.json.items.every((i: any) => i.patient?.name === 'Ravi Shah'));
        const byCode = await api('reception', 'GET', `/reminders/log?from=${from}&to=${to}&q=${asha.code}`);
        assert.ok(byCode.json.items.length >= 1);
        const caller = all.json.items.find((i: any) => i.patient && !i.patient.code);
        assert.equal(caller?.patient.name, 'Phone Caller', 'bookings without a record show the booking name');

        assert.equal((await api('reception', 'GET', `/reminders/log?from=${to}&to=${from}`)).status, 400);
        const b = await api('ownerB', 'GET', `/reminders/log?from=${from}&to=${to}`);
        assert.equal(b.json.items.length, 0, 'clinic B sees none of clinic A');
        assert.equal(b.json.summary.total, 0);
        assert.ok(oid());
    });

    test('data rights: the export lists messages; deleting a patient clears the last digits', async () => {
        const ex: any = await buildExport(hA._id, asha.id);
        assert.ok(ex.messages.length >= 4);
        assert.ok(ex.messages.every((m: any) => m.type && m.channel && m.status && m.at));
        const p = await (await import('../../src/clinic/models/Patient')).default.findOne({ hospitalId: hA._id, _id: asha.id });
        await anonymizePatient(hA._id, p);
        assert.equal(await ClinicMessage.countDocuments({ hospitalId: hA._id, patientId: asha.id, to4: { $exists: true } }), 0);
    });
});
