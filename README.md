# Meza — Kenyan student meal-support network

Meza connects contributors with eligible university and college students through a privacy-conscious student verification process, transparent allocations and recorded M-Pesa payouts.

This repository contains the public website, Express API, PostgreSQL schema, Firebase authentication integration, Paylix services and administrator console.

## Technology

- Node.js 24.12+ + Express 5 API.
- PostgreSQL as the source of truth for users, verification, donations, wallet balances and the financial ledger.
- Firebase Authentication (Google and email/password).
- Paylix M-Pesa STK collections, payout-wallet top-ups and student payouts.
- Local Tesseract OCR for student-proof assessment.
- Application-encrypted KYC documents stored in PostgreSQL by default, with a durable-filesystem option.
- Docker deployment on Render.

## Financial operating model

A Paylix STK prompt is not proof of payment. A donation stays pending until a signature-verified Paylix callback confirms the transaction and its amount. The backend then records a balanced ledger journal and credits the meal-support fund.

Confirmed donations are not automatically paid out. They remain in the unallocated meal-support fund until an authorised Meza administrator records an allocation to an approved student wallet. A student payout is recorded as successful only after Paylix confirms delivery.

Paylix separates the collection channel, payout wallet and service-fee wallet. The admin console can request separate M-Pesa top-ups to the payout wallet and service-fee wallet, and the ledger records each only after its callback is confirmed. The separate Paylix service-fee wallet must also be funded through Paylix's own wallet controls. The ledger is an internal accounting record, not a direct display of provider balances; reconcile all provider deposits, fees, collections and payouts.

## Run locally

Requirements: Node.js 24.12 or later in the Node 24 line, PostgreSQL, Tesseract OCR with English language data.

1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URL` to a PostgreSQL database.
3. Generate three independent secrets:

   ```bash
   openssl rand -base64 32
   openssl rand -base64 32
   openssl rand -base64 32
   ```

   Assign them separately to `PII_ENCRYPTION_KEY`, `OTP_HMAC_SECRET` and `IDENTITY_HMAC_KEY`. Never reuse a key for multiple purposes. `PII_ENCRYPTION_KEY` accepts base64 or a 64-character hexadecimal value. Keep it unchanged once encrypted data exists; key rotation requires decrypt-and-reencrypt migration.
4. Configure Firebase web settings and a Firebase Admin service account.
5. Configure Resend HTTPS email delivery using a verified sender domain (`RESEND_API_KEY` and `RESEND_FROM`). SMTP is disabled by default and should only be enabled on hosts that permit outbound SMTP.
6. Install Tesseract locally (Ubuntu/Debian: `sudo apt-get install tesseract-ocr tesseract-ocr-eng`).
7. Install dependencies, migrate and seed:

   ```bash
   npm install
   npm run db:migrate
   npm run db:seed
   npm start
   ```

Open http://localhost:10000. The administrator console is at http://localhost:10000/admin.

## Firebase setup

In Firebase Console:

1. Create a Firebase project and register a Web App.
2. Enable Anonymous, Email/Password, Phone and (if Google sign-in is offered) Google under Authentication > Sign-in method. Meza uses a temporary anonymous Firebase identity while the student submits KYC; it is linked to the student's institutional email and password only after KYC approval and email OTP confirmation. Phone SMS is a separate verification step before payouts.
3. Add both `meza.studenthubmku.xyz` and your Render hostname under Authentication > Settings > Authorized domains. Phone SMS verification and Firebase login require the exact website hostname to be authorised.
4. Copy the Web App values to `FIREBASE_WEB_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID` and `FIREBASE_APP_ID`.
5. Create a Firebase Admin service account. Store its JSON as a single-line value in `FIREBASE_SERVICE_ACCOUNT_JSON`, or base64-encode the JSON and use `FIREBASE_SERVICE_ACCOUNT_BASE64`.
6. Sign in once with the account that should administer Meza, copy its Firebase UID from Firebase Authentication and add that UID to `ADMIN_FIREBASE_UIDS` in Render. Separate multiple UIDs with commas.

The Firebase Web API key is intended for browser use. The Firebase Admin service account and its private key are server-only secrets.

## Email delivery

For Render-hosted deployments, use Resend's HTTPS API for institutional verification codes. Verify a sending domain in Resend, create an API key with email-send permission, and configure:

- `RESEND_API_KEY`: server-only Resend API key.
- `RESEND_FROM`: sender identity on the verified domain, for example `Meza <verification@meza.studenthubmku.xyz>`.

The backend uses HTTPS with a bounded request timeout. SMTP remains available as a fallback for hosts that permit outbound SMTP; Render free web services restrict outbound SMTP ports, so do not rely on port 587 for a free deployment. Never expose provider keys in browser code.

## Institution register

The institution selector is seeded from the Commission for University Education (CUE) Kenya approved-universities register dated 5 November 2026. It contains 89 records across public and private chartered universities, specialised degree-awarding institutions, constituent colleges and institutions with Letters of Interim Authority. These categories are deliberately kept separate; an institution with interim authority is not labelled a chartered university.

Institutional email OTP is enabled only for domains that have been verified for the institution. Where CUE lists an institution but a verified student email domain is not published, an applicant may request a manual review using a verified Meza account email. The route is explicitly labelled, never auto-approves the applicant, and requires an authorised human reviewer to inspect the evidence. The register is a point-in-time catalogue and must be checked against current CUE notices before eligibility decisions are made.

## Durable student-document storage

Student identity images are sensitive records. Student ID evidence is encrypted with the application's AES-256-GCM PII key before it is stored. The production default `KYC_STORAGE_PROVIDER=database` stores the encrypted image payload in PostgreSQL's `verification_documents.storage_ciphertext` column; it does not require a persistent Render disk. `KYC_STORAGE_DIR` is used only for short-lived OCR temporary files in this mode. Student gender and residential address are also encrypted in the user record and decrypted only for the authenticated account owner. The seven-day review retention is enforced by the cleanup job, which deletes encrypted database evidence when a review expires or an administrator records a decision. The optional `filesystem` provider is supported only when a durable private volume is explicitly configured; never use an ephemeral container filesystem for identity evidence. Keep database backups and access controls appropriate for sensitive identity records.

## Image delivery

The Docker build runs `npm run build`. Tailwind utilities are compiled and minified into a local CSS file; the browser no longer runs Tailwind's CDN compiler. Sharp converts the repository's student and meal photographs into local WebP assets under `public/assets/images`; the hero image is preloaded and lower-page images use lazy loading. The source JPEGs remain in the repository as editable originals.

## Paylix setup

Create a Paylix API key with **Collections**, **Read**, **Channels**, **Wallet**, **Payouts** and **Webhooks** permissions. Collections is used for STK Push, Channels supplies the configured `channel_id`, Read supports transaction reconciliation, Wallet funds the separate payout and service wallets, Payouts sends student transfers, and Webhooks retrieves the callback secret.

Configure these server-side values:

- `PAYLIX_API_KEY`: Paylix API key.
- `PAYLIX_CHANNEL_ID`: Meza's M-Pesa collection channel ID.
- `PAYLIX_CALLBACK_URL`: `https://YOUR-RENDER-HOST.onrender.com/api/paylix/callback`.
- `PAYLIX_CALLBACK_SECRET`: the webhook signing secret retrieved from Paylix's documented callback-secret endpoint; store the returned webhook secret here. You can use `PAYLIX_API_KEY=... npm run paylix:callback-secret` locally to retrieve it without sending it to the browser.
- `PAYLIX_REQUEST_SIGNING_SECRET`: only when the Paylix API key has request signing enabled.
- `PAYLIX_API_BASE`: defaults to `https://api.paylix.co.ke/v1/mpesa`.

Use Paylix's `GET /v1/mpesa/channels` endpoint (or its dashboard) to find the channel ID for `PAYLIX_CHANNEL_ID`. Register the same HTTPS callback URL in Paylix. Do not put Paylix credentials in browser JavaScript. Start in the provider's test environment where available and validate STK collection, callback retries, payout, payout-wallet top-up and transaction reconciliation with small amounts before opening Meza to donors.

## Deploy on Render

1. Connect the existing GitHub repository and `main` branch to the Render web service. The checked-in `render.yaml` describes a free Docker web service and a free PostgreSQL instance; it does not provision a persistent disk or paid compute.
2. Keep the existing Render service and database when applying configuration changes. Do not create duplicate production databases or services. The application runs database migrations and institution seeding during startup, so a separate paid pre-deploy step is not required.
3. Set the service environment variables for Firebase, the three independent cryptographic keys, Resend and Paylix. Keep `PAYMENTS_ENABLED` and `PAYOUTS_ENABLED` false until provider-side tests and reconciliation are complete.
4. Use `https://meza.studenthubmku.xyz` as the primary `APP_BASE_URL`, include both the custom hostname and Render hostname in `CORS_ORIGINS`, and use the same custom-domain callback URL in Paylix.
5. Add `meza.studenthubmku.xyz` and `mezzani.onrender.com` to Firebase Authentication's authorised domains. Register the HTTPS callback URL in Paylix.
6. Verify `/api/health`, sign in at `/admin` with an authorised admin UID, and complete end-to-end KYC, email, phone and payment tests before opening the service to public contributions.

The Docker build installs Tesseract and English language data, compiles the local Tailwind CSS and optimises the source images. The service runs KYC cleanup every six hours; encrypted review evidence is stored in PostgreSQL, not on the container filesystem. You can also run cleanup manually with `npm run cleanup`.

**Free database warning:** Render's free PostgreSQL instances are time-limited. The current Meza database is scheduled to expire on **29 January 2027**. Export and migrate the data before that deadline; a live web service does not make the database permanent. Do not treat this configuration as durable production storage beyond the database's displayed expiry date.

## Environment variables

See `.env.example` for the full list. Never commit `.env`, Firebase service-account JSON, Paylix API keys, callback secrets or encryption keys.

## API overview

Public:
- `GET /api/health`
- `GET /api/config`
- `GET /api/public/summary`
- `POST /api/donations/stk`
- `GET /api/donations/:id`
- `POST /api/paylix/callback`

KYC-first signup:
- `GET /signup.html`
- `POST /api/signup/kyc/submit`
- `GET /api/signup/kyc/status`
- `POST /api/signup/email/request-otp`
- `POST /api/signup/email/confirm-otp`
- `POST /api/signup/complete`

Authenticated student:
- `GET /api/me`
- `POST /api/student/phone/confirm`
- `POST /api/verification/email/request-otp`
- `POST /api/verification/email/confirm-otp`
- `POST /api/student/verification/submit`
- `GET /api/student/overview`
- `PATCH /api/student/preferences`
- `POST /api/student/payouts`
- `GET /api/student/payouts/:id`

Administrator (Firebase UID must be listed in `ADMIN_FIREBASE_UIDS`):
- `GET /api/admin/verifications`
- `GET /api/admin/verifications/:id/document`
- `POST /api/admin/verifications/:id/decision`
- `GET /api/admin/students`
- `POST /api/admin/allocations`
- `GET /api/admin/finance/summary`
- `GET /api/admin/donations`
- `GET /api/admin/payouts`
- `POST /api/admin/paylix/payout-wallet/topups`
- `POST /api/admin/paylix/reconcile/:kind/:id`

## Tests

```bash
npm run check
npm test
```

The Docker build runs `npm run check` and `npm test` before producing the runtime image.

## Production readiness boundaries

- Tesseract produces a recommendation. Final student approval remains a human decision. OCR auto-approval is disabled by default.
- The 18+ gate in this version is self-declaration, not independent age verification. The application blocks an applicant who declares they are under 18, but a checkbox alone cannot reliably establish age. A guardian-consent workflow is not implemented.
- The institution catalogue contains 89 records across CUE's published recognition categories as at 5 November 2026. It is a point-in-time snapshot, not a live CUE/TVETA feed. Verify institutional domains and registration patterns before eligibility decisions and keep the catalogue updated as CUE changes its register.
- Contact and student phone numbers are encrypted at rest by the application. Student verification images are encrypted with AES-256-GCM in PostgreSQL; OCR uses a short-lived plaintext temporary file that is removed after processing. Student registration numbers are represented by keyed HMAC fingerprints rather than plaintext.
- Do not claim legal compliance only because technical safeguards exist. Complete a Kenyan privacy impact assessment, data-controller/processor review, ODPC obligations, payment-provider and financial-services review, terms, complaints process and operational reconciliation before handling public funds.
- Live Firebase, Resend and Paylix operation requires project-specific credentials and provider-side configuration. This repository does not contain or invent those credentials.
