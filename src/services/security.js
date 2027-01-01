import crypto from "node:crypto";

function decodeKey(value, label) {
  const encoded = String(value || "").trim();
  if (!encoded) throw new Error(label + " is not configured.");

  let key;
  if (/^[a-f0-9]{64}$/i.test(encoded)) {
    // Support the common 32-byte hexadecimal representation (openssl rand -hex 32).
    key = Buffer.from(encoded, "hex");
  } else {
    // Accept standard base64 and URL-safe base64, but reject malformed or truncated values.
    const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw new Error(label + " must be a 32-byte key encoded as base64 or 64 hexadecimal characters.");
    }
    key = Buffer.from(base64, "base64");
    const canonicalInput = base64.replace(/=+$/, "");
    const canonicalOutput = key.toString("base64").replace(/=+$/, "");
    if (canonicalInput !== canonicalOutput) {
      throw new Error(label + " contains invalid base64 data.");
    }
  }

  if (key.length !== 32) {
    throw new Error(label + " must encode exactly 32 bytes (base64 or 64 hexadecimal characters).");
  }
  return key;
}

export function cryptoReadiness() {
  let piiEncryptionConfigured = false;
  try {
    decodeKey(process.env.PII_ENCRYPTION_KEY, "PII_ENCRYPTION_KEY");
    piiEncryptionConfigured = true;
  } catch {
    piiEncryptionConfigured = false;
  }
  const otpHmacConfigured = String(process.env.OTP_HMAC_SECRET || "").length >= 32;
  const identityHashConfigured = String(process.env.IDENTITY_HMAC_KEY || "").length >= 32;
  return { piiEncryptionConfigured, otpHmacConfigured, identityHashConfigured };
}

export function hmacHex(secret, value) {
  if (!secret) throw new Error("A cryptographic HMAC secret is not configured.");
  return crypto.createHmac("sha256", secret).update(value, "utf8").digest("hex");
}

export function hashRegistrationNumber(institutionCode, registrationNumber) {
  const normalized = String(registrationNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (normalized.length < 4) throw new Error("Registration number is not valid.");
  return hmacHex(process.env.IDENTITY_HMAC_KEY, institutionCode.toLowerCase() + ":" + normalized);
}

export function normalizeInstitutionalEmail(input, institution) {
  const email = String(input || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw Object.assign(new Error("Enter a valid institutional email address."), { status: 400, code: "INVALID_INSTITUTIONAL_EMAIL" });
  }
  const parts = email.split("@");
  const local = parts[0];
  const domain = parts[1];
  const publicDomains = new Set(["gmail.com","googlemail.com","yahoo.com","yahoo.co.uk","outlook.com","hotmail.com","live.com","icloud.com","me.com","proton.me","protonmail.com"]);
  if (publicDomains.has(domain)) throw Object.assign(new Error("Use your institution email address, not a public email account."), { status: 400, code: "PUBLIC_EMAIL_NOT_ALLOWED" });

  const approved = (institution.domains || []).some((base) => domain === base || domain.endsWith("." + base));
  if (!approved) throw Object.assign(new Error("This email domain is not on the approved institution list."), { status: 400, code: "INSTITUTION_EMAIL_DOMAIN_NOT_ALLOWED" });

  const plusAliasDomains = new Set((process.env.EMAIL_PLUS_ALIAS_DOMAINS || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean));
  const normalizedLocal = plusAliasDomains.has(domain) ? local.split("+")[0] : local;
  return { normalized: normalizedLocal + "@" + domain, domain };
}

export function encryptPII(plaintext) {
  const key = decodeKey(process.env.PII_ENCRYPTION_KEY, "PII_ENCRYPTION_KEY");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map((part) => part.toString("base64")).join(".");
}

export function decryptPII(value) {
  if (!value) return null;
  const key = decodeKey(process.env.PII_ENCRYPTION_KEY, "PII_ENCRYPTION_KEY");
  const parts = value.split(".");
  if (parts.length !== 3) throw new Error("Encrypted personal information has an invalid format.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(parts[0], "base64"));
  decipher.setAuthTag(Buffer.from(parts[1], "base64"));
  return Buffer.concat([decipher.update(Buffer.from(parts[2], "base64")), decipher.final()]).toString("utf8");
}

export function verifyPaylixCallback(rawBody, signatureHeader, secret) {
  const match = String(signatureHeader || "").match(/t=(\d+),v1=([a-f0-9]{64})/i);
  if (!match || !secret) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = crypto.createHmac("sha256", secret).update(String(timestamp) + ".").update(rawBody).digest();
  const received = Buffer.from(match[2], "hex");
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
}

export function signPaylixRequest(method, apiPath, idempotencyKey, body, secret) {
  if (!secret) return null;
  const timestamp = Math.floor(Date.now() / 1000);
  const message = [timestamp, method.toUpperCase(), apiPath, idempotencyKey, body].join(".");
  const signature = crypto.createHmac("sha256", secret).update(message).digest("hex");
  return "t=" + timestamp + ",v1=" + signature;
}

export function randomOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

export function normalizeKenyanPhone(input) {
  const digits = String(input || "").replace(/[^0-9]/g, "");
  let phone = digits;
  if (phone.startsWith("0")) phone = "254" + phone.slice(1);
  if (phone.startsWith("7") || phone.startsWith("1")) phone = "254" + phone;
  if (!/^254[17]\d{8}$/.test(phone)) {
    throw Object.assign(new Error("Enter a valid Kenyan mobile number, for example 0712 345 678."), { status: 400, code: "INVALID_MPESA_PHONE" });
  }
  return phone;
}

export function maskPhone(value) {
  const phone = String(value || "");
  return phone.length > 6 ? phone.slice(0, 5) + "••••" + phone.slice(-2) : "••••••";
}
