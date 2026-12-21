/**
 * LOCAL ONLY: fills a demo clinic with sample data so every clinic screen has
 * something to show: 3 doctors with weekly timings, a price list, 20 patients,
 * a few past visits with prescriptions and bills, and today's queue.
 *
 *   npm run seed:clinic-demo            (reads MONGO_URI, MONGO_DB_NAME and CLINIC_DATA_KEY from .env)
 *   SEED_MONGO_URI / MONGO_DB_NAME / CLINIC_DATA_KEY in the environment override .env.
 *
 *   --reset   first wipe everything of the demo clinic (local data only) and start again
 *
 * Refuses anything but a local mongod, and the production database name.
 * Everything goes through the real clinic API in this process (validation,
 * encryption, patient codes, audit), signed in as the demo staff. No WhatsApp
 * or SMS is sent: WHATSAPP_DRY_RUN is forced on.
 *
 * Logins (mobile OTP, printed in the API log locally):
 *   owner 9800000001 · receptionist 9800000002 · doctor (Dr. Meera Shah) 9800000003
 */
import crypto from 'crypto';
import http from 'http';
import path from 'path';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

process.env.WHATSAPP_DRY_RUN = 'true';
if (!process.env.CLINIC_STORAGE) process.env.CLINIC_STORAGE = 'memory';
// The seed signs its own short-lived tokens for the in-process API only.
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const SLUG = 'demo-clinic-local';
const DAY = 864e5;
const RESET = process.argv.includes('--reset');

const uri = (process.env.SEED_MONGO_URI || process.env.MONGO_URI || '').trim();
const dbName = (process.env.MONGO_DB_NAME || 'pillora_clinic_dev').trim();

/** IST calendar day (YYYY-MM-DD) and weekday for a moment. */
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);

const DOCTORS = [
    { name: 'Meera Shah', specialty: 'General Physician', fee: 400, qualification: 'MBBS, MD (Medicine)', registrationNumber: 'G-DEMO-28417',
      schedule: { slotMinutes: 15, capacity: 1, bookingDays: 30, days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, sessions: weekday === 0 ? [{ start: '10:00', end: '13:00' }] : [{ start: '10:00', end: '13:00' }, { start: '17:00', end: '21:00' }] })) } },
    { name: 'Arjun Patel', specialty: 'Paediatrics', fee: 500, qualification: 'MBBS, DCH', registrationNumber: 'G-DEMO-31952',
      schedule: { slotMinutes: 15, capacity: 1, bookingDays: 30, days: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, sessions: [{ start: '09:30', end: '14:00' }, { start: '18:00', end: '21:00' }] })) } },
    { name: 'Nisha Mehta', specialty: 'Dermatology', fee: 600, qualification: 'MBBS, DDVL', registrationNumber: 'G-DEMO-40388',
      schedule: { slotMinutes: 20, capacity: 1, bookingDays: 30, days: [2, 4, 6].map((weekday) => ({ weekday, sessions: [{ start: '16:00', end: '21:00' }] })) } },
];

const SERVICES: { name: string; pricePaise: number; kind: string; doctor?: string }[] = [
    { name: 'Consultation - Dr. Meera Shah', pricePaise: 40000, kind: 'consultation', doctor: 'Meera Shah' },
    { name: 'Consultation - Dr. Arjun Patel', pricePaise: 50000, kind: 'consultation', doctor: 'Arjun Patel' },
    { name: 'Consultation - Dr. Nisha Mehta', pricePaise: 60000, kind: 'consultation', doctor: 'Nisha Mehta' },
    { name: 'Follow-up consultation', pricePaise: 20000, kind: 'consultation' },
    { name: 'Dressing', pricePaise: 15000, kind: 'procedure' },
    { name: 'Nebulisation', pricePaise: 10000, kind: 'procedure' },
    { name: 'ECG', pricePaise: 30000, kind: 'procedure' },
    { name: 'Injection (giving only)', pricePaise: 5000, kind: 'procedure' },
    { name: 'Diabetes care package (3 visits)', pricePaise: 100000, kind: 'package' },
];

/**
 * 20 made-up patients. Mobiles are in the 90000 001xx range: made up, but any
 * 10-digit number may belong to someone, which is why the API must stay in
 * WhatsApp dry run while this data is loaded. Aarav and Diya share their
 * mother's number (a family on one phone). 4 patients did not agree to messages.
 */
const PATIENTS: any[] = [
    { name: 'Ramesh Patel', sex: 'male', ageYears: 58, mobile: '9000000101', bloodGroup: 'B+', chronicConditions: 'Type 2 diabetes, hypertension', address: 'Navrangpura, Ahmedabad', messages: true },
    { name: 'Kiran Desai', sex: 'male', ageYears: 41, mobile: '9000000102', bloodGroup: 'O+', address: 'Satellite, Ahmedabad', messages: true },
    { name: 'Sunita Rao', sex: 'female', ageYears: 36, mobile: '9000000103', allergies: 'Penicillin', address: 'Vastrapur, Ahmedabad', messages: true },
    { name: 'Priya Shah', sex: 'female', ageYears: 32, mobile: '9000000104', bloodGroup: 'A+', address: 'Bodakdev, Ahmedabad', messages: true, preferredLanguage: 'gu' },
    { name: 'Aarav Shah', sex: 'male', ageYears: 6, mobile: '9000000104', address: 'Bodakdev, Ahmedabad', messages: true, family: true },
    { name: 'Diya Shah', sex: 'female', ageYears: 3, mobile: '9000000104', address: 'Bodakdev, Ahmedabad', messages: true, family: true },
    { name: 'Mahesh Joshi', sex: 'male', ageYears: 67, mobile: '9000000105', chronicConditions: 'COPD', address: 'Maninagar, Ahmedabad', messages: true, preferredLanguage: 'gu' },
    { name: 'Anjali Verma', sex: 'female', ageYears: 27, mobile: '9000000106', address: 'Thaltej, Ahmedabad', messages: true, preferredLanguage: 'hi' },
    { name: 'Farhan Shaikh', sex: 'male', ageYears: 45, mobile: '9000000107', bloodGroup: 'AB+', address: 'Juhapura, Ahmedabad', messages: false },
    { name: 'Hetal Trivedi', sex: 'female', ageYears: 52, mobile: '9000000108', chronicConditions: 'Hypothyroidism', address: 'Paldi, Ahmedabad', messages: true },
    { name: 'Vikram Singh', sex: 'male', ageYears: 34, mobile: '9000000109', allergies: 'Sulfa drugs', address: 'Chandkheda, Ahmedabad', messages: true, preferredLanguage: 'hi' },
    { name: 'Nirmala Iyer', sex: 'female', ageYears: 71, mobile: '9000000110', bloodGroup: 'O-', chronicConditions: 'Osteoarthritis', address: 'Ambawadi, Ahmedabad', messages: false },
    { name: 'Rohan Mehta', sex: 'male', ageYears: 19, mobile: '9000000111', address: 'Gota, Ahmedabad', messages: true },
    { name: 'Kavya Nair', sex: 'female', ageYears: 9, mobile: '9000000112', address: 'Prahlad Nagar, Ahmedabad', messages: true },
    { name: 'Suresh Chauhan', sex: 'male', ageYears: 49, mobile: '9000000113', bloodGroup: 'B-', address: 'Naroda, Ahmedabad', messages: true, preferredLanguage: 'gu' },
    { name: 'Pooja Bhatt', sex: 'female', ageYears: 29, mobile: '9000000114', address: 'Sabarmati, Ahmedabad', messages: true },
    { name: 'Imran Qureshi', sex: 'male', ageYears: 38, mobile: '9000000115', address: 'Sarkhej, Ahmedabad', messages: false },
    { name: 'Geeta Parmar', sex: 'female', ageYears: 63, mobile: '9000000116', chronicConditions: 'Hypertension', address: 'Ghatlodia, Ahmedabad', messages: true, preferredLanguage: 'gu' },
    { name: 'Aditya Kulkarni', sex: 'male', ageYears: 24, mobile: '9000000117', address: 'Science City Road, Ahmedabad', messages: true },
    { name: 'Lata Solanki', sex: 'female', ageYears: 44, address: 'Vejalpur, Ahmedabad', messages: false },
];

/** Past visits (by patient index): what the doctor wrote, the prescription and how the bill was paid. */
const HISTORY: any[] = [
    { p: 0, doctor: 'Meera Shah', daysAgo: 21, followUpIn: 2, complaint: 'Sugar check, tiredness', diagnosis: 'Type 2 diabetes mellitus, uncontrolled', icd10: [{ code: 'E11.65', title: 'Type 2 diabetes mellitus with hyperglycemia' }],
      vitals: { bpSystolic: 146, bpDiastolic: 92, pulse: 84, weightKg: 82 }, advice: 'Walk 30 minutes daily. Avoid sweets and rice at night.',
      items: [{ medicineName: 'Tab Metformin 500', dose: '1 tab', frequency: '1-0-1', duration: '30 days', timing: 'after_food' }, { medicineName: 'Tab Telmisartan 40', dose: '1 tab', frequency: '1-0-0', duration: '30 days', timing: 'any' }],
      investigations: ['HbA1c', 'Fasting blood sugar'], extra: ['Diabetes care package (3 visits)'], pay: { mode: 'upi', part: 60000 } },
    { p: 2, doctor: 'Meera Shah', daysAgo: 9, complaint: 'Fever and sore throat for 3 days', diagnosis: 'Acute pharyngitis', icd10: [{ code: 'J02.9', title: 'Acute pharyngitis, unspecified' }],
      vitals: { tempF: 38.4, pulse: 96 }, advice: 'Warm saline gargles. Plenty of fluids.',
      items: [{ medicineName: 'Tab Azithromycin 500', dose: '1 tab', frequency: '1-0-0', duration: '3 days', timing: 'after_food' }, { medicineName: 'Tab Paracetamol 650', dose: '1 tab', frequency: 'SOS', duration: '3 days', timing: 'after_food' }],
      pay: { mode: 'cash' } },
    { p: 4, doctor: 'Arjun Patel', daysAgo: 6, followUpIn: 1, complaint: 'Cough and wheezing at night', diagnosis: 'Acute bronchitis', icd10: [{ code: 'J20.9', title: 'Acute bronchitis, unspecified' }],
      vitals: { tempF: 37.6, weightKg: 21, spo2: 96 }, advice: 'Steam inhalation twice a day. Come back if breathing gets fast.',
      items: [{ medicineName: 'Syp Levosalbutamol 1mg/5ml', dose: '5 ml', frequency: '1-1-1', duration: '5 days', timing: 'after_food' }], extra: ['Nebulisation'], pay: { mode: 'upi' } },
    { p: 6, doctor: 'Meera Shah', daysAgo: 14, complaint: 'Breathlessness on walking', diagnosis: 'COPD, stable', icd10: [{ code: 'J44.9', title: 'Chronic obstructive pulmonary disease, unspecified' }],
      vitals: { bpSystolic: 132, bpDiastolic: 84, spo2: 93 }, advice: 'Use the inhaler every day, even when well.',
      items: [{ medicineName: 'Inhaler Tiotropium 18mcg', dose: '1 puff', frequency: '1-0-0', duration: '30 days', timing: 'any' }], extra: ['ECG'], pay: { mode: 'card' } },
    { p: 10, doctor: 'Nisha Mehta', daysAgo: 4, followUpIn: 10, complaint: 'Itchy red rash on both arms', diagnosis: 'Allergic contact dermatitis', icd10: [{ code: 'L23.9', title: 'Allergic contact dermatitis, unspecified cause' }],
      advice: 'Avoid the new detergent. Do not scratch.',
      items: [{ medicineName: 'Cream Mometasone 0.1%', dose: 'thin layer', frequency: '0-0-1', duration: '7 days', timing: 'any' }, { medicineName: 'Tab Levocetirizine 5', dose: '1 tab', frequency: '0-0-1', duration: '7 days', timing: 'bedtime' }],
      pay: { mode: 'cash' } },
    { p: 17, doctor: 'Meera Shah', daysAgo: 30, complaint: 'BP review', diagnosis: 'Essential hypertension', icd10: [{ code: 'I10', title: 'Essential (primary) hypertension' }],
      vitals: { bpSystolic: 150, bpDiastolic: 94, pulse: 78, weightKg: 68 }, advice: 'Less salt. Check BP at home weekly.',
      items: [{ medicineName: 'Tab Amlodipine 5', dose: '1 tab', frequency: '1-0-0', duration: '30 days', timing: 'any' }], pay: { mode: 'unpaid' } },
];

type Who = 'owner' | 'desk' | 'dr';

const main = async () => {
    if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(uri)) throw new Error('The seed only runs on a local mongod: set MONGO_URI (or SEED_MONGO_URI) to e.g. mongodb://127.0.0.1:27017');
    if (!dbName || dbName === 'e-pharmacy') throw new Error('Refusing the production database name. Set MONGO_DB_NAME, e.g. pillora_clinic_dev');
    if (!process.env.CLINIC_DATA_KEY) throw new Error('Set CLINIC_DATA_KEY to the same key the local API uses (otherwise it cannot read the patients).');

    await mongoose.connect(uri.replace(/\/?$/, '/'), { dbName });
    const db = mongoose.connection.db!;
    // Loaded after the environment is set, as the app does.
    const { default: express } = await import('express');
    const { default: jwt } = await import('jsonwebtoken');
    const { default: User } = await import('../models/User');
    const { default: Hospital } = await import('../models/Hospital');
    const { default: Doctor } = await import('../models/Doctor');
    const { runMigrations } = await import('../migrations');
    const { default: clinicRoutes } = await import('../clinic/routes');

    await runMigrations(() => {});

    let hospital: any = await Hospital.findOne({ slug: SLUG });
    if (RESET && hospital) {
        const h = hospital._id;
        let removed = 0;
        for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) {
            if (c.name.startsWith('clinic_') || c.name === 'clinical_prescriptions') removed += (await db.collection(c.name).deleteMany({ hospitalId: h })).deletedCount;
        }
        for (const c of ['appointments', 'slots', 'doctors']) removed += (await db.collection(c).deleteMany({ hospital: h })).deletedCount;
        console.log(`Reset: removed ${removed} records of the demo clinic.`);
    }

    // Staff and the clinic (the same logins as devSeedClinicLogin).
    const upsertUser = async (email: string, fields: any) =>
        User.findOneAndUpdate({ email }, { $set: { email, role: 'hospital', status: 'approved', ...fields } }, { upsert: true, new: true });
    const owner: any = await upsertUser('owner@demo.local', { name: 'Dr. Demo Owner', phone: '9800000001' });
    hospital = await Hospital.findOneAndUpdate({ slug: SLUG }, {
        $set: {
            name: 'Shanti Family Clinic (demo)', slug: SLUG, address: '12 Sardar Patel Road, Navrangpura', city: 'Ahmedabad', consultationFee: 400, user: owner._id,
            paymentStatus: 'Paid', subscriptionStartDate: new Date(Date.now() - DAY), subscriptionExpiryDate: new Date(Date.now() + 90 * DAY),
        },
    }, { upsert: true, new: true });
    const hid = hospital._id;

    const doctors: Record<string, any> = {};
    for (const d of DOCTORS) {
        const { schedule, ...fields } = d;
        doctors[d.name] = await Doctor.findOneAndUpdate({ hospital: hid, name: d.name }, { $set: { ...fields, hospital: hid, is_active: true } }, { upsert: true, new: true });
    }
    const desk: any = await upsertUser('reception@demo.local', { name: 'Demo Reception', phone: '9800000002', hospitalId: hid, hospitalStaffRole: 'receptionist', isActiveStaff: true });
    const dr: any = await upsertUser('doctor@demo.local', { name: 'Dr. Meera Shah', phone: '9800000003', hospitalId: hid, hospitalStaffRole: 'doctor', doctorId: doctors['Meera Shah']._id, isActiveStaff: true });

    // The clinic API, in this process, on a random local port.
    const app = express();
    app.use(express.json());
    app.use('/api/clinic', clinicRoutes);
    const server: http.Server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}/api/clinic`;
    const tok: Record<Who, string> = {
        owner: jwt.sign({ id: String(owner._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '15m' }),
        desk: jwt.sign({ id: String(desk._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '15m' }),
        dr: jwt.sign({ id: String(dr._id), role: 'hospital' }, process.env.JWT_SECRET!, { expiresIn: '15m' }),
    };
    const api = async (who: Who, method: string, path: string, body?: any, ok: number[] = [200, 201]) => {
        const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${tok[who]}` }, body: body ? JSON.stringify(body) : undefined });
        const json: any = await r.json().catch(() => null);
        if (!ok.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${json?.message || ''}`);
        return { status: r.status, json };
    };

    try {
        // Clinic settings. UPI ID is left empty on purpose: a made-up UPI ID could be someone's real one.
        await api('owner', 'PUT', '/settings', {
            invoicePrefix: 'SFC', publicBookingEnabled: true, gstEnabled: false,
            letterhead: { clinicName: 'Shanti Family Clinic', tagline: 'General medicine · Child care · Skin care', address: '12 Sardar Patel Road, Navrangpura, Ahmedabad 380009', phone: '079 0000 0000', email: 'hello@clinic.example' },
        });

        // Weekly timings: saving one also makes the bookable slots.
        for (const d of DOCTORS) await api('owner', 'PUT', `/schedules/${doctors[d.name]._id}`, d.schedule);

        // Price list: create what is missing, bring the rest to the sample price.
        const existing = new Map<string, any>(((await api('owner', 'GET', '/services?all=1')).json.items || []).map((s: any) => [String(s.name).toLowerCase(), s]));
        for (const s of SERVICES) {
            const body = { name: s.name, pricePaise: s.pricePaise, kind: s.kind, doctorId: s.doctor ? String(doctors[s.doctor]._id) : null, active: true };
            const have = existing.get(s.name.toLowerCase());
            if (have) await api('owner', 'PUT', `/services/${have.id}`, body); else await api('owner', 'POST', '/services', body);
        }

        // Patients: skipped when one with the same name and mobile is already there.
        const ids: string[] = [];
        let created = 0;
        for (const p of PATIENTS) {
            const { messages, family: _family, ...fields } = p;
            const body = { ...fields, consent: { treatment: true, messages } };
            if (!p.mobile) { // no number to match on: look the name up instead
                const found = ((await api('desk', 'GET', `/patients?q=${encodeURIComponent(p.name)}`)).json.items || [])
                    .find((m: any) => String(m.name).toLowerCase() === p.name.toLowerCase() && !m.mobile);
                if (found) { ids.push(String(found.id)); continue; }
            }
            const r = await api('desk', 'POST', '/patients', body, [201, 409]);
            if (r.status === 201) { ids.push(String(r.json.id)); created++; continue; }
            const same = (r.json?.matches || []).find((m: any) => String(m.name).toLowerCase() === p.name.toLowerCase());
            if (same) { ids.push(String(same.id)); continue; }
            ids.push(String((await api('desk', 'POST', '/patients', { ...body, confirmDuplicate: true })).json.id));
            created++;
        }
        console.log(`Patients: ${created} added, ${PATIENTS.length - created} already there.`);

        const visitsThere = await db.collection('clinic_visits').countDocuments({ hospitalId: hid, deletedAt: null });
        if (visitsThere > 0) {
            console.log('This clinic already has visits, so no past visits or queue were added. Run with --reset for a fresh demo.');
            return;
        }

        // Past visits: notes, a final prescription and a bill each.
        const bill = async (patientId: string, visitId: string, extra: string[] = [], pay: any = { mode: 'cash' }) => {
            const pre = (await api('desk', 'GET', `/billing/prefill?visitId=${visitId}`)).json;
            const prices = new Map<string, any>(((await api('desk', 'GET', '/services')).json.items || []).map((s: any) => [s.name, s]));
            const lines = [...pre.lines, ...extra.map((n) => ({ serviceId: prices.get(n)?.id, description: n, qty: 1, unitPaise: prices.get(n)?.pricePaise ?? 0, kind: prices.get(n)?.kind }))];
            const total = lines.reduce((t: number, l: any) => t + (Number(l.unitPaise) || 0) * (Number(l.qty) || 1), 0);
            const payment = pay.mode === 'unpaid' ? undefined : { mode: pay.mode, amountPaise: pay.part ?? total, reference: pay.mode === 'upi' ? 'UTR' + crypto.randomInt(1e8, 1e9) : undefined };
            await api('desk', 'POST', '/invoices', { patientId, visitId, appointmentId: pre.appointmentId, doctorId: pre.doctorId, lines, payment });
        };
        const prescribe = async (visitId: string, items: any[], investigations?: string[]) => {
            const rx = (await api('owner', 'POST', `/visits/${visitId}/prescriptions`, {})).json;
            await api('owner', 'PUT', `/prescriptions/${rx.id}`, { items, ...(investigations ? { investigations } : {}) });
            await api('owner', 'POST', `/prescriptions/${rx.id}/finalize`);
        };
        for (const v of HISTORY) {
            const at = new Date(Date.now() - v.daysAgo * DAY); at.setUTCHours(5, 30, 0, 0); // 11:00 IST
            const visit = (await api('owner', 'POST', `/patients/${ids[v.p]}/visits`, {
                visitDate: at, doctorId: String(doctors[v.doctor]._id), chiefComplaint: v.complaint, diagnosisText: v.diagnosis, icd10: v.icd10,
                vitals: v.vitals, advice: v.advice, followUpDate: v.followUpIn ? `${istDay(new Date(Date.now() + v.followUpIn * DAY))}T00:00:00+05:30` : undefined, status: 'closed',
            })).json;
            await prescribe(visit.id, v.items, v.investigations);
            await bill(ids[v.p], visit.id, v.extra, v.pay);
        }
        console.log(`Past visits: ${HISTORY.length}, each with a prescription and a bill.`);

        // Today's queue and tomorrow's bookings.
        const today = istDay(new Date());
        const tomorrow = istDay(new Date(Date.now() + DAY));
        const freeSlots = async (doctor: string, date: string) =>
            ((await api('desk', 'GET', `/slots?doctorId=${doctors[doctor]._id}&date=${date}`)).json.items || []).filter((s: any) => s.left > 0);
        const book = async (doctor: string, date: string, patients: number[]) => {
            const slots = await freeSlots(doctor, date);
            let n = 0;
            for (const p of patients) {
                const s = slots[n * 2]; if (!s) break; // every other slot, so the day has gaps
                await api('desk', 'POST', '/appointments', { patientId: ids[p], doctorId: String(doctors[doctor]._id), slotId: s.id });
                n++;
            }
            return n;
        };

        // Walk-ins with Dr. Meera Shah: one seen and billed, one with the doctor, one waiting.
        const walkIn = async (p: number, doctor: string) => (await api('desk', 'POST', '/walk-in', { patientId: ids[p], doctorId: String(doctors[doctor]._id) })).json;
        const w1 = await walkIn(1, 'Meera Shah');
        const c1 = (await api('dr', 'POST', `/appointments/${w1.id}/status`, { status: 'consulting' })).json;
        await api('dr', 'PUT', `/visits/${c1.visitId}`, { chiefComplaint: 'Acidity and burning in the chest after meals', diagnosisText: 'Gastro-oesophageal reflux', icd10: [{ code: 'K21.9', title: 'Gastro-oesophageal reflux disease without oesophagitis' }], vitals: { bpSystolic: 124, bpDiastolic: 80, pulse: 76 }, advice: 'Small meals. No food 2 hours before bed.' });
        const rx = (await api('dr', 'POST', `/visits/${c1.visitId}/prescriptions`, {})).json;
        await api('dr', 'PUT', `/prescriptions/${rx.id}`, { items: [{ medicineName: 'Tab Pantoprazole 40', dose: '1 tab', frequency: '1-0-0', duration: '14 days', timing: 'empty_stomach' }] });
        await api('dr', 'POST', `/prescriptions/${rx.id}/finalize`);
        await api('dr', 'POST', `/appointments/${w1.id}/status`, { status: 'done' });
        await bill(ids[1], c1.visitId, [], { mode: 'upi' });
        const w2 = await walkIn(7, 'Meera Shah');
        await api('dr', 'POST', `/appointments/${w2.id}/status`, { status: 'consulting' });
        await walkIn(12, 'Meera Shah');
        await walkIn(13, 'Arjun Patel');

        // Booked times later today (where the doctor still has time left) and tomorrow.
        let booked = 0;
        booked += await book('Meera Shah', today, [9, 15, 18]);
        booked += await book('Arjun Patel', today, [5, 4]);
        booked += await book('Nisha Mehta', today, [3]);
        booked += await book('Meera Shah', tomorrow, [0, 8, 11]);
        booked += await book('Arjun Patel', tomorrow, [13]);
        booked += await book('Nisha Mehta', tomorrow, [10, 16]);
        console.log(`Queue: 4 walk-ins today (1 seen and billed, 1 with the doctor), ${booked} booked times today and tomorrow.`);
    } finally {
        server.close();
    }
    console.log('Demo clinic ready. Sign in with owner 9800000001, receptionist 9800000002 or doctor 9800000003.');
};

main()
    .then(() => mongoose.disconnect())
    .catch(async (e) => { console.error('Seed failed:', e?.message || e); await mongoose.disconnect(); process.exit(1); });
