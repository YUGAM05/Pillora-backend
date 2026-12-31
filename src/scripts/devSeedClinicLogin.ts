/**
 * LOCAL ONLY: creates a demo clinic with an owner and staff in a local MongoDB
 * so the clinic screens and mobile-OTP login can be tried. Refuses remote DBs.
 *   DEV_MONGO_URI=mongodb://127.0.0.1:27017/pillora_clinic_dev npx ts-node --transpile-only src/scripts/devSeedClinicLogin.ts
 */
import mongoose from 'mongoose';
import User from '../models/User';
import Hospital from '../models/Hospital';

const main = async () => {
    const uri = process.env.DEV_MONGO_URI || '';
    if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(uri)) throw new Error('DEV_MONGO_URI must be a local mongod');
    await mongoose.connect(uri);
    const upsertUser = async (email: string, fields: any) =>
        User.findOneAndUpdate({ email }, { $set: { email, role: 'hospital', status: 'approved', ...fields } }, { upsert: true, new: true });
    const owner = await upsertUser('owner@demo.local', { name: 'Dr. Demo Owner', phone: '9800000001' });
    const hospital = await Hospital.findOneAndUpdate({ slug: 'demo-clinic-local' },
        { $set: { name: 'Demo Clinic (local)', slug: 'demo-clinic-local', address: 'Local', city: 'Ahmedabad', consultationFee: 300, user: owner._id } },
        { upsert: true, new: true });
    await upsertUser('reception@demo.local', { name: 'Demo Reception', phone: '9800000002', hospitalId: hospital._id, hospitalStaffRole: 'receptionist' });
    await upsertUser('doctor@demo.local', { name: 'Dr. Demo Doctor', phone: '9800000003', hospitalId: hospital._id, hospitalStaffRole: 'doctor' });
    console.log('Demo clinic ready: owner 9800000001, receptionist 9800000002, doctor 9800000003');
};
main().then(() => mongoose.disconnect()).catch(async (e) => { console.error(e?.message); await mongoose.disconnect(); process.exit(1); });
