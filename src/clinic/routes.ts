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
import { getQueue, setStatus, linkPatient, walkIn, listSlots, deskBook, patientAppointments } from './controllers/queueController';
import { listSchedules, getSchedule, saveSchedule, addLeave, deleteLeave } from './controllers/scheduleController';
import { getShareLinks, rotateQueueScreenLink } from './controllers/linksController';
import {
    listPatientRx, createRx, getRx, updateRx, finalizeRx, reviseRx, discardRx, rxPdf, sendRx, sendToPharmacy, medicineSearch,
} from './controllers/rxController';
import {
    handleImage, getDoctorProfile, updateDoctorProfile, uploadSignature, removeSignature, getLogo, uploadLogo, removeLogo,
} from './controllers/doctorProfileController';
import {
    listServices, createService, updateService, billingPrefill, createInvoice, listInvoices, patientInvoices, getInvoice,
    addPayment, addRefund, cancelInvoice, invoicePdf, payLink, sendInvoice, gatewayPaymentLink,
} from './controllers/billingController';
import { collections, collectionsCsv } from './controllers/reportController';
import { getReminderSettings, updateReminderSettings, saveTemplate, resetTemplate, listMessages } from './controllers/reminderController';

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

// Queue and appointments (Module 2)
const queue = can('queue');
router.get('/queue', queue, getQueue);
router.post('/appointments/:id/status', queue, setStatus);
router.post('/appointments/:id/patient', queue, linkPatient);
router.post('/walk-in', queue, walkIn);
router.get('/slots', queue, listSlots);
router.post('/appointments', queue, deskBook);
router.get('/patients/:id/appointments', demo, patientAppointments);

// Doctor schedules and leaves
router.get('/schedules', can('schedules'), listSchedules);
router.get('/schedules/:doctorId', can('schedules'), getSchedule);
router.put('/schedules/:doctorId', can('schedules'), saveSchedule);
router.post('/schedules/:doctorId/leaves', can('schedules'), addLeave);
router.delete('/leaves/:id', can('schedules'), deleteLeave);

// Booking page and waiting-room TV links
// Prescriptions
router.get('/patients/:id/prescriptions', can('prescriptionRead', 'prescriptionDeliver'), listPatientRx);
router.post('/visits/:id/prescriptions', can('prescriptionWrite'), createRx);
router.get('/prescriptions/:id', can('prescriptionRead'), getRx);
router.put('/prescriptions/:id', can('prescriptionWrite'), updateRx);
router.post('/prescriptions/:id/finalize', can('prescriptionWrite'), finalizeRx);
router.post('/prescriptions/:id/revise', can('prescriptionWrite'), reviseRx);
router.delete('/prescriptions/:id', can('prescriptionWrite'), discardRx);
router.get('/prescriptions/:id/pdf', can('prescriptionRead', 'prescriptionDeliver'), rxPdf);
router.post('/prescriptions/:id/send', can('prescriptionDeliver'), sendRx);
router.post('/prescriptions/:id/pharmacy', can('prescriptionWrite'), sendToPharmacy);
router.get('/medicines', can('prescriptionWrite'), medicineSearch);

// What prints on prescriptions (doctor details, signature, logo)
router.get('/doctors/:id/profile', can('clinicSettings', 'prescriptionWrite'), getDoctorProfile);
router.put('/doctors/:id/profile', can('clinicSettings', 'prescriptionWrite'), updateDoctorProfile);
router.post('/doctors/:id/signature', can('clinicSettings', 'prescriptionWrite'), handleImage, uploadSignature);
router.delete('/doctors/:id/signature', can('clinicSettings', 'prescriptionWrite'), removeSignature);
router.get('/settings/logo', can('clinicSettings', 'billing'), getLogo);
router.post('/settings/logo', can('clinicSettings'), handleImage, uploadLogo);
router.delete('/settings/logo', can('clinicSettings'), removeLogo);

// Billing: price list, bills, payments, refunds / cancellations
router.get('/services', can('billing', 'clinicSettings'), listServices);
router.post('/services', can('clinicSettings'), createService);
router.put('/services/:id', can('clinicSettings'), updateService);
router.get('/billing/prefill', can('billing'), billingPrefill);
router.get('/invoices', can('billing'), listInvoices);
router.post('/invoices', can('billing'), createInvoice);
router.get('/patients/:id/invoices', can('billing'), patientInvoices);
router.get('/invoices/:id', can('billing'), getInvoice);
router.post('/invoices/:id/payments', can('billing'), addPayment);
router.post('/invoices/:id/refunds', can('refunds'), addRefund);
router.post('/invoices/:id/cancel', can('refunds'), cancelInvoice);
router.get('/invoices/:id/pdf', can('billing'), invoicePdf);
router.get('/invoices/:id/pay', can('billing'), payLink);
router.post('/invoices/:id/send', can('billing'), sendInvoice);
router.post('/invoices/:id/payment-link', can('billing'), gatewayPaymentLink);

// Reports (doctors: their own patients only)
router.get('/reports/collections', can('reports'), collections);
router.get('/reports/collections.csv', can('reports'), collectionsCsv);

// Reminders: switches, message wording, delivery log
router.get('/reminders/settings', can('clinicSettings'), getReminderSettings);
router.put('/reminders/settings', can('clinicSettings'), updateReminderSettings);
router.put('/reminders/templates/:kind', can('clinicSettings'), saveTemplate);
router.delete('/reminders/templates/:kind', can('clinicSettings'), resetTemplate);
router.get('/reminders/log', can('queue', 'clinicSettings'), listMessages);

router.get('/share-links', can('queue', 'clinicSettings'), getShareLinks);
router.post('/queue-screen-link', can('clinicSettings'), rotateQueueScreenLink);

export default router;
