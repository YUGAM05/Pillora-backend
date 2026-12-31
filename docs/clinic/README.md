# Pillora clinic module (Phase 1)

Clinic management inside the Pillora hospital panel: patient records (EMR),
appointments and the daily queue, prescriptions, billing, and patient reminders.

It is built on the existing stack, not as a separate app:

| Part | Repository | Where the clinic code lives |
|---|---|---|
| API | Pillora-backend (Express 5, Mongoose, MongoDB) | `src/clinic/`, migrations in `src/migrations/`, tests in `tests/clinic/` |
| Panel | Pillora-hospital (Next.js 14) | `src/app/hospital/clinic/`, strings in `src/i18n/en.json` |

The design, the security model and the ER diagram are in [architecture.md](architecture.md).

## What is in it

| Module | Screens (panel, under `/hospital/clinic`) | Main API (`/api/clinic`) |
|---|---|---|
| Patients | Patients, patient page (visits, files, consents), Notes templates, Data requests, Access log | `/patients`, `/visits`, `/files`, `/templates`, `/data-requests`, `/audit` |
| Queue | Today, Doctor schedules, public booking page `/book/<slug>`, waiting-room TV `/q/<token>` | `/queue`, `/walk-in`, `/appointments`, `/slots`, `/schedules`; public `/api/clinic-public` |
| Prescriptions | Prescription writer, print/PDF, patient link `/rx/<token>` | `/visits/:id/prescriptions`, `/prescriptions` |
| Billing | Billing, Price list, bill page, Reports, patient bill link `/inv/<token>` | `/services`, `/invoices`, `/billing/prefill`, `/reports/collections` |
| Reminders | Reminders (delivery log, settings and wording) | `/reminders/settings`, `/reminders/templates/:kind`, `/reminders/log` |

Staff sign in with their mobile number and a one-time code. What each role can
open is set in `src/utils/hospitalAccess.ts` (owner, administrator, receptionist,
doctor, accounts).

The clinic section is not linked from the main hospital dashboard yet. Open it at
`/hospital/clinic`.

## Run it on your computer

You need Node.js 20 or newer and MongoDB 6 or newer running on your computer
(`mongodb://127.0.0.1:27017`). Use a local database for this, never the
production cluster.

### 1. API (Pillora-backend)

Create `.env` in the backend folder (copy `.env.example`) and set at least:

```ini
PORT=5000
NODE_ENV=development
MONGO_URI=mongodb://127.0.0.1:27017
MONGO_DB_NAME=pillora_clinic_dev
JWT_SECRET=<any long random text>
# 32 random bytes, base64. Generate one with:
#   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
CLINIC_DATA_KEY=<generated key>
CLINIC_STORAGE=memory
WHATSAPP_DRY_RUN=true
HOSPITAL_PANEL_URL=http://localhost:3002
```

- `CLINIC_DATA_KEY` encrypts patient details. Keep the same key for as long as you
  keep the data: with a different key the API cannot read those patients.
- `CLINIC_STORAGE=memory` keeps uploaded files in memory (lost on restart). Use
  `cloudinary` with the Cloudinary settings to keep them.
- `WHATSAPP_DRY_RUN=true` sends nothing. Messages and login codes are only
  recorded (login codes are printed in the API terminal). Keep it on while the
  demo data is loaded: its mobile numbers are made up, but they could belong to
  real people.

Then, in the backend folder:

```powershell
npm install
```

```powershell
npm run migrate
```

```powershell
npm run seed:clinic-demo
```

```powershell
npm run dev
```

`npm run migrate` creates the clinic collections and indexes. On a database that
is not on your computer it only lists what it would do; add `-- --yes` to apply.

### 2. Panel (Pillora-hospital)

Create `.env.local` in the panel folder:

```ini
NEXT_PUBLIC_API_URL=http://localhost:5000/api
```

Then:

```powershell
npm install
```

```powershell
npm run dev
```

Open http://localhost:3002/login, choose **Mobile OTP**, and sign in with one
of the demo numbers below. The code is printed in the API terminal as
`[staff-otp] DRY RUN code for ******0001: 123456`. Then open
http://localhost:3002/hospital/clinic.

## Demo data

`npm run seed:clinic-demo` fills one demo clinic, **Shanti Family Clinic (demo)**
(slug `demo-clinic-local`):

- **Staff logins:** owner `9800000001`, receptionist `9800000002`, doctor
  `9800000003` (Dr. Meera Shah).
- **3 doctors with weekly timings:**
  - Dr. Meera Shah, General Physician, ₹400. Every day; Monday to Saturday also evenings.
  - Dr. Arjun Patel, Paediatrics, ₹500. Monday to Saturday.
  - Dr. Nisha Mehta, Dermatology, ₹600. Tuesday, Thursday and Saturday evenings.
- **Price list (9 items):** consultations, follow-up, dressing, nebulisation,
  ECG, injection and a diabetes care package.
- **20 patients:**
  - Codes P-000001 to P-000020.
  - Ages 3 to 71, with some allergies and long-term conditions.
  - One family shares a mobile number.
  - One patient has no mobile number.
  - 4 patients did not agree to messages.
- **6 past visits** with notes, vitals, ICD-10 codes, a final prescription and a
  bill each. The bills are paid by cash, UPI or card; one is part paid and one is
  unpaid.
- **Today's queue:**
  - 4 walk-ins: one seen, prescribed and billed; one with the doctor; two waiting.
  - Booked times for the rest of today and tomorrow, with their booking
    confirmations in the Reminders log.

Running it again changes nothing that is already there. To start again from a
clean demo clinic (this deletes all of that clinic's data, on your computer only),
run:

```powershell
npm run seed:clinic-demo -- --reset
```

The seed refuses to run against anything but a local MongoDB, or against the
production database name (`e-pharmacy`). It goes through the real clinic API in
its own process, so the demo data is checked, encrypted and audited like data
typed into the panel.

## Tests

The tests need the local MongoDB. Each test file uses and then drops its own
`pillora_clinic_test_*` database, and nothing is sent to WhatsApp or SMS.

```powershell
$env:TEST_MONGO_URI = "mongodb://127.0.0.1:27017"; npm run test:clinic
```

To run one file:

```powershell
$env:TEST_MONGO_URI = "mongodb://127.0.0.1:27017"; node --test --require ts-node/register/transpile-only tests/clinic/billing.test.ts
```

In the panel, `npx tsc --noEmit -p .` and `npx next build` check the screens.

## Going live

1. **API settings** (Vercel, backend project):
   - `CLINIC_DATA_KEY`: a new key. Keep a copy offline. Without it `/api/clinic` answers 503.
   - `HOSPITAL_PANEL_URL=https://www.pillorahospital.in`
   - `CLINIC_STORAGE=cloudinary`
   - `WHATSAPP_DRY_RUN=false`
   - WhatsApp: `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`.
   - Optional: `FAST2SMS_API_KEY` for the SMS fallback, `WA_TEMPLATE_RX_LINK` and
     `WA_TEMPLATE_INVOICE_LINK` for sending prescription and bill links from the server.
2. **Migrations:** run `npm run migrate -- --yes` once against the production
   database, with `MONGO_URI` and `MONGO_DB_NAME` set to it.
3. **Scheduled jobs:** the always-on server (Lightsail) calls these with the
   `x-cron-secret` header:
   - `POST /api/cron/clinic-slots`: daily at 00:15 IST. This one is new.
   - `POST /api/cron/appointment-reminders`: already scheduled.
   - `POST /api/cron/follow-up-reminders`: already scheduled.
4. **WhatsApp templates:** the reminders use the approved `appointment_confirmation`
   and `appointment_reminder` templates by default. A clinic can switch to its own
   approved templates on the Reminders screen.
5. **SMS:** in India every SMS text and the sender ID must be registered on DLT
   before operators deliver them.
6. **Never run the seed against production.** It refuses remote databases anyway.

## Rules the code keeps

- **One clinic per query.** Every clinic record carries `hospitalId`. A Mongoose
  plugin (`src/clinic/tenantPlugin.ts`) rejects any query on a clinic collection
  that does not name the clinic.
- **Sensitive details are encrypted** in the database (AES-256-GCM,
  `src/clinic/fieldCrypto.ts`), on top of MongoDB Atlas disk encryption:
  - Patients: address, ABHA, emergency contact, allergies and long-term conditions.
  - Visits: complaint, vitals, examination, diagnosis, advice and notes.
  - Prescriptions: medicines, tests and notes.
  - Bills: the bill-to details, items and notes.
  - Name and mobile stay readable so the desk can search them.
  - All traffic is over HTTPS.
- **Patient data is never logged in plain text.**
  - Logs carry IDs only.
  - Errors pass through `src/clinic/redact.ts`.
  - The message log keeps only the last 4 digits of a mobile.
- **Consent (DPDP).**
  - Consent to treatment is required to register a patient.
  - Messages go out only with consent to messages.
  - Patients can ask for an export or deletion (Data requests).
  - Deletion anonymises the patient and keeps the money records the law requires.
- **Clinical data is not hard-deleted.**
  - Visits and prescriptions are soft-deleted.
  - Final prescriptions can be revised but not changed.
  - Bills and payments cannot be edited or deleted: they are cancelled or refunded.
- **Who did what.** Opening a patient, a bill or the queue, and every change to
  patient data, is written to the access log (`clinic_access_logs`).
