import Migration from '../clinic/models/Migration';
import m001 from './001-clinic-core-indexes';
import m002 from './002-clinic-patients';
import m003 from './003-clinic-queue';
import m004 from './004-clinic-prescriptions';
import m005 from './005-clinic-billing';
import m006 from './006-clinic-reminders';

/**
 * Numbered, idempotent migrations. Each runs once per database and is recorded
 * in the `migrations` collection. Add new ones to the END of this list only.
 *
 *   npm run migrate            run everything not yet run
 *   npm run migrate -- --list  show what has run
 */
export interface MigrationDef {
    name: string;
    up: () => Promise<unknown>;
}

export const MIGRATIONS: MigrationDef[] = [m001, m002, m003, m004, m005, m006];

export const pendingMigrations = async (): Promise<MigrationDef[]> => {
    const done = new Set((await Migration.find({}).select('name').lean()).map((m: any) => m.name));
    return MIGRATIONS.filter((m) => !done.has(m.name));
};

export const runMigrations = async (log: (s: string) => void = console.log): Promise<string[]> => {
    const ran: string[] = [];
    for (const m of await pendingMigrations()) {
        const t = Date.now();
        log(`→ ${m.name}`);
        const result = await m.up();
        await Migration.create({ name: m.name, ms: Date.now() - t, result });
        ran.push(m.name);
        log(`  done in ${Date.now() - t} ms`);
    }
    return ran;
};
