import { Types } from 'mongoose';
import Hospital from '../models/Hospital';
import Doctor from '../models/Doctor';
import Patient, { ageOf } from './models/Patient';
import Visit from './models/Visit';
import ClinicSettings from './models/ClinicSettings';
import PatientFile from './models/PatientFile';
import { getStorage } from './storage';
import { buildRxPdf, RxPdfData } from './rxPdf';
import { panelUrl } from './controllers/linksController';

/**
 * Everything a printed / shared prescription needs, loaded for one clinic.
 * Used by the staff PDF, the patient link and its PDF.
 */
const SEX: Record<string, string> = { male: 'M', female: 'F', other: 'Other' };

export const vitalsText = (v: any): string => {
    if (!v) return '';
    const p: string[] = [];
    if (v.bpSystolic && v.bpDiastolic) p.push(`BP ${v.bpSystolic}/${v.bpDiastolic}`);
    if (v.pulse) p.push(`Pulse ${v.pulse}`);
    if (v.tempF) p.push(`Temp ${v.tempF} F`);
    if (v.spo2) p.push(`SpO2 ${v.spo2}%`);
    if (v.weightKg) p.push(`Wt ${v.weightKg} kg`);
    if (v.heightCm) p.push(`Ht ${v.heightCm} cm`);
    if (v.bmi) p.push(`BMI ${v.bmi}`);
    return p.join('   ');
};

export const readImage = async (hospitalId: Types.ObjectId, fileId: any): Promise<Buffer | null> => {
    if (!fileId) return null;
    try {
        const f: any = await PatientFile.findOne({ hospitalId, _id: fileId, deletedAt: null }).lean();
        if (!f) return null;
        return await getStorage().read(f.storageKey, f.mime);
    } catch { return null; } // a missing picture never stops the prescription
};

/** The clinic's letterhead (settings first, the hospital profile as fallback). */
export const clinicHeader = (hospital: any, settings: any) => {
    const lh = settings?.letterhead || {};
    return {
        name: lh.clinicName || hospital?.name || 'Clinic',
        tagline: lh.tagline || '',
        address: lh.address || [hospital?.address, hospital?.city].filter(Boolean).join(', '),
        phone: lh.phone || hospital?.contactNumber || '',
        email: lh.email || hospital?.email || '',
    };
};

export const loadRxContext = async (rx: any) => {
    const hospitalId = rx.hospitalId as Types.ObjectId;
    const [hospital, settings, doctor, patient, visit]: any[] = await Promise.all([
        Hospital.findById(hospitalId).select('name address city contactNumber email').lean(),
        ClinicSettings.findOne({ hospitalId }).lean(),
        rx.doctorId ? Doctor.findOne({ _id: rx.doctorId, hospital: hospitalId }).select('name qualification registrationNumber signatureFileId specialty').lean() : null,
        Patient.findOne({ hospitalId, _id: rx.patientId }).lean(),
        Visit.findOne({ hospitalId, _id: rx.visitId }).lean(),
    ]);
    const age = patient ? ageOf(patient) : null;
    return {
        hospital, settings, doctor, patient, visit,
        clinic: clinicHeader(hospital, settings),
        doctorView: {
            name: doctor?.name || 'Doctor', qualification: doctor?.qualification || '', registrationNumber: doctor?.registrationNumber || '',
            specialty: doctor?.specialty || '',
        },
        patientView: {
            name: patient?.name || 'Patient', code: patient?.patientCode || '',
            ageSex: [age != null ? `${age} y` : null, SEX[patient?.sex] || null].filter(Boolean).join(' / '),
        },
        diagnosis: visit?.diagnosisText || (visit?.icd10 || []).map((x: any) => x.title).join(', ') || '',
    };
};

export const verifyUrlFor = (rx: any) => (rx.verifyCode ? `${panelUrl()}/v/${rx.verifyCode}` : null);

export const rxPdfFor = async (rx: any): Promise<Buffer> => {
    const c = await loadRxContext(rx);
    const [logo, signature] = await Promise.all([
        readImage(rx.hospitalId, c.settings?.letterhead?.logoFileId),
        rx.status === 'draft' ? Promise.resolve(null) : readImage(rx.hospitalId, c.doctor?.signatureFileId),
    ]);
    const data: RxPdfData = {
        clinic: { ...c.clinic, logo },
        doctor: { ...c.doctorView, signature },
        patient: c.patientView,
        visit: { vitals: vitalsText(c.visit?.vitals), diagnosis: c.diagnosis, followUpDate: c.visit?.followUpDate || null },
        rx: {
            number: rx.rxNumber || null, version: rx.version || 1, status: rx.status,
            date: rx.finalizedAt || rx.updatedAt || new Date(),
            items: rx.items || [], investigations: rx.investigations || [], notes: rx.notes || '',
        },
        verifyUrl: rx.status === 'draft' ? null : verifyUrlFor(rx),
    };
    return buildRxPdf(data);
};

export const rxFileName = (rx: any) => `${(rx.rxNumber || 'prescription-draft').replace(/[^A-Za-z0-9-]/g, '')}${rx.version > 1 ? `-v${rx.version}` : ''}.pdf`;
