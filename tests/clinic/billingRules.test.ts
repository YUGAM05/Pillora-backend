import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseLines, parseDiscount, spread, computeInvoice, statusFor, parsePayment, rupees, upiUri, isValidVpa, csvCell,
} from '../../src/clinic/billingRules';
import { financialYear, formatInvoiceNumber, counterKeys } from '../../src/clinic/counters';

describe('billing math', () => {
    test('lines: empty rows skipped, bad rows refused, GST forced off when the clinic is exempt', () => {
        const ok = parseLines([{ description: 'Consultation', qty: 1, unitPaise: 50000, gstRate: 18, sacCode: '9993' }, { description: '' }], false);
        assert.equal(ok.data!.length, 1);
        assert.equal(ok.data![0].gstRate, 0, 'no GST when the clinic has GST off');
        assert.equal(ok.data![0].sacCode, undefined);
        const gst = parseLines([{ description: 'Dressing', qty: 2, unitPaise: 15000, gstRate: 18, sacCode: '9993' }], true);
        assert.equal(gst.data![0].gstRate, 18);
        assert.equal(gst.data![0].sacCode, '9993');
        assert.ok(parseLines([], true).error);
        assert.ok(parseLines([{ unitPaise: 100 }], true).error, 'price without a description');
        assert.ok(parseLines([{ description: 'x', qty: 0, unitPaise: 100 }], true).error);
        assert.ok(parseLines([{ description: 'x', qty: 1.5, unitPaise: 100 }], true).error);
        assert.ok(parseLines([{ description: 'x', qty: 1, unitPaise: 10.5 }], true).error, 'paise are whole numbers');
        assert.ok(parseLines([{ description: 'x', qty: 1, unitPaise: 100, gstRate: 7 }], true).error);
        assert.ok(parseLines(Array.from({ length: 51 }, () => ({ description: 'x', qty: 1, unitPaise: 1 })), true).error);
    });

    test('discount: amount or percent, never above the bill', () => {
        assert.deepEqual(parseDiscount({ discountPaise: 5000 }, 60000).data, { discountPaise: 5000, discountPercent: null });
        assert.deepEqual(parseDiscount({ discountPercent: 10 }, 60000).data, { discountPaise: 6000, discountPercent: 10 });
        assert.deepEqual(parseDiscount({ discountPercent: 12.345 }, 10000).data, { discountPaise: 1235, discountPercent: 12.35 });
        assert.deepEqual(parseDiscount({}, 100).data, { discountPaise: 0, discountPercent: null });
        assert.ok(parseDiscount({ discountPaise: 70000 }, 60000).error);
        assert.ok(parseDiscount({ discountPercent: 101 }, 60000).error);
        assert.ok(parseDiscount({ discountPaise: -1 }, 60000).error);
    });

    test('spread: parts add up exactly and never exceed a line', () => {
        assert.deepEqual(spread(100, [100, 100, 100]), [34, 33, 33]);
        assert.deepEqual(spread(100, [1, 1, 1]), [1, 1, 1], 'never more than the lines');
        assert.deepEqual(spread(0, [5, 5]), [0, 0]);
        assert.deepEqual(spread(10, [10, 0]), [10, 0]);
        for (let i = 0; i < 200; i++) {
            const values = Array.from({ length: 1 + (i % 7) }, (_, j) => ((i * 7919 + j * 104729) % 100000));
            const sum = values.reduce((a, b) => a + b, 0);
            const total = sum ? (i * 31337) % (sum + 1) : 0;
            const parts = spread(total, values);
            assert.equal(parts.reduce((a, b) => a + b, 0), sum ? total : 0);
            parts.forEach((p, k) => assert.ok(p >= 0 && p <= values[k]));
        }
    });

    test('invoice: discount before GST, CGST + SGST halves, totals add up', () => {
        const { lines, totals } = computeInvoice([
            { description: 'Consultation', qty: 1, unitPaise: 50000, gstRate: 0 },
            { description: 'Dressing', qty: 2, unitPaise: 25000, gstRate: 18 },
        ], 10000);
        assert.equal(totals.subtotalPaise, 100000);
        assert.deepEqual(lines.map((l) => l.discountPaise), [5000, 5000]);
        assert.equal(lines[1].taxablePaise, 45000);
        assert.equal(lines[1].taxPaise, 8100);
        assert.equal(totals.taxablePaise, 90000);
        assert.equal(totals.totalPaise, 98100);
        assert.deepEqual(totals.taxSummary, [{ rate: 18, taxablePaise: 45000, taxPaise: 8100, cgstPaise: 4050, sgstPaise: 4050 }]);
        // Odd tax: halves differ by one paisa and still add up.
        const odd = computeInvoice([{ description: 'x', qty: 1, unitPaise: 1006, gstRate: 5 }], 0).totals;
        assert.equal(odd.taxPaise, 50);
        const t = computeInvoice([{ description: 'x', qty: 1, unitPaise: 1010, gstRate: 5 }], 0).totals.taxSummary[0];
        assert.equal(t.cgstPaise + t.sgstPaise, t.taxPaise);
        // Full discount: a free bill.
        assert.equal(computeInvoice([{ description: 'x', qty: 1, unitPaise: 500, gstRate: 18 }], 500).totals.totalPaise, 0);
    });

    test('status from money', () => {
        assert.equal(statusFor(1000, 0), 'issued');
        assert.equal(statusFor(1000, 400), 'partially_paid');
        assert.equal(statusFor(1000, 1000), 'paid');
        assert.equal(statusFor(0, 0), 'paid', 'a free bill is settled');
        assert.equal(statusFor(1000, 1000, true), 'cancelled');
    });

    test('payments: known mode, whole paise, not above what is due', () => {
        assert.deepEqual(parsePayment({ mode: 'upi', amountPaise: 500, reference: '  UTR 123 ' }, 1000, 'payment').data, { mode: 'upi', amountPaise: 500, reference: 'UTR 123' });
        assert.ok(parsePayment({ mode: 'cheque', amountPaise: 500 }, 1000, 'payment').error);
        assert.ok(parsePayment({ mode: 'cash', amountPaise: 0 }, 1000, 'payment').error);
        assert.ok(parsePayment({ mode: 'cash', amountPaise: 1.5 }, 1000, 'payment').error);
        assert.match(parsePayment({ mode: 'cash', amountPaise: 1001 }, 1000, 'payment').error!, /more than the amount due/);
        assert.match(parsePayment({ mode: 'cash', amountPaise: 1001 }, 1000, 'refund').error!, /at most/);
    });

    test('rupees, UPI link, CSV cells', () => {
        assert.equal(rupees(12345678), 'Rs. 1,23,456.78');
        assert.equal(rupees(50000), 'Rs. 500');
        assert.equal(rupees(-5), '-Rs. 0.05');
        const u = upiUri('clinic@okaxis', 'Sunrise Clinic', 98100, 'INV/2026-27/000001');
        assert.ok(u.startsWith('upi://pay?pa=clinic%40okaxis&pn=Sunrise%20Clinic&am=981.00&cu=INR&tn='));
        assert.ok(isValidVpa('clinic.name@okhdfcbank'));
        assert.ok(!isValidVpa('not a vpa'));
        assert.equal(csvCell('plain'), 'plain');
        assert.equal(csvCell('a,b'), '"a,b"');
        assert.equal(csvCell('say "hi"'), '"say ""hi"""');
        assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`, 'formulas defused');
        assert.equal(csvCell('-5'), `"'-5"`);
        assert.equal(csvCell(null), '');
    });

    test('invoice numbers: per financial year (April to March, IST), padded', () => {
        assert.equal(financialYear(new Date('2026-03-31T18:00:00Z')), '2025-26', '31 Mar 23:30 IST is still the old year');
        assert.equal(financialYear(new Date('2026-03-31T19:00:00Z')), '2026-27', '1 Apr 00:30 IST starts the new year');
        assert.equal(financialYear(new Date('2027-01-15T12:00:00Z')), '2026-27');
        assert.equal(financialYear(new Date('2099-12-01T00:00:00Z')), '2099-00');
        assert.equal(formatInvoiceNumber('INV', '2026-27', 123), 'INV/2026-27/000123');
        assert.notEqual(counterKeys.invoice('2025-26'), counterKeys.invoice('2026-27'), 'a new year starts again at 1');
    });
});
