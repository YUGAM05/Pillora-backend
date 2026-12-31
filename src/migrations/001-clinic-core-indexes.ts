import Counter from '../clinic/models/Counter';
import ClinicSettings from '../clinic/models/ClinicSettings';
import Consent from '../clinic/models/Consent';
import DataRequest from '../clinic/models/DataRequest';
import PatientAccessLog from '../clinic/models/PatientAccessLog';
import PatientFile from '../clinic/models/PatientFile';
import StaffOtp from '../clinic/models/StaffOtp';
import Migration from '../clinic/models/Migration';

/**
 * Step 0: indexes for the clinic core collections. The app runs with
 * autoIndex effectively off on Vercel, so indexes are built here.
 * createIndexes() only adds missing indexes; running it again is harmless.
 */
export default {
    name: '001-clinic-core-indexes',
    up: async () => {
        const models: any[] = [Migration, Counter, ClinicSettings, Consent, DataRequest, PatientAccessLog, PatientFile, StaffOtp];
        const built: Record<string, number> = {};
        for (const m of models) {
            await m.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
            await m.createIndexes();
            built[m.collection.collectionName] = Object.keys(await m.collection.indexInformation()).length;
        }
        return built;
    },
};
