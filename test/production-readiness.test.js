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
