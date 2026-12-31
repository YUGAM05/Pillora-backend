import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { pdfText } from './rxPdf';
import { rupees, Line, Totals } from './billingRules';

/**
 * Invoice PDF (A4): letterhead (+ GSTIN), bill to, items, discount, GST
 * (CGST + SGST), total, payments received, amount due and a UPI QR for it.
 */
export interface InvoicePdfData {
    clinic: { name: string; tagline?: string; address?: string; phone?: string; email?: string; logo?: Buffer | null; gstin?: string };
    billTo: { name: string; code?: string; mobile?: string };
    doctor: string | null;
    invoice: {
        number: string; date: Date; status: string; gstEnabled: boolean; cancelReason?: string;
        lines: Line[]; totals: Totals; discountPercent?: number | null; notes?: string;
        paidPaise: number; refundedPaise: number; duePaise: number;
    };
    payments: { at: Date; kind: string; mode: string; amountPaise: number; reference?: string }[];
    upi: { uri: string; vpa: string } | null;
}

const IST = 'Asia/Kolkata';
const fmtDate = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: IST });
const MODE: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', online: 'Online', other: 'Other' };
const r = (p: number) => rupees(p, 'Rs. ');

export const buildInvoicePdf = async (d: InvoicePdfData): Promise<Buffer> => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: pdfText(`Invoice ${d.invoice.number}`), Producer: 'Pillora' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
    const L = 40; const R = 555; const W = R - L;
    const ink = '#0f172a'; const muted = '#64748b'; const line = '#cbd5e1'; const accent = '#1d4ed8';
    const inv = d.invoice;

    // ── Letterhead ──
    let y = 40; let textLeft = L;
    if (d.clinic.logo) { try { doc.image(d.clinic.logo, L, y, { fit: [56, 56] }); textLeft = L + 66; } catch { /* skip */ } }
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(16).text(pdfText(d.clinic.name), textLeft, y, { width: 300 });
    if (d.clinic.tagline) doc.font('Helvetica').fontSize(9).fillColor(muted).text(pdfText(d.clinic.tagline), textLeft, doc.y + 1, { width: 300 });
    const contact = [d.clinic.address, [d.clinic.phone, d.clinic.email].filter(Boolean).join('  |  ')].filter(Boolean).join('\n');
    if (contact) doc.font('Helvetica').fontSize(8.5).fillColor(muted).text(pdfText(contact), textLeft, doc.y + 2, { width: 300 });
    if (inv.gstEnabled && d.clinic.gstin) doc.font('Helvetica-Bold').fontSize(8.5).fillColor(ink).text(pdfText(`GSTIN: ${d.clinic.gstin}`), textLeft, doc.y + 2, { width: 300 });
    const leftBottom = doc.y;
    doc.font('Helvetica-Bold').fontSize(14).fillColor(accent).text(inv.gstEnabled ? 'TAX INVOICE' : 'INVOICE', 360, y, { width: 195, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(ink).text(pdfText(inv.number), 360, doc.y + 2, { width: 195, align: 'right' });
    doc.font('Helvetica').fontSize(9).fillColor(muted).text(`Date: ${fmtDate(inv.date)}`, 360, doc.y + 1, { width: 195, align: 'right' });
    y = Math.max(leftBottom, doc.y, d.clinic.logo ? 96 : 0) + 10;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(1.2).strokeColor(accent).stroke();
    y += 10;

    // ── Bill to ──
    doc.font('Helvetica').fontSize(8.5).fillColor(muted).text('Bill to', L, y);
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(ink).text(pdfText(d.billTo.name), L, doc.y + 1, { width: 300 });
    const who = [d.billTo.code ? `ID ${d.billTo.code}` : '', d.billTo.mobile || ''].filter(Boolean).join('   |   ');
    if (who) doc.font('Helvetica').fontSize(9).fillColor(muted).text(pdfText(who), L, doc.y + 1, { width: 300 });
    const billBottom = doc.y;
    if (d.doctor) doc.font('Helvetica').fontSize(9).fillColor(muted).text(pdfText(`Doctor: Dr. ${d.doctor}`), 330, y + 10, { width: 225, align: 'right' });
    y = Math.max(billBottom, doc.y) + 12;

    // ── Items ──
    const gst = inv.gstEnabled;
    const cols = gst ? [
        { k: 'n', t: '#', x: L, w: 18, a: 'left' }, { k: 'd', t: 'Item', x: L + 18, w: 170, a: 'left' }, { k: 'sac', t: 'SAC', x: L + 192, w: 42, a: 'left' },
        { k: 'q', t: 'Qty', x: L + 236, w: 28, a: 'right' }, { k: 'u', t: 'Rate', x: L + 266, w: 62, a: 'right' }, { k: 'disc', t: 'Discount', x: L + 330, w: 52, a: 'right' },
        { k: 'g', t: 'GST', x: L + 384, w: 56, a: 'right' }, { k: 'amt', t: 'Amount', x: L + 442, w: 73, a: 'right' },
    ] : [
        { k: 'n', t: '#', x: L, w: 18, a: 'left' }, { k: 'd', t: 'Item', x: L + 18, w: 230, a: 'left' },
        { k: 'q', t: 'Qty', x: L + 252, w: 34, a: 'right' }, { k: 'u', t: 'Rate', x: L + 290, w: 72, a: 'right' }, { k: 'disc', t: 'Discount', x: L + 366, w: 66, a: 'right' },
        { k: 'amt', t: 'Amount', x: L + 436, w: 79, a: 'right' },
    ];
    const header = () => {
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(muted);
        for (const c of cols) doc.text(c.t, c.x, y, { width: c.w, align: c.a as any });
        y = doc.y + 3; doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(line).stroke(); y += 5;
    };
    header();
    inv.lines.forEach((l, i) => {
        const cells: Record<string, string> = {
            n: `${i + 1}.`, d: l.description, sac: l.sacCode || '', q: String(l.qty), u: r(l.unitPaise),
            disc: l.discountPaise ? r(l.discountPaise) : '-', g: l.gstRate ? `${l.gstRate}% ${r(l.taxPaise)}` : '-', amt: r(l.amountPaise),
        };
        doc.font('Helvetica').fontSize(9.5);
        const h = Math.max(...cols.map((c) => doc.heightOfString(pdfText(cells[c.k]) || ' ', { width: c.w })));
        if (y + h > 720) { doc.addPage(); y = 50; header(); }
        for (const c of cols) doc.font(c.k === 'd' ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).fillColor(ink).text(pdfText(cells[c.k]), c.x, y, { width: c.w, align: c.a as any });
        y += h + 6;
    });
    doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(line).stroke();
    y += 8;

    // ── Totals (right) ──
    const t = inv.totals;
    const rows: [string, string, boolean?][] = [['Subtotal', r(t.subtotalPaise)]];
    if (t.discountPaise) rows.push([`Discount${inv.discountPercent ? ` (${inv.discountPercent}%)` : ''}`, `- ${r(t.discountPaise)}`]);
    for (const s of t.taxSummary) {
        rows.push([`CGST ${s.rate / 2}% on ${r(s.taxablePaise)}`, r(s.cgstPaise)]);
        rows.push([`SGST ${s.rate / 2}% on ${r(s.taxablePaise)}`, r(s.sgstPaise)]);
    }
    rows.push(['Total', r(t.totalPaise), true]);
    if (inv.paidPaise) rows.push(['Paid', r(inv.paidPaise)]);
    if (inv.refundedPaise) rows.push(['Refunded', `- ${r(inv.refundedPaise)}`]);
    if (inv.status !== 'cancelled') rows.push(['Amount due', r(inv.duePaise), true]);
    if (y + rows.length * 16 > 760) { doc.addPage(); y = 50; }
    const totalsTop = y;
    for (const [k, v, bold] of rows) {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 10.5 : 9.5).fillColor(ink);
        doc.text(pdfText(k), 300, y, { width: 160, align: 'right' });
        doc.text(pdfText(v), 465, y, { width: 90, align: 'right' });
        y = doc.y + 4;
    }

    // ── Left of totals: payments and UPI QR ──
    let ly = totalsTop;
    if (d.payments.length) {
        doc.font('Helvetica-Bold').fontSize(9).fillColor(ink).text('Payments', L, ly); ly = doc.y + 2;
        for (const p of d.payments.slice(0, 12)) {
            const label = `${fmtDate(p.at)}  ${p.kind === 'refund' ? 'Refund' : 'Paid'}  ${MODE[p.mode] || p.mode}${p.reference ? ` (${p.reference})` : ''}  ${p.kind === 'refund' ? '- ' : ''}${r(p.amountPaise)}`;
            doc.font('Helvetica').fontSize(8.5).fillColor(muted).text(pdfText(label), L, ly, { width: 245 }); ly = doc.y + 1;
        }
        ly += 6;
    }
    if (d.upi && inv.duePaise > 0 && inv.status !== 'cancelled') {
        const qr = await QRCode.toBuffer(d.upi.uri, { margin: 0, width: 200, errorCorrectionLevel: 'M' });
        doc.image(qr, L, ly, { width: 78, height: 78 });
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(ink).text(pdfText(`Scan to pay ${r(inv.duePaise)} by UPI`), L + 88, ly + 8, { width: 160 });
        doc.font('Helvetica').fontSize(8).fillColor(muted).text(pdfText(d.upi.vpa), L + 88, doc.y + 2, { width: 160 });
        ly += 86;
    }
    y = Math.max(y, ly) + 8;
    if (inv.notes) { doc.font('Helvetica').fontSize(9).fillColor(ink).text(pdfText(inv.notes), L, y, { width: W }); y = doc.y + 6; }
    doc.font('Helvetica').fontSize(7.5).fillColor(muted).text('This is a computer-generated invoice.', L, Math.max(y + 10, 780), { width: W, align: 'center' });

    if (inv.status === 'cancelled') {
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
            doc.switchToPage(i);
            doc.save().rotate(-30, { origin: [300, 420] }).font('Helvetica-Bold').fontSize(64).fillColor('#dc2626').opacity(0.15)
                .text('CANCELLED', 60, 390, { width: 480, align: 'center' }).restore();
            if (inv.cancelReason) doc.opacity(1).font('Helvetica').fontSize(8.5).fillColor('#b91c1c').text(pdfText(`Cancelled: ${inv.cancelReason}`), L, 24, { width: W, align: 'center', lineBreak: false });
        }
    }
    doc.end();
    return done;
};
