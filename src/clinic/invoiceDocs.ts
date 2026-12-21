import { Types } from 'mongoose';
import Hospital from '../models/Hospital';
import Doctor from '../models/Doctor';
import ClinicSettings from './models/ClinicSettings';
import Payment from './models/Payment';
import { clinicHeader, readImage } from './rxDocs';
import { buildInvoicePdf } from './invoicePdf';
import { gatewayFor } from './paymentGateway';

/** Everything an invoice PDF / patient invoice page needs, for one clinic. */
export const loadInvoiceContext = async (inv: any) => {
    const hospitalId = inv.hospitalId as Types.ObjectId;
    const [hospital, settings, doctor, payments]: any[] = await Promise.all([
        Hospital.findById(hospitalId).select('name address city contactNumber email').lean(),
        ClinicSettings.findOne({ hospitalId }).lean(),
        inv.doctorId ? Doctor.findOne({ _id: inv.doctorId, hospital: hospitalId }).select('name').lean() : null,
        Payment.find({ hospitalId, invoiceId: inv._id }).sort({ receivedAt: 1 }).lean(),
    ]);
    const clinic = clinicHeader(hospital, settings);
    let upi: { uri: string; vpa: string } | null = null;
    const gw = gatewayFor(settings);
    if (gw && inv.duePaise > 0 && inv.status !== 'cancelled') {
        const link = await gw.createLink(settings, { invoiceNumber: inv.invoiceNumber, amountPaise: inv.duePaise, clinicName: clinic.name });
        upi = { uri: link.url, vpa: settings.upiVpa };
    }
    return { hospital, settings, clinic, doctorName: doctor?.name || null, payments, upi };
};

export const invoicePdfFor = async (inv: any): Promise<Buffer> => {
    const c = await loadInvoiceContext(inv);
    const logo = await readImage(inv.hospitalId, c.settings?.letterhead?.logoFileId);
    return buildInvoicePdf({
        clinic: { ...c.clinic, logo, gstin: inv.gstin || '' },
        billTo: inv.billTo || { name: 'Patient' },
        doctor: c.doctorName,
        invoice: {
            number: inv.invoiceNumber, date: inv.invoiceDate, status: inv.status, gstEnabled: !!inv.gstEnabled, cancelReason: inv.cancelReason || '',
            lines: inv.lines || [], discountPercent: inv.discountPercent ?? null, notes: inv.notes || '',
            totals: {
                subtotalPaise: inv.subtotalPaise, discountPaise: inv.discountPaise || 0, taxablePaise: inv.taxablePaise, taxPaise: inv.taxPaise || 0, totalPaise: inv.totalPaise,
                taxSummary: taxSummaryOf(inv.lines || []),
            },
            paidPaise: inv.paidPaise || 0, refundedPaise: inv.refundedPaise || 0, duePaise: inv.duePaise || 0,
        },
        payments: c.payments.map((p: any) => ({ at: p.receivedAt, kind: p.kind, mode: p.mode, amountPaise: p.amountPaise, reference: p.reference })),
        upi: c.upi,
    });
};

/** CGST/SGST by rate, from stored lines. */
export const taxSummaryOf = (lines: any[]) => {
    const by = new Map<number, { taxablePaise: number; taxPaise: number }>();
    for (const l of lines) {
        if (!l.gstRate) continue;
        const x = by.get(l.gstRate) || { taxablePaise: 0, taxPaise: 0 };
        x.taxablePaise += l.taxablePaise; x.taxPaise += l.taxPaise; by.set(l.gstRate, x);
    }
    return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([rate, v]) => {
        const cgstPaise = Math.floor(v.taxPaise / 2);
        return { rate, ...v, cgstPaise, sgstPaise: v.taxPaise - cgstPaise };
    });
};

export const invoiceFileName = (inv: any) => `${String(inv.invoiceNumber).replace(/[^A-Za-z0-9-]/g, '-')}.pdf`;
