/**
 * Tests for WhatsApp sales outreach. Run: npm run test:sales
 *
 * Needs a THROWAWAY local MongoDB in TEST_MONGO_URI (e.g. mongodb://127.0.0.1:27991).
 * The tests drop their own database (pillora_sales_test) and refuse remote URIs.
 * WHATSAPP_DRY_RUN is forced on: nothing is ever sent to WhatsApp or by email.
 */
process.env.WHATSAPP_DRY_RUN = 'true';
process.env.SALES_DAILY_CAP = '3';
delete process.env.META_APP_SECRET;

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import SalesLead from '../src/models/SalesLead';
import SalesMessage from '../src/models/SalesMessage';
import SalesDailyCount from '../src/models/SalesDailyCount';
import WhatsAppEvent from '../src/models/WhatsAppEvent';
import { handleWebhook } from '../src/controllers/whatsappController';
import {
    normalizeIndianPhone,
    parseCsv,
    classifyReply,
    doctorName,
    replyTexts,
    randomDelayMs,
    importLeadsFromCsv,
    queueInvites,
    processSalesQueue,
    reserveDailySlot,
    sentToday,
    followupDueFilter,
    runSalesFollowups,
    salesStats,
    SalesError,
} from '../src/services/salesOutreachService';

const noDelay = { delay: async () => {} };
const DAY = 24 * 3600 * 1000;

// ------------------------------------------------------------ pure functions

describe('phone normalization', () => {
    const cases: [string, string | null][] = [
        ['9876543210', '919876543210'],
        ['+91 98765 43210', '919876543210'],
        ['+91-98765-43210', '919876543210'],
        ['919876543210', '919876543210'],
        ['09876543210', '919876543210'],
        ['0091 9876543210', '919876543210'],
        ['(98765) 43210', '919876543210'],
        ['6123456789', '916123456789'],
        ['5876543210', null],      // not a mobile series
        ['02226985738', null],     // landline
        ['98765432', null],        // too short
        ['+1 415 555 0100', null], // foreign
        ['', null],
        ['abc', null],
    ];
    for (const [input, want] of cases) {
        test(`"${input}" → ${want}`, () => assert.equal(normalizeIndianPhone(input), want));
    }
});

describe('helpers', () => {
    test('CSV parser handles quotes, commas, CRLF and BOM', () => {
        const rows = parseCsv('﻿name,clinic_name,city,phone\r\n"Dr. Shah, MD","Shah ""Care"" Clinic",Surat,9876543210\r\n\r\n');
        assert.deepEqual(rows, [['name', 'clinic_name', 'city', 'phone'], ['Dr. Shah, MD', 'Shah "Care" Clinic', 'Surat', '9876543210']]);
    });
    test('reply classification', () => {
        assert.equal(classifyReply('Yes, book a demo'), 'yes');
        assert.equal(classifyReply('yes book a demo!'), 'yes');
        assert.equal(classifyReply('Tell me more'), 'more');
        assert.equal(classifyReply('Not interested'), 'stop');
        assert.equal(classifyReply('Please STOP messaging'), 'stop');
        assert.equal(classifyReply('unsubscribe'), 'stop');
        assert.equal(classifyReply('What is the price?'), 'other');
        assert.equal(classifyReply('nonstop service?'), 'other');
    });
    test('doctor name never doubles "Dr."', () => {
        assert.equal(doctorName('Dr. Mehta'), 'Mehta');
        assert.equal(doctorName('dr Anil Shah'), 'Anil Shah');
        assert.equal(doctorName('Priya Patel'), 'Priya Patel');
        assert.match(replyTexts('Dr. Mehta', 'https://x.test').yes, /^Great, thank you Dr\. Mehta!/);
    });
    test('reply texts make no ABDM / billing / records claims', () => {
        const all = Object.values(replyTexts('A', 'https://x.test')).join(' ').toLowerCase();
        for (const word of ['abdm', 'billing', 'record', 'emr', 'ehr']) assert.ok(!all.includes(word), word);
    });
    test('gap between sends is 3-8 seconds', () => {
        for (let i = 0; i < 500; i++) {
            const ms = randomDelayMs();
            assert.ok(ms >= 3000 && ms <= 8000, String(ms));
        }
    });
});

// ------------------------------------------------------------ database tests

const uri = process.env.TEST_MONGO_URI || '';
const localUri = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(uri);

const mkLead = (over: any = {}) => SalesLead.create({
    name: 'Dr. Test',
    clinicName: 'Test Clinic',
    city: 'Ahmedabad',
    phone: '91' + String(9000000000 + Math.floor(Math.random() * 999999999)),
    status: 'new',
    ...over,
});

const webhook = async (message: any) => {
    const req: any = { body: { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { messages: [message] } }] }] }, headers: {} };
    let code = 0;
    const res: any = { status(c: number) { code = c; return this; }, send() { return this; }, sendStatus(c: number) { code = c; return this; } };
    await handleWebhook(req, res);
    return code;
};
let seq = 0;
const buttonMsg = (from: string, text: string, id = `wamid.test.${++seq}`) => ({ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'button', button: { text, payload: text } });
const textMsg = (from: string, body: string, id = `wamid.test.${++seq}`) => ({ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } });

describe('with MongoDB', { skip: localUri ? false : 'set TEST_MONGO_URI to a local throwaway mongod (e.g. mongodb://127.0.0.1:27991)' }, () => {
    before(async () => {
        // Like the app: Mongoose never builds indexes by itself there (bufferCommands
        // is off), so the service must create them (ensureSalesIndexes).
        mongoose.set('autoIndex', false);
        await mongoose.connect(uri, { dbName: 'pillora_sales_test' });
        await mongoose.connection.dropDatabase();
    });
    after(async () => {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    });
    beforeEach(async () => {
        await Promise.all([
            SalesLead.deleteMany({}), SalesMessage.deleteMany({}), SalesDailyCount.deleteMany({}),
            WhatsAppEvent.deleteMany({}), mongoose.connection.collection('sales_locks').deleteMany({}),
        ]);
    });

    test('CSV import: normalizes phones, skips duplicates and invalid rows', async () => {
        await mkLead({ phone: '919800000001' });
        const csv = [
            'Name,Clinic Name,City,Phone',
            'Dr. A,A Clinic,Surat,+91 98000 00002',
            'Dr. B,B Clinic,Surat,09800000002',   // same phone as row 2
            'Dr. C,C Clinic,Surat,9800000001',    // already in the database
            'Dr. D,D Clinic,Surat,12345',          // invalid
            ',E Clinic,Surat,9800000005',          // no name
            'Dr. F,,Vadodara,9800000006',
        ].join('\n');
        const r = await importLeadsFromCsv(csv);
        assert.deepEqual({ total: r.totalRows, imported: r.imported, dup: r.duplicates, invalid: r.invalid }, { total: 6, imported: 2, dup: 2, invalid: 2 });
        const a = await SalesLead.findOne({ phone: '919800000002' }).lean();
        assert.equal(a?.status, 'new');
        assert.equal(a?.source, 'csv_import');
        await assert.rejects(importLeadsFromCsv('foo,bar\n1,2'), SalesError);
    });

    test('unique indexes are created by the service itself', async () => {
        await importLeadsFromCsv(['name,phone', 'Dr. X,9800000999'].join('\n'));
        const names = (await SalesMessage.collection.indexes()).filter((i: any) => i.unique).map((i: any) => i.name);
        assert.ok(names.includes('whatsappMessageId_1'), names.join(','));
        assert.ok((await SalesLead.collection.indexes()).some((i: any) => i.unique && i.key.phone === 1));
        assert.ok((await SalesDailyCount.collection.indexes()).some((i: any) => i.unique && i.key.day === 1));
    });

    test('daily cap: slots are reserved atomically, never over the cap', async () => {
        const results = await Promise.all(Array.from({ length: 10 }, () => reserveDailySlot(3)));
        assert.equal(results.filter(Boolean).length, 3);
        assert.equal(await sentToday(), 3);
    });

    test('daily cap: send-invite is refused when it would go over', async () => {
        const leads = await Promise.all([1, 2, 3, 4].map(() => mkLead()));
        await assert.rejects(queueInvites(leads.map((l) => String(l._id))), (e: any) => e instanceof SalesError && e.status === 409);
        assert.equal(await SalesLead.countDocuments({ queuedKind: { $ne: null } }), 0);

        const ok = await queueInvites(leads.slice(0, 3).map((l) => String(l._id)));
        assert.equal(ok.queued, 3);
        const run = await processSalesQueue(noDelay);
        assert.equal(run.sent, 3);
        assert.equal(await sentToday(), 3);
        // Cap used up: even one more is refused.
        await assert.rejects(queueInvites([String(leads[3]._id)]), (e: any) => e.status === 409);
        const stats = await salesStats();
        assert.equal(stats.sentToday, 3);
        assert.equal(stats.remainingToday, 0);
        assert.equal(stats.byStatus.sent, 3);
    });

    test('daily cap: queued leads over the cap are not sent', async () => {
        const leads = await Promise.all([1, 2].map(() => mkLead()));
        await queueInvites(leads.map((l) => String(l._id)));
        await SalesDailyCount.updateOne({ day: new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10) }, { $set: { sent: 2 } }, { upsert: true });
        const run = await processSalesQueue(noDelay);
        assert.equal(run.sent, 1);
        assert.equal(run.capReached, true);
        assert.equal(await SalesLead.countDocuments({ lastSentAt: { $ne: null } }), 1);
        assert.equal(await SalesLead.countDocuments({ queuedKind: { $ne: null } }), 0);
        assert.equal(await sentToday(), 3);
    });

    test('opted-out leads and already-sent leads are never sent an invite', async () => {
        const opted = await mkLead({ status: 'opted_out' });
        const sent = await mkLead({ status: 'sent', lastSentAt: new Date() });
        const fresh = await mkLead();
        const r = await queueInvites([String(opted._id), String(sent._id), String(fresh._id)]);
        assert.equal(r.queued, 1);
        assert.equal(r.skipped.optedOut, 1);
        assert.equal(r.skipped.alreadySent, 1);

        // Opts out while waiting in the queue: still not sent.
        await SalesLead.updateOne({ _id: fresh._id }, { $set: { status: 'opted_out' } });
        const run = await processSalesQueue(noDelay);
        assert.equal(run.sent, 0);
        assert.equal(await SalesMessage.countDocuments({ direction: 'out' }), 0);

        // Sending the same lead twice: second request queues nothing.
        const again = await mkLead();
        await queueInvites([String(again._id)]);
        await processSalesQueue(noDelay);
        const second = await queueInvites([String(again._id)]);
        assert.equal(second.queued, 0);
        assert.equal(second.skipped.alreadySent, 1);
        assert.equal(await SalesMessage.countDocuments({ lead: again._id, direction: 'out' }), 1);
    });

    test('invite uses the approved template with name and city', async () => {
        const lead = await mkLead({ name: 'Dr. Mehta', city: 'Rajkot' });
        await queueInvites([String(lead._id)]);
        await processSalesQueue(noDelay);
        const msg = await SalesMessage.findOne({ lead: lead._id }).lean();
        assert.equal(msg?.template, 'pillora_demo_invite_v1');
        assert.equal(msg?.body, 'pillora_demo_invite_v1 (Mehta, Rajkot)');
        assert.equal(msg?.status, 'dry_run');
        const after = await SalesLead.findById(lead._id).lean();
        assert.equal(after?.status, 'sent');
        assert.ok(after?.lastSentAt);
    });

    test('webhook: "Yes, book a demo" → booking link, interested', async () => {
        const lead = await mkLead({ status: 'sent', lastSentAt: new Date() });
        assert.equal(await webhook(buttonMsg(lead.phone, 'Yes, book a demo')), 200);
        const l = await SalesLead.findById(lead._id).lean();
        assert.equal(l?.status, 'interested');
        assert.equal(l?.lastReplyText, 'Yes, book a demo');
        const out = await SalesMessage.findOne({ lead: lead._id, direction: 'out' }).lean();
        assert.match(out!.body!, /calendar\.app\.google\/7fDoT71PRzMDNBMf9/);
        assert.equal(await WhatsAppEvent.countDocuments({}), 0, 'sales replies are not logged as patient events');
    });

    test('webhook: "Tell me more" → summary, warm', async () => {
        const lead = await mkLead({ status: 'sent', lastSentAt: new Date() });
        await webhook(buttonMsg(lead.phone, 'Tell me more'));
        assert.equal((await SalesLead.findById(lead._id).lean())?.status, 'warm');
        const out = await SalesMessage.findOne({ lead: lead._id, direction: 'out' }).lean();
        assert.match(out!.body!, /^Happy to explain/);
    });

    test('webhook: "Not interested" and "stop" → goodbye, opted_out', async () => {
        const a = await mkLead({ status: 'sent', lastSentAt: new Date() });
        const b = await mkLead({ status: 'warm', lastSentAt: new Date() });
        await webhook(buttonMsg(a.phone, 'Not interested'));
        await webhook(textMsg(b.phone, 'Please STOP'));
        for (const l of [a, b]) {
            assert.equal((await SalesLead.findById(l._id).lean())?.status, 'opted_out');
            const out = await SalesMessage.findOne({ lead: l._id, direction: 'out' }).lean();
            assert.match(out!.body!, /We won't message you again/);
        }
        // Anything they send afterwards gets no auto-reply.
        await webhook(buttonMsg(a.phone, 'Tell me more'));
        assert.equal(await SalesMessage.countDocuments({ lead: a._id, direction: 'out' }), 1);
        assert.equal((await SalesLead.findById(a._id).lean())?.unreadReply, true);
    });

    test('webhook: any other text is stored, flagged for the admin, not answered', async () => {
        const lead = await mkLead({ status: 'sent', lastSentAt: new Date() });
        await webhook(textMsg(lead.phone, 'What does it cost?'));
        const l = await SalesLead.findById(lead._id).lean();
        assert.equal(l?.status, 'sent');
        assert.equal(l?.lastReplyText, 'What does it cost?');
        assert.equal(l?.unreadReply, true);
        assert.equal(await SalesMessage.countDocuments({ lead: lead._id, direction: 'out' }), 0);
        assert.equal(await SalesMessage.countDocuments({ lead: lead._id, direction: 'in' }), 1);
    });

    test('webhook: a booked lead stays booked', async () => {
        const lead = await mkLead({ status: 'booked', lastSentAt: new Date() });
        await webhook(buttonMsg(lead.phone, 'Tell me more'));
        assert.equal((await SalesLead.findById(lead._id).lean())?.status, 'booked');
    });

    test('webhook: phones that are not sales leads go through the existing logic', async () => {
        await mkLead({ phone: '919811111111' });
        assert.equal(await webhook(textMsg('919822222222', 'Yes, book a demo')), 200);
        assert.equal(await SalesMessage.countDocuments({}), 0);
        const ev = await WhatsAppEvent.findOne({ senderPhoneNumber: '919822222222' }).lean();
        assert.equal(ev?.eventType, 'message_received');
        assert.equal(ev?.textBody, 'Yes, book a demo');
    });

    test('webhook: duplicate deliveries of the same message are ignored', async () => {
        const lead = await mkLead({ status: 'sent', lastSentAt: new Date() });
        const msg = buttonMsg(lead.phone, 'Yes, book a demo', 'wamid.duplicate.1');
        await webhook(msg);
        await webhook(msg);
        await Promise.all([webhook(msg), webhook(msg)]);
        assert.equal(await SalesMessage.countDocuments({ lead: lead._id, direction: 'in' }), 1);
        assert.equal(await SalesMessage.countDocuments({ lead: lead._id, direction: 'out' }), 1);
    });

    test('follow-up: only "sent" leads with no reply, invited 3+ days ago, once', async () => {
        const now = new Date();
        const due = await mkLead({ name: 'Due', status: 'sent', lastSentAt: new Date(now.getTime() - 4 * DAY) });
        await mkLead({ name: 'Too soon', status: 'sent', lastSentAt: new Date(now.getTime() - 2 * DAY) });
        await mkLead({ name: 'Replied', status: 'sent', lastSentAt: new Date(now.getTime() - 5 * DAY), lastReplyAt: new Date(now.getTime() - 4 * DAY) });
        await mkLead({ name: 'Already followed', status: 'sent', lastSentAt: new Date(now.getTime() - 9 * DAY), followupSentAt: new Date(now.getTime() - 6 * DAY) });
        await mkLead({ name: 'Opted out', status: 'opted_out', lastSentAt: new Date(now.getTime() - 5 * DAY) });
        await mkLead({ name: 'Warm', status: 'warm', lastSentAt: new Date(now.getTime() - 5 * DAY) });
        await mkLead({ name: 'Never sent', status: 'new' });

        const selected = await SalesLead.find(followupDueFilter(now)).lean();
        assert.deepEqual(selected.map((l: any) => l.name), ['Due']);

        const run = await runSalesFollowups(noDelay);
        assert.equal(run.queued, 1);
        assert.equal(run.sent, 1);
        const msg = await SalesMessage.findOne({ lead: due._id }).lean();
        assert.equal(msg?.template, 'pillora_followup_v1');
        assert.equal(msg?.body, 'pillora_followup_v1 (Due)');
        assert.ok((await SalesLead.findById(due._id).lean())?.followupSentAt);

        const again = await runSalesFollowups(noDelay);
        assert.equal(again.queued, 0);
        assert.equal(await SalesMessage.countDocuments({ template: 'pillora_followup_v1' }), 1);
    });

    test('follow-up respects the daily cap', async () => {
        const old = new Date(Date.now() - 5 * DAY);
        await Promise.all([1, 2, 3, 4, 5].map(() => mkLead({ status: 'sent', lastSentAt: old })));
        const run = await runSalesFollowups(noDelay);
        assert.equal(run.sent, 3);
        assert.equal(await sentToday(), 3);
        assert.equal(await SalesLead.countDocuments({ followupSentAt: { $ne: null } }), 3);
    });

    test('only one queue run at a time', async () => {
        const leads = await Promise.all([1, 2].map(() => mkLead()));
        await queueInvites(leads.map((l) => String(l._id)));
        const [a, b] = await Promise.all([processSalesQueue(noDelay), processSalesQueue(noDelay)]);
        assert.equal(a.sent + b.sent, 2);
        assert.ok(a.busy || b.busy || a.sent === 2 || b.sent === 2);
        assert.equal(await SalesMessage.countDocuments({ direction: 'out' }), 2);
    });
});
