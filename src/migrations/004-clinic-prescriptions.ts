import Prescription from '../clinic/models/Prescription';
import MedicineName from '../clinic/models/MedicineName';
import ShareLink from '../clinic/models/ShareLink';

/**
 * Module 3 (prescriptions): prescriptions (one open draft per visit, unique
 * Rx number + version, unique verification code), the per-clinic medicine name
 * list and patient share links. Only adds collections and indexes.
 */
export default {
    name: '004-clinic-prescriptions',
    up: async () => {
        const built: Record<string, number> = {};
        for (const m of [Prescription, MedicineName, ShareLink] as any[]) {
            await m.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
            await m.createIndexes();
            built[m.collection.collectionName] = Object.keys(await m.collection.indexInformation()).length;
        }
        return built;
    },
};
