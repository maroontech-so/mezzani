import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import sharp from "sharp";
import { sendMail } from "./mailer.js";
import { query, withTransaction } from "../db/index.js";
import { encryptPII, decryptPII, hmacHex, randomOtp, hashRegistrationNumber, normalizeKenyanPhone } from "./security.js";

const execFileAsync = promisify(execFile);

export async function getInstitution(code) {
  const result = await query("SELECT * FROM institutions WHERE code=$1 AND active=TRUE", [code]);
  return result.rows[0] || null;
}


function signupTokenHash(token) {
  return hmacHex(process.env.OTP_HMAC_SECRET, "student-signup:" + String(token || ""));
}

async function deliverStudentSignupOtp(email, otp) {
  try {
    await sendMail({
      to: email,
      subject: "Verify your institutional email for Meza",
      text: "Your Meza signup verification code is " + otp + ". It expires in 10 minutes. Do not share this code with anyone.",
      html: "<p>Use this code to verify your institutional email for Meza:</p><p style=\"font-size:28px;font-weight:700;letter-spacing:6px\">" + otp + "</p><p>This code expires in 10 minutes. Do not share it with anyone.</p>"
    });
  } catch (error) {
    console.error("Student signup email delivery failed:", error.message);
    throw Object.assign(
      new Error(error.code === "EMAIL_NOT_CONFIGURED"
        ? "Institutional email verification is not configured. Add the Resend API key and verified sender to Render."
        : "Meza could not deliver the institutional verification code. Check the institutional address or contact support."),
      { status: error.status || 502, code: error.code || "EMAIL_DELIVERY_FAILED" }
    );
  }
}

export async function sendStudentSignupOtp(input, institution, requestMeta = {}) {
  if (!institution || !Array.isArray(institution.domains) || institution.domains.length === 0) {
    throw Object.assign(new Error("This institution does not yet have a verified institutional email domain in Meza's register. Contact support for an assisted review."), { status: 400, code: "INSTITUTION_EMAIL_NOT_SUPPORTED" });
  }
  const email = String(input.institutionalEmail || "").trim().toLowerCase();
  const emailHash = hmacHex(process.env.IDENTITY_HMAC_KEY, "institutional-email:" + email);
  const duplicate = await query(
    "SELECT id FROM users WHERE ((institutional_email_hash=$1 AND institutional_email_verified_at IS NOT NULL) OR (LOWER(email)=$2 AND firebase_email_verified_at IS NOT NULL)) AND ($3::text IS NULL OR firebase_uid<>$3) LIMIT 1",
    [emailHash, email, input.firebaseUid || null]
  );
  if (duplicate.rowCount) {
    throw Object.assign(new Error("A verified Meza account already uses this email address. Sign in to that account to continue."), { status: 409, code: "ACCOUNT_ALREADY_EXISTS" });
  }

  const recent = await query(
    "SELECT COUNT(*)::int AS count FROM student_signup_challenges WHERE email_hash=$1 AND created_at>NOW()-INTERVAL '15 minutes'",
    [emailHash]
  );
  if (Number(recent.rows[0]?.count || 0) >= 3) {
    throw Object.assign(new Error("Too many verification codes have been requested for this address. Try again in 15 minutes."), { status: 429, code: "RATE_LIMITED" });
  }
  if (requestMeta.ipHash) {
    const ipRecent = await query(
      "SELECT COUNT(*)::int AS count FROM student_signup_challenges WHERE request_ip_hash=$1 AND created_at>NOW()-INTERVAL '15 minutes'",
      [requestMeta.ipHash]
    );
    if (Number(ipRecent.rows[0]?.count || 0) >= 8) {
      throw Object.assign(new Error("Too many signup attempts have been made from this network. Try again later."), { status: 429, code: "RATE_LIMITED" });
    }
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const otp = randomOtp();
  const tokenHash = signupTokenHash(token);
  const otpHash = hmacHex(process.env.OTP_HMAC_SECRET, token + ":" + emailHash + ":" + otp);
  const details = {
    institutionCode: institution.code,
    institutionalEmail: email,
    declaredName: String(input.declaredName || "").trim(),
    age: Number(input.age),
    location: String(input.location || "").trim(),
    yearOfStudy: Number(input.yearOfStudy),
    phone: normalizeKenyanPhone(input.phone)
  };
  const inserted = await query(
    "INSERT INTO student_signup_challenges(token_hash,email_hash,email_ciphertext,institution_code,details_ciphertext,otp_hmac,firebase_uid,request_ip_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW()+INTERVAL '10 minutes') RETURNING id",
    [tokenHash, emailHash, encryptPII(email), institution.code, encryptPII(JSON.stringify(details)), otpHash, input.firebaseUid || null, requestMeta.ipHash || null]
  );
  try {
    await deliverStudentSignupOtp(email, otp);
  } catch (error) {
    await query("UPDATE student_signup_challenges SET consumed_at=NOW() WHERE id=$1", [inserted.rows[0].id]).catch(() => {});
    throw error;
  }
  return {
    sent: true,
    signupToken: token,
    email: email.replace(/^(.).+(@.*)$/, "$1••••$2"),
    accountEmail: email,
    expiresInSeconds: 600
  };
}

export async function createFirebaseStudentSignupChallenge(input, institution, requestMeta = {}) {
  if (!institution || !Array.isArray(institution.domains) || institution.domains.length === 0) {
    throw Object.assign(new Error("This institution does not yet have a verified institutional email domain in Meza's register."), { status: 400, code: "INSTITUTION_EMAIL_NOT_SUPPORTED" });
  }

  const email = String(input.institutionalEmail || "").trim().toLowerCase();
  const firebaseEmail = String(input.firebaseEmail || "").trim().toLowerCase();
  const firebaseUid = String(input.firebaseUid || "").trim();
  if (!firebaseUid || !firebaseEmail || firebaseEmail !== email) {
    throw Object.assign(new Error("Sign in with the same institutional email address you entered for student verification."), { status: 403, code: "SIGNUP_EMAIL_MISMATCH" });
  }

  const emailHash = hmacHex(process.env.IDENTITY_HMAC_KEY, "institutional-email:" + email);
  const duplicate = await query(
    "SELECT id FROM users WHERE ((institutional_email_hash=$1 AND institutional_email_verified_at IS NOT NULL) OR (LOWER(email)=$2 AND firebase_email_verified_at IS NOT NULL)) AND firebase_uid<>$3 LIMIT 1",
    [emailHash, email, firebaseUid]
  );
  if (duplicate.rowCount) {
    throw Object.assign(new Error("A verified Meza account already uses this institutional email. Sign in to that account instead."), { status: 409, code: "ACCOUNT_ALREADY_EXISTS" });
  }

  const recent = await query(
    "SELECT COUNT(*)::int AS count FROM student_signup_challenges WHERE email_hash=$1 AND created_at>NOW()-INTERVAL '15 minutes'",
    [emailHash]
  );
  if (Number(recent.rows[0]?.count || 0) >= 3) {
    throw Object.assign(new Error("Too many verification attempts have been started for this address. Try again in 15 minutes."), { status: 429, code: "RATE_LIMITED" });
  }
  if (requestMeta.ipHash) {
    const ipRecent = await query(
      "SELECT COUNT(*)::int AS count FROM student_signup_challenges WHERE request_ip_hash=$1 AND created_at>NOW()-INTERVAL '15 minutes'",
      [requestMeta.ipHash]
    );
    if (Number(ipRecent.rows[0]?.count || 0) >= 8) {
      throw Object.assign(new Error("Too many signup attempts have been made from this network. Try again later."), { status: 429, code: "RATE_LIMITED" });
    }
  }

  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = signupTokenHash(token);
  const details = {
    institutionCode: institution.code,
    institutionalEmail: email,
    declaredName: String(input.declaredName || "").trim(),
    age: Number(input.age),
    location: String(input.location || "").trim(),
    yearOfStudy: Number(input.yearOfStudy),
    phone: normalizeKenyanPhone(input.phone)
  };

  await query(
    "UPDATE student_signup_challenges SET consumed_at=NOW() WHERE email_hash=$1 AND verification_method='firebase' AND consumed_at IS NULL AND verified_at IS NULL",
    [emailHash]
  );
  await query(
    "INSERT INTO student_signup_challenges(token_hash,email_hash,email_ciphertext,institution_code,details_ciphertext,otp_hmac,verification_method,request_ip_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,'firebase',$7,NOW()+INTERVAL '24 hours')",
    [
      tokenHash,
      emailHash,
      encryptPII(email),
      institution.code,
      encryptPII(JSON.stringify(details)),
      hmacHex(process.env.OTP_HMAC_SECRET, "firebase-email-verification:" + token),
      requestMeta.ipHash || null
    ]
  );

  return {
    sent: true,
    verificationMethod: "firebase",
    signupToken: token,
    email: email.replace(/^(.).+(@.*)$/, "$1••••$2"),
    expiresInSeconds: 86400
  };
}

export async function confirmFirebaseStudentSignupEmail(token, firebaseUser) {
  if (!token || String(token).length < 40) {
    throw Object.assign(new Error("Your student signup session is missing. Return to your details and request a new verification link."), { status: 400, code: "SIGNUP_SESSION_REQUIRED" });
  }
  if (firebaseUser?.email_verified !== true) {
    throw Object.assign(new Error("Open the verification link sent by Firebase, then return here and continue."), { status: 403, code: "FIREBASE_EMAIL_NOT_VERIFIED" });
  }

  const result = await query(
    "SELECT * FROM student_signup_challenges WHERE token_hash=$1 AND consumed_at IS NULL AND verification_method='firebase' LIMIT 1",
    [signupTokenHash(token)]
  );
  const challenge = result.rows[0];
  if (!challenge || new Date(challenge.expires_at) <= new Date()) {
    throw Object.assign(new Error("This student signup session has expired. Return to your details and request a new verification link."), { status: 410, code: "SIGNUP_SESSION_EXPIRED" });
  }

  const details = JSON.parse(decryptPII(challenge.details_ciphertext));
  const authEmail = String(firebaseUser?.email || "").trim().toLowerCase();
  if (!authEmail || authEmail !== details.institutionalEmail) {
    throw Object.assign(new Error("The signed-in Firebase account must use the same institutional email address you entered for student verification."), { status: 403, code: "SIGNUP_EMAIL_MISMATCH" });
  }

  if (!challenge.verified_at) {
    await query(
      "UPDATE student_signup_challenges SET verified_at=NOW(),expires_at=NOW()+INTERVAL '24 hours' WHERE id=$1 AND verified_at IS NULL AND consumed_at IS NULL",
      [challenge.id]
    );
  }

  return {
    verified: true,
    verificationMethod: "firebase",
    institutionCode: challenge.institution_code,
    email: details.institutionalEmail,
    details: {
      institutionCode: challenge.institutionCode,
      institutionalEmail: details.institutionalEmail,
      declaredName: details.declaredName,
      age: details.age,
      location: details.location,
      yearOfStudy: details.yearOfStudy,
      phone: details.phone
    }
  };
}

export async function confirmStudentSignupOtp(token, otp, firebaseUid = null) {
  const tokenHash = signupTokenHash(token);
  const result = await query(
    "SELECT * FROM student_signup_challenges WHERE token_hash=$1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [tokenHash]
  );
  const challenge = result.rows[0];
  if (firebaseUid && challenge?.firebase_uid !== firebaseUid) {
    throw Object.assign(new Error("This verification code belongs to a different signup session. Sign in to the same registration session and try again."), { status: 403, code: "SIGNUP_SESSION_MISMATCH" });
  }
  if (challenge && challenge.verification_method !== "otp") {
    throw Object.assign(new Error("This signup session uses Firebase email-link verification, not a one-time code."), { status: 409, code: "VERIFICATION_METHOD_MISMATCH" });
  }
  if (!challenge || new Date(challenge.expires_at) <= new Date()) {
    throw Object.assign(new Error("This signup verification session has expired. Return to your details and request a new code."), { status: 410, code: "SIGNUP_SESSION_EXPIRED" });
  }
  if (challenge.verified_at) {
    const details = JSON.parse(decryptPII(challenge.details_ciphertext));
    return { verified: true, institutionCode: challenge.institution_code, email: details.institutionalEmail };
  }
  if (challenge.attempts >= 5) {
    throw Object.assign(new Error("This code has reached its attempt limit. Request a new verification code."), { status: 429, code: "OTP_ATTEMPT_LIMIT" });
  }
  const candidate = hmacHex(process.env.OTP_HMAC_SECRET, String(token) + ":" + challenge.email_hash + ":" + String(otp || ""));
  const received = Buffer.from(challenge.otp_hmac, "hex");
  const expected = Buffer.from(candidate, "hex");
  const valid = received.length === expected.length && crypto.timingSafeEqual(received, expected);
  if (!valid) {
    await query("UPDATE student_signup_challenges SET attempts=attempts+1 WHERE id=$1", [challenge.id]);
    throw Object.assign(new Error("That verification code is incorrect. Check the email and try again."), { status: 400, code: "INVALID_OTP" });
  }
  await query(
    "UPDATE student_signup_challenges SET verified_at=NOW(),expires_at=NOW()+INTERVAL '24 hours' WHERE id=$1 AND verified_at IS NULL",
    [challenge.id]
  );
  const details = JSON.parse(decryptPII(challenge.details_ciphertext));
  return { verified: true, institutionCode: challenge.institution_code, email: details.institutionalEmail };
}


export async function completeStudentSignupFromOtp(token, firebaseUser, consentMeta = {}) {
  if (!token || String(token).length < 40) {
    throw Object.assign(new Error("Your verified signup session is missing. Request a new institutional email code."), { status: 400, code: "SIGNUP_SESSION_REQUIRED" });
  }
  const tokenHash = signupTokenHash(token);
  return withTransaction(async (client) => {
    const challengeResult = await client.query(
      "SELECT * FROM student_signup_challenges WHERE token_hash=$1 AND verification_method='otp' AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at>NOW() FOR UPDATE",
      [tokenHash]
    );
    const challenge = challengeResult.rows[0];
    if (!challenge || !challenge.firebase_uid || challenge.firebase_uid !== firebaseUser?.uid) {
      throw Object.assign(new Error("Your email verification session is missing, expired or belongs to another account. Request a new code."), { status: 403, code: "SIGNUP_SESSION_INVALID" });
    }
    const details = JSON.parse(decryptPII(challenge.details_ciphertext));
    const email = String(firebaseUser?.email || "").trim().toLowerCase();
    if (!email || email !== details.institutionalEmail) {
      throw Object.assign(new Error("Link the same institutional email address that received the verification code."), { status: 403, code: "SIGNUP_EMAIL_MISMATCH" });
    }
    const userResult = await client.query(
      "SELECT id,verification_status,verified_until,institution_code,institutional_email_verified_at,profile_completed_at FROM users WHERE firebase_uid=$1 FOR UPDATE",
      [firebaseUser.uid]
    );
    const user = userResult.rows[0];
    const applicationResult = user ? await client.query(
      "SELECT status FROM verification_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
      [user.id]
    ) : { rows: [] };
    const applicationStatus = applicationResult.rows[0]?.status || null;
    const kycApproved = user?.verification_status === "approved" &&
      user.verified_until && new Date(user.verified_until) > new Date() &&
      applicationStatus === "approved";
    const kycPendingReview = user?.verification_status === "pending_manual_review" &&
      applicationStatus === "pending_manual_review";
    if (!user || (!kycApproved && !kycPendingReview)) {
      throw Object.assign(new Error("Your student ID application must be received and remain eligible for review before account creation can finish."), { status: 403, code: "STUDENT_KYC_NOT_READY" });
    }
    if (String(user.institution_code) !== String(challenge.institution_code)) {
      throw Object.assign(new Error("Your verified institution does not match the email verification request."), { status: 409, code: "SIGNUP_INSTITUTION_MISMATCH" });
    }
    const update = await client.query(
      "UPDATE users SET email=$1,institutional_email_verified_at=COALESCE(institutional_email_verified_at,NOW()),profile_completed_at=CASE WHEN $3 THEN COALESCE(profile_completed_at,NOW()) ELSE profile_completed_at END,updated_at=NOW() WHERE id=$2 RETURNING profile_completed_at",
      [email, user.id, Boolean(kycApproved)]
    );
    const registrationComplete = Boolean(kycApproved && update.rows[0]?.profile_completed_at);
    await client.query(
      "INSERT INTO privacy_consents(user_id,purpose,policy_version,accepted,accepted_at,ip_hash,user_agent) VALUES($1,'terms_of_service',$2,TRUE,NOW(),$3,$4),($1,'account_privacy',$5,TRUE,NOW(),$3,$4)",
      [user.id, "meza-terms-v1", consentMeta.ipHash || null, String(consentMeta.userAgent || "").slice(0, 300), "meza-privacy-v2"]
    );
    await client.query("UPDATE student_signup_challenges SET consumed_at=NOW() WHERE id=$1 AND consumed_at IS NULL", [challenge.id]);
    return {
      completed: true,
      registrationComplete,
      email,
      institutionCode: user.institution_code,
      verificationStatus: user.verification_status
    };
  });
}

export async function getVerifiedStudentSignupSession(token, firebaseUser, body) {
  if (!token || String(token).length < 40) {
    throw Object.assign(new Error("Your verified signup session is missing. Restart student registration."), { status: 400, code: "SIGNUP_SESSION_REQUIRED" });
  }
  const tokenHash = signupTokenHash(token);
  const result = await query(
    "SELECT * FROM student_signup_challenges WHERE token_hash=$1 AND verified_at IS NOT NULL AND consumed_at IS NULL AND expires_at>NOW() LIMIT 1",
    [tokenHash]
  );
  const session = result.rows[0];
  if (!session) {
    throw Object.assign(new Error("Your verified signup session has expired or has already been used. Start registration again."), { status: 410, code: "SIGNUP_SESSION_EXPIRED" });
  }
  const details = JSON.parse(decryptPII(session.details_ciphertext));
  const authEmail = String(firebaseUser?.email || "").trim().toLowerCase();
  if (!firebaseUser?.phone_number) {
    throw Object.assign(new Error("Verify your phone number with the Firebase SMS code before submitting your student application."), { status: 403, code: "SIGNUP_PHONE_NOT_VERIFIED" });
  }
  let phone;
  try {
    phone = normalizeKenyanPhone(firebaseUser.phone_number);
  } catch {
    throw Object.assign(new Error("Firebase has not confirmed a valid mobile number for this account. Request a new SMS code."), { status: 403, code: "SIGNUP_PHONE_NOT_VERIFIED" });
  }
  const submittedPhone = normalizeKenyanPhone(body.phone || "");
  const same = (left, right) => String(left ?? "").trim().toLowerCase() === String(right ?? "").trim().toLowerCase();

  if (!authEmail || authEmail !== details.institutionalEmail) {
    throw Object.assign(new Error("The Firebase account email must be the same institutional email address you verified."), { status: 403, code: "SIGNUP_EMAIL_MISMATCH" });
  }
  if (!phone || phone !== submittedPhone || phone !== details.phone) {
    throw Object.assign(new Error("Verify the same phone number entered during signup using the SMS code."), { status: 403, code: "SIGNUP_PHONE_NOT_VERIFIED" });
  }
  if (
    session.institution_code !== body.institution_code ||
    !same(details.declaredName, body.declared_name) ||
    Number(details.age) !== Number(body.age) ||
    !same(details.location, body.location) ||
    Number(details.yearOfStudy) !== Number(body.year_of_study)
  ) {
    throw Object.assign(new Error("The submitted student details no longer match the details verified at the start of signup. Return to the registration form and check them."), { status: 409, code: "SIGNUP_DETAILS_MISMATCH" });
  }
  return {
    id: session.id,
    institutionCode: session.institution_code,
    email: details.institutionalEmail,
    emailHash: session.email_hash,
    emailCiphertext: session.email_ciphertext,
    verificationMethod: session.verification_method || "otp",
    details
  };
}

export async function sendInstitutionalOtp(user, email, institution) {
  const normalized = String(email || "").trim().toLowerCase();
  const emailHash = hmacHex(process.env.IDENTITY_HMAC_KEY, "institutional-email:" + normalized);
  const duplicate = await query(
    "SELECT id FROM users WHERE id<>$2 AND ((institutional_email_hash=$1 AND institutional_email_verified_at IS NOT NULL) OR (LOWER(email)=$3 AND firebase_email_verified_at IS NOT NULL)) LIMIT 1",
    [emailHash, user.id, normalized]
  );
  if (duplicate.rowCount) {
    const error = new Error("This institutional email is verified on another Meza account. Sign in to that account instead.");
    error.status = 409;
    error.code = "ACCOUNT_ALREADY_EXISTS";
    throw error;
  }

  const recent = await query("SELECT COUNT(*)::int AS count FROM email_otp_challenges WHERE user_id=$1 AND created_at > NOW() - INTERVAL '15 minutes'", [user.id]);
  if (recent.rows[0].count >= 3) {
    const error = new Error("Too many verification codes requested. Try again in 15 minutes.");
    error.status = 429;
    throw error;
  }

  const otp = randomOtp();
  const otpHash = hmacHex(process.env.OTP_HMAC_SECRET, user.id + ":" + emailHash + ":" + otp);
  await query(
    "INSERT INTO email_otp_challenges(user_id,email_hash,institution_code,otp_hmac,expires_at) VALUES($1,$2,$3,$4,NOW()+INTERVAL '10 minutes')",
    [user.id, emailHash, institution.code, otpHash]
  );

  try {
    await sendMail({
      to: email,
      subject: "Your Meza student verification code",
      text: "Your Meza verification code is " + otp + ". It expires in 10 minutes. Do not share this code with anyone.",
      html: "<p>Your Meza verification code is:</p><p style=\"font-size:28px;font-weight:700;letter-spacing:6px\">" + otp + "</p><p>This code expires in 10 minutes. Do not share it with anyone.</p>"
    });
  } catch (error) {
    console.error("Institutional email delivery failed:", error.message);
    throw Object.assign(
      new Error(error.code === "EMAIL_NOT_CONFIGURED"
        ? "Email delivery is not configured. Add RESEND_API_KEY and RESEND_FROM to Render."
        : "We could not send the verification email. Confirm the verified sender domain and email provider configuration, then try again."),
      { status: error.status || 502, code: error.code || "EMAIL_DELIVERY_FAILED" }
    );
  }
  return { sent: true, email: email.replace(/^(.).+(@.*)$/, "$1••••$2"), expiresInSeconds: 600 };
}

export async function confirmInstitutionalOtp(user, email, institutionCode, otp) {
  const institution = await getInstitution(institutionCode);
  if (!institution) throw Object.assign(new Error("Choose a recognised institution."), { status: 400 });
  const normalized = String(email || "").trim().toLowerCase();
  const emailHash = hmacHex(process.env.IDENTITY_HMAC_KEY, "institutional-email:" + normalized);
  const result = await query(
    "SELECT * FROM email_otp_challenges WHERE user_id=$1 AND email_hash=$2 AND institution_code=$3 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    [user.id, emailHash, institutionCode]
  );
  const challenge = result.rows[0];
  if (!challenge || new Date(challenge.expires_at) <= new Date()) {
    throw Object.assign(new Error("The verification code has expired. Request a new one."), { status: 400 });
  }
  if (challenge.attempts >= 5) throw Object.assign(new Error("This code has reached its attempt limit. Request a new code."), { status: 429 });

  const candidate = hmacHex(process.env.OTP_HMAC_SECRET, user.id + ":" + emailHash + ":" + String(otp || ""));
  const valid = crypto.timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(challenge.otp_hmac, "hex"));
  if (!valid) {
    await query("UPDATE email_otp_challenges SET attempts=attempts+1 WHERE id=$1", [challenge.id]);
    throw Object.assign(new Error("That verification code is incorrect."), { status: 400 });
  }

  try {
    await withTransaction(async (client) => {
      const duplicate = await client.query(
        "SELECT id FROM users WHERE id<>$2 AND ((institutional_email_hash=$1 AND institutional_email_verified_at IS NOT NULL) OR (LOWER(email)=$3 AND firebase_email_verified_at IS NOT NULL)) LIMIT 1",
        [emailHash, user.id, normalized]
      );
      if (duplicate.rowCount) {
        throw Object.assign(
          new Error("This institutional email is verified on another Meza account. Sign in to that account instead."),
          { status: 409, code: "ACCOUNT_ALREADY_EXISTS" }
        );
      }
      await client.query("UPDATE email_otp_challenges SET consumed_at=NOW() WHERE id=$1", [challenge.id]);
      await client.query(
        "UPDATE users SET institutional_email_ciphertext=$1,institutional_email_hash=$2,institutional_domain=$3,institutional_email_verified_at=NOW(),institution_code=$4,verification_status=CASE WHEN verification_status IN ('pending_manual_review','approved','rejected') THEN verification_status ELSE 'email_verified' END,updated_at=NOW() WHERE id=$5",
        [encryptPII(normalized), emailHash, normalized.split("@")[1], institutionCode, user.id]
      );
    });
  } catch (error) {
    if (error?.code === "23505" && error?.constraint === "users_verified_institutional_email_hash_uidx") {
      throw Object.assign(
        new Error("This institutional email was just verified on another Meza account. Sign in to that account instead."),
        { status: 409, code: "ACCOUNT_ALREADY_EXISTS" }
      );
    }
    throw error;
  }
  return { verified: true, institution: institution.name };
}

function similarity(a, b) {
  const left = String(a || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const right = String(b || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!left || !right) return 0;
  const row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const old = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (left[i - 1] === right[j - 1] ? 0 : 1));
      previous = old;
    }
  }
  return 1 - row[right.length] / Math.max(left.length, right.length);
}

function isSupportedImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const webp = buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
  return jpeg || png || webp;
}

function isSupportedPdf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  if (buffer.toString("ascii", 0, 5) !== "%PDF-") return false;
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048));
  return tail.includes(Buffer.from("%%EOF"));
}

async function runOcr(filePath) {
  const lang = process.env.TESSERACT_LANG || "eng";
  const result = await execFileAsync("tesseract", [filePath, "stdout", "-l", lang, "--psm", "6"], { timeout: 25000, maxBuffer: 2 * 1024 * 1024 });
  return String(result.stdout || "");
}

function normalizeOcrText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function evaluateOcr(text, declaredName, institution, registrationNumber) {
  const rawText = String(text || "");
  const normalizedText = normalizeOcrText(rawText);
  const compactText = normalizedText.replace(/[^a-z0-9]/g, "");
  const targetTokens = normalizeOcrText(declaredName).split(" ").filter((token) => token.length > 1);
  const ocrTokens = new Set(normalizedText.split(" ").filter(Boolean));
  let matchedNameTokens = 0;
  for (const target of targetTokens) {
    const matched = [...ocrTokens].some((candidate) => {
      if (candidate === target) return true;
      return Math.min(candidate.length, target.length) >= 4 && similarity(candidate, target) >= 0.8;
    });
    if (matched) matchedNameTokens += 1;
  }
  const nameScore = targetTokens.length ? matchedNameTokens / targetTokens.length : 0;
  const institutionCandidates = [institution?.name, ...(institution?.aliases || [])]
    .map(normalizeOcrText)
    .filter(Boolean);
  const institutionFound = institutionCandidates.some((candidate) => normalizedText.includes(candidate));
  const registrationNormalized = String(registrationNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const regPresent = registrationNormalized.length >= 4 && compactText.toUpperCase().includes(registrationNormalized);
  const year = new Date().getFullYear();
  const yearFound = normalizedText.includes(String(year)) || normalizedText.includes(String(year + 1));
  const reasons = [];
  if (nameScore < 0.5 || matchedNameTokens === 0) reasons.push("name_not_confidently_matched");
  if (!institutionFound) reasons.push("institution_name_not_found");
  if (!regPresent) reasons.push("registration_number_not_confirmed");
  if (!yearFound) reasons.push("current_academic_year_not_found");

  // 50% of the declared name tokens is enough when one token is confidently
  // read, but the active institution's verified name and student number must match.
  const passed = targetTokens.length > 0 && matchedNameTokens > 0 &&
    nameScore >= 0.5 && institutionFound && regPresent;
  return {
    outcome: passed ? "likely_match" : "uncertain_match",
    confidence: Math.round(nameScore * 100),
    matchedNameTokens,
    totalNameTokens: targetTokens.length,
    institutionFound,
    registrationNumberFound: regPresent,
    reasons,
    passed
  };
}

export async function submitStudentVerification(user, input, file, requestMeta = {}) {
  const storageProvider = String(process.env.KYC_STORAGE_PROVIDER || "database").trim().toLowerCase();
  const databaseStorage = storageProvider === "database";
  const filesystemStorage = storageProvider === "filesystem" && process.env.KYC_STORAGE_DURABLE === "true" && Boolean(process.env.KYC_STORAGE_DIR);
  if (!databaseStorage && !filesystemStorage) {
    throw Object.assign(new Error("Student document storage is not safely configured. Set KYC_STORAGE_PROVIDER=database or configure a durable encrypted filesystem volume."), { status: 503, code: "KYC_STORAGE_NOT_DURABLE" });
  }
  if (!file?.buffer) throw Object.assign(new Error("Upload a student ID image or PDF document."), { status: 400 });
  if (file.size > 5 * 1024 * 1024) throw Object.assign(new Error("The document must not exceed 5 MB."), { status: 400 });
  const isPdf = isSupportedPdf(file.buffer);
  const isImage = isSupportedImage(file.buffer);
  if (!isPdf && !isImage) {
    throw Object.assign(new Error("Upload a genuine JPEG, PNG, WebP or PDF document. The file content must match its format."), { status: 400, code: "UNSUPPORTED_KYC_DOCUMENT" });
  }
  if (String(input.consent_accepted) !== "true") throw Object.assign(new Error("You must accept the document-processing privacy notice before uploading."), { status: 400 });
  if (String(input.is_adult) !== "true") throw Object.assign(new Error("Applicants under 18 cannot be processed until Meza has a verified guardian-consent workflow."), { status: 403 });
  if (!["student_id","portal_header"].includes(input.document_type)) throw Object.assign(new Error("Choose a supported document type."), { status: 400 });

  const institution = await getInstitution(input.institution_code);
  if (!institution) throw Object.assign(new Error("The selected institution is not recognised."), { status: 400 });
  const manualReview = String(input.manual_email_review) === "true";
  const signupSession = input.signup_session || null;
  if (signupSession && String(signupSession.institutionCode) !== String(institution.code)) {
    throw Object.assign(new Error("The selected institution does not match the verified signup session."), { status: 409 });
  }
  if (manualReview) {
    if ((institution.domains || []).length > 0) {
      throw Object.assign(new Error("This institution has a verified email domain. Complete institutional email verification instead."), { status: 403 });
    }
    if (user.institutional_email_verified_at && String(user.institution_code) !== String(input.institution_code)) {
      throw Object.assign(new Error("Your existing verified institution does not match this application."), { status: 409 });
    }
  } else if (!signupSession) {
    if (!user.institutional_email_verified_at) throw Object.assign(new Error("Verify your institutional email before submitting student evidence."), { status: 409 });
    if (String(user.institution_code) !== String(input.institution_code)) throw Object.assign(new Error("The institution must match the verified institutional email."), { status: 400 });
  }
  const age = input.age === undefined || input.age === null || input.age === "" ? null : Number(input.age);
  const location = input.location === undefined ? null : String(input.location || "").trim();
  const yearOfStudy = input.year_of_study === undefined || input.year_of_study === null || input.year_of_study === "" ? null : Number(input.year_of_study);
  if (signupSession && (!Number.isInteger(age) || age < 18 || age > 100 || !location || location.length < 2 || location.length > 120 || !Number.isInteger(yearOfStudy) || yearOfStudy < 1 || yearOfStudy > 12)) {
    throw Object.assign(new Error("Your age, location and year of study are required and must be valid."), { status: 400 });
  }
  const registrationNumber = String(input.registration_number || "").trim();
  const declaredName = String(input.declared_name || user.display_name || "").trim();
  if (registrationNumber.length < 4 || registrationNumber.length > 80) throw Object.assign(new Error("Enter a valid registration number."), { status: 400 });
  if (declaredName.length < 3 || declaredName.length > 150) throw Object.assign(new Error("Enter your name as it appears on your student record."), { status: 400 });

  const mimeType = isPdf ? "application/pdf" : "image/jpeg";
  let processed;
  if (isPdf) {
    // PDFs are retained as-is and sent for manual review; no PDF parser or OCR engine
    // is run against an untrusted uploaded PDF on the application server.
    processed = file.buffer;
  } else {
    try {
      processed = await sharp(file.buffer, { failOn: "error" })
        .rotate()
        .resize({ width: 2200, height: 2200, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 82, mozjpeg: true })
        .toBuffer();
    } catch {
      throw Object.assign(new Error("The uploaded image could not be decoded. Try a clearer JPEG, PNG or WebP image."), { status: 400 });
    }
  }

  const fingerprint = hashRegistrationNumber(institution.code, registrationNumber);
  const storageRoot = process.env.KYC_STORAGE_DIR || path.resolve(".private/kyc");
  await fs.mkdir(storageRoot, { recursive: true, mode: 0o700 });
  const storageKey = crypto.randomUUID() + (isPdf ? ".pdf.enc" : ".jpg.enc");
  const storagePath = path.join(storageRoot, storageKey);
  const temporaryOcrPath = path.join(storageRoot, crypto.randomUUID() + ".ocr.jpg");

  let ocrText = "";
  let ocrOutcome = isPdf
    ? { outcome: "pdf_manual_review", confidence: 0, reasons: ["pdf_requires_manual_review"], passed: false }
    : { outcome: "ocr_unavailable", confidence: 0, reasons: ["ocr_unavailable"], passed: false };
  if (!isPdf) {
    try {
      await fs.writeFile(temporaryOcrPath, processed, { mode: 0o600, flag: "wx" });
      ocrText = await runOcr(temporaryOcrPath);
      ocrOutcome = evaluateOcr(ocrText, declaredName, institution, registrationNumber);
    } catch (error) {
      console.warn("Tesseract could not process this submission:", error.message);
    } finally {
      await fs.unlink(temporaryOcrPath).catch(() => {});
    }
  }

  // The persistent copy is encrypted; temporary plaintext OCR files are removed immediately.
  const encryptedDocument = encryptPII(processed.toString("base64"));
  if (filesystemStorage) {
    await fs.writeFile(storagePath, encryptedDocument, { encoding: "utf8", mode: 0o600, flag: "wx" });
  }

  const preEmailOtp = input.pre_email_otp === true || String(input.pre_email_otp) === "true";
  const autoApprove = !manualReview && process.env.OCR_AUTO_APPROVE === "true" && ocrOutcome.passed;
  const verificationMethod = manualReview ? "manual_institution_review" : signupSession?.verificationMethod === "firebase" ? "institutional_email_firebase" : "institutional_email_otp";
  const validityMonths = Number(institution.verification_validity_months || process.env.VERIFICATION_VALIDITY_MONTHS || 6);
  const verifiedUntil = new Date();
  verifiedUntil.setMonth(verifiedUntil.getMonth() + Math.max(1, Math.min(12, validityMonths)));
  const status = autoApprove ? "approved" : "pending_manual_review";
  let requestId;

  try {
    requestId = await withTransaction(async (client) => {
      const inserted = await client.query(
        "INSERT INTO verification_requests(user_id,institution_code,identity_fingerprint,declared_name,document_type,verification_method,status,ocr_outcome,ocr_confidence,ocr_reason_codes,consent_policy_version,consent_accepted_at,is_adult,verified_until,reviewed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),TRUE,$12,CASE WHEN $7='approved' THEN NOW() ELSE NULL END) RETURNING id",
        [user.id, institution.code, fingerprint, declaredName, input.document_type, verificationMethod, status, ocrOutcome.outcome, ocrOutcome.confidence, JSON.stringify(ocrOutcome.reasons), input.consent_version || "meza-privacy-v1", autoApprove ? verifiedUntil : null]
      );
      const id = inserted.rows[0].id;
      await client.query(
        "INSERT INTO privacy_consents(user_id,purpose,policy_version,accepted,accepted_at,ip_hash,user_agent) VALUES($1,'student_document_verification',$2,TRUE,NOW(),$3,$4)",
        [user.id, input.consent_version || "meza-privacy-v1", requestMeta.ipHash || null, String(requestMeta.userAgent || "").slice(0, 300)]
      );
      if (!autoApprove) {
        await client.query(
          "INSERT INTO verification_documents(request_id,storage_key,mime_type,byte_size,purge_after,storage_ciphertext) VALUES($1,$2,$3,$4,NOW()+INTERVAL '7 days',$5)",
          [id, storageKey, mimeType, processed.length, databaseStorage ? encryptedDocument : null]
        );
      }
      await client.query(
        "UPDATE users SET institution_code=$1,phone_ciphertext=$2,verification_status=$3,verified_at=CASE WHEN $3='approved' THEN NOW() ELSE verified_at END,verified_until=CASE WHEN $3='approved' THEN $4::timestamptz ELSE NULL END,age=COALESCE($6,age),location=COALESCE($7,location),year_of_study=COALESCE($8,year_of_study),institutional_email_ciphertext=COALESCE($9,institutional_email_ciphertext),institutional_email_hash=COALESCE($10,institutional_email_hash),institutional_domain=COALESCE($11,institutional_domain),institutional_email_verified_at=CASE WHEN $12 THEN COALESCE(institutional_email_verified_at,NOW()) ELSE institutional_email_verified_at END,phone_verified_at=CASE WHEN $14 THEN NOW() ELSE phone_verified_at END,display_name=COALESCE($13,display_name),gender_ciphertext=COALESCE($15,gender_ciphertext),address_ciphertext=COALESCE($16,address_ciphertext),updated_at=NOW() WHERE id=$5",
        [
          institution.code,
          input.phone ? input.phone_ciphertext : user.phone_ciphertext,
          status,
          autoApprove ? verifiedUntil : null,
          user.id,
          age,
          location,
          yearOfStudy,
          signupSession?.emailCiphertext || null,
          signupSession?.emailHash || null,
          signupSession?.email ? signupSession.email.split("@")[1] : null,
          Boolean(signupSession && !preEmailOtp),
          declaredName,
          Boolean(input.phone_verified),
          input.gender ? encryptPII(input.gender) : null,
          input.address ? encryptPII(input.address) : null
        ]
      );
      if (signupSession?.id) {
        const consumed = await client.query(
          "UPDATE student_signup_challenges SET consumed_at=NOW() WHERE id=$1 AND consumed_at IS NULL AND verified_at IS NOT NULL AND expires_at>NOW() RETURNING id",
          [signupSession.id]
        );
        if (!consumed.rowCount) {
          throw Object.assign(new Error("This signup session has already been completed or has expired. Sign in and contact support if the problem continues."), { status: 409, code: "SIGNUP_SESSION_ALREADY_USED" });
        }
      }
      return id;
    });
  } catch (error) {
    if (filesystemStorage) await fs.unlink(storagePath).catch(() => {});
    if (error.code === "23505") throw Object.assign(new Error("This student registration identity is already linked to an active Meza verification request."), { status: 409 });
    throw error;
  }

  if (autoApprove && filesystemStorage) await fs.unlink(storagePath).catch(() => {});
  return {
    requestId,
    status,
    ocrOutcome: ocrOutcome.outcome,
    confidence: ocrOutcome.confidence,
    reasons: ocrOutcome.reasons,
    verificationMethod,
    verifiedUntil: autoApprove ? verifiedUntil.toISOString() : null
  };
}

export async function autoApprovePendingStudentVerification(userId) {
  if (process.env.OCR_AUTO_APPROVE !== "true") return null;

  return withTransaction(async (client) => {
    const pending = await client.query(
      "SELECT r.id,r.institution_code,i.verification_validity_months FROM verification_requests r JOIN institutions i ON i.code=r.institution_code WHERE r.user_id=$1 AND r.status='pending_manual_review' AND r.verification_method<>'manual_institution_review' AND r.ocr_outcome='likely_match' ORDER BY r.created_at DESC LIMIT 1 FOR UPDATE OF r SKIP LOCKED",
      [userId]
    );
    if (!pending.rowCount) return null;

    const item = pending.rows[0];
    const configuredMonths = Number(item.verification_validity_months || process.env.VERIFICATION_VALIDITY_MONTHS || 6);
    const validityMonths = Number.isFinite(configuredMonths) ? Math.max(1, Math.min(12, configuredMonths)) : 6;
    const verifiedUntil = new Date();
    verifiedUntil.setMonth(verifiedUntil.getMonth() + validityMonths);

    const updated = await client.query(
      "UPDATE verification_requests SET status='approved',verified_until=$2::timestamptz,reviewed_at=NOW(),updated_at=NOW() WHERE id=$1 AND status='pending_manual_review' RETURNING id",
      [item.id, verifiedUntil]
    );
    if (!updated.rowCount) return null;

    await client.query(
      "UPDATE users AS u SET verification_status='approved',verified_at=NOW(),verified_until=$1::timestamptz,profile_completed_at=CASE WHEN u.institutional_email_verified_at IS NOT NULL AND EXISTS(SELECT 1 FROM privacy_consents pc WHERE pc.user_id=u.id AND pc.purpose='terms_of_service' AND pc.accepted=TRUE) AND EXISTS(SELECT 1 FROM privacy_consents pc WHERE pc.user_id=u.id AND pc.purpose='account_privacy' AND pc.accepted=TRUE) THEN COALESCE(u.profile_completed_at,NOW()) ELSE u.profile_completed_at END,updated_at=NOW() WHERE u.id=$2",
      [verifiedUntil, userId]
    );

    return { requestId: item.id, status: "approved", verifiedUntil: verifiedUntil.toISOString() };
  });
}

export async function listVerificationReviews() {
  const result = await query(
    "SELECT r.id,r.user_id,r.institution_code,r.declared_name,r.document_type,r.verification_method,r.status,r.ocr_outcome,r.ocr_confidence,r.ocr_reason_codes,r.created_at,u.public_handle,u.email,i.name AS institution_name,d.purge_after FROM verification_requests r JOIN users u ON u.id=r.user_id JOIN institutions i ON i.code=r.institution_code LEFT JOIN verification_documents d ON d.request_id=r.id WHERE r.status='pending_manual_review' ORDER BY r.created_at ASC"
  );
  return result.rows;
}

export async function getReviewDocument(requestId) {
  const result = await query(
    "SELECT d.storage_key,d.mime_type,d.storage_ciphertext FROM verification_documents d JOIN verification_requests r ON r.id=d.request_id WHERE r.id=$1 AND r.status='pending_manual_review' AND d.purge_after>NOW()",
    [requestId]
  );
  if (!result.rowCount) return null;
  const row = result.rows[0];
  if (row.storage_ciphertext) {
    const imageBytes = Buffer.from(decryptPII(row.storage_ciphertext), "base64");
    if (!imageBytes.length) throw Object.assign(new Error("The encrypted student document is empty."), { status: 500, code: "DOCUMENT_DECRYPTION_FAILED" });
    return { buffer: imageBytes, mimeType: row.mime_type };
  }
  const root = process.env.KYC_STORAGE_DIR || path.resolve(".private/kyc");
  return { path: path.join(root, row.storage_key), mimeType: row.mime_type };
}

export async function decideVerification({ requestId, decision, reviewerUid, notes }) {
  if (!["approved","rejected"].includes(decision)) throw Object.assign(new Error("Decision must be approved or rejected."), { status: 400 });
  return withTransaction(async (client) => {
    const result = await client.query(
      "SELECT r.*,u.id AS owner_id,i.verification_validity_months,d.storage_key FROM verification_requests r JOIN users u ON u.id=r.user_id JOIN institutions i ON i.code=r.institution_code LEFT JOIN verification_documents d ON d.request_id=r.id WHERE r.id=$1 FOR UPDATE OF r,u",
      [requestId]
    );
    if (!result.rowCount || result.rows[0].status !== "pending_manual_review") throw Object.assign(new Error("This review is no longer pending."), { status: 409 });
    const item = result.rows[0];
    const until = new Date();
    until.setMonth(until.getMonth() + Number(item.verification_validity_months || 6));
    await client.query(
      "UPDATE verification_requests SET status=$1,reviewer_uid=$2,reviewer_notes=$3,reviewed_at=NOW(),verified_until=CASE WHEN $1='approved' THEN $4::timestamptz ELSE NULL END,updated_at=NOW() WHERE id=$5",
      [decision, reviewerUid, String(notes || "").slice(0, 1000), decision === "approved" ? until : null, requestId]
    );
    await client.query(
      "UPDATE users AS u SET verification_status=$1,verified_at=CASE WHEN $1='approved' THEN NOW() ELSE NULL END,verified_until=CASE WHEN $1='approved' THEN $2::timestamptz ELSE NULL END,profile_completed_at=CASE WHEN $1='approved' AND u.institutional_email_verified_at IS NOT NULL AND EXISTS(SELECT 1 FROM privacy_consents pc WHERE pc.user_id=u.id AND pc.purpose='terms_of_service' AND pc.accepted=TRUE) AND EXISTS(SELECT 1 FROM privacy_consents pc WHERE pc.user_id=u.id AND pc.purpose='account_privacy' AND pc.accepted=TRUE) THEN COALESCE(u.profile_completed_at,NOW()) ELSE u.profile_completed_at END,updated_at=NOW() WHERE u.id=$3",
      [decision, decision === "approved" ? until : null, item.owner_id]
    );
    await client.query("DELETE FROM verification_documents WHERE request_id=$1", [requestId]);
    await client.query(
      "INSERT INTO audit_logs(actor_firebase_uid,action,subject_type,subject_id,metadata) VALUES($1,$2,'verification',$3,$4)",
      [reviewerUid, "verification." + decision, requestId, { notes: String(notes || "").slice(0, 1000) }]
    );
    return { requestId, status: decision, verifiedUntil: decision === "approved" ? until.toISOString() : null, storageKey: item.storage_key || null };
  });
}
