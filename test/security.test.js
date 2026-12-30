import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  normalizeInstitutionalEmail,
  normalizeKenyanPhone,
  hashRegistrationNumber,
  encryptPII,
  decryptPII,
  verifyPaylixCallback
} from "../src/services/security.js";

const institution = { domains: ["uonbi.ac.ke"] };

test("institution email accepts an approved nested subdomain", () => {
  const result = normalizeInstitutionalEmail("  Student@students.uonbi.ac.ke ", institution);
  assert.equal(result.normalized, "student@students.uonbi.ac.ke");
  assert.equal(result.domain, "students.uonbi.ac.ke");
});

test("institution email rejects public and lookalike domains", () => {
  assert.throws(() => normalizeInstitutionalEmail("person@gmail.com", institution));
  assert.throws(() => normalizeInstitutionalEmail("student@uonbi.ac.ke.attacker.test", institution));
});

test("plus addressing is preserved unless explicitly configured by institutional policy", () => {
  delete process.env.EMAIL_PLUS_ALIAS_DOMAINS;
  assert.equal(
    normalizeInstitutionalEmail("student+meza@uonbi.ac.ke", institution).normalized,
    "student+meza@uonbi.ac.ke"
  );
  process.env.EMAIL_PLUS_ALIAS_DOMAINS = "uonbi.ac.ke";
  assert.equal(
    normalizeInstitutionalEmail("student+meza@uonbi.ac.ke", institution).normalized,
    "student@uonbi.ac.ke"
  );
  delete process.env.EMAIL_PLUS_ALIAS_DOMAINS;
});

test("Kenyan phone numbers are normalised and validated", () => {
  assert.equal(normalizeKenyanPhone("0712 345 678"), "254712345678");
  assert.equal(normalizeKenyanPhone("+254 712 345 678"), "254712345678");
  assert.throws(() => normalizeKenyanPhone("020 123 4567"));
});

test("registration fingerprints are deterministic and institution scoped", () => {
  process.env.IDENTITY_HMAC_KEY = "meza-test-identity-secret";
  assert.equal(
    hashRegistrationNumber("uon", "S13/04521/23"),
    hashRegistrationNumber("uon", "s13-04521-23")
  );
  assert.notEqual(
    hashRegistrationNumber("uon", "S13/04521/23"),
    hashRegistrationNumber("ku", "S13/04521/23")
  );
});

test("PII encryption round-trips using AES-256-GCM", () => {
  process.env.PII_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const ciphertext = encryptPII("254712345678");
  assert.notEqual(ciphertext, "254712345678");
  assert.equal(decryptPII(ciphertext), "254712345678");
});

test("Paylix callback signature verifies raw bytes and rejects stale timestamps", () => {
  const secret = "whsec_meza_test";
  const body = Buffer.from('{"id":"evt_test","event":"transaction.completed"}');
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHmac("sha256", secret)
    .update(String(timestamp) + ".")
    .update(body)
    .digest("hex");

  assert.equal(
    verifyPaylixCallback(body, "t=" + timestamp + ",v1=" + signature, secret),
    true
  );

  const stale = timestamp - 600;
  const staleSignature = crypto.createHmac("sha256", secret)
    .update(String(stale) + ".")
    .update(body)
    .digest("hex");
  assert.equal(
    verifyPaylixCallback(body, "t=" + stale + ",v1=" + staleSignature, secret),
    false
  );
  assert.equal(
    verifyPaylixCallback(body, "t=" + timestamp + ",v1=" + "0".repeat(64), secret),
    false
  );
});

test("Paylix transaction status transitions are monotonic", async () => {
  const { resolveTransactionStatus } = await import("../src/routes/api.js");
  assert.equal(resolveTransactionStatus("completed","processing"),"completed");
  assert.equal(resolveTransactionStatus("completed","failed"),"completed");
  assert.equal(resolveTransactionStatus("completed","reversed"),"reversed");
  assert.equal(resolveTransactionStatus("failed","completed"),"failed");
  assert.equal(resolveTransactionStatus("pending_review","processing"),"pending_review");
  assert.equal(resolveTransactionStatus("processing","completed"),"completed");
});
