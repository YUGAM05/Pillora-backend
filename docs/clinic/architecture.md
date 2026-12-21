# Pillora Clinic MVP (Phase 1): architecture note

Status: draft for review, 2026-12-21. Nothing is built yet.
Scope: EMR, digital prescriptions, billing, queue/appointments with reminders, inside the **existing** hospital panel (www.pillorahospital.in).

## 1. Decision: extend the current stack

You chose to build Phase 1 into what already runs, not a new Prisma/Postgres app. So the spec's stack maps like this:

| Spec asks for | What we use | Why |
|---|---|---|
| Next.js App Router + TS + Tailwind | **Pillora-hospital** (Next.js 14, TS, Tailwind), new routes under `/hospital/clinic/*` | Same app, same login, same `ui-*` styles |
| Node API | **Pillora-backend** (Express 5 + TS on Vercel), new routers under `/api/clinic/*` | Same auth, staff roles, WhatsApp, Razorpay |
| PostgreSQL + Prisma + migrations | **MongoDB Atlas + Mongoose** with versioned migration scripts (`src/migrations/NNN-*.ts` + a `migrations` collection recording what ran) | No second database, no data sync |
| BullMQ + Redis | **Mongo outbox** (`MessageJob` collection) drained by the existing external cron (`POST /api/cron/message-queue`, every 2 min from the Lightsail server) | Vercel can't run workers; no Redis bill. Jobs are claimed atomically, so a double run never double-sends |
| S3-compatible storage | `StorageProvider` interface; first driver = **Cloudinary private ("authenticated") uploads + signed expiring URLs**; Cloudflare R2 (S3 API) can be dropped in later | Uses the account you already pay nothing extra for |
| Multi-tenant `clinic_id` | `hospitalId` on every clinical document = the clinic | One hospital account = one clinic |

## 2. How the pieces fit

```mermaid
flowchart LR
  subgraph Browser
    FD[Front desk / Doctor<br/>pillorahospital.in/hospital/clinic]
    TV[Waiting-room TV<br/>/q/:token]
    PB[Public booking page<br/>/book/:slug]
    PL[Patient links<br/>/rx/:token /inv/:token /v/:code]
  end
  subgraph Vercel
    API[Pillora-backend<br/>/api/clinic/*]
  end
  DB[(MongoDB Atlas)]
  ST[(Cloudinary private files)]
  LS[Lightsail server<br/>voice agent + cron caller]
  WA[Meta WhatsApp Cloud API]
  SMS[Fast2SMS]
  FD & TV & PB & PL --> API
  API --> DB
  API --> ST
  LS -- every 2 min --> API
  API -- MessageJob drain --> WA
  WA -. fails .-> SMS
  LS -. AI calls book appointments .-> API
```

## 3. Security model

**Tenancy (no query may cross clinics).**
- A Mongoose plugin on every clinic model refuses any `find/update/delete/aggregate` whose filter has no `hospitalId` (throws in all environments).
- `hospitalId` always comes from the logged-in user's resolved hospital (`resolveHospitalAccess`), never from the request body or URL.
- Unit tests try cross-clinic reads and writes on each model and expect a refusal.

**Roles.** The existing staff roles stay and map to the spec:

| Spec role | Existing role(s) |
|---|---|
| Admin / Owner | `owner`, `administrator` |
| Doctor | `doctor` (staff user gets a new `doctorId` linking to a `Doctor` record, for "own schedule" and signing) |
| Receptionist | `receptionist` |
| (extra, already exists) | `accounts`: billing and reports only |

New permissions added to `HOSPITAL_PERMISSIONS` (server-enforced, the UI only hides):

| Permission | owner | admin | doctor | reception | accounts |
|---|---|---|---|---|---|
| `patientDemographics` (register, edit, search) | ✓ | ✓ | ✓ | ✓ | – |
| `clinicalRead` (visits, vitals, notes, reports) | ✓ | ✓ | ✓ | – | – |
| `clinicalWrite` (visits, diagnosis) | ✓ | ✓ | ✓ | – | – |
| `vitalsWrite` (vitals only) | ✓ | ✓ | ✓ | ✓ | – |
| `prescriptionWrite` / finalize | – | – | ✓ (own) | – | – |
| `prescriptionRead` / print / send | ✓ | ✓ | ✓ | ✓ (print/send only) | – |
| `queue` (today's list, tokens, statuses) | ✓ | ✓ | ✓ | ✓ | – |
| `schedules` (working days, leaves) | ✓ | ✓ | own | – | – |
| `billing` (invoice, payment) | ✓ | ✓ | – | ✓ | ✓ |
| `refunds` | ✓ | ✓ | – | – | ✓ |
| `reports` (collections, CSV) | ✓ | ✓ | own | – | ✓ |
| `templates` (notes, Rx, messages, services) | ✓ | ✓ | own notes/Rx | – | – |
| `dataRequests` (DPDP export/delete) | ✓ | – | – | – | – |

**Login.** Staff keep email + password; **mobile OTP login is added** (OTP over WhatsApp, SMS fallback, 6 digits, 5 min, 5 tries, rate-limited, hashed in `OtpVerification`). Patients never log in: they use signed links.

**Audit log.** New `PatientAccessLog` collection: who (user, role), which clinic, which patient, what (`view|create|update|finalize|print|send|export|delete_request`), which document, when, IP. Updates store **changed field names only**, never values. Written by a single `audit()` helper called from every clinic controller; read-only to everyone, visible to owner/admin.

**DPDP Act.**
- Consent: a `Consent` record (purpose, text version, channel, timestamp, given by) captured at registration and on the public booking page. WhatsApp reminders need the "messages" consent.
- Export request → JSON + PDFs of one patient's data, generated on demand, link valid 24 h, logged.
- Delete request → recorded, then the patient is anonymised (name, mobile, address, ABHA blanked; clinical rows kept and soft-deleted) after owner confirmation. Invoices are kept (tax law) but de-identified.
- Encryption in transit: HTTPS everywhere (already). At rest: Atlas disk encryption (already on all Atlas tiers) **plus** app-level AES-256-GCM for the most sensitive fields: ABHA number, address, emergency contact, allergies, chronic conditions, clinical notes, diagnosis, advice. Name and mobile stay plain so search works; mobile also gets a hashed copy for exact lookup.
- Logging: a log scrubber strips patient fields; morgan logs no bodies; errors log IDs only.

**Patient links** (`/rx/:token`, `/inv/:token`, report links): 32-byte random tokens stored hashed, expiring (default 30 days), revocable, view counted in the audit log. The QR on a prescription points to `/v/:code`, which shows only "Prescription #, doctor, clinic, date, valid / superseded", no medicines or patient details.

## 4. ER diagram

Existing collections are marked *(existing)*; changes to them are listed under the diagram. All new collections carry `hospitalId`, `createdAt`, `updatedAt`, `createdBy`, and clinical ones carry `deletedAt` (soft delete).

```mermaid
erDiagram
  Hospital ||--o{ Doctor : "has (existing)"
  Hospital ||--o{ User : "staff (existing)"
  Hospital ||--|| ClinicSettings : "has"
  Hospital ||--o{ Patient : "registers"
  Doctor ||--o{ DoctorSchedule : "works"
  Doctor ||--o{ DoctorLeave : "takes"
  Doctor ||--o{ Slot : "existing"
  Slot ||--o| Appointment : "existing"
  Patient ||--o{ Appointment : "books"
  Patient ||--o{ Visit : "has"
  Patient ||--o{ Consent : "gives"
  Patient ||--o{ PatientFile : "uploads"
  Appointment ||--o| Visit : "becomes"
  Visit ||--o{ Prescription : "versions"
  Visit ||--o{ PatientFile : "attaches"
  Prescription ||--o{ RxItem : "lines (embedded)"
  Prescription ||--o| Prescription : "supersedes"
  Doctor ||--o{ Prescription : "signs"
  Hospital ||--o{ MedicineName : "clinic vocabulary"
  Hospital ||--o{ Template : "notes / Rx / message"
  Hospital ||--o{ Service : "catalog"
  Patient ||--o{ Invoice : "billed"
  Visit ||--o| Invoice : "may create"
  Invoice ||--o{ InvoiceLine : "lines (embedded)"
  Invoice ||--o{ PaymentEntry : "paid by"
  PaymentEntry ||--o| PaymentEntry : "refund of"
  Hospital ||--o{ Counter : "sequences"
  Appointment ||--o{ MessageJob : "reminders"
  Visit ||--o{ MessageJob : "follow-up"
  MessageJob ||--o{ MessageLog : "delivery"
  Patient ||--o{ PatientAccessLog : "audited"
  Patient ||--o{ DataRequest : "DPDP"

  Patient {
    ObjectId hospitalId
    string patientCode "P-000123, per clinic"
    string name
    date dob "or ageYears + ageRecordedAt"
    string sex
    string mobile
    string mobileHash
    string abhaNumber "encrypted, ABDM-ready"
    string abhaAddress "encrypted"
    string address "encrypted"
    object emergencyContact "encrypted"
    string bloodGroup
    string allergies "encrypted, plain text"
    string chronicConditions "encrypted"
    ObjectId userId "optional link to pillora.in account"
    string preferredLanguage "en|hi|gu"
    date deletedAt
  }
  Visit {
    ObjectId hospitalId
    ObjectId patientId
    ObjectId doctorId
    ObjectId appointmentId "optional"
    date visitDate
    string chiefComplaint "encrypted"
    object vitals "bp, pulse, temp, spo2, weightKg, heightCm, bmi"
    string examination "encrypted"
    string diagnosisText "encrypted"
    array icd10 "code + title"
    string advice "encrypted"
    date followUpDate
    string status "open|closed"
  }
  Prescription {
    ObjectId hospitalId
    ObjectId visitId
    ObjectId patientId
    ObjectId doctorId
    string rxNumber "per clinic"
    int version
    ObjectId supersedesId
    string status "draft|final|superseded"
    array items "RxItem"
    array investigations "free text"
    string notes
    date finalizedAt
    string verifyCode
    string pdfFileId
    bool sendToPharmacy "always false, reserved"
  }
  RxItem {
    string medicineName
    string dose
    string frequency "1-0-1 or custom"
    string duration
    string timing "before|after|with food|any"
    string notes
    bool allergyWarningShown
  }
  MedicineName {
    ObjectId hospitalId
    string name
    string nameKey "lowercased"
    int useCount
    date lastUsedAt
  }
  Template {
    ObjectId hospitalId
    ObjectId doctorId "null = clinic-wide"
    string kind "notes|rx|message"
    string name
    string specialty
    object body
    string language
    string waTemplateName "Meta approved name, message kind"
  }
  Service {
    ObjectId hospitalId
    string name
    string kind "consultation|procedure|package"
    int pricePaise
    float gstRate "0 if exempt"
    string sacCode
    bool active
  }
  Invoice {
    ObjectId hospitalId
    string invoiceNumber "INV/2026-27/000123"
    string fy "2026-27"
    int seq
    ObjectId patientId
    ObjectId visitId
    ObjectId doctorId
    array lines "InvoiceLine"
    int subtotalPaise
    int discountPaise
    int taxPaise
    int totalPaise
    int paidPaise
    int refundedPaise
    int duePaise
    string status "draft|issued|partially_paid|paid|cancelled"
    string cancelReason
  }
  InvoiceLine {
    ObjectId serviceId
    string description
    int qty
    int unitPaise
    int discountPaise
    float gstRate
    int taxPaise
    int amountPaise
  }
  PaymentEntry {
    ObjectId hospitalId
    ObjectId invoiceId
    string kind "payment|refund"
    string mode "cash|upi|card|online"
    int amountPaise
    string reference
    string gateway "none|razorpay"
    string gatewayRef
    ObjectId refundOfId
    string reason
    ObjectId receivedBy
  }
  Counter {
    ObjectId hospitalId
    string key "invoice:2026-27 | patient | rx | token:2026-12-21:doctorId"
    int seq
  }
  DoctorSchedule {
    ObjectId hospitalId
    ObjectId doctorId
    int weekday "0-6"
    string start "09:00"
    string end "13:00"
    array breaks "start-end"
    int slotMinutes
    int perSlotCapacity
    date effectiveFrom
  }
  DoctorLeave {
    ObjectId hospitalId
    ObjectId doctorId
    date from
    date to
    string reason
  }
  MessageJob {
    ObjectId hospitalId
    string kind "booking_confirm|reminder_24h|reminder_2h|follow_up|rx_link|invoice_link|otp"
    ObjectId refId
    string toMobile
    date runAt
    string status "queued|claimed|sent|failed|cancelled"
    int attempts
    string channel "whatsapp|sms"
  }
  MessageLog {
    ObjectId hospitalId
    ObjectId jobId
    string channel
    string providerMessageId
    string status "sent|delivered|read|failed"
    string error
    date at
  }
  ClinicSettings {
    ObjectId hospitalId
    bool gstEnabled
    string gstin
    string letterhead "logo, address, phone"
    string upiVpa
    string upiPayeeName
    string invoicePrefix
    bool smsFallback
    int linkExpiryDays
  }
  Consent {
    ObjectId hospitalId
    ObjectId patientId
    string purpose "treatment|messages"
    string textVersion
    string channel "desk|booking_page"
    date givenAt
    date withdrawnAt
  }
  PatientFile {
    ObjectId hospitalId
    ObjectId patientId
    ObjectId visitId
    string kind "report|rx_pdf|invoice_pdf|signature|letterhead"
    string storageKey
    string mime
    int bytes
    date deletedAt
  }
  PatientAccessLog {
    ObjectId hospitalId
    ObjectId actorId
    string actorRole
    ObjectId patientId
    string action
    string entity
    ObjectId entityId
    array fieldsChanged "names only"
    string ip
    date at
  }
  DataRequest {
    ObjectId hospitalId
    ObjectId patientId
    string kind "export|delete"
    string status "open|done|rejected"
    ObjectId handledBy
  }
```

**Changes to existing collections** (additive only, nothing renamed, so the voice agent and current dashboard keep working):
- `Appointment`: add `patientRecordId` (→ Patient), `visitId`, `noShowAt`; add `no-show` to `status`. Spec statuses map as: Booked = `pending`/`confirmed`, Arrived = `checked-in`, In consultation = `in-consultation`, Completed, No-show, Cancelled. `tokenNumber` stays and walk-ins use the per-doctor-per-day `Counter`.
- `Doctor`: add `registrationNumber`, `qualification`, `signatureFileId`.
- `User` (staff): add `doctorId` for doctor-role staff, `mobileVerified`.
- `Slot`: generated from `DoctorSchedule` minus breaks and leaves (the existing SlotGenTool is replaced by schedule-driven generation for the next 30 days).
- The existing `Prescription` model (patients uploading a paper Rx for pharmacy orders) is **left alone**. The new one lives in collection `clinical_prescriptions` to avoid the clash.
- Existing `FollowUpReminder` and appointment-reminder cron are folded into `MessageJob` at the Reminders module; until then they keep running.

## 5. Key rules, written down so tests can check them

- **Money** is whole paise (integers) everywhere. Line tax = round(taxable × rate) per line; invoice total = Σ lines − invoice discount (discount spread across lines in proportion, last line takes the rounding remainder, so GST is on the discounted value).
- **Invoice numbers**: `findOneAndUpdate({hospitalId, key:'invoice:2026-27'}, {$inc:{seq:1}}, {upsert:true})`. Financial year runs 1 Apr – 31 Mar in IST. Cancelled invoices keep their number (no gaps, no reuse).
- **Nothing is hard-deleted**: invoices are cancelled with a reason; refunds are new `PaymentEntry` rows; clinical rows get `deletedAt`.
- **Prescriptions**: `final` documents can't be updated (model hook refuses). "Edit" copies to a new `draft` with `version+1`; finalising it marks the old one `superseded`.
- **Slots**: slot list = schedule window − breaks − leaves − past times, in IST, with capacity per slot.
- **Allergy warning**: case-insensitive whole-word match of each medicine name against the patient's allergy text. Shown, never blocking.
- **Medicine autocomplete**: only from that clinic's `MedicineName` rows, ranked by use count then recency; a name is added when a prescription is finalised.

## 6. Front end

- New left-menu group in the hospital dashboard: **Today (queue)**, **Patients**, **Billing**, **Reports**, **Clinic setup** (services, templates, schedules, letterhead). Each is its own route, not another tab in the 2,574-line `dashboard/page.tsx`, so pages load small.
- Built for the front desk: one search box (name / mobile / patient ID) on every screen, keyboard shortcuts (`/` search, `N` new patient, `W` walk-in token, `B` bill), register + token + bill in one flow.
- PWA: web manifest + the service worker that already exists for push, caching the app shell. Target first load under 200 KB JS on the clinic routes.
- i18n: string keys in `src/i18n/en.json` read through a small `t()` helper; Hindi and Gujarati files can be added later. Message templates are per language already.
- Waiting-room TV: `/q/:token` page, read-only, refreshes every 10 s (Vercel has no WebSockets), shows token numbers and doctor, never patient names in full (first name + last initial).

## 7. Reliability and tests

- Backups: Atlas tier decides this (see open question 4). Fallback plan: nightly `mongodump` from the Lightsail server, compressed and encrypted, 14 days kept.
- Migrations: numbered scripts, each idempotent, recorded in a `migrations` collection; first one creates indexes and backfills `Patient` from past appointments.
- Unit tests (`node --test`, as the backend already uses): billing math, invoice numbering (incl. concurrency and FY rollover), slot generation, permission matrix, tenant guard.
- End-to-end (Playwright, already in Pillora-hospital): book on public page → arrive → visit → prescription → invoice → payment, against a **separate dev database**, never production.

## 8. Build order and stops

0. Scaffold: tenant plugin, permissions, OTP login, audit log, consent, storage, migrations, test setup. **Stop.**
1. Patients (EMR). **Stop.**
2. Appointments / queue (schedules, public booking, front desk, TV). **Stop.**
3. Prescriptions. **Stop.**
4. Billing. **Stop.**
5. Reminders (outbox, templates, delivery log). **Stop.**
6. Seed data + README.

Work happens on new branches (`feat/clinic-mvp`) cut from `origin/master` (backend) and `origin/main` (hospital) in separate worktrees. Nothing is pushed or deployed without your OK.

## 9. Defaults I chose (tell me if any is wrong)

1. Clinic = one existing Hospital account.
2. Mobile is **not** unique per clinic: families in India often share one number. The same mobile gives a "possible duplicate" warning listing the existing patients, and staff choose "same person" or "new family member". (The spec says both "unique" and "warn"; warning is the safer reading.)
3. Patient ID format `P-000123`, Rx `RX-2026-000123`, invoice `INV/2026-27/000123` (prefix editable per clinic).
4. Report uploads: PDF, JPG, PNG, HEIC; 10 MB per file; checked by file signature, not just extension.
5. ICD-10: bundled code list searched in the browser (no external API). See question 2.
6. UPI QR is a standard `upi://pay` QR from the clinic's own UPI ID (free, no gateway). Razorpay payment links plug in behind a `PaymentGateway` interface, off by default.
7. GST off by default; when on, per-service rate and SAC code, clinic GSTIN printed.
8. Reminders: WhatsApp first; SMS only if WhatsApp fails **and** the clinic turned SMS fallback on (because of the ₹7-per-SMS cost noted earlier).
9. Patient links expire after 30 days.
10. Times are stored in UTC, shown and computed in IST.

## 10. Open questions (none blocks step 0)

1. **Dev database**: may I create a separate database (e.g. `pillora_clinic_dev`) on the same Atlas cluster for development, seed data and e2e tests? Seeding must never touch production.
2. **ICD-10 list**: WHO ICD-10 (what India uses) has licence terms for redistribution; the US ICD-10-CM list is public domain and nearly the same at 3–4 characters. OK to ship a trimmed public-domain list (~2,000 common codes)?
3. **WhatsApp templates**: booking confirmation, reminders, follow-up, Rx link, invoice link and OTP each need a Meta-approved template. Do you want me to draft them (English first) for you to submit in Meta Business Manager?
4. **Atlas tier / backups**: which Atlas tier is the cluster on? M0/M2/M5 have no continuous backup; if so I'll set up the nightly dump on Lightsail.
5. **Doctor signature**: uploaded image per doctor (default), or typed name only?
6. **Pricing/plan gating**: should the clinic modules be on every plan, or only paid plans in the existing plans/packs system?
