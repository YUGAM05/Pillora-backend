import { Request } from 'express';
import PatientAccessLog, { AccessAction } from './models/PatientAccessLog';

export interface AuditEntry {
    action: AccessAction;
    entity: string;
    entityId?: any;
    patientId?: any;
    fieldsChanged?: string[];
}

/**
 * Record one access to patient data. Called from every clinic controller that
 * reads or writes patient data. Never pass values here: only field names.
 * A failed audit write is logged (without patient data) and re-thrown, so a
 * change is never made silently without its trail.
 */
export const audit = async (req: Request, entry: AuditEntry): Promise<void> => {
    const ctx = (req as any).clinic;
    if (!ctx?.hospitalId) throw new Error('audit() called outside a clinic request');
    try {
        await PatientAccessLog.create({
            hospitalId: ctx.hospitalId,
            actorId: ctx.userId,
            actorRole: ctx.role,
            patientId: entry.patientId,
            action: entry.action,
            entity: entry.entity,
            entityId: entry.entityId,
            fieldsChanged: entry.fieldsChanged?.length ? entry.fieldsChanged : undefined,
            ip: clientIp(req),
            at: new Date(),
        });
    } catch (err: any) {
        console.error(`[clinic-audit] write failed: ${err?.name || 'Error'} (${entry.entity}/${entry.action})`);
        throw err;
    }
};

/** Audit a public-link view (prescription / invoice opened by the patient). */
export const auditPublic = async (req: Request, hospitalId: any, entry: AuditEntry): Promise<void> => {
    await PatientAccessLog.create({
        hospitalId, actorRole: 'patient_link', ...entry, ip: clientIp(req), at: new Date(),
    });
};

/** Names of fields that differ between a before/after pair (top level only). */
export const changedFields = (before: any, after: any, fields: string[]): string[] =>
    fields.filter((f) => JSON.stringify(before?.[f] ?? null) !== JSON.stringify(after?.[f] ?? null));

export const clientIp = (req: Request): string =>
    String((req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || '');
