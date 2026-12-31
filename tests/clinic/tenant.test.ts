import { mongoSkip, connectTestDb, disconnectTestDb, oid } from './helpers';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose, { Schema } from 'mongoose';
import { tenantPlugin, filterHasTenant, TenantScopeError } from '../../src/clinic/tenantPlugin';

test('filterHasTenant only accepts a concrete clinic', () => {
    const h = oid();
    assert.equal(filterHasTenant({ hospitalId: h }), true);
    assert.equal(filterHasTenant({ hospitalId: { $eq: h } }), true);
    assert.equal(filterHasTenant({ hospitalId: { $in: [h] } }), true);
    assert.equal(filterHasTenant({ $and: [{ hospitalId: h }, { name: 'x' }] }), true);
    assert.equal(filterHasTenant({}), false);
    assert.equal(filterHasTenant({ name: 'x' }), false);
    assert.equal(filterHasTenant({ hospitalId: { $exists: true } }), false);
    assert.equal(filterHasTenant({ hospitalId: { $ne: h } }), false);
    assert.equal(filterHasTenant({ hospitalId: { $in: [] } }), false);
    assert.equal(filterHasTenant({ hospitalId: null }), false);
    assert.equal(filterHasTenant({ $or: [{ hospitalId: h }, { name: 'x' }] }), false);
});

describe('tenant guard with MongoDB', { skip: mongoSkip }, () => {
    const S = new Schema({ name: String }, { collection: 'tenant_things' });
    S.plugin(tenantPlugin);
    const Thing: any = mongoose.models.TenantThing || mongoose.model('TenantThing', S);
    const A = oid(); const B = oid();

    before(async () => {
        await connectTestDb('tenant');
        await Thing.create({ hospitalId: A, name: 'a1' });
        await Thing.create({ hospitalId: B, name: 'b1' });
    });
    after(disconnectTestDb);

    test('queries scoped to a clinic see only that clinic', async () => {
        const rows = await Thing.find({ hospitalId: A }).lean();
        assert.deepEqual(rows.map((r: any) => r.name), ['a1']);
    });

    for (const [label, run] of [
        ['find', () => Thing.find({ name: 'b1' })],
        ['findById', () => Thing.findById(oid())],
        ['findOne', () => Thing.findOne({})],
        ['countDocuments', () => Thing.countDocuments({})],
        ['updateMany', () => Thing.updateMany({}, { $set: { name: 'x' } })],
        ['deleteMany', () => Thing.deleteMany({})],
        ['findOneAndUpdate', () => Thing.findOneAndUpdate({ name: 'b1' }, { name: 'x' })],
        ['aggregate', () => Thing.aggregate([{ $group: { _id: null, n: { $sum: 1 } } }])],
        ['aggregate $match without clinic', () => Thing.aggregate([{ $match: { name: 'a1' } }])],
        ['distinct', () => Thing.distinct('name')],
    ] as const) {
        test(`${label} without hospitalId is refused`, async () => {
            await assert.rejects(run() as any, (e: any) => e instanceof TenantScopeError || e?.name === 'TenantScopeError');
        });
    }

    test('a document cannot be moved to another clinic', async () => {
        await assert.rejects(Thing.updateOne({ hospitalId: A }, { $set: { hospitalId: B } }), /cannot be changed/);
        const doc = await Thing.findOne({ hospitalId: A });
        doc.hospitalId = B;
        await assert.rejects(doc.save(), /cannot be changed/);
    });

    test('saving without a clinic fails', async () => {
        await assert.rejects(Thing.create({ name: 'orphan' }), /hospitalId/);
        await assert.rejects(Thing.insertMany([{ name: 'orphan' }]), (e: any) => e?.name === 'TenantScopeError');
    });

    test('explicit crossTenant option is the only way across clinics', async () => {
        const n = await Thing.countDocuments({}).setOptions({ crossTenant: true });
        assert.equal(n, 2);
        const agg = await Thing.aggregate([{ $count: 'n' }]).option({ crossTenant: true } as any);
        assert.equal(agg[0].n, 2);
    });

    test('aggregate starting with a clinic $match works', async () => {
        const agg = await Thing.aggregate([{ $match: { hospitalId: B } }, { $count: 'n' }]);
        assert.equal(agg[0].n, 1);
    });
});
