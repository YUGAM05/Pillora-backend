import express from 'express';
import { clinicAuth, can } from './context';
import { getMe, getSettings, updateSettings, listAudit } from './controllers/coreController';
import {
    searchPatients, checkMobile, createPatient, getPatient, updatePatient, listDoctors, listConsents, setConsent,
} from './controllers/patientController';
import { listVisits, createVisit, getVisit, updateVisit, deleteVisit, icd10Search } from './controllers/visitController';
import { handleUpload, uploadReport, listReports, reportUrl, deleteReport } from './controllers/fileController';
import { listTemplates, createTemplate, updateTemplate, deleteTemplate } from './controllers/templateController';
import { createDataRequest, listDataRequests, runExport, runDelete, rejectRequest } from './controllers/dataRequestController';

/**
 * /api/clinic: EMR, prescriptions, billing, queue (Phase 1).
 * Every route goes through clinicAuth (logged-in hospital user, clinic resolved
 * from the account) and a permission check.
 */
const router = express.Router();
router.use(...clinicAuth);

// Core
router.get('/me', getMe);
router.get('/settings', can('clinicSettings', 'billing'), getSettings);
router.put('/settings', can('clinicSettings'), updateSettings);
router.get('/audit', can('auditView'), listAudit);
router.get('/doctors', can('patientDemographics', 'queue', 'billing'), listDoctors);

// Patients (Module 1)
const demo = can('patientDemographics');
router.get('/patients', demo, searchPatients);
router.get('/patients/check-mobile', demo, checkMobile);
router.post('/patients', demo, createPatient);
router.get('/patients/:id', demo, getPatient);
router.put('/patients/:id', demo, updatePatient);
router.get('/patients/:id/consents', demo, listConsents);
router.post('/patients/:id/consents', demo, setConsent);
router.post('/patients/:id/data-requests', demo, createDataRequest);

// Visits: receptionists may open a visit and record vitals; clinical text is checked inside.
router.get('/patients/:id/visits', demo, listVisits);
router.post('/patients/:id/visits', can('clinicalWrite', 'vitalsWrite'), createVisit);
router.get('/visits/:id', can('clinicalRead', 'vitalsWrite'), getVisit);
router.put('/visits/:id', can('clinicalWrite', 'vitalsWrite'), updateVisit);
router.delete('/visits/:id', can('clinicalWrite'), deleteVisit);
router.get('/icd10', can('clinicalRead'), icd10Search);

// Reports
router.get('/patients/:id/files', demo, listReports);
router.post('/patients/:id/files', can('patientDemographics', 'clinicalWrite'), handleUpload, uploadReport);
router.get('/files/:id/url', can('clinicalRead'), reportUrl);
router.delete('/files/:id', can('patientDemographics', 'clinicalWrite'), deleteReport);

// Notes templates
router.get('/templates', can('templates', 'clinicalWrite'), listTemplates);
router.post('/templates', can('templates'), createTemplate);
router.put('/templates/:id', can('templates'), updateTemplate);
router.delete('/templates/:id', can('templates'), deleteTemplate);

// DPDP requests (owner)
router.get('/data-requests', can('dataRequests'), listDataRequests);
router.post('/data-requests/:id/export', can('dataRequests'), runExport);
router.post('/data-requests/:id/delete', can('dataRequests'), runDelete);
router.post('/data-requests/:id/reject', can('dataRequests'), rejectRequest);

export default router;
