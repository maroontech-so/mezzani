import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

test("homepage inline JavaScript parses", () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\bsrc\s*=/.test(match[1]))
    .map((match) => match[2]);
  assert.ok(scripts.length > 0);
  for (const source of scripts) {
    assert.doesNotThrow(() => new Function(source));
  }
});

test("homepage has unique element IDs", () => {
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1]);
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  assert.deepEqual(duplicates, []);
});

test("homepage loads the real auth and payment integration module", () => {
  assert.match(html, /meza-backend\.js/);
  assert.match(html, /id="login-password"/);
  assert.match(html, /id="kyc-email-otp"/);
  assert.match(html, /id="kyc-document"/);
  assert.match(html, /id="kyc-adult"/);
  assert.doesNotMatch(html, /Demo code: 123456/);
  assert.doesNotMatch(html, /Scan Face ID \/ Fingerprint/);
});
