import { mongoSkip, connectTestDb, disconnectTestDb, oid } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import {
    encryptValue, decryptValue, isEncrypted, lookupHash, encryptedFields, clinicCryptoReady, newLinkToken, hashLinkToken,
} from '../../src/clinic/fieldCrypto';
import tenantPlugin from '../../src/clinic/tenantPlugin';

test('round trip for text and objects; each encryption is different', () => {
    const a = encryptValue('Penicillin allergy');
    const b = encryptValue('Penicillin allergy');
    assert.ok(isEncrypted(a));
    assert.notEqual(a, b);
    assert.equal(decryptValue(a), 'Penicillin allergy');
    const o = encryptValue({ name: 'Ramesh', phone: '9876543210' });
    assert.deepEqual(decryptValue(o), { name: 'Ramesh', phone: '9876543210' });
    assert.equal(encryptValue(''), '');
    assert.equal(encryptValue(null), null);
    assert.equal(decryptValue('plain old text'), 'plain old text');
    assert.equal(encryptValue(a), a, 'already encrypted is left alone');
});

test('tampered ciphertext is rejected, not silently returned', () => {
    const a = encryptValue('secret') as string;
    const raw = Buffer.from(a.slice(7), 'base64');
    raw[raw.length - 1] ^= 1;
    assert.throws(() => decryptValue('enc:v1:' + raw.toString('base64')));
});

test('a different key cannot read the data', () => {
    const a = encryptValue('secret');
    const saved = process.env.CLINIC_DATA_KEY;
    process.env.CLINIC_DATA_KEY = crypto.randomBytes(32).toString('base64');
    try { assert.throws(() => decryptValue(a)); } finally { process.env.CLINIC_DATA_KEY = saved; }
});

test('no key or a short key means not ready (no fallback key)', () => {
    const saved = process.env.CLINIC_DATA_KEY;
    try {
        delete process.env.CLINIC_DATA_KEY;
        assert.equal(clinicCryptoReady(), false);
        assert.throws(() => encryptValue('x'), /CLINIC_DATA_KEY/);
        process.env.CLINIC_DATA_KEY = Buffer.from('short').toString('base64');
        assert.equal(clinicCryptoReady(), false);
    } finally { process.env.CLINIC_DATA_KEY = saved; }
    assert.equal(clinicCryptoReady(), true);
});

test('lookup hash is stable and keyed; link tokens are hashed', () => {
    assert.equal(lookupHash('9876543210'), lookupHash('9876543210'));
    assert.notEqual(lookupHash('9876543210'), lookupHash('9876543211'));
    assert.notEqual(lookupHash('9876543210'), crypto.createHash('sha256').update('9876543210').digest('hex'));
    const { token, tokenHash } = newLinkToken();
    assert.ok(token.length >= 40);
    assert.equal(hashLinkToken(token), tokenHash);
});

describe('encryptedFields plugin with MongoDB', { skip: mongoSkip }, () => {
    const S = new Schema({ name: String, allergies: String, contact: Schema.Types.Mixed }, { collection: 'enc_things' });
    S.plugin(tenantPlugin);
    S.plugin(encryptedFields, { fields: ['allergies', 'contact'] });
    const Thing: any = mongoose.models.EncThing || mongoose.model('EncThing', S);
    const H = oid();

    before(() => connectTestDb('crypto'));
    after(disconnectTestDb);

    test('stored encrypted, read back plain (hydrated and lean), updates encrypted too', async () => {
        const doc = await Thing.create({ hospitalId: H, name: 'Asha', allergies: 'Sulfa drugs', contact: { name: 'Ravi', phone: '9000000001' } });
        assert.equal(doc.allergies, 'Sulfa drugs', 'caller sees plain text after save');

        const raw: any = await mongoose.connection.db!.collection('enc_things').findOne({ _id: doc._id });
        assert.ok(isEncrypted(raw.allergies));
        assert.ok(isEncrypted(raw.contact));
        assert.equal(raw.name, 'Asha');
        assert.ok(!JSON.stringify(raw).includes('Sulfa'));

        const hydrated = await Thing.findOne({ hospitalId: H, _id: doc._id });
        assert.equal(hydrated.allergies, 'Sulfa drugs');
        assert.deepEqual(hydrated.contact, { name: 'Ravi', phone: '9000000001' });
        assert.equal(hydrated.isModified('allergies'), false);

        const lean: any = await Thing.findOne({ hospitalId: H, _id: doc._id }).lean();
        assert.equal(lean.allergies, 'Sulfa drugs');

        await Thing.updateOne({ hospitalId: H, _id: doc._id }, { $set: { allergies: 'Aspirin' } });
        const raw2: any = await mongoose.connection.db!.collection('enc_things').findOne({ _id: doc._id });
        assert.ok(isEncrypted(raw2.allergies));
        const after: any = await Thing.findOneAndUpdate({ hospitalId: H, _id: doc._id }, { name: 'Asha K' }, { new: true, lean: true });
        assert.equal(after.allergies, 'Aspirin');

        hydrated.name = 'Asha Kumari';
        await hydrated.save();   // unrelated change must not re-write the field as plain text
        const raw3: any = await mongoose.connection.db!.collection('enc_things').findOne({ _id: doc._id });
        assert.ok(isEncrypted(raw3.allergies));
    });
});
