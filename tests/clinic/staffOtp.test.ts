import { mongoSkip, connectTestDb, disconnectTestDb } from './helpers';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import User from '../../src/models/User';
import Hospital from '../../src/models/Hospital';
import StaffOtp from '../../src/clinic/models/StaffOtp';
import { sendStaffOtp, verifyStaffOtp, _lastDryRunCode, normalizeMobile } from '../../src/clinic/staffOtp';

const call = async (fn: any, body: any) => {
    let status = 200; let json: any;
    const res: any = { status(s: number) { status = s; return res; }, json(j: any) { json = j; return res; } };
    await fn({ body, headers: {}, ip: '127.0.0.1' }, res);
    return { status, json };
};

test('mobile number normalisation', () => {
    assert.equal(normalizeMobile('+91 98765 43210'), '9876543210');
    assert.equal(normalizeMobile('09876543210'), '9876543210');
    assert.equal(normalizeMobile('919876543210'), '9876543210');
    assert.equal(normalizeMobile('1234567890'), null);
    assert.equal(normalizeMobile('98765'), null);
});

describe('staff OTP login with MongoDB', { skip: mongoSkip }, () => {
    let owner: any; let staff: any; let hospital: any;
    before(async () => {
        await connectTestDb('otp');
        await StaffOtp.createIndexes();
        owner = await User.create({ name: 'Dr Owner', email: 'owner@test.local', phone: '9811111111', role: 'hospital', status: 'approved' });
        hospital = await Hospital.create({ name: 'Test Clinic', slug: 'test-' + Math.random().toString(36).slice(2), address: 'x', city: 'Ahmedabad', consultationFee: 300, user: owner._id });
        staff = await User.create({ name: 'Reception', email: 'rec@test.local', phone: '9822222222', role: 'hospital', status: 'approved',
            hospitalId: hospital._id, hospitalStaffRole: 'receptionist' });
        await User.create({ name: 'Gone', email: 'gone@test.local', phone: '9833333333', role: 'hospital', status: 'approved',
            hospitalId: hospital._id, hospitalStaffRole: 'receptionist', isActiveStaff: false });
        await User.create({ name: 'Shopper', email: 'cust@test.local', phone: '9844444444', role: 'customer', status: 'approved' });
    });
    after(disconnectTestDb);
    beforeEach(async () => { await StaffOtp.deleteMany({}); });

    test('owner logs in with the right code; token is for that user', async () => {
        const s = await call(sendStaffOtp, { phone: '98111 11111' });
        assert.equal(s.status, 200);
        const code = _lastDryRunCode()!.code;
        const stored: any = await StaffOtp.findOne({ phone: '9811111111' }).lean();
        assert.ok(!JSON.stringify(stored).includes(code), 'code is stored only as a hash');

        const v = await call(verifyStaffOtp, { phone: '9811111111', code });
        assert.equal(v.status, 200);
        assert.equal(v.json.hospitalStaffRole, 'owner');
        const decoded: any = jwt.verify(v.json.token, process.env.JWT_SECRET!);
        assert.equal(decoded.id, String(owner._id));
        assert.equal(await StaffOtp.countDocuments({ phone: '9811111111' }), 0, 'code is single-use');
        assert.equal((await call(verifyStaffOtp, { phone: '9811111111', code })).status, 400);
    });

    test('staff logs in; role comes back', async () => {
        await call(sendStaffOtp, { phone: '9822222222' });
        const v = await call(verifyStaffOtp, { phone: '9822222222', code: _lastDryRunCode()!.code });
        assert.equal(v.status, 200);
        assert.equal(v.json.hospitalStaffRole, 'receptionist');
        assert.equal(v.json._id.toString(), String(staff._id));
    });

    test('unknown, customer and deactivated numbers get the same answer and no code', async () => {
        for (const phone of ['9855555555', '9844444444', '9833333333']) {
            const s = await call(sendStaffOtp, { phone });
            assert.equal(s.status, 200);
            assert.equal(await StaffOtp.countDocuments({ phone }), 0, phone);
        }
        const known = await call(sendStaffOtp, { phone: '9811111111' });
        assert.equal(known.json.message, (await call(sendStaffOtp, { phone: '9855555555' })).json.message);
    });

    test('wrong code is refused and tries run out after 5', async () => {
        await call(sendStaffOtp, { phone: '9811111111' });
        const code = _lastDryRunCode()!.code;
        const wrong = code === '111111' ? '222222' : '111111';
        for (let i = 0; i < 5; i++) assert.equal((await call(verifyStaffOtp, { phone: '9811111111', code: wrong })).status, 400);
        const v = await call(verifyStaffOtp, { phone: '9811111111', code });
        assert.equal(v.status, 400, 'right code no longer works after 5 wrong tries');
    });

    test('expired code is refused', async () => {
        await call(sendStaffOtp, { phone: '9811111111' });
        const code = _lastDryRunCode()!.code;
        await StaffOtp.updateOne({ phone: '9811111111' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        assert.equal((await call(verifyStaffOtp, { phone: '9811111111', code })).status, 400);
    });

    test('at most 3 codes per 15 minutes per number', async () => {
        for (let i = 0; i < 3; i++) assert.equal((await call(sendStaffOtp, { phone: '9811111111' })).status, 200);
        assert.equal((await call(sendStaffOtp, { phone: '9811111111' })).status, 429);
    });

    test('a number on two accounts must choose one', async () => {
        const other = await User.create({ name: 'Dr Two', email: 'two@test.local', phone: '9866666666', role: 'hospital', status: 'approved' });
        await Hospital.create({ name: 'Second Clinic', slug: 'test-' + Math.random().toString(36).slice(2), address: 'y', city: 'Surat', consultationFee: 200, user: other._id });
        await User.create({ name: 'Doc at first', email: 'doc1@test.local', phoneNumber: '919866666666', role: 'hospital', status: 'approved',
            hospitalId: hospital._id, hospitalStaffRole: 'doctor' });
        await call(sendStaffOtp, { phone: '9866666666' });
        const code = _lastDryRunCode()!.code;
        const first = await call(verifyStaffOtp, { phone: '9866666666', code });
        assert.equal(first.status, 409);
        assert.equal(first.json.accounts.length, 2);
        const pick = first.json.accounts.find((a: any) => a.role === 'doctor');
        const v = await call(verifyStaffOtp, { phone: '9866666666', code, accountId: String(pick.accountId) });
        assert.equal(v.status, 200);
        assert.equal(v.json.hospitalStaffRole, 'doctor');
    });
});
