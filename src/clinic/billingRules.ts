/**
 * Billing maths. Pure functions, no database: unit tested.
 *
 * - Money is whole paise (integers) everywhere; rupees only on screen and paper.
 * - An invoice-level discount (amount or percent) is spread over the lines in
 *   proportion to their value, so GST is charged on the discounted value.
 *   Rounding leftovers go one paisa at a time to the largest lines.
 * - Tax per line = round(taxable x rate / 100). With GST off, every rate is 0.
 * - GST is shown as CGST + SGST halves (an Indian clinic bills within its state).
 */

export const GST_RATES = [0, 5, 12, 18, 28] as const;
export const PAYMENT_MODES = ['cash', 'upi', 'card', 'online', 'other'] as const;
export type PaymentMode = typeof PAYMENT_MODES[number];
export const SERVICE_KINDS = ['consultation', 'procedure', 'package', 'other'] as const;

export const LIMITS = { lines: 50, description: 160, qty: 999, unitPaise: 100_000_000, notes: 500, reason: 300, reference: 60 };

export interface LineInput { serviceId?: string | null; description: string; qty: number; unitPaise: number; gstRate: number; sacCode?: string }
export interface Line extends LineInput {
    grossPaise: number;      // qty x unit
    discountPaise: number;   // this line's share of the invoice discount
    taxablePaise: number;
    taxPaise: number;
    amountPaise: number;     // taxable + tax
}
export interface Totals {
    subtotalPaise: number; discountPaise: number; taxablePaise: number; taxPaise: number; totalPaise: number;
    taxSummary: { rate: number; taxablePaise: number; taxPaise: number; cgstPaise: number; sgstPaise: number }[];
}

type Result<T> = { data?: T; error?: string };
const clean = (v: any, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const isInt = (n: any) => typeof n === 'number' && Number.isInteger(n);

export const parseLines = (list: any, gstEnabled: boolean): Result<LineInput[]> => {
    if (!Array.isArray(list)) return { error: 'Add at least one item to the bill.' };
    const out: LineInput[] = [];
    for (const [i, raw] of list.entries()) {
        const description = clean(raw?.description, LIMITS.description);
        if (!description) {
            if (raw?.unitPaise) return { error: `Line ${i + 1}: write what it is for.` };
            continue; // empty line left in the form
        }
        const qty = raw?.qty == null || raw?.qty === '' ? 1 : Number(raw.qty);
        if (!isInt(qty) || qty < 1 || qty > LIMITS.qty) return { error: `Line ${i + 1}: quantity must be a whole number from 1 to ${LIMITS.qty}.` };
        const unitPaise = Number(raw?.unitPaise);
        if (!isInt(unitPaise) || unitPaise < 0 || unitPaise > LIMITS.unitPaise) return { error: `Line ${i + 1}: check the price.` };
        const gstRate = gstEnabled ? Number(raw?.gstRate || 0) : 0;
        if (!GST_RATES.includes(gstRate as any)) return { error: `Line ${i + 1}: GST must be 0, 5, 12, 18 or 28%.` };
        const line: LineInput = { description, qty, unitPaise, gstRate };
        if (raw?.serviceId) line.serviceId = String(raw.serviceId);
        const sac = clean(raw?.sacCode, 10);
        if (gstEnabled && sac) line.sacCode = sac;
        out.push(line);
    }
    if (!out.length) return { error: 'Add at least one item to the bill.' };
    if (out.length > LIMITS.lines) return { error: `At most ${LIMITS.lines} items on one bill.` };
    return { data: out };
};

/** Discount: { discountPaise } or { discountPercent } (0–100, up to 2 decimals). Returns paise for a subtotal. */
export const parseDiscount = (b: any, subtotalPaise: number): Result<{ discountPaise: number; discountPercent: number | null }> => {
    const pct = b?.discountPercent;
    if (pct != null && pct !== '' && Number(pct) !== 0) {
        const p = Number(pct);
        if (!Number.isFinite(p) || p < 0 || p > 100) return { error: 'Discount percent must be from 0 to 100.' };
        const r = Math.round(p * 100) / 100;
        return { data: { discountPaise: Math.round((subtotalPaise * r) / 100), discountPercent: r } };
    }
    const amt = b?.discountPaise == null || b?.discountPaise === '' ? 0 : Number(b.discountPaise);
    if (!isInt(amt) || amt < 0) return { error: 'Check the discount.' };
    if (amt > subtotalPaise) return { error: 'The discount is more than the bill.' };
    return { data: { discountPaise: amt, discountPercent: null } };
};

/** Spread a discount over values in proportion; the parts add up exactly and never exceed a value. */
export const spread = (whole: number, values: number[]): number[] => {
    const sum = values.reduce((a, b) => a + b, 0);
    const total = Math.min(whole, sum);
    if (!total || !sum) return values.map(() => 0);
    const exact = values.map((v) => (total * v) / sum);
    const parts = exact.map((x) => Math.floor(x));
    let left = total - parts.reduce((a, b) => a + b, 0);
    // Largest fractional parts first (ties: larger line first), then any line with room.
    const order = values.map((v, i) => i).sort((a, b) => (exact[b] - parts[b]) - (exact[a] - parts[a]) || values[b] - values[a]);
    for (const i of order) { if (!left) break; if (parts[i] < values[i]) { parts[i]++; left--; } }
    return parts;
};

export const computeInvoice = (lines: LineInput[], discountPaise: number): { lines: Line[]; totals: Totals } => {
    const gross = lines.map((l) => l.qty * l.unitPaise);
    const subtotalPaise = gross.reduce((a, b) => a + b, 0);
    const discount = Math.min(Math.max(0, discountPaise), subtotalPaise);
    const shares = spread(discount, gross);
    const out: Line[] = lines.map((l, i) => {
        const taxablePaise = gross[i] - shares[i];
        const taxPaise = Math.round((taxablePaise * l.gstRate) / 100);
        return { ...l, grossPaise: gross[i], discountPaise: shares[i], taxablePaise, taxPaise, amountPaise: taxablePaise + taxPaise };
    });
    const byRate = new Map<number, { taxablePaise: number; taxPaise: number }>();
    for (const l of out) {
        if (!l.gstRate) continue;
        const r = byRate.get(l.gstRate) || { taxablePaise: 0, taxPaise: 0 };
        r.taxablePaise += l.taxablePaise; r.taxPaise += l.taxPaise;
        byRate.set(l.gstRate, r);
    }
    const taxSummary = [...byRate.entries()].sort((a, b) => a[0] - b[0]).map(([rate, v]) => {
        const cgstPaise = Math.floor(v.taxPaise / 2);
        return { rate, ...v, cgstPaise, sgstPaise: v.taxPaise - cgstPaise };
    });
    const sum = (k: keyof Line) => out.reduce((a, l) => a + (l[k] as number), 0);
    return {
        lines: out,
        totals: { subtotalPaise, discountPaise: discount, taxablePaise: sum('taxablePaise'), taxPaise: sum('taxPaise'), totalPaise: sum('amountPaise'), taxSummary },
    };
};

export type InvoiceStatus = 'issued' | 'partially_paid' | 'paid' | 'cancelled';

/** Status from the money: nothing paid, some, all. Cancelled stays cancelled. */
export const statusFor = (totalPaise: number, netPaidPaise: number, cancelled = false): InvoiceStatus => {
    if (cancelled) return 'cancelled';
    if (totalPaise > 0 && netPaidPaise <= 0) return 'issued';
    return netPaidPaise >= totalPaise ? 'paid' : 'partially_paid';
};

export const parsePayment = (b: any, maxPaise: number, kind: 'payment' | 'refund'): Result<{ mode: PaymentMode; amountPaise: number; reference: string }> => {
    const mode = String(b?.mode || '') as PaymentMode;
    if (!PAYMENT_MODES.includes(mode)) return { error: 'Choose how the money was paid.' };
    const amountPaise = Number(b?.amountPaise);
    if (!isInt(amountPaise) || amountPaise <= 0) return { error: 'Enter the amount.' };
    if (amountPaise > maxPaise) {
        return { error: kind === 'payment' ? `That is more than the amount due (${rupees(maxPaise)}).` : `You can refund at most ${rupees(maxPaise)}.` };
    }
    return { data: { mode, amountPaise, reference: clean(b?.reference, LIMITS.reference) } };
};

/** 123456 → "Rs. 1,234.56"; whole rupees print without paise. */
export const rupees = (paise: number, symbol = 'Rs. ') => {
    const neg = paise < 0; const p = Math.abs(paise);
    const whole = Math.floor(p / 100); const frac = p % 100;
    const s = whole.toLocaleString('en-IN') + (frac ? `.${String(frac).padStart(2, '0')}` : '');
    return `${neg ? '-' : ''}${symbol}${s}`;
};

/** Standard UPI deep link / QR payload (NPCI): the patient's UPI app opens with the amount filled in. */
export const upiUri = (vpa: string, payee: string, amountPaise: number, note: string) => {
    const q = new URLSearchParams({ pa: vpa, pn: payee || 'Clinic', am: (amountPaise / 100).toFixed(2), cu: 'INR', tn: note.slice(0, 50) });
    return `upi://pay?${q.toString().replace(/\+/g, '%20')}`;
};

export const isValidVpa = (v: string) => /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9.\-]{1,63}$/.test(v || '');

/** CSV cell: quoted, and formula-looking text defused so Excel never runs it. */
export const csvCell = (v: any) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) || s !== String(v ?? '') ? `"${s.replace(/"/g, '""')}"` : s;
};
