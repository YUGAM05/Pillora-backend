import { upiUri, isValidVpa } from './billingRules';

/**
 * How a patient pays a bill online. Phase 1 has one free option: the clinic's
 * own UPI ID, as a standard upi:// link / QR (money goes straight to the clinic;
 * the desk marks it received after checking the app). A gateway such as Razorpay
 * plugs in by adding a PaymentGateway here; its webhook then records the payment
 * with gateway + gatewayRef (unique), so a repeated webhook never pays twice.
 */
export interface PayRequest { invoiceNumber: string; amountPaise: number; clinicName: string }
export interface PayLink { gateway: string; url: string; qrPayload: string; confirmsItself: boolean }

export interface PaymentGateway {
    name: string;
    /** True when this clinic has it set up. */
    ready(settings: any): boolean;
    createLink(settings: any, req: PayRequest): Promise<PayLink>;
}

export const upiGateway: PaymentGateway = {
    name: 'upi',
    ready: (s) => isValidVpa(s?.upiVpa),
    async createLink(s, r) {
        const uri = upiUri(s.upiVpa, s.upiPayeeName || r.clinicName, r.amountPaise, r.invoiceNumber);
        return { gateway: 'upi', url: uri, qrPayload: uri, confirmsItself: false };
    },
};

// Razorpay (or another gateway) goes here once a clinic has its own account.
const GATEWAYS: PaymentGateway[] = [upiGateway];

/** The first gateway this clinic has set up, or null. */
export const gatewayFor = (settings: any): PaymentGateway | null => GATEWAYS.find((g) => g.ready(settings)) || null;
