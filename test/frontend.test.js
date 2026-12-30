import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const admin = fs.readFileSync(path.join(root, "public", "admin.html"), "utf8");
const adminScript = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-admin.js"), "utf8");

test("homepage inline JavaScript parses", () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\bsrc\s*=/.test(match[1]))
    .map((match) => match[2]);
  assert.ok(scripts.length > 0);
  for (const source of scripts) assert.doesNotThrow(() => new Function(source));
});

test("homepage has unique element IDs", () => {
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1]);
  const duplicates = [...new Set(ids.filter((id,index) => ids.indexOf(id) !== index))];
  assert.deepEqual(duplicates, []);
});

test("homepage loads real auth, verification and M-Pesa integrations", () => {
  assert.match(html, /meza-backend\.js/);
  assert.match(html, /id="login-password"/);
  assert.match(html, /id="kyc-email-otp"/);
  assert.match(html, /id="kyc-document"/);
  assert.match(html, /id="kyc-adult"/);
  assert.doesNotMatch(html, /Demo code: 123456/);
  assert.doesNotMatch(html, /Scan Face ID \/ Fingerprint/);
});

test("admin dashboard exposes operational modules and loads its script", () => {
  for (const tab of ["overview","verifications","students","donations","payouts","finance","incidents"]) {
    assert.match(admin, new RegExp('data-tab="' + tab + '"'));
    assert.match(admin, new RegExp('id="view-' + tab + '"'));
  }
  assert.match(admin, /meza-admin\.js/);
  assert.match(adminScript, /\/admin\/dashboard/);
  assert.match(adminScript, /\/admin\/paylix\/payout-wallet\/topups/);
});

test("browser integration validates a six-digit institutional OTP", () => {
  const browserSource = fs.readFileSync(path.join(root,"public","assets","js","meza-backend.js"),"utf8");
  assert.ok(browserSource.includes("!/^\\d{6}$/.test"), "The frontend must validate exactly six digits.");
});


test("student university directory matches the CUE chartered university register", () => {
  const institutions = JSON.parse(fs.readFileSync(path.join(root, "src", "config", "institutions.json"), "utf8"));
  assert.equal(institutions.length, 69);
  assert.equal(institutions.filter((item) => item.category === "public_chartered").length, 36);
  assert.equal(institutions.filter((item) => item.category === "private_chartered").length, 33);
  assert.equal(new Set(institutions.map((item) => item.code)).size, 69);
  assert.ok(institutions.every((item) => item.name && item.code && item.domains?.length));
});

test("student registration loads the live institution list, not a five-campus placeholder", () => {
  const browserSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  const apiSource = fs.readFileSync(path.join(root, "src", "routes", "api.js"), "utf8");
  assert.match(html, /id="kyc-campus-search"/);
  assert.match(html, /id="kyc-campus-options"/);
  assert.match(browserSource, /api\("\/public\/institutions"\)/);
  assert.match(apiSource, /router\.get\("\/public\/institutions"/);
  assert.match(apiSource, /FROM institutions WHERE active=TRUE/);
  assert.match(browserSource, /Choose an exact match from the recognised university list/);
});

test("university directory is migrated and seeded during web-service startup", () => {
  const server = fs.readFileSync(path.join(root, "src", "server.js"), "utf8");
  const seed = fs.readFileSync(path.join(root, "src", "db", "seed.js"), "utf8");
  const migration = fs.readFileSync(path.join(root, "src", "db", "migrations", "004_institution_categories.sql"), "utf8");
  assert.match(server, /await migrateDatabase\(\);[\s\S]*await seedInstitutions\(\);/);
  assert.match(seed, /INSERT INTO institutions\(code,name,category,domains,aliases,registration_patterns,verification_validity_months\)/);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS category/);
});

test("homepage uses the local optimized student hero with a responsive preload", () => {
  const optimizer = fs.readFileSync(path.join(root, "scripts", "optimize-assets.js"), "utf8");
  const dockerfile = fs.readFileSync(path.join(root, "Dockerfile"), "utf8");
  assert.match(html, /rel="preload" as="image" href="\/assets\/images\/students-hero\.webp"/);
  assert.match(html, /students-hero-mobile\.webp/);
  assert.match(html, /A meal should never stand between a student and/);
  assert.match(optimizer, /students-hero\.webp/);
  assert.match(optimizer, /students-hero-mobile\.webp/);
  assert.match(optimizer, /\.webp\(\{ quality:/);
  assert.match(dockerfile, /npm run assets:optimize/);
  assert.match(dockerfile, /rm -f "students image\.jpeg" food\.jpeg food-clean\.jpeg/);
  assert.doesNotMatch(html, /images\.unsplash\.com/);
});

test("donation gratitude is shown only after provider-confirmed completion", () => {
  const browserSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /id="donation-success-overlay"/);
  assert.match(html, /donation-success-sweep/);
  assert.match(html, /Your kindness has reached the meal fund/);
  assert.match(browserSource, /if \(finalStatus === "completed"\) \{[\s\S]*showDonationSuccess\(amount, receipt\)/);
  assert.match(browserSource, /\["failed","cancelled","reversed"\]\.includes\(finalStatus\)/);
  assert.doesNotMatch(browserSource, /showDonationSuccess\(amount, receipt\)[\s\S]{0,120}if \(finalStatus/);
});

test("student payout uses the authenticated backend and never simulates a wallet debit", () => {
  const browserSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /id="btn-student-payout"/);
  assert.match(browserSource, /api\("\/student\/payouts"/);
  assert.match(browserSource, /btn-student-payout/);
  assert.doesNotMatch(html, /me\.wallet\s*=\s*0/);
  assert.doesNotMatch(html, /comradeHistory\.unshift\(\{[^}]*status:\s*'Paid'/);
});

test("production homepage does not ship visible prototype or preview-status copy", () => {
  assert.doesNotMatch(html, /product preview|platform preview|being developed|prototype|demonstration and does not process|contributions and payouts are not yet active/i);
  assert.doesNotMatch(html, /students%20image\.jpeg|food-clean\.jpeg|food\.jpeg/);
});

test("verification, payout and donation actions have loading feedback and error toasts", () => {
  const browserSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /id="btn-otp-request"/);
  assert.match(html, /id="btn-otp-confirm"/);
  assert.match(html, /id="btn-kyc-submit"/);
  assert.match(browserSource, /withButtonLoading\([\s\S]*btn-otp-request/);
  assert.match(browserSource, /withButtonLoading\([\s\S]*btn-otp-confirm/);
  assert.match(browserSource, /withButtonLoading\([\s\S]*btn-kyc-submit/);
  assert.match(browserSource, /notify\(error\.message, "error"\)/);
  assert.match(html, /role="status" aria-live="polite"/);
});
