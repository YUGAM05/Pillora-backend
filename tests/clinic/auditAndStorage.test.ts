import { mongoSkip, connectTestDb, disconnectTestDb, oid } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import PatientAccessLog from '../../src/clinic/models/PatientAccessLog';
import { audit, changedFields } from '../../src/clinic/audit';
import { validateUpload, MAX_UPLOAD_BYTES, getStorage, _memoryRead } from '../../src/clinic/storage';
import { loggableUrl, isSensitivePath } from '../../src/clinic/redact';

const PDF = Buffer.from('%PDF-1.7\n...');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

test('uploads are checked by content, size and type', () => {
    assert.deepEqual(validateUpload(PDF, 'application/pdf'), { ok: true, mime: 'application/pdf' });
    assert.deepEqual(validateUpload(PNG), { ok: true, mime: 'image/png' });
    assert.deepEqual(validateUpload(JPG, 'image/jpeg'), { ok: true, mime: 'image/jpeg' });
    assert.equal(validateUpload(Buffer.from('MZ\x90\x00 exe')).ok, false);
    assert.equal(validateUpload(Buffer.from('<html><script>')).ok, false);
    assert.equal(validateUpload(PDF, 'image/png').ok, false, 'claimed type must match the bytes');
    assert.equal(validateUpload(Buffer.alloc(0)).ok, false);
    const big = Buffer.concat([PDF, Buffer.alloc(MAX_UPLOAD_BYTES)]);
    assert.equal(validateUpload(big).ok, false);
    assert.equal(validateUpload(PNG, undefined, ['application/pdf']).ok, false, 'allowed list is respected');
});

test('memory storage stores privately and signs short-lived URLs', async () => {
    const s = getStorage();
    assert.equal(s.name, 'memory');
    const o = await s.put({ folder: 'h1/reports', data: PDF, mime: 'application/pdf' });
    assert.equal(o.bytes, PDF.length);
    assert.ok(_memoryRead(o.key));
    assert.match(await s.signedUrl(o.key, o.mime, 60), /exp=\d+/);
});

test('logs never carry clinic search terms or link tokens', () => {
    assert.equal(loggableUrl('/api/clinic/patients?q=Ramesh%209876543210'), '/api/clinic/patients');
    assert.equal(loggableUrl('/api/public/clinic/rx/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-'), '/api/public/clinic/rx/…');
    assert.equal(loggableUrl('/api/clinic/patients/656565656565656565656565'), '/api/clinic/patients/656565656565656565656565');
    assert.equal(loggableUrl('/api/hospitals?city=Surat'), '/api/hospitals?city=Surat');
    assert.equal(isSensitivePath('/api/auth/staff/otp/send'), true);
});

test('changedFields lists names only', () => {
    assert.deepEqual(changedFields({ a: 1, b: 'x', c: [1] }, { a: 1, b: 'y', c: [2] }, ['a', 'b', 'c']), ['b', 'c']);
});

describe('access log with MongoDB', { skip: mongoSkip }, () => {
    before(async () => { await connectTestDb('audit'); });
    after(disconnectTestDb);

    test('audit() writes who/what/when; entries cannot be edited or deleted', async () => {
        const h = oid(); const u = oid(); const p = oid();
        const req: any = { clinic: { hospitalId: h, userId: u, role: 'doctor' }, headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' }, ip: '10.0.0.1' };
        await audit(req, { action: 'update', entity: 'patient', entityId: p, patientId: p, fieldsChanged: ['allergies'] });
        const row: any = await PatientAccessLog.findOne({ hospitalId: h }).lean();
        assert.equal(row.actorRole, 'doctor');
        assert.equal(row.ip, '1.2.3.4');
        assert.deepEqual(row.fieldsChanged, ['allergies']);

        await assert.rejects(PatientAccessLog.updateOne({ hospitalId: h }, { $set: { action: 'view' } }), /cannot be changed/);
        await assert.rejects(PatientAccessLog.deleteMany({ hospitalId: h }), /cannot be changed/);
        const doc: any = await PatientAccessLog.findOne({ hospitalId: h });
        doc.action = 'view';
        await assert.rejects(doc.save(), /cannot be changed/);
    });

    test('audit() outside a clinic request is a bug and throws', async () => {
        await assert.rejects(audit({ headers: {} } as any, { action: 'view', entity: 'patient' }), /outside a clinic request/);
    });
});
