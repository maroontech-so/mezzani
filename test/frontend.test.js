import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const admin = fs.readFileSync(path.join(root, "public", "admin.html"), "utf8");
const adminScript = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-admin.js"), "utf8");
const institutionScript = fs.readFileSync(path.join(root, "public", "assets", "js", "institution-register.js"), "utf8");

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

test("homepage loads locally compiled utility CSS and optimised local images", () => {
  assert.match(html, /href="\/assets\/css\/tailwind\.css"/);
  assert.doesNotMatch(html, /cdn\.tailwindcss\.com/);
  assert.match(html, /\/assets\/images\/students\.webp/);
  assert.match(html, /\/assets\/images\/food\.webp/);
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
  for (const tab of ["overview","verifications","students","donations","payouts","finance","incidents","feedback"]) {
    assert.match(admin, new RegExp('data-tab="' + tab + '"'));
    assert.match(admin, new RegExp('id="view-' + tab + '"'));
  }
  assert.match(admin, /meza-admin\.js/);
  assert.match(adminScript, /\/admin\/dashboard/);
  assert.match(adminScript, /\/admin\/paylix\/payout-wallet\/topups/);
  assert.match(adminScript, /\/admin\/feedback/);
});

test("browser integration validates a six-digit institutional OTP", () => {
  const browserSource = fs.readFileSync(path.join(root,"public","assets","js","meza-backend.js"),"utf8");
  assert.ok(browserSource.includes("!/^\\d{6}$/.test"), "The frontend must validate exactly six digits.");
});


test("institution register loads independently of Firebase and exposes retry on API failure", () => {
  assert.match(html, /institution-register\.js/);
  assert.match(institutionScript, /fetch\("\/api\/institutions"/);
  assert.match(institutionScript, /Retry loading institutions/);
  assert.match(institutionScript, /does not yet have the institution-register API/);
  assert.doesNotMatch(institutionScript, /firebase|meza-backend\.js/i);
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.doesNotMatch(backendSource, /\nloadInstitutionRegister\(\);/);
});
