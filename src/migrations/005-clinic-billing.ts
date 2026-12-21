import Service from '../clinic/models/Service';
import Invoice from '../clinic/models/Invoice';
import Payment from '../clinic/models/Payment';

/** Module 4 (billing): price list, invoices (unique number per clinic) and payment entries. Adds only. */
export default {
    name: '005-clinic-billing',
    up: async () => {
        const built: Record<string, number> = {};
        for (const m of [Service, Invoice, Payment] as any[]) {
            await m.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
            await m.createIndexes();
            built[m.collection.collectionName] = Object.keys(await m.collection.indexInformation()).length;
        }
        return built;
    },
};
