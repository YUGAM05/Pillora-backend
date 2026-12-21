import DoctorSchedule from '../clinic/models/DoctorSchedule';
import DoctorLeave from '../clinic/models/DoctorLeave';
import BookingOtp from '../clinic/models/BookingOtp';
import ClinicSettings from '../clinic/models/ClinicSettings';
import Appointment from '../models/Appointment';

/**
 * Module 2 (queue and appointments): schedule, leave and booking-code
 * collections, the TV-link lookup on clinic settings, and a (hospital, slotTime)
 * index on appointments for the day list. Only adds indexes, never drops one.
 */
export default {
    name: '003-clinic-queue',
    up: async () => {
        const built: Record<string, number> = {};
        for (const m of [DoctorSchedule, DoctorLeave, BookingOtp] as any[]) {
            await m.createCollection().catch((e: any) => { if (e?.codeName !== 'NamespaceExists') throw e; });
            await m.createIndexes();
            built[m.collection.collectionName] = Object.keys(await m.collection.indexInformation()).length;
        }
        await (ClinicSettings as any).collection.createIndex({ queueScreenToken: 1 }, { sparse: true });
        await (Appointment as any).collection.createIndex({ hospital: 1, slotTime: 1 });
        built.appointments = 1;
        return built;
    },
};
