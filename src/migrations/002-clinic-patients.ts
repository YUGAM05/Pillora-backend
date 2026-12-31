import Patient from '../clinic/models/Patient';
import Visit from '../clinic/models/Visit';
import Template from '../clinic/models/Template';

/** Module 1 (Patients): indexes for patients, visits and templates. */
export default {
    name: '002-clinic-patients',
    up: async () => {
        const built: Record<string, number> = {};
        for (const m of [Patient, Visit, Template] as any[]) {
            await m.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
            await m.createIndexes();
            built[m.collection.collectionName] = Object.keys(await m.collection.indexInformation()).length;
        }
        return built;
    },
};
