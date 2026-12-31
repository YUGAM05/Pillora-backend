import MessageTemplate from '../clinic/models/MessageTemplate';
import ClinicMessage from '../clinic/models/ClinicMessage';

/** Module 5 (reminders): per-clinic message wording and the delivery log. Adds only. */
export default {
    name: '006-clinic-reminders',
    up: async () => {
        const built: Record<string, number> = {};
        for (const m of [MessageTemplate, ClinicMessage] as any[]) {
            await m.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
            await m.createIndexes();
            built[m.collection.collectionName] = Object.keys(await m.collection.indexInformation()).length;
        }
        return built;
    },
};
