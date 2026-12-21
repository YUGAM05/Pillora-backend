import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { RxItem, TIMING_LABEL, frequencyWords } from './rxRules';

/**
 * Prescription PDF (A4), made on request from the stored prescription:
 * letterhead, doctor and registration number, patient, medicines, tests,
 * advice, signature image and a QR code to the public verification page.
 *
 * The built-in PDF fonts cover English (Latin-1) only; other scripts print as "?"
 * until a Hindi/Gujarati font is bundled.
 */
export interface RxPdfData {
    clinic: { name: string; tagline?: string; address?: string; phone?: string; email?: string; logo?: Buffer | null };
    doctor: { name: string; qualification?: string; registrationNumber?: string; signature?: Buffer | null };
    patient: { name: string; code: string; ageSex: string };
    visit: { vitals?: string; diagnosis?: string; followUpDate?: Date | null };
    rx: { number: string | null; version: number; status: string; date: Date; items: RxItem[]; investigations: string[]; notes: string };
    verifyUrl: string | null;
}

const IST = 'Asia/Kolkata';
const fmtDate = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: IST });

/** Keep to what the standard PDF fonts can draw. */
export const pdfText = (s: any): string => String(s ?? '')
    .replace(/[‐‑‒–—―]/g, '-').replace(/[‘’‚′]/g, "'").replace(/[“”„″]/g, '"')
    .replace(/…/g, '...').replace(/₹/g, 'Rs.').replace(/×/g, 'x').replace(/½/g, '1/2')
    .replace(/[^\x09\x0a\x0d\x20-\x7e\xa0-\xff]/g, '?');

export const buildRxPdf = async (d: RxPdfData): Promise<Buffer> => {
    const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: pdfText(`Prescription ${d.rx.number || ''}`), Producer: 'Pillora' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

    const L = 40; const R = 555; const W = R - L;
    const ink = '#0f172a'; const muted = '#64748b'; const line = '#cbd5e1'; const accent = '#1d4ed8';

    // ── Letterhead ──
    let y = 40;
    let textLeft = L;
    if (d.clinic.logo) {
        try { doc.image(d.clinic.logo, L, y, { fit: [56, 56] }); textLeft = L + 66; } catch { /* unreadable image: skip */ }
    }
    doc.fillColor(ink).font('Helvetica-Bold').fontSize(16).text(pdfText(d.clinic.name), textLeft, y, { width: 300 });
    if (d.clinic.tagline) doc.font('Helvetica').fontSize(9).fillColor(muted).text(pdfText(d.clinic.tagline), textLeft, doc.y + 1, { width: 300 });
    const contact = [d.clinic.address, [d.clinic.phone, d.clinic.email].filter(Boolean).join('  |  ')].filter(Boolean).join('\n');
    if (contact) doc.font('Helvetica').fontSize(8.5).fillColor(muted).text(pdfText(contact), textLeft, doc.y + 2, { width: 300 });
    const leftBottom = doc.y;

    doc.font('Helvetica-Bold').fontSize(12).fillColor(ink).text(pdfText(`Dr. ${d.doctor.name}`), 360, y, { width: 195, align: 'right' });
    doc.font('Helvetica').fontSize(9).fillColor(muted);
    if (d.doctor.qualification) doc.text(pdfText(d.doctor.qualification), 360, doc.y + 1, { width: 195, align: 'right' });
    if (d.doctor.registrationNumber) doc.text(pdfText(`Reg. No. ${d.doctor.registrationNumber}`), 360, doc.y + 1, { width: 195, align: 'right' });
    y = Math.max(leftBottom, doc.y, d.clinic.logo ? 96 : 0) + 10;
    doc.moveTo(L, y).lineTo(R, y).lineWidth(1.2).strokeColor(accent).stroke();
    y += 10;

    // ── Patient and prescription ──
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(ink).text(pdfText(d.patient.name), L, y, { width: 300, continued: false });
    doc.font('Helvetica').fontSize(9).fillColor(muted).text(pdfText(`${d.patient.ageSex}   |   ID ${d.patient.code}`), L, doc.y + 1, { width: 300 });
    const rxLabel = d.rx.number ? `${d.rx.number}${d.rx.version > 1 ? `  (version ${d.rx.version})` : ''}` : 'Not yet numbered';
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(ink).text(pdfText(rxLabel), 330, y, { width: 225, align: 'right' });
    doc.font('Helvetica').fontSize(9).fillColor(muted).text(`Date: ${fmtDate(d.rx.date)}`, 330, doc.y + 1, { width: 225, align: 'right' });
    y = Math.max(doc.y, y + 26) + 6;
    if (d.visit.vitals) { doc.fontSize(8.5).fillColor(muted).text(pdfText(d.visit.vitals), L, y, { width: W }); y = doc.y + 4; }
    if (d.visit.diagnosis) {
        doc.font('Helvetica-Bold').fontSize(9.5).fillColor(ink).text('Diagnosis: ', L, y, { continued: true })
            .font('Helvetica').text(pdfText(d.visit.diagnosis), { width: W });
        y = doc.y + 4;
    }
    doc.moveTo(L, y + 2).lineTo(R, y + 2).lineWidth(0.5).strokeColor(line).stroke();
    y += 12;

    // ── Medicines ──
    doc.font('Helvetica-Bold').fontSize(18).fillColor(accent).text('Rx', L, y);
    y = doc.y + 4;
    const cols = [
        { key: 'n', title: '#', x: L, w: 18 },
        { key: 'name', title: 'Medicine', x: L + 18, w: 190 },
        { key: 'dose', title: 'Dose', x: L + 212, w: 70 },
        { key: 'freq', title: 'When', x: L + 286, w: 95 },
        { key: 'dur', title: 'Duration', x: L + 385, w: 60 },
        { key: 'timing', title: 'Food', x: L + 449, w: 66 },
    ];
    const header = () => {
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor(muted);
        for (const c of cols) doc.text(c.title, c.x, y, { width: c.w });
        y = doc.y + 3;
        doc.moveTo(L, y).lineTo(R, y).lineWidth(0.5).strokeColor(line).stroke();
        y += 5;
    };
    if (d.rx.items.length) header();
    d.rx.items.forEach((it, i) => {
        const fw = frequencyWords(it.frequency);
        const cells: Record<string, string> = {
            n: `${i + 1}.`, name: it.medicineName, dose: it.dose, freq: [it.frequency, fw && fw !== it.frequency ? `(${fw})` : ''].filter(Boolean).join('\n'),
            dur: it.duration, timing: TIMING_LABEL[it.timing] || '',
        };
        // Height of the tallest cell, to keep rows apart and move to a new page in time.
        doc.font('Helvetica').fontSize(9.5);
        const h = Math.max(...cols.map((c) => doc.heightOfString(pdfText(cells[c.key]) || ' ', { width: c.w })))
            + (it.notes ? doc.fontSize(8.5).heightOfString(pdfText(it.notes), { width: 400 }) + 2 : 0);
        if (y + h > 700) { doc.addPage(); y = 50; header(); }
        for (const c of cols) {
            doc.font(c.key === 'name' ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).fillColor(ink)
                .text(pdfText(cells[c.key]), c.x, y, { width: c.w });
        }
        let rowBottom = y + Math.max(...cols.map((c) => doc.font(c.key === 'name' ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5).heightOfString(pdfText(cells[c.key]) || ' ', { width: c.w })));
        if (it.notes) {
            doc.font('Helvetica-Oblique').fontSize(8.5).fillColor(muted).text(pdfText(it.notes), L + 18, rowBottom + 1, { width: 400 });
            rowBottom = doc.y;
        }
        y = rowBottom + 7;
    });

    const section = (title: string, body: () => void) => {
        if (y > 690) { doc.addPage(); y = 50; }
        y += 6;
        doc.font('Helvetica-Bold').fontSize(10).fillColor(ink).text(title, L, y);
        y = doc.y + 2;
        body();
        y = doc.y + 4;
    };
    if (d.rx.investigations.length) {
        section('Tests advised', () => {
            doc.font('Helvetica').fontSize(9.5).fillColor(ink).list(d.rx.investigations.map(pdfText), L + 8, y, { width: W - 8, bulletRadius: 1.6, textIndent: 10 });
        });
    }
    if (d.rx.notes) section('Advice', () => { doc.font('Helvetica').fontSize(9.5).fillColor(ink).text(pdfText(d.rx.notes), L, y, { width: W }); });
    if (d.visit.followUpDate) section(`Follow-up: ${fmtDate(d.visit.followUpDate)}`, () => { /* title says it all */ });

    // ── Signature and verification ──
    let fy = Math.max(y + 20, 650);
    if (fy > 740) { doc.addPage(); fy = 650; }
    if (d.verifyUrl) {
        const qr = await QRCode.toBuffer(d.verifyUrl, { margin: 0, width: 160, errorCorrectionLevel: 'M' });
        doc.image(qr, L, fy, { width: 64, height: 64 });
        doc.font('Helvetica').fontSize(7.5).fillColor(muted)
            .text('Scan to check this prescription is genuine', L + 72, fy + 18, { width: 150 })
            .text(pdfText(d.verifyUrl.replace(/^https?:\/\//, '')), L + 72, doc.y + 1, { width: 190 });
    }
    if (d.doctor.signature) {
        try { doc.image(d.doctor.signature, R - 150, fy, { fit: [150, 44], align: 'right' }); } catch { /* skip unreadable */ }
    }
    doc.moveTo(R - 160, fy + 48).lineTo(R, fy + 48).lineWidth(0.5).strokeColor(line).stroke();
    doc.font('Helvetica-Bold').fontSize(9).fillColor(ink).text(pdfText(`Dr. ${d.doctor.name}`), R - 200, fy + 52, { width: 200, align: 'right' });
    if (d.doctor.registrationNumber) doc.font('Helvetica').fontSize(8).fillColor(muted).text(pdfText(`Reg. No. ${d.doctor.registrationNumber}`), R - 200, doc.y, { width: 200, align: 'right' });

    // ── Not-valid stamps ──
    const stamp = d.rx.status === 'draft' ? 'DRAFT - NOT VALID' : d.rx.status === 'superseded' ? 'REPLACED BY A NEWER VERSION' : '';
    if (stamp) {
        const range = doc.bufferedPageRange();
        for (let i = range.start; i < range.start + range.count; i++) {
            doc.switchToPage(i);
            doc.save().rotate(-30, { origin: [297, 420] }).font('Helvetica-Bold').fontSize(40).fillColor('#dc2626', 0.18)
                .text(stamp, 0, 400, { width: 595, align: 'center' }).restore();
        }
    }
    doc.end();
    return done;
};
