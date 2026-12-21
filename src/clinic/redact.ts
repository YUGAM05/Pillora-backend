/**
 * Keep patient data out of logs. Request logs drop the query string on clinic
 * and staff-login routes (searches carry names and mobiles), and errors are
 * logged by name and a short code only.
 */
const SENSITIVE_PREFIXES = ['/api/clinic', '/api/auth/staff', '/api/public/clinic'];


export const isSensitivePath = (url: string = ''): boolean =>
    SENSITIVE_PREFIXES.some((p) => url.startsWith(p));

/** URL safe to log: path only for sensitive routes, and long tokens masked. */
export const loggableUrl = (url: string = ''): string => {
    if (!isSensitivePath(url)) return url;
    // Path only; link tokens (longer than an ObjectId) are masked.
    return url.split('?')[0].replace(/[A-Za-z0-9_-]{25,}/g, '…');
};

/** One-line error description with no message text (messages can echo input). */
export const safeErrorLabel = (err: any): string => {
    if (!err) return 'Error';
    const code = err.code ? ` code=${err.code}` : '';
    return `${err.name || 'Error'}${code}`;
};
