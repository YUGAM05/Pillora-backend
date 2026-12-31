import axios from 'axios';

/** Logs show only the last 4 digits of a phone number (no patient data in plain text). */
const maskPhone = (p: string) => `******${String(p || '').replace(/\D/g, '').slice(-4)}`;


/**
 * Utility to format phone number to standard E.164 numeric string without '+' (e.g. 919876543210)
 */
export const formatPhoneNumber = (userPhone: string): string => {
    let clean = (userPhone || '').toString().replace(/[^0-9]/g, '');
    if (clean.length === 10) {
        clean = '91' + clean;
    }
    return clean;
};

/**
 * Utility to get all valid variations of a phone number (e.g. 919876543210, 9876543210, +919876543210)
 */
export const getPhoneVariants = (userPhone: string): string[] => {
    if (!userPhone) return [];
    const raw = userPhone.toString().trim();
    const digitsOnly = raw.replace(/\D/g, '');
    const cleanPhone = formatPhoneNumber(raw);
    
    let tenDigits = '';
    if (cleanPhone.length === 12 && cleanPhone.startsWith('91')) {
        tenDigits = cleanPhone.slice(2);
    } else if (digitsOnly.length === 10) {
        tenDigits = digitsOnly;
    }

    const variants = new Set<string>();
    if (cleanPhone) variants.add(cleanPhone);
    if (digitsOnly) variants.add(digitsOnly);
    if (tenDigits) {
        variants.add(tenDigits);
        variants.add(`91${tenDigits}`);
        variants.add(`+91${tenDigits}`);
    }
    if (raw) variants.add(raw);
    if (raw && !raw.startsWith('+')) variants.add(`+${raw}`);

    return Array.from(variants).filter(Boolean);
};

/**
 * Send a WhatsApp template message via Meta Cloud API v20.0
 * 
 * @param phoneNumber Target recipient phone number
 * @param templateName Approved Meta template name (e.g. "booking_confirmation")
 * @param languageCode Template language code (e.g. "en" or "en_US")
 * @param components Optional components array (header/body parameters, buttons)
 */
export const sendWhatsAppTemplate = async (
    phoneNumber: string,
    templateName: string,
    languageCode: string = 'en',
    components: any[] = []
) => {
    const formattedPhone = formatPhoneNumber(phoneNumber);
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;

    if (!phoneNumberId || !accessToken) {
        console.warn('[WhatsApp Service] Missing WHATSAPP_PHONE_NUMBER_ID or WHATSAPP_ACCESS_TOKEN in process.env.');
        return { success: false, error: 'WhatsApp API configuration missing in environment variables' };
    }

    const url = `https://graph.facebook.com/v20.0/${phoneNumberId}/messages`;

    console.log(`[WhatsApp Service] 🚀 Sending template "${templateName}" to ${maskPhone(formattedPhone)}...`);

    try {
        const payload = {
            messaging_product: 'whatsapp',
            to: formattedPhone,
            type: 'template',
            template: {
                name: templateName,
                language: {
                    code: languageCode
                },
                components: components.length > 0 ? components : undefined
            }
        };

        const response = await axios.post(url, payload, {
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
            }
        });

        // Only the message id: Meta's reply also echoes the phone number (wa_id).
        console.log(`[WhatsApp Service] ✅ Template message sent to ${maskPhone(formattedPhone)}, id ${response.data?.messages?.[0]?.id || '?'}`);
        return { success: true, data: response.data };
    } catch (error: any) {
        const errPayload = error.response?.data || error.message;
        const e = error.response?.data?.error;
        console.error('[WhatsApp Service] ❌ Error sending WhatsApp template message:', e ? `${e.code} ${e.message}` : error.message);
        return { success: false, error: errPayload };
    }
};

export const sendWhatsAppBill = async (
    userPhone: string,
    customerName: string,
    orderId: string,
    amount: number,
    pdfLink: string
) => {
    const formattedPhone = formatPhoneNumber(userPhone);

    console.log(`[WhatsApp Service] 🚀 Attempting to send bill to ${maskPhone(formattedPhone)}...`);

    try {
        console.log("==========================================");
        console.log("📨 WHATSAPP AUTOMATION SIMULATION");
        console.log(`To: ${maskPhone(formattedPhone)}`);
        console.log(`Message: `);
        console.log(`Hello ${customerName}, thank you for choosing Pillora!`);
        console.log(`Your order #${orderId} of ₹${amount} has been placed successfully.`);
        console.log(`We will deliver it shortly.`);
        console.log("==========================================");

        return { success: true, message: "Simulated WhatsApp sent" };
    } catch (error) {
        console.error('[WhatsApp Service] Error sending message:', error);
        return { success: false, error };
    }
};
