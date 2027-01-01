import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (file) => fs.readFileSync(new URL(file, import.meta.url), "utf8");
const api = read("../src/routes/api.js");
const verification = read("../src/services/verification.js");
const paylix = read("../src/services/paylix.js");
const homepage = read("../index.html");
const docker = read("../Dockerfile");

test("donation endpoint requires explicit activation and a verified Paylix channel", () => {
  const start = api.indexOf('router.post("/donations/stk"');
  const end = api.indexOf('router.get("/donations/:id"', start);
  assert.ok(start >= 0 && end > start);
  const route = api.slice(start, end);
  assert.match(route, /PAYMENTS_ENABLED !== "true"/);
  assert.match(route, /await checkPaylixCollectionChannel\(\)/);
  assert.match(route, /!channel\.ready/);
});

test("payout and provider-wallet funding routes fail closed", () => {
  const payoutStart = api.indexOf('router.post("/student/payouts"');
  const payoutEnd = api.indexOf('router.get("/student/payouts/:id"', payoutStart);
  const payoutRoute = api.slice(payoutStart, payoutEnd);
  assert.match(payoutRoute, /PAYOUTS_ENABLED !== "true"/);
  assert.match(payoutRoute, /!paylixConfigured\(\)/);

  const topupStart = api.indexOf('router.post("/admin/paylix/payout-wallet/topups"');
  const topupEnd = api.indexOf('router.get("/admin/finance/summary"', topupStart);
  const topupRoute = api.slice(topupStart, topupEnd);
  assert.match(topupRoute, /PAYOUTS_ENABLED !== "true"/);
});

test("student ID evidence is encrypted in PostgreSQL by default or on an explicitly durable filesystem", () => {
  const cleanup = read("../src/services/cleanup.js");
  const migration = read("../src/db/migrations/011_resend_signup_and_profile.sql");
  assert.match(verification, /KYC_STORAGE_PROVIDER \|\| "database"/);
  assert.match(verification, /databaseStorage = storageProvider === "database"/);
  assert.match(verification, /filesystemStorage = storageProvider === "filesystem" && process\.env\.KYC_STORAGE_DURABLE === "true"/);
  assert.match(verification, /storage_ciphertext/);
  assert.match(verification, /encryptPII\(processed\.toString\("base64"\)\)/);
  assert.match(verification, /if \(row\.storage_ciphertext\)/);
  assert.match(cleanup, /if \(!row\.storage_ciphertext\)/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS storage_ciphertext TEXT/);
});

test("Paylix activation requires an active verified collection channel", () => {
  assert.match(paylix, /GET", "\/channels\//);
  assert.match(paylix, /channel\.is_active === true/);
  assert.match(paylix, /status.*verified/);
});

test("production homepage does not run the Tailwind browser compiler", () => {
  assert.match(homepage, /\/assets\/css\/tailwind\.css/);
  assert.doesNotMatch(homepage, /cdn\.tailwindcss\.com/);
  assert.match(docker, /npm install --include=dev/);
  assert.match(docker, /npm run build/);
  assert.match(docker, /npm prune --omit=dev/);
});


test("student registration HTML is served on both the extension and clean signup routes", () => {
  const server = read("../src/server.js");
  const signup = read("../public/signup.html");
  assert.match(server, /app\.get\("\/signup", sendHtml\(path\.join\(root, "public", "signup\.html"\)\)\)/);
  assert.match(server, /app\.get\("\/signup\.html", sendHtml\(path\.join\(root, "public", "signup\.html"\)\)\)/);
  assert.match(signup, /id="step-profile"/);
  assert.match(signup, /assets\/js\/signup-flow\.js/);
});


test("Render manifest stays on free resources and stores encrypted KYC evidence in PostgreSQL", () => {
  const manifest = read("../render.yaml");
  const envExample = read("../.env.example");
  assert.equal((manifest.match(/plan: free/g) || []).length, 2);
  assert.ok(!manifest.includes("plan: basic-1gb"));
  assert.ok(!manifest.includes("plan: 1c-2g"));
  assert.ok(!manifest.includes("disk:"));
  assert.ok(!manifest.includes("preDeployCommand:"));
  assert.ok(manifest.includes("KYC_STORAGE_PROVIDER\n        value: database"));
  assert.ok(manifest.includes("APP_BASE_URL\n        value: https://meza.studenthubmku.xyz"));
  assert.ok(manifest.includes("PAYLIX_CALLBACK_URL\n        value: https://meza.studenthubmku.xyz/api/paylix/callback"));
  assert.ok(envExample.includes("KYC_STORAGE_PROVIDER=database"));
});

test("student ID uploads have an upload-specific abuse limit", () => {
  const server = read("../src/server.js");
  assert.ok(server.includes("windowMs: 15 * 60 * 1000"));
  assert.ok(server.includes("limit: 5"));
  assert.ok(server.includes('app.use("/api/signup/kyc/submit", signupKycLimiter);'));
});


test("student signup validates institutional email and saves a recoverable local draft without storing credentials or uploads", () => {
  const signup = read("../public/assets/js/signup-flow.js");
  const page = read("../public/signup.html");
  assert.match(signup, /function institutionEmailIssue\(email\)/);
  assert.match(signup, /email_domains/);
  assert.match(signup, /localStorage\.setItem\(DRAFT_KEY/);
  assert.match(signup, /DRAFT_FIELDS/);
  assert.doesNotMatch(signup, /reg-password.*DRAFT_FIELDS/);
  assert.doesNotMatch(signup, /reg-email-otp.*DRAFT_FIELDS/);
  assert.match(page, /id="reg-email-feedback"/);
  assert.match(page, /id="document-dropzone"/);
  assert.match(page, /id="document-pdf-preview"/);
  assert.match(page, /id="clear-draft"/);
  assert.match(page, /id="page-loader"/);
  assert.match(signup, /DRAFT_FIELDS/);
  assert.doesNotMatch(signup, /reg-password.*DRAFT_FIELDS/);
  assert.doesNotMatch(signup, /reg-email-otp.*DRAFT_FIELDS/);
});

test("KYC accepts genuine encrypted PDF files and admin reviewers can preview them", () => {
  const admin = read("../public/assets/js/meza-admin.js");
  const adminPage = read("../public/admin.html");
  assert.match(verification, /function isSupportedPdf\(buffer\)/);
  assert.match(verification, /outcome: "pdf_manual_review"/);
  assert.match(verification, /mimeType = isPdf \? "application\/pdf" : "image\/jpeg"/);
  assert.match(verification, /VALUES\(\$1,\$2,\$3,\$4,NOW\(\)\+INTERVAL '7 days',\$5\)/);
  assert.match(api, /email_domains: row\.domains/);
  assert.match(api, /student-verification\." \+ extension/);
  assert.match(admin, /mimeType === "application\/pdf"/);
  assert.match(admin, /Private student verification PDF/);
  assert.match(adminPage, /\.review-image iframe/);
});


test("loading feedback uses rotating spinners for signup, student actions, payments, and admin operations", () => {
  const signup = read("../public/assets/js/signup-flow.js");
  const backend = read("../public/assets/js/meza-backend.js");
  const dashboard = read("../public/assets/js/dashboard-verification.js");
  const admin = read("../public/assets/js/meza-admin.js");
  assert.match(signup, /function busy\(button, active, label\)/);
  assert.match(signup, /button-spinner/);
  assert.match(signup, /window\.setInterval/);
  assert.match(backend, /_institutionBusyTimer/);
  assert.match(backend, /feedbackTimer = window\.setInterval/);
  assert.match(backend, /_donationLoadingTimer = window\.setInterval/);
  assert.match(dashboard, /function setButtonBusy\(button, active/);
  assert.match(dashboard, /Preparing phone verification/);
  assert.match(admin, /function setButtonBusy\(button, active/);
  assert.match(admin, /Checking provider status/);
  assert.match(admin, /Approving student/);
});


test("students can reach KYC and validate institutional email before Firebase anonymous sign-in", () => {
  const signup = read("../public/assets/js/signup-flow.js");
  const navigationStart = signup.indexOf('$("to-kyc").addEventListener');
  const navigationEnd = signup.indexOf('document.querySelectorAll("[data-back]")', navigationStart);
  const submitStart = signup.indexOf('$("submit-kyc").addEventListener');
  const submitEnd = signup.indexOf("async function checkKycStatus", submitStart);
  assert.ok(navigationStart >= 0 && navigationEnd > navigationStart);
  assert.ok(submitStart >= 0 && submitEnd > submitStart);
  const navigationHandler = signup.slice(navigationStart, navigationEnd);
  const submitHandler = signup.slice(submitStart, submitEnd);
  assert.doesNotMatch(navigationHandler, /ensureAnonymousAuth/);
  assert.match(navigationHandler, /showStep\("kyc"\)/);
  assert.match(submitHandler, /await ensureAnonymousAuth\(\)/);
});


test("KYC reports unavailable encryption as a controlled service error instead of an unhandled 500", () => {
  const start = api.indexOf('router.post("/signup/kyc/submit"');
  const end = api.indexOf('router.get("/signup/kyc/status"', start);
  assert.ok(start >= 0 && end > start);
  const route = api.slice(start, end);
  assert.match(route, /const kycCrypto = cryptoReadiness\(\)/);
  assert.match(route, /kycCrypto\.piiEncryptionConfigured/);
  assert.match(route, /kycCrypto\.identityHashConfigured/);
  assert.match(route, /kycCrypto\.otpHmacConfigured/);
  assert.match(route, /res\.status\(503\)/);
  assert.match(route, /KYC_SECURITY_NOT_CONFIGURED/);
});

test("signup keeps browser draft recovery silent and shows only actionable errors", () => {
  const signup = read("../public/assets/js/signup-flow.js");
  const page = read("../public/signup.html");
  assert.match(signup, /localStorage\.setItem\(DRAFT_KEY/);
  assert.match(signup, /target === notice && type !== "error"/);
  assert.doesNotMatch(signup, /showDraftStatus/);
  assert.doesNotMatch(signup, /Institution register loaded/);
  assert.doesNotMatch(signup, /Progress saved on this device/);
  assert.doesNotMatch(page, /Your progress is saved on this device/);
  assert.doesNotMatch(page, /Complete your details and submit current student evidence/);
  assert.match(page, /id="clear-draft"/);
});


test("KYC submission requires all cryptographic secrets and health reports availability accurately", () => {
  const start = api.indexOf('router.post("/signup/kyc/submit"');
  const end = api.indexOf('router.get("/signup/kyc/status"', start);
  assert.ok(start >= 0 && end > start);
  const route = api.slice(start, end);
  assert.ok(route.includes("kycCrypto.piiEncryptionConfigured"));
  assert.ok(route.includes("kycCrypto.identityHashConfigured"));
  assert.ok(route.includes("kycCrypto.otpHmacConfigured"));
  assert.ok(api.includes("kycSubmissionsAvailable = kycStorageConfigured && piiEncryptionConfigured && otpHmacConfigured && identityHashConfigured && authConfigured"));
});

test("verification expiry CASE parameters are explicitly cast to timestamptz", () => {
  assert.ok(verification.includes("verified_until=CASE WHEN $3='approved' THEN $4::timestamptz ELSE NULL END"));
  assert.ok(verification.includes("verified_until=CASE WHEN $1='approved' THEN $4::timestamptz ELSE NULL END"));
  assert.ok(verification.includes("verified_until=CASE WHEN $1='approved' THEN $2::timestamptz ELSE NULL END"));
});
