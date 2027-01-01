import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import multer from "multer";
import { z } from "zod";
import { query, withTransaction } from "../db/index.js";
import { requireAuth, optionalAuth, requireAdmin, audit, firebaseClientConfig, markFirebaseEmailVerified } from "../middleware/auth.js";
import { encryptPII, decryptPII, hmacHex, normalizeKenyanPhone, normalizeInstitutionalEmail, verifyPaylixCallback, cryptoReadiness } from "../services/security.js";
import { paylixConfigured, checkPaylixCollectionChannel, initiateStk, initiatePayout, initiatePayoutWalletTopup, getPaylixTransaction } from "../services/paylix.js";
import { sendInstitutionalOtp, confirmInstitutionalOtp, sendStudentSignupOtp, confirmStudentSignupOtp, completeStudentSignupFromOtp, createFirebaseStudentSignupChallenge, confirmFirebaseStudentSignupEmail, getVerifiedStudentSignupSession, getInstitution, submitStudentVerification, autoApprovePendingStudentVerification, listVerificationReviews, getReviewDocument, decideVerification } from "../services/verification.js";
import { ensureStudentWallet, accountByCode, getAccountBalance, postJournal, allocateMealFunds } from "../services/ledger.js";

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
const donationSchema = z.object({
  amount: z.number().int().min(100).max(250000),
  phone: z.string().min(9).max(20),
  idempotencyKey: z.string().uuid().optional(),
  allocationPreference: z.enum(["equal_pool","weighted_random"]).default("equal_pool")
});
const payoutSchema = z.object({ amount: z.number().int().min(10).max(70000) });

function publicDonation(row) {
  return {
    id: row.public_id,
    amount: Number(row.amount_kes),
    currency: "KES",
    status: row.status,
    providerTransactionId: row.provider_transaction_id,
    externalReference: row.external_reference,
    receipt: row.mpesa_receipt,
    providerMessage: row.provider_message,
    createdAt: row.created_at,
    completedAt: row.completed_at
  };
}

function statusFromEvent(eventName, fallback) {
  if (eventName === "transaction.completed") return "completed";
  if (eventName === "transaction.failed") return "failed";
  if (eventName === "transaction.cancelled") return "cancelled";
  if (eventName === "transaction.pending_review") return "pending_review";
  if (eventName === "transaction.reversed") return "reversed";
  return fallback || "processing";
}

export function resolveTransactionStatus(current, incoming) {
  if (current === "reversed") return "reversed";
  if (current === "completed") return incoming === "reversed" ? "reversed" : "completed";
  if (current === "failed" || current === "cancelled") return current;
  if (current === "pending_review" && incoming === "processing") return "pending_review";
  if (current === "processing" && incoming === "pending") return "processing";
  return incoming;
}

async function releasePayoutReservation(client, payout, reason) {
  const wallet = await ensureStudentWallet(client, payout.user_id);
  const payable = await accountByCode(client, "PAYOUTS_PAYABLE");
  const providerWallet = await accountByCode(client, "ASSET_PAYOUT_WALLET");
  const providerReserved = await accountByCode(client, "ASSET_PAYOUT_RESERVED");
  const amount = Number(payout.amount_kes);
  await postJournal(client, {
    reference: "payout-release:" + payout.id,
    eventType: "payout_reservation_released",
    description: "Release student and provider payout reservations after an unsuccessful transfer",
    metadata: { payoutId: payout.id, reason },
    entries: [
      { accountId: payable.id, side: "debit", amount },
      { accountId: wallet.id, side: "credit", amount },
      { accountId: providerWallet.id, side: "debit", amount },
      { accountId: providerReserved.id, side: "credit", amount }
    ]
  });
}

async function postProviderFee(client, reference, metadata = {}) {
  const fee = Number(metadata.fee);
  if (!Number.isSafeInteger(fee) || fee <= 0) return;
  const serviceWallet = await accountByCode(client, "ASSET_SERVICE_WALLET");
  const feeExpense = await accountByCode(client, "EXPENSE_PAYLIX_FEES");
  const available = await getAccountBalance(serviceWallet.id, client);
  if (available < fee) {
    await client.query(
      "INSERT INTO finance_incidents(source_type,incident_type,details) VALUES('paylix','service_wallet_ledger_shortfall',$1)",
      [{ ...metadata, feeKes: fee, availableKes: available, shortfallKes: fee - available }]
    );
  }
  await postJournal(client, {
    reference,
    eventType: "paylix_processing_fee",
    description: "Paylix fee charged to the service wallet",
    metadata: { ...metadata, feeRecordedKes: fee, availableBeforeFeeKes: available },
    entries: [
      { accountId: feeExpense.id, side: "debit", amount: fee },
      { accountId: serviceWallet.id, side: "credit", amount: fee }
    ]
  });
}

export async function processPaylixCallback(rawBody, signatureHeader, eventHeader) {
  if (!verifyPaylixCallback(rawBody, signatureHeader, process.env.PAYLIX_CALLBACK_SECRET)) {
    const error = new Error("Invalid Paylix callback signature.");
    error.status = 401;
    throw error;
  }

  let payload;
  try { payload = JSON.parse(rawBody.toString("utf8")); }
  catch { throw Object.assign(new Error("Invalid callback JSON."), { status: 400 }); }

  const eventId = String(payload.id || "");
  const eventName = String(payload.event || eventHeader || "");
  const data = payload.data || {};
  if (!eventId || !eventName || !data.transaction_id) {
    throw Object.assign(new Error("Callback is missing a required transaction reference."), { status: 400 });
  }

  const sanitized = {
    id: eventId,
    event: eventName,
    transaction_id: String(data.transaction_id),
    external_reference: data.external_reference || null,
    type: data.type || null,
    status: data.status || null,
    amount: Number(data.amount || 0),
    fee: data.fee === undefined || data.fee === null ? null : Number(data.fee),
    currency: data.currency || "KES",
    mpesa_receipt: data.mpesa_receipt || null
  };

  return withTransaction(async (client) => {
    const received = await client.query(
      "INSERT INTO payment_webhook_events(id,event_type,provider_transaction_id,payload) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING RETURNING id",
      [eventId, eventName, String(data.transaction_id), sanitized]
    );
    if (!received.rowCount) return { duplicate: true };

    const donationResult = await client.query(
      "SELECT * FROM donations WHERE external_reference=$1 OR provider_transaction_id=$2 FOR UPDATE",
      [String(data.external_reference || ""), String(data.transaction_id)]
    );

    if (donationResult.rowCount) {
      const donation = donationResult.rows[0];
      if (Number(data.amount) !== Number(donation.amount_kes) || String(data.currency || "KES") !== "KES") {
        await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('donation',$1,'callback_amount_mismatch',$2)", [donation.id, sanitized]);
      } else {
        const incomingStatus = statusFromEvent(eventName, data.status);
        const status = resolveTransactionStatus(donation.status, incomingStatus);
        if (status !== incomingStatus && ["completed","failed","cancelled","reversed"].includes(donation.status)) {
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('donation',$1,'provider_terminal_status_conflict',$2)", [donation.id, { previous: donation.status, incoming: incomingStatus, event: eventName }]);
        }
        const alreadyCompleted = donation.status === "completed";
        await client.query(
          "UPDATE donations SET status=$1,provider_transaction_id=COALESCE(provider_transaction_id,$2),mpesa_receipt=COALESCE($3,mpesa_receipt),provider_fee_kes=COALESCE($4,provider_fee_kes),provider_message=$5,updated_at=NOW(),completed_at=CASE WHEN $1='completed' THEN COALESCE(completed_at,NOW()) ELSE completed_at END WHERE id=$6",
          [status, String(data.transaction_id), data.mpesa_receipt || null, data.fee === undefined || data.fee === null ? null : (Number.isSafeInteger(Number(data.fee)) && Number(data.fee) >= 0 ? Number(data.fee) : null), eventName, donation.id]
        );

        if (status === "completed" && !alreadyCompleted) {
          const collections = await accountByCode(client, "ASSET_COLLECTIONS");
          const mealFund = await accountByCode(client, "FUND_MEALS");
          await postJournal(client, {
            reference: "donation-received:" + donation.id,
            eventType: "donation_received",
            description: "Confirmed M-Pesa donation received",
            metadata: { donationId: donation.id, providerTransactionId: String(data.transaction_id), receipt: data.mpesa_receipt || null },
            entries: [
              { accountId: collections.id, side: "debit", amount: Number(donation.amount_kes) },
              { accountId: mealFund.id, side: "credit", amount: Number(donation.amount_kes) }
            ]
          });
        }

        if (status === "completed" && !alreadyCompleted) {
          const postedFee = data.fee === undefined || data.fee === null ? Number(donation.provider_fee_kes || 0) : Number(data.fee);
          if (Number.isSafeInteger(postedFee) && postedFee > 0) {
            await postProviderFee(client, "donation-fee:" + donation.id, { donationId: donation.id, fee: postedFee, providerTransactionId: String(data.transaction_id) });
          }
        }
        if (status === "reversed") {
          if (donation.status === "completed") {
            const collections = await accountByCode(client, "ASSET_COLLECTIONS");
            const mealFund = await accountByCode(client, "FUND_MEALS");
            const fundBefore = await getAccountBalance(mealFund.id, client);
            await postJournal(client, {
              reference: "donation-reversal:" + donation.id,
              eventType: "donation_reversed",
              description: "Paylix-confirmed donation reversal",
              metadata: { donationId: donation.id, providerTransactionId: String(data.transaction_id) },
              entries: [
                { accountId: mealFund.id, side: "debit", amount: Number(donation.amount_kes) },
                { accountId: collections.id, side: "credit", amount: Number(donation.amount_kes) }
              ]
            });
            if (fundBefore < Number(donation.amount_kes)) {
              await client.query(
                "INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('donation',$1,'reversal_exceeds_unallocated_fund',$2)",
                [donation.id, { amountKes: Number(donation.amount_kes), unallocatedBeforeKes: fundBefore, ...sanitized }]
              );
            }
          }
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('donation',$1,'donation_reversed_review_required',$2)", [donation.id, sanitized]);
        }
      }
      await client.query("UPDATE payment_webhook_events SET processed_at=NOW() WHERE id=$1", [eventId]);
      return { duplicate: false, processed: "donation" };
    }

    const payoutResult = await client.query(
      "SELECT * FROM payouts WHERE external_reference=$1 OR provider_transaction_id=$2 FOR UPDATE",
      [String(data.external_reference || ""), String(data.transaction_id)]
    );

    if (payoutResult.rowCount) {
      const payout = payoutResult.rows[0];
      if (Number(data.amount) !== Number(payout.amount_kes) || String(data.currency || "KES") !== "KES") {
        await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('payout',$1,'callback_amount_mismatch',$2)", [payout.id, sanitized]);
      } else {
        const incomingStatus = statusFromEvent(eventName, data.status);
        const status = resolveTransactionStatus(payout.status, incomingStatus);
        if (status !== incomingStatus && ["completed","failed","cancelled","reversed"].includes(payout.status)) {
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('payout',$1,'provider_terminal_status_conflict',$2)", [payout.id, { previous: payout.status, incoming: incomingStatus, event: eventName }]);
        }
        await client.query(
          "UPDATE payouts SET status=$1,provider_transaction_id=COALESCE(provider_transaction_id,$2),provider_fee_kes=COALESCE($3,provider_fee_kes),provider_message=$4,updated_at=NOW(),completed_at=CASE WHEN $1='completed' THEN COALESCE(completed_at,NOW()) ELSE completed_at END WHERE id=$5",
          [status, String(data.transaction_id), Number.isSafeInteger(Number(data.fee)) && Number(data.fee) >= 0 ? Number(data.fee) : null, eventName, payout.id]
        );

        if (status === "completed" && payout.status !== "completed") {
          const payable = await accountByCode(client, "PAYOUTS_PAYABLE");
          const payoutWallet = await accountByCode(client, "ASSET_PAYOUT_WALLET");
          await postJournal(client, {
            reference: "payout-settled:" + payout.id,
            eventType: "student_payout_settled",
            description: "Student M-Pesa payout confirmed by Paylix",
            metadata: { payoutId: payout.id, providerTransactionId: String(data.transaction_id) },
            entries: [
              { accountId: payable.id, side: "debit", amount: Number(payout.amount_kes) },
              { accountId: (await accountByCode(client, "ASSET_PAYOUT_RESERVED")).id, side: "credit", amount: Number(payout.amount_kes) }
            ]
          });
          const postedFee = data.fee === undefined || data.fee === null ? Number(payout.provider_fee_kes || 0) : Number(data.fee);
          if (Number.isSafeInteger(postedFee) && postedFee > 0) {
            await postProviderFee(client, "payout-fee:" + payout.id, { payoutId: payout.id, fee: postedFee, providerTransactionId: String(data.transaction_id) });
          }
        } else if (["failed","cancelled"].includes(status) && !["failed","cancelled"].includes(payout.status)) {
          await releasePayoutReservation(client, payout, eventName);
        } else if (status === "reversed") {
          if (payout.status === "completed") {
            const providerWallet = await accountByCode(client, "ASSET_PAYOUT_WALLET");
            const studentWallet = await ensureStudentWallet(client, payout.user_id);
            await postJournal(client, {
              reference: "payout-reversal:" + payout.id,
              eventType: "student_payout_reversed",
              description: "Paylix-confirmed payout reversal restored to student wallet",
              metadata: { payoutId: payout.id, providerTransactionId: String(data.transaction_id) },
              entries: [
                { accountId: providerWallet.id, side: "debit", amount: Number(payout.amount_kes) },
                { accountId: studentWallet.id, side: "credit", amount: Number(payout.amount_kes) }
              ]
            });
          } else if (!["failed","cancelled","reversed"].includes(payout.status)) {
            await releasePayoutReservation(client, payout, "Paylix reversed the payout before completion.");
          }
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('payout',$1,'payout_reversed_review_required',$2)", [payout.id, sanitized]);
        }
      }
      await client.query("UPDATE payment_webhook_events SET processed_at=NOW() WHERE id=$1", [eventId]);
      return { duplicate: false, processed: "payout" };
    }

    const topupResult = await client.query(
      "SELECT * FROM paylix_wallet_topups WHERE external_reference=$1 OR provider_transaction_id=$2 FOR UPDATE",
      [String(data.external_reference || ""), String(data.transaction_id)]
    );
    if (topupResult.rowCount) {
      const topup = topupResult.rows[0];
      if (Number(data.amount) !== Number(topup.amount_kes) || String(data.currency || "KES") !== "KES") {
        await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('wallet_topup',$1,'callback_amount_mismatch',$2)", [topup.id, sanitized]);
      } else {
        const incomingStatus = statusFromEvent(eventName, data.status);
        const status = resolveTransactionStatus(topup.status, incomingStatus);
        if (status !== incomingStatus && ["completed","failed","cancelled","reversed"].includes(topup.status)) {
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('wallet_topup',$1,'provider_terminal_status_conflict',$2)", [topup.id, { previous: topup.status, incoming: incomingStatus, event: eventName }]);
        }
        await client.query(
          "UPDATE paylix_wallet_topups SET status=$1,provider_transaction_id=COALESCE(provider_transaction_id,$2),provider_message=$3,updated_at=NOW(),completed_at=CASE WHEN $1='completed' THEN COALESCE(completed_at,NOW()) ELSE completed_at END WHERE id=$4",
          [status, String(data.transaction_id), eventName, topup.id]
        );
        if (status === "completed" && topup.status !== "completed") {
          const targetAccount = topup.wallet === "service" ? "ASSET_SERVICE_WALLET" : "ASSET_PAYOUT_WALLET";
          const walletAccount = await accountByCode(client, targetAccount);
          const operatingFunding = await accountByCode(client, "OPERATING_FUNDING");
          await postJournal(client, {
            reference: "paylix-wallet-topup:" + topup.id,
            eventType: topup.wallet === "service" ? "service_wallet_funded" : "payout_wallet_funded",
            description: "Confirmed Paylix " + topup.wallet + " wallet top-up",
            metadata: { topupId: topup.id, wallet: topup.wallet, transactionId: String(data.transaction_id), receipt: data.mpesa_receipt || null },
            entries: [
              { accountId: walletAccount.id, side: "debit", amount: Number(topup.amount_kes) },
              { accountId: operatingFunding.id, side: "credit", amount: Number(topup.amount_kes) }
            ]
          });
        }
        if (status === "reversed") {
          if (topup.status === "completed") {
            const walletAccount = await accountByCode(client, topup.wallet === "service" ? "ASSET_SERVICE_WALLET" : "ASSET_PAYOUT_WALLET");
            const operatingFunding = await accountByCode(client, "OPERATING_FUNDING");
            await postJournal(client, {
              reference: "paylix-wallet-topup-reversal:" + topup.id,
              eventType: "wallet_topup_reversed",
              description: "Paylix-confirmed wallet deposit reversal",
              metadata: { topupId: topup.id, wallet: topup.wallet, providerTransactionId: String(data.transaction_id) },
              entries: [
                { accountId: operatingFunding.id, side: "debit", amount: Number(topup.amount_kes) },
                { accountId: walletAccount.id, side: "credit", amount: Number(topup.amount_kes) }
              ]
            });
          }
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('wallet_topup',$1,'wallet_topup_reversed_review_required',$2)", [topup.id, sanitized]);
        }
      }
      await client.query("UPDATE payment_webhook_events SET processed_at=NOW() WHERE id=$1", [eventId]);
      return { duplicate: false, processed: "wallet_topup" };
    }

    await client.query("UPDATE payment_webhook_events SET processed_at=NOW() WHERE id=$1", [eventId]);
    await client.query("INSERT INTO finance_incidents(source_type,incident_type,details) VALUES('paylix','unmatched_callback',$1)", [sanitized]);
    return { duplicate: false, processed: "unmatched" };
  });
}

router.get("/config", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ firebase: firebaseClientConfig(), authConfigured: Boolean(process.env.FIREBASE_WEB_API_KEY && process.env.FIREBASE_PROJECT_ID) });
});

router.get("/institutions", async (req, res) => {
  const result = await query(
    "SELECT code,name,kind,recognition_status,official_website,domains,(cardinality(domains)>0) AS institutional_email_enabled FROM institutions WHERE active=TRUE ORDER BY name ASC"
  );
  res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
  res.json({
    institutions: result.rows.map((row) => ({ ...row, email_domains: row.domains || [] })),
    registerDate: "2026-11-05",
    source: "Commission for University Education, Kenya"
  });
});



router.post("/signup/kyc/submit", requireAuth, upload.single("document"), async (req, res) => {
  const kycCrypto = cryptoReadiness();
  if (!kycCrypto.piiEncryptionConfigured || !kycCrypto.identityHashConfigured || !kycCrypto.otpHmacConfigured) {
    return res.status(503).json({
      error: "KYC_SECURITY_NOT_CONFIGURED",
      message: "Student verification is temporarily unavailable. Please try again later."
    });
  }
  if (req.firebaseUser?.firebase?.sign_in_provider !== "anonymous" || req.firebaseUser?.email) {
    return res.status(409).json({ error: "NEW_SIGNUP_SESSION_REQUIRED", message: "Start a fresh student registration session before uploading a new application." });
  }
  const body = z.object({
    institution_code: z.string().min(2).max(80),
    institutional_email: z.string().trim().email().max(254),
    registration_number: z.string().trim().min(4).max(80),
    declared_name: z.string().trim().min(3).max(150),
    document_type: z.enum(["student_id","portal_header"]),
    gender: z.enum(["female","male","non_binary","prefer_not_to_say"]),
    address: z.string().trim().min(3).max(240),
    age: z.coerce.number().int().min(18).max(100),
    location: z.string().trim().min(2).max(120),
    year_of_study: z.coerce.number().int().min(1).max(4),
    phone: z.string().trim().min(9).max(20),
    consent_accepted: z.enum(["true"]),
    consent_version: z.string().default("meza-kyc-privacy-v2"),
    is_adult: z.enum(["true"])
  }).parse(req.body);
  const institution = await getInstitution(body.institution_code);
  if (!institution) return res.status(400).json({ error: "UNKNOWN_INSTITUTION", message: "Choose an institution from the official Meza register." });
  const normalized = normalizeInstitutionalEmail(body.institutional_email, institution);
  const emailHash = hmacHex(process.env.IDENTITY_HMAC_KEY, "institutional-email:" + normalized.normalized);
  const duplicate = await query(
    "SELECT id FROM users WHERE id<>$3 AND ((institutional_email_hash=$1 AND institutional_email_verified_at IS NOT NULL) OR (LOWER(email)=$2 AND firebase_email_verified_at IS NOT NULL)) LIMIT 1",
    [emailHash, normalized.normalized, req.user.id]
  );
  if (duplicate.rowCount) return res.status(409).json({ error: "ACCOUNT_ALREADY_EXISTS", message: "A verified Meza account already uses this institutional email. Sign in to that account instead." });
  const phone = normalizeKenyanPhone(body.phone);
  const signupSession = {
    institutionCode: institution.code,
    email: normalized.normalized,
    emailHash,
    emailCiphertext: encryptPII(normalized.normalized),
    verificationMethod: "otp"
  };
  const result = await submitStudentVerification(
    req.user,
    {
      ...body,
      phone,
      phone_ciphertext: encryptPII(phone),
      phone_verified: false,
      pre_email_otp: true,
      signup_session: signupSession,
      manual_email_review: "false"
    },
    req.file,
    { ipHash: hmacHex(process.env.OTP_HMAC_SECRET, req.ip || ""), userAgent: req.get("user-agent") || "" }
  );
  res.status(202).json({
    requestId: result.requestId,
    status: result.status,
    message: "Your student ID has been received and is awaiting an authorised review. Institutional email OTP becomes available after approval."
  });
});

router.get("/signup/kyc/status", requireAuth, async (req, res) => {
  await autoApprovePendingStudentVerification(req.user.id);
  const result = await query(
    "SELECT u.verification_status,u.verified_until,u.institutional_email_verified_at,u.phone_verified_at,u.profile_completed_at,u.institution_code,u.institutional_email_ciphertext,u.display_name,u.age,u.location,u.year_of_study,u.gender_ciphertext,u.address_ciphertext,u.phone_ciphertext,u.email,vr.status AS application_status,vr.ocr_outcome,vr.ocr_reason_codes FROM users u LEFT JOIN LATERAL (SELECT status,ocr_outcome,ocr_reason_codes FROM verification_requests WHERE user_id=u.id ORDER BY created_at DESC LIMIT 1) vr ON TRUE WHERE u.id=$1",
    [req.user.id]
  );
  const profile = result.rows[0];
  if (!profile) return res.status(404).json({ error: "STUDENT_PROFILE_NOT_FOUND", message: "Student registration profile was not found." });
  let applicationStatus = profile.application_status || null;
  if (applicationStatus === "approved" && (!profile.verified_until || new Date(profile.verified_until) <= new Date())) {
    applicationStatus = "expired";
  }
  const approved = profile.verification_status === "approved" && applicationStatus === "approved" && profile.verified_until && new Date(profile.verified_until) > new Date();
  const reasonCodes = Array.isArray(profile.ocr_reason_codes) ? profile.ocr_reason_codes : [];
  const reasonLabels = [
    ["name_not_confidently_matched", "your name"],
    ["institution_name_not_found", "your institution"],
    ["registration_number_not_confirmed", "your registration number"],
    ["current_academic_year_not_found", "the current academic year"]
  ].filter(([code]) => reasonCodes.includes(code)).map(([, label]) => label);
  let reviewReason = null;
  if (!approved && applicationStatus === "pending_manual_review") {
    if (profile.ocr_outcome === "pdf_manual_review") {
      reviewReason = "PDF documents are checked manually.";
    } else if (profile.ocr_outcome === "ocr_unavailable") {
      reviewReason = "Meza could not read this document automatically, so a reviewer needs to check it.";
    } else if (reasonLabels.length) {
      reviewReason = "We could not confidently match " + reasonLabels.join(", ") + " on the document, so a reviewer needs to check it.";
    } else {
      reviewReason = "This document needs a manual check before email verification can continue.";
    }
  }
  res.set("Cache-Control", "no-store");
  res.json({
    verificationStatus: profile.verification_status,
    applicationStatus,
    hasApplication: Boolean(applicationStatus),
    approved: Boolean(approved),
    registrationComplete: Boolean(approved && profile.institutional_email_verified_at && profile.profile_completed_at),
    reviewReason,
    verifiedUntil: profile.verified_until,
    institutionalEmailVerified: Boolean(profile.institutional_email_verified_at),
    institutionalEmail: decryptPII(profile.institutional_email_ciphertext),
    institutionCode: profile.institution_code,
    phoneVerified: Boolean(profile.phone_verified_at),
    profileCompleted: Boolean(profile.profile_completed_at),
    profile: {
      displayName: profile.display_name,
      age: profile.age,
      location: profile.location,
      yearOfStudy: profile.year_of_study,
      gender: decryptPII(profile.gender_ciphertext),
      address: decryptPII(profile.address_ciphertext),
      phone: decryptPII(profile.phone_ciphertext),
      institutionCode: profile.institution_code,
      institutionalEmail: decryptPII(profile.institutional_email_ciphertext)
    }
  });
});

router.post("/signup/email/request-otp", requireAuth, async (req, res) => {
  const userResult = await query("SELECT * FROM users WHERE id=$1", [req.user.id]);
  const user = userResult.rows[0];
  const applicationResult = await query(
    "SELECT status FROM verification_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
    [req.user.id]
  );
  const applicationStatus = applicationResult.rows[0]?.status || null;
  const kycApproved = user?.verification_status === "approved" &&
    user.verified_until && new Date(user.verified_until) > new Date() &&
    applicationStatus === "approved";
  const kycPendingReview = user?.verification_status === "pending_manual_review" &&
    applicationStatus === "pending_manual_review";
  if (!user || (!kycApproved && !kycPendingReview)) {
    return res.status(403).json({
      error: "STUDENT_KYC_NOT_READY",
      message: applicationStatus === "rejected"
        ? "Your student ID was not approved. Contact Meza support for the review outcome."
        : "Submit your student ID first. Email verification becomes available once the application is safely received."
    });
  }
  if (!user.institutional_email_ciphertext || !user.institution_code) {
    return res.status(409).json({ error: "INSTITUTIONAL_EMAIL_MISSING", message: "Your institutional email is missing from the application. Contact Meza support." });
  }
  if (user.institutional_email_verified_at) return res.json({ sent: false, alreadyVerified: true, message: "Your institutional email is already verified." });
  if (!user.phone_ciphertext) return res.status(409).json({ error: "PHONE_MISSING", message: "Your contact phone is missing from the application." });
  const institution = await getInstitution(user.institution_code);
  if (!institution) return res.status(409).json({ error: "INSTITUTION_UNAVAILABLE", message: "Your institution is no longer available in the verification register." });
  const email = decryptPII(user.institutional_email_ciphertext);
  const result = await sendStudentSignupOtp({
    institutionalEmail: email,
    declaredName: user.display_name,
    age: user.age,
    location: user.location,
    yearOfStudy: user.year_of_study,
    phone: decryptPII(user.phone_ciphertext),
    firebaseUid: req.firebaseUser.uid
  }, institution, { ipHash: hmacHex(process.env.OTP_HMAC_SECRET, "signup-ip:" + (req.ip || "")) });
  res.status(202).json(result);
});

router.post("/signup/email/confirm-otp", requireAuth, async (req, res) => {
  const body = z.object({ signupToken: z.string().min(40).max(160), otp: z.string().regex(/^\d{6}$/) }).parse(req.body);
  const result = await confirmStudentSignupOtp(body.signupToken, body.otp, req.firebaseUser.uid);
  res.json(result);
});

router.post("/signup/complete", requireAuth, async (req, res) => {
  const body = z.object({
    signupToken: z.string().min(40).max(160),
    termsAccepted: z.literal(true),
    privacyAccepted: z.literal(true)
  }).parse(req.body);
  if (!req.firebaseUser.email) return res.status(403).json({ error: "ACCOUNT_EMAIL_NOT_LINKED", message: "Your Firebase account must have a sign-in email before completing registration." });
  const result = await completeStudentSignupFromOtp(body.signupToken, req.firebaseUser, {
    ipHash: hmacHex(process.env.OTP_HMAC_SECRET, req.ip || ""),
    userAgent: req.get("user-agent") || ""
  });
  let firebaseEmailVerified = false;
  if (String(result.email || "").trim().toLowerCase() === String(req.firebaseUser.email || "").trim().toLowerCase()) {
    try {
      await markFirebaseEmailVerified(req.firebaseUser.uid);
      firebaseEmailVerified = true;
    } catch (error) {
      console.error("Meza OTP verification succeeded but Firebase email verification sync failed:", error.message);
    }
  }
  res.json({ ...result, firebaseEmailVerified });
});

router.post("/student/registration/complete", requireAuth, async (req, res) => {
  z.object({ termsAccepted: z.literal(true), privacyAccepted: z.literal(true) }).parse(req.body);
  const result = await query(
    "SELECT status,verified_until FROM verification_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
    [req.user.id]
  );
  const application = result.rows[0];
  if (!application || application.status !== "approved" || !application.verified_until || new Date(application.verified_until) <= new Date() ||
      !req.user.institutional_email_verified_at || req.user.verification_status !== "approved") {
    return res.status(409).json({
      error: "REGISTRATION_NOT_READY",
      message: "Your student ID must be approved and your institutional email verified before registration can be completed."
    });
  }
  const completed = await withTransaction(async (client) => {
    const updated = await client.query(
      "UPDATE users SET profile_completed_at=COALESCE(profile_completed_at,NOW()),updated_at=NOW() WHERE id=$1 AND verification_status='approved' AND verified_until>NOW() AND institutional_email_verified_at IS NOT NULL RETURNING profile_completed_at",
      [req.user.id]
    );
    if (!updated.rowCount) throw Object.assign(new Error("Your student verification changed while registration was being completed. Refresh and try again."), { status: 409, code: "REGISTRATION_NOT_READY" });
    await client.query(
      "INSERT INTO privacy_consents(user_id,purpose,policy_version,accepted,accepted_at,ip_hash,user_agent) VALUES($1,'terms_of_service','meza-terms-v1',TRUE,NOW(),$2,$3),($1,'account_privacy','meza-privacy-v2',TRUE,NOW(),$2,$3)",
      [req.user.id, hmacHex(process.env.OTP_HMAC_SECRET, req.ip || ""), String(req.get("user-agent") || "").slice(0, 300)]
    );
    return updated.rows[0].profile_completed_at;
  });
  res.json({ completed: true, registrationComplete: true, profileCompletedAt: completed });
});

router.post("/student/phone/confirm", requireAuth, async (req, res) => {
  const body = z.object({ phone: z.string().min(9).max(20) }).parse(req.body);
  const phone = normalizeKenyanPhone(body.phone);
  if (!req.firebaseUser?.phone_number || normalizeKenyanPhone(req.firebaseUser.phone_number) !== phone) {
    return res.status(403).json({ error: "PHONE_NOT_VERIFIED", message: "Firebase has not confirmed this phone number. Complete the SMS challenge and retry." });
  }
  const updated = await query(
    "UPDATE users SET phone_ciphertext=$1,phone_verified_at=NOW(),updated_at=NOW() WHERE id=$2 AND institutional_email_verified_at IS NOT NULL AND verification_status='approved' RETURNING phone_verified_at",
    [encryptPII(phone), req.user.id]
  );
  if (!updated.rowCount) return res.status(409).json({ error: "ACCOUNT_NOT_READY", message: "Complete student ID approval and institutional email verification before verifying your payout phone." });
  res.json({ verified: true, phoneVerifiedAt: updated.rows[0].phone_verified_at });
});

router.post("/signup/institutional-email/request-firebase-verification", requireAuth, async (req, res) => {
  const body = z.object({
    institutionalEmail: z.string().trim().email().max(254),
    institutionCode: z.string().trim().min(2).max(80),
    declaredName: z.string().trim().min(3).max(150),
    age: z.number().int().min(18).max(100),
    location: z.string().trim().min(2).max(120),
    yearOfStudy: z.number().int().min(1).max(12),
    phone: z.string().trim().min(9).max(20)
  }).parse(req.body);

  const institution = await getInstitution(body.institutionCode);
  if (!institution) {
    return res.status(400).json({ error: "UNKNOWN_INSTITUTION", message: "Choose an institution from the official Meza register." });
  }

  const normalized = normalizeInstitutionalEmail(body.institutionalEmail, institution);
  const firebaseEmail = String(req.firebaseUser?.email || "").trim().toLowerCase();
  if (!firebaseEmail || firebaseEmail !== normalized.normalized) {
    return res.status(403).json({
      error: "SIGNUP_EMAIL_MISMATCH",
      message: "Your Firebase account must use the same institutional email address entered in the registration form."
    });
  }

  const result = await createFirebaseStudentSignupChallenge(
    {
      ...body,
      institutionalEmail: normalized.normalized,
      firebaseUid: req.firebaseUser.uid,
      firebaseEmail
    },
    institution,
    { ipHash: hmacHex(process.env.OTP_HMAC_SECRET, "signup-ip:" + (req.ip || "")) }
  );
  res.status(202).json(result);
});

router.post("/signup/institutional-email/confirm-firebase", requireAuth, async (req, res) => {
  const body = z.object({
    signupToken: z.string().min(40).max(160)
  }).parse(req.body);
  const result = await confirmFirebaseStudentSignupEmail(body.signupToken, req.firebaseUser);
  const institution = await getInstitution(result.institutionCode);
  res.json({
    ...result,
    institutionName: institution?.name || result.institutionCode
  });
});

router.post("/signup/institutional-email/request-otp", optionalAuth, async (req, res) => {
  const body = z.object({
    institutionalEmail: z.string().trim().email().max(254),
    institutionCode: z.string().trim().min(2).max(80),
    declaredName: z.string().trim().min(3).max(150),
    age: z.number().int().min(18).max(100),
    location: z.string().trim().min(2).max(120),
    yearOfStudy: z.number().int().min(1).max(12),
    phone: z.string().trim().min(9).max(20)
  }).parse(req.body);
  const institution = await getInstitution(body.institutionCode);
  if (!institution) return res.status(400).json({ error: "UNKNOWN_INSTITUTION", message: "Choose an institution from the official Meza register." });
  const normalized = normalizeInstitutionalEmail(body.institutionalEmail, institution);
  const result = await sendStudentSignupOtp(
    { ...body, institutionalEmail: normalized.normalized, firebaseUid: req.firebaseUser?.uid || null },
    institution,
    { ipHash: hmacHex(process.env.OTP_HMAC_SECRET, "signup-ip:" + (req.ip || "")) }
  );
  res.status(202).json(result);
});

router.post("/signup/institutional-email/confirm-otp", optionalAuth, async (req, res) => {
  const body = z.object({
    signupToken: z.string().min(40).max(160),
    otp: z.string().regex(/^\d{6}$/)
  }).parse(req.body);
  const result = await confirmStudentSignupOtp(body.signupToken, body.otp);
  res.json(result);
});

router.get("/health", async (req, res) => {
  await query("SELECT 1");
  const firebaseAdminConfigured = Boolean(process.env.FIREBASE_PROJECT_ID && (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.FIREBASE_SERVICE_ACCOUNT_BASE64));
  const firebaseWebConfigured = Boolean(process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_WEB_API_KEY && process.env.FIREBASE_APP_ID);
  const authConfigured = firebaseAdminConfigured && firebaseWebConfigured;
  const resendConfigured = Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM);
  const smtpConfigured = process.env.SMTP_ALLOWED === "true" && Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  const emailConfigured = resendConfigured || smtpConfigured;
  const { piiEncryptionConfigured, identityHashConfigured, otpHmacConfigured } = cryptoReadiness();
  const kycStorageProvider = String(process.env.KYC_STORAGE_PROVIDER || "database").trim().toLowerCase();
  const kycStorageConfigured = kycStorageProvider === "database" ||
    (kycStorageProvider === "filesystem" && process.env.KYC_STORAGE_DURABLE === "true" && Boolean(process.env.KYC_STORAGE_DIR));
  const kycSubmissionsAvailable = kycStorageConfigured && piiEncryptionConfigured && otpHmacConfigured && identityHashConfigured && authConfigured;
  const institutionalOtpAvailable = emailConfigured && piiEncryptionConfigured && otpHmacConfigured && identityHashConfigured && authConfigured;
  const institutionalEmailVerificationAvailable = piiEncryptionConfigured && otpHmacConfigured && identityHashConfigured && authConfigured;
  const paylixConfiguredState = paylixConfigured();
  const collectionChannel = await checkPaylixCollectionChannel();
  const donationsAvailable = process.env.PAYMENTS_ENABLED === "true" && paylixConfiguredState && collectionChannel.ready && piiEncryptionConfigured;
  const payoutProviderConfigured = Boolean(process.env.PAYLIX_API_KEY && process.env.PAYLIX_CALLBACK_SECRET && /^https:\/\//i.test(process.env.PAYLIX_CALLBACK_URL || ""));
  const studentPayoutsAvailable = process.env.PAYOUTS_ENABLED === "true" && payoutProviderConfigured && piiEncryptionConfigured;

  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    service: "meza-api",
    database: "connected",
    authConfigured,
    emailConfigured,
    institutionalOtpAvailable,
    institutionalEmailVerificationAvailable,
    emailProvider: resendConfigured ? "resend" : smtpConfigured ? "smtp" : "not_configured",
    paylixConfigured: paylixConfiguredState,
    paylixCollectionChannelReady: collectionChannel.ready,
    paylixCollectionChannelStatus: collectionChannel.status,
    donationsAvailable,
    studentPayoutsAvailable,
    kycStorageConfigured,
    kycStorageProvider: kycStorageConfigured ? kycStorageProvider : "not_configured",
    kycSubmissionsAvailable,
    piiEncryptionConfigured,
    otpHmacConfigured,
    identityHashConfigured,
    paymentsEnabled: process.env.PAYMENTS_ENABLED === "true",
    payoutsEnabled: process.env.PAYOUTS_ENABLED === "true",
    time: new Date().toISOString()
  });
});

router.get("/public/summary", async (req, res) => {
  const [donations, payouts, allocations, students, daily] = await Promise.all([
    query("SELECT COALESCE(SUM(amount_kes),0)::bigint AS total,COUNT(*)::int AS count FROM donations WHERE status='completed'"),
    query("SELECT COALESCE(SUM(amount_kes),0)::bigint AS total,COUNT(*)::int AS count FROM payouts WHERE status='completed'"),
    query("SELECT COALESCE(SUM(le.amount_kes),0)::bigint AS total FROM ledger_entries le JOIN ledger_accounts la ON la.id=le.account_id JOIN ledger_transactions lt ON lt.id=le.transaction_id WHERE lt.event_type='student_allocation' AND le.side='credit'"),
    query("SELECT COUNT(*)::int AS count FROM users WHERE verification_status='approved' AND verified_until>NOW()"),
    query("WITH days AS (SELECT generate_series(current_date-INTERVAL '6 days',current_date,INTERVAL '1 day')::date AS day) SELECT to_char(days.day,'YYYY-MM-DD') AS day,COALESCE(p.amount,0)::bigint AS amount FROM days LEFT JOIN (SELECT created_at::date AS day,SUM(amount_kes) AS amount FROM payouts WHERE status='completed' AND created_at>=current_date-INTERVAL '6 days' GROUP BY 1) p ON p.day=days.day ORDER BY days.day")
  ]);
  res.json({
    contributionsKes: Number(donations.rows[0].total),
    completedContributions: donations.rows[0].count,
    successfulPayoutsKes: Number(payouts.rows[0].total),
    successfulPayoutCount: payouts.rows[0].count,
    allocatedKes: Number(allocations.rows[0].total),
    approvedStudents: students.rows[0].count,
    weeklyPayouts: daily.rows.map((row) => ({ day: row.day, amountKes: Number(row.amount) })),
    source: "reconciled_database",
    generatedAt: new Date().toISOString()
  });
});

router.get("/me", requireAuth, async (req, res) => {
  const applicationResult = await query(
    "SELECT status FROM verification_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
    [req.user.id]
  );
  const applicationStatus = applicationResult.rows[0]?.status || null;
  const kycApproved = req.user.verification_status === "approved" &&
    req.user.verified_until && new Date(req.user.verified_until) > new Date() &&
    applicationStatus === "approved";
  const institutionalEmailVerified = Boolean(req.user.institutional_email_verified_at);
  const registrationComplete = Boolean(kycApproved && institutionalEmailVerified && req.user.profile_completed_at);

  res.set("Cache-Control", "no-store");
  res.json({
    user: {
      id: req.user.id,
      handle: req.user.public_handle,
      displayName: req.user.display_name,
      email: req.user.email,
      role: req.user.role,
      institutionCode: req.user.institution_code,
      verificationStatus: req.user.verification_status,
      applicationStatus,
      hasApplication: Boolean(applicationStatus),
      registrationComplete,
      institutionalEmailVerifiedAt: req.user.institutional_email_verified_at,
      phoneVerifiedAt: req.user.phone_verified_at,
      profileCompletedAt: req.user.profile_completed_at,
      gender: decryptPII(req.user.gender_ciphertext),
      address: decryptPII(req.user.address_ciphertext),
      verifiedUntil: req.user.verified_until
    }
  });
});

router.post("/verification/email/request-otp", requireAuth, async (req, res) => {
  const body = z.object({ institutionalEmail: z.string().email(), institutionCode: z.string().min(2) }).parse(req.body);
  const institution = await getInstitution(body.institutionCode);
  if (!institution) return res.status(400).json({ error: "UNKNOWN_INSTITUTION", message: "Choose an institution in the approved list." });
  const { normalizeInstitutionalEmail } = await import("../services/security.js");
  const normalized = normalizeInstitutionalEmail(body.institutionalEmail, institution);
  const result = await sendInstitutionalOtp(req.user, normalized.normalized, institution);
  res.status(202).json(result);
});

router.post("/verification/email/confirm-otp", requireAuth, async (req, res) => {
  const body = z.object({ institutionalEmail: z.string().email(), institutionCode: z.string().min(2), otp: z.string().regex(/^\d{6}$/) }).parse(req.body);
  const institution = await getInstitution(body.institutionCode);
  if (!institution) return res.status(400).json({ error: "UNKNOWN_INSTITUTION", message: "Choose an institution in the approved list." });
  const { normalizeInstitutionalEmail } = await import("../services/security.js");
  const normalized = normalizeInstitutionalEmail(body.institutionalEmail, institution);
  const result = await confirmInstitutionalOtp(req.user, normalized.normalized, body.institutionCode, body.otp);
  res.json(result);
});

router.post("/student/verification/submit", requireAuth, upload.single("document"), async (req, res) => {
  const kycCrypto = cryptoReadiness();
  if (!kycCrypto.piiEncryptionConfigured || !kycCrypto.identityHashConfigured || !kycCrypto.otpHmacConfigured) {
    return res.status(503).json({
      error: "KYC_SECURITY_NOT_CONFIGURED",
      message: "Student verification is temporarily unavailable. Please try again later."
    });
  }
  const body = z.object({
    institution_code: z.string().min(2),
    registration_number: z.string().min(4).max(80),
    declared_name: z.string().min(3).max(150),
    document_type: z.enum(["student_id","portal_header"]),
    gender: z.enum(["female","male","non_binary","prefer_not_to_say"]).optional(),
    address: z.string().trim().min(3).max(240).optional(),
    consent_accepted: z.enum(["true"]),
    consent_version: z.string().optional(),
    is_adult: z.enum(["true","false"]),
    manual_email_review: z.enum(["true","false"]).optional().default("false"),
    signup_token: z.string().min(40).max(160).optional(),
    age: z.coerce.number().int().min(18).max(100).optional(),
    location: z.string().trim().min(2).max(120).optional(),
    year_of_study: z.coerce.number().int().min(1).max(12).optional(),
    phone: z.string().min(9).max(20)
  }).parse(req.body);

  if (body.signup_token && body.manual_email_review === "true") {
    return res.status(400).json({ error: "INVALID_SIGNUP_ROUTE", message: "A verified institutional-email signup cannot use the manual-review route." });
  }
  if (body.manual_email_review === "true" && (!body.age || !body.location || !body.year_of_study)) {
    return res.status(400).json({ error: "INCOMPLETE_STUDENT_PROFILE", message: "Manual review requires your age, current location and year of study." });
  }
  if (body.manual_email_review === "true" && req.firebaseUser?.email_verified !== true) {
    return res.status(403).json({ error: "ACCOUNT_EMAIL_UNVERIFIED", message: "Verify the email address on your Meza account before requesting manual institution review." });
  }
  const previousApplication = await query(
    "SELECT status,verified_until FROM verification_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
    [req.user.id]
  );
  const previousStatus = previousApplication.rows[0]?.status || null;
  if (previousStatus === "pending_manual_review") {
    return res.status(409).json({
      error: "APPLICATION_UNDER_REVIEW",
      message: "Your student ID is already in the review queue. Verify your institutional email if needed and wait for the review decision; do not submit a duplicate application."
    });
  }
  if (previousStatus === "approved" && previousApplication.rows[0]?.verified_until && new Date(previousApplication.rows[0].verified_until) > new Date()) {
    return res.status(409).json({
      error: "STUDENT_ALREADY_VERIFIED",
      message: "Your student ID is already approved. Refresh your dashboard to update your registration status."
    });
  }
  if (previousStatus === "approved") {
    await query("UPDATE verification_requests SET status='expired',updated_at=NOW() WHERE user_id=$1 AND status='approved' AND (verified_until IS NULL OR verified_until<=NOW())", [req.user.id]);
  }
  const phone = normalizeKenyanPhone(body.phone);
  let signupSession = null;
  let phoneVerified = false;
  if (body.signup_token) {
    signupSession = await getVerifiedStudentSignupSession(body.signup_token, req.firebaseUser, body);
    if (!req.firebaseUser?.phone_number || normalizeKenyanPhone(req.firebaseUser.phone_number) !== phone) {
      return res.status(403).json({ error: "SIGNUP_PHONE_NOT_VERIFIED", message: "Verify the same phone number entered during signup using Firebase SMS confirmation." });
    }
    if (String(req.firebaseUser.email || "").trim().toLowerCase() !== String(signupSession.email || "").trim().toLowerCase()) {
      return res.status(403).json({ error: "SIGNUP_EMAIL_MISMATCH", message: "The Firebase account email must match the verified institutional email." });
    }
    phoneVerified = true;
  } else if (body.manual_email_review === "true") {
    if (req.firebaseUser?.email_verified !== true) {
      return res.status(403).json({ error: "ACCOUNT_EMAIL_UNVERIFIED", message: "Verify your Meza account email before requesting manual student review." });
    }
    if (!req.firebaseUser?.phone_number || normalizeKenyanPhone(req.firebaseUser.phone_number) !== phone) {
      return res.status(403).json({ error: "SIGNUP_PHONE_NOT_VERIFIED", message: "Verify the same phone number entered in your student details using Firebase SMS confirmation." });
    }
    phoneVerified = true;
  }
  const enrichedUser = { ...req.user, phone_ciphertext: null };
  const result = await submitStudentVerification(
    enrichedUser,
    { ...body, phone, signup_session: signupSession, phone_verified: phoneVerified, phone_ciphertext: encryptPII(phone) },
    req.file,
    { ipHash: hmacHex(process.env.OTP_HMAC_SECRET, req.ip || ""), userAgent: req.get("user-agent") || "" }
  );
  res.status(202).json(result);
});

router.get("/student/overview", requireAuth, async (req, res) => {
  const latestApplication = await query(
    "SELECT status FROM verification_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1",
    [req.user.id]
  );
  const applicationStatus = latestApplication.rows[0]?.status || null;
  const studentKycApproved = req.user.verification_status === "approved" &&
    req.user.verified_until && new Date(req.user.verified_until) > new Date() &&
    applicationStatus === "approved";
  if (!studentKycApproved || !req.user.institutional_email_verified_at || !req.user.profile_completed_at) {
    return res.status(403).json({
      error: "ACCOUNT_NOT_READY",
      message: "Your student registration is incomplete. Wallet and student activity unlock after your student ID is approved and institutional email is verified."
    });
  }

  const overview = await withTransaction(async (client) => {
    const wallet = await ensureStudentWallet(client, req.user.id);
    const balance = await getAccountBalance(wallet.id, client);
    const entries = await client.query(
      "SELECT le.side,le.amount_kes,lt.event_type,lt.description,lt.created_at,lt.metadata FROM ledger_entries le JOIN ledger_transactions lt ON lt.id=le.transaction_id WHERE le.account_id=$1 ORDER BY lt.created_at DESC LIMIT 50",
      [wallet.id]
    );
    const payouts = await client.query(
      "SELECT id,amount_kes,status,created_at,completed_at FROM payouts WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",
      [req.user.id]
    );
    const received = await client.query("SELECT COALESCE(SUM(amount_kes),0)::bigint AS total FROM ledger_entries WHERE account_id=$1 AND side='credit'", [wallet.id]);
    const withdrawn = await client.query("SELECT COALESCE(SUM(amount_kes),0)::bigint AS total FROM payouts WHERE user_id=$1 AND status='completed'", [req.user.id]);
    const pending = await client.query("SELECT COALESCE(SUM(amount_kes),0)::bigint AS total FROM payouts WHERE user_id=$1 AND status IN ('reserved','pending','processing','pending_review','submission_unknown')", [req.user.id]);
    return {
      balance,
      entries: entries.rows,
      payouts: payouts.rows,
      received: Number(received.rows[0].total),
      withdrawn: Number(withdrawn.rows[0].total),
      pending: Number(pending.rows[0].total)
    };
  });

  const accountAgeDays = Math.max(0, Math.floor((Date.now() - new Date(req.user.support_requested_at).getTime()) / 86400000));
  const wait = Math.min(accountAgeDays / 14, 1) * 100;
  const need = (req.user.helb_delayed ? 50 : 0) + (req.user.cooking_restricted ? 50 : 0);
  const verified = req.user.verification_status === "approved" && req.user.verified_until && new Date(req.user.verified_until) > new Date();
  const integrity = verified ? 100 : 0;
  const rotation = accountAgeDays >= 7 ? 100 : (accountAgeDays / 7) * 100;
  const priority = 0.4 * wait + 0.25 * need + 0.2 * integrity + 0.15 * rotation;

  const transactions = [
    ...overview.entries
      .filter((entry) => !["student_payout_reserved","payout_reservation_released"].includes(entry.event_type))
      .map((entry) => ({
        date: entry.created_at,
        label: entry.description,
        amount: (entry.side === "credit" ? "+" : "-") + Number(entry.amount_kes),
        status: "Posted"
      })),
    ...overview.payouts.map((payout) => ({
      date: payout.created_at,
      label: "M-Pesa withdrawal",
      amount: "-" + Number(payout.amount_kes),
      status: payout.status
    }))
  ].sort((a,b) => new Date(b.date) - new Date(a.date)).slice(0,50);

  res.json({
    user: {
      handle: req.user.public_handle,
      institutionCode: req.user.institution_code,
      status: req.user.verification_status,
      daysWaiting: accountAgeDays,
      verifiedUntil: req.user.verified_until,
      helbDelayed: req.user.helb_delayed,
      cookingRestricted: req.user.cooking_restricted
    },
    wallet: {
      balanceKes: overview.balance,
      receivedKes: overview.received,
      withdrawnKes: overview.withdrawn,
      pendingKes: overview.pending
    },
    transactions,
    priority: {
      total: Number(priority.toFixed(1)),
      wait: Number((0.4 * wait).toFixed(1)),
      need: Number((0.25 * need).toFixed(1)),
      integrity: Number((0.2 * integrity).toFixed(1)),
      rotation: Number((0.15 * rotation).toFixed(1))
    }
  });
});

router.patch("/student/preferences", requireAuth, async (req, res) => {
  const body = z.object({ helbDelayed: z.boolean(), cookingRestricted: z.boolean() }).parse(req.body);
  await query("UPDATE users SET helb_delayed=$1,cooking_restricted=$2,updated_at=NOW() WHERE id=$3", [body.helbDelayed, body.cookingRestricted, req.user.id]);
  res.json({ updated: true });
});

router.post("/student/payouts", requireAuth, async (req, res) => {
  if (process.env.PAYOUTS_ENABLED !== "true") return res.status(503).json({ error: "PAYOUTS_DISABLED", message: "Student payouts are temporarily disabled until the Paylix payout channel, callback and financial controls pass production checks." });
  if (!paylixConfigured() || !process.env.PII_ENCRYPTION_KEY) return res.status(503).json({ error: "PAYLIX_NOT_CONFIGURED", message: "M-Pesa payouts are not configured safely on this server." });
  const body = payoutSchema.parse(req.body);
  let payout;

  payout = await withTransaction(async (client) => {
    const userResult = await client.query("SELECT * FROM users WHERE id=$1 FOR UPDATE", [req.user.id]);
    const user = userResult.rows[0];
    if (!user || user.verification_status !== "approved" || !user.verified_until || new Date(user.verified_until) <= new Date()) {
      throw Object.assign(new Error("Your student verification must be approved and current before requesting a payout."), { status: 403 });
    }
    if (!user.institutional_email_verified_at) throw Object.assign(new Error("Verify your institutional email before requesting a payout."), { status: 409 });
    if (!user.profile_completed_at) throw Object.assign(new Error("Complete your student profile before requesting a payout."), { status: 409 });
    if (!user.phone_ciphertext || !user.phone_verified_at) throw Object.assign(new Error("Verify your payout phone number in the student dashboard before requesting a payout."), { status: 409 });

    const active = await client.query(
      "SELECT id FROM payouts WHERE user_id=$1 AND status IN ('reserved','pending','processing','pending_review','submission_unknown') LIMIT 1",
      [user.id]
    );
    if (active.rowCount) {
      throw Object.assign(new Error("You already have a payout awaiting a Paylix result. Check its status before requesting another."), { status: 409 });
    }

    const phone = decryptPII(user.phone_ciphertext);
    const wallet = await ensureStudentWallet(client, user.id);
    const providerWallet = await accountByCode(client, "ASSET_PAYOUT_WALLET");
    const providerReserved = await accountByCode(client, "ASSET_PAYOUT_RESERVED");
    const payable = await accountByCode(client, "PAYOUTS_PAYABLE");
    const lockIds = [wallet.id, providerWallet.id, providerReserved.id, payable.id].sort();
    const locked = await client.query(
      "SELECT id FROM ledger_accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
      [lockIds]
    );
    if (locked.rowCount !== lockIds.length) throw new Error("One or more payout ledger accounts are missing.");

    const studentBalance = await getAccountBalance(wallet.id, client);
    if (studentBalance < body.amount) {
      throw Object.assign(new Error("Your available meal-support balance is insufficient."), { status: 409 });
    }
    const providerBalance = await getAccountBalance(providerWallet.id, client);
    if (providerBalance < body.amount) {
      throw Object.assign(new Error("The Paylix payout wallet has insufficient available funds. Meza administrators must top it up before student payouts can be sent."), { status: 409 });
    }

    const id = crypto.randomUUID();
    const externalReference = "MEZA-PAYOUT-" + id.replace(/-/g, "").slice(0,24).toUpperCase();
    const idempotencyKey = "meza-payout-" + id;
    const created = await client.query(
      "INSERT INTO payouts(id,user_id,phone_ciphertext,amount_kes,external_reference,idempotency_key,status) VALUES($1,$2,$3,$4,$5,$6,'reserved') RETURNING *",
      [id, user.id, user.phone_ciphertext, body.amount, externalReference, idempotencyKey]
    );

    await postJournal(client, {
      reference: "payout-reserve:" + id,
      eventType: "student_payout_reserved",
      description: "Reserve student entitlement and Paylix payout-wallet liquidity",
      metadata: { payoutId: id },
      entries: [
        { accountId: wallet.id, side: "debit", amount: body.amount },
        { accountId: payable.id, side: "credit", amount: body.amount },
        { accountId: providerReserved.id, side: "debit", amount: body.amount },
        { accountId: providerWallet.id, side: "credit", amount: body.amount }
      ]
    });
    return { row: created.rows[0], phone };
  });

  try {
    const provider = await initiatePayout({
      amount: body.amount,
      phone: payout.phone,
      reference: payout.row.external_reference,
      idempotencyKey: payout.row.idempotency_key
    });
    await query(
      "UPDATE payouts SET provider_transaction_id=COALESCE(provider_transaction_id,$1),status=CASE WHEN status IN ('completed','failed','cancelled','reversed','pending_review') THEN status WHEN $2='pending_review' THEN 'pending_review' ELSE 'pending' END,provider_fee_kes=CASE WHEN $4::bigint>0 THEN $4 ELSE provider_fee_kes END,provider_message=$3,updated_at=NOW() WHERE id=$5",
      [provider.transaction_id || null, provider.status, provider.status || "submitted", Number(provider.fee || 0), payout.row.id]
    );
    res.status(202).json({ id: payout.row.public_id, status: provider.status || "pending", message: "Payout request submitted. Both student and provider funds are reserved until Paylix confirms or rejects the transfer." });
  } catch (error) {
    if (error.status && error.status >= 400 && error.status < 500 && !error.ambiguous) {
      await withTransaction(async (client) => {
        const result = await client.query("SELECT * FROM payouts WHERE id=$1 FOR UPDATE", [payout.row.id]);
        const row = result.rows[0];
        if (!row) return;
        if (!["completed","failed","cancelled","reversed"].includes(row.status)) {
          await releasePayoutReservation(client, row, error.message);
          await client.query("UPDATE payouts SET status='failed',provider_message=$1,updated_at=NOW() WHERE id=$2", [error.message.slice(0,300), row.id]);
        } else if (row.status === "completed") {
          await client.query("INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES('payout',$1,'provider_submission_error_after_completion',$2)", [row.id, { message: error.message.slice(0,250) }]);
        }
      });
      throw error;
    }
    await query("UPDATE payouts SET status=CASE WHEN status IN ('completed','failed','cancelled','reversed') THEN status ELSE 'submission_unknown' END,provider_message=$1,updated_at=NOW() WHERE id=$2", [error.message.slice(0,300), payout.row.id]);
    return res.status(202).json({ id: payout.row.public_id, status: "submission_unknown", message: "The provider response is uncertain. Student and provider funds remain reserved while the transaction is reconciled. Do not submit another payout." });
  }
});

router.get("/student/payouts/:id", requireAuth, async (req, res) => {
  const result = await query("SELECT public_id,amount_kes,status,provider_message,created_at,completed_at FROM payouts WHERE public_id=$1 AND user_id=$2", [req.params.id, req.user.id]);
  if (!result.rowCount) return res.status(404).json({ error: "NOT_FOUND", message: "Payout not found." });
  const payout = result.rows[0];
  res.json({ id: payout.public_id, amount: Number(payout.amount_kes), status: payout.status, message: payout.provider_message, createdAt: payout.created_at, completedAt: payout.completed_at });
});

router.post("/donations/stk", async (req, res) => {
  if (process.env.PAYMENTS_ENABLED !== "true") {
    return res.status(503).json({ error: "PAYMENTS_DISABLED", message: "M-Pesa donations are temporarily unavailable until the collection channel and payment controls are approved." });
  }
  if (!paylixConfigured() || !process.env.PII_ENCRYPTION_KEY) {
    return res.status(503).json({ error: "PAYLIX_NOT_CONFIGURED", message: "M-Pesa collection is not safely configured on this server." });
  }
  const channel = await checkPaylixCollectionChannel();
  if (!channel.ready) {
    return res.status(503).json({ error: "PAYLIX_CHANNEL_NOT_READY", message: "The Paylix collection channel is not active and verified. No M-Pesa prompt has been sent." });
  }

  const body = donationSchema.parse(req.body);
  let phone;
  try {
    phone = normalizeKenyanPhone(body.phone);
  } catch (error) {
    error.status = 400;
    error.code = "INVALID_MPESA_PHONE";
    throw error;
  }

  const idempotencyKey = body.idempotencyKey || crypto.randomUUID();
  const created = await withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [idempotencyKey]);
    const existing = await client.query(
      "SELECT id,public_id,amount_kes,status,external_reference,donor_phone_ciphertext FROM donations WHERE idempotency_key=$1 FOR UPDATE",
      [idempotencyKey]
    );
    if (existing.rowCount) {
      const row = existing.rows[0];
      if (Number(row.amount_kes) !== body.amount || decryptPII(row.donor_phone_ciphertext) !== phone) {
        throw Object.assign(new Error("This checkout reference has already been used for different payment details. Start a new donation."), { status: 409, code: "IDEMPOTENCY_CONFLICT" });
      }
      return { row, isNew: false };
    }

    const id = crypto.randomUUID();
    const publicId = crypto.randomUUID();
    const reference = "MEZA-DONATION-" + id.replace(/-/g, "").slice(0,24).toUpperCase();
    const inserted = await client.query(
      "INSERT INTO donations(id,public_id,user_id,donor_phone_ciphertext,amount_kes,allocation_preference,external_reference,idempotency_key,status) VALUES($1,$2,NULL,$3,$4,$5,$6,$7,'pending') RETURNING id,public_id,amount_kes,status,external_reference",
      [id, publicId, encryptPII(phone), body.amount, body.allocationPreference, reference, idempotencyKey]
    );
    return { row: inserted.rows[0], isNew: true };
  });

  const donation = created.row;
  if (!created.isNew) {
    return res.status(202).json({
      donation: donation.public_id,
      amount: Number(donation.amount_kes),
      status: donation.status,
      message: donation.status === "completed"
        ? "This donation has already been confirmed."
        : "This donation request already exists. Check its status; no second M-Pesa prompt was sent."
    });
  }

  try {
    const provider = await initiateStk({
      amount: body.amount,
      phone,
      reference: donation.external_reference,
      description: "Meza student meal support donation"
    });
    const providerStatus = String(provider.status || "pending").toLowerCase();
    const safeFee = Number.isSafeInteger(Number(provider.fee)) && Number(provider.fee) >= 0 ? Number(provider.fee) : 0;
    await query(
      "UPDATE donations SET provider_transaction_id=COALESCE(provider_transaction_id,$1),status=CASE WHEN status IN ('completed','failed','cancelled','reversed') THEN status WHEN $2 IN ('failed','cancelled') THEN $2 ELSE 'processing' END,provider_fee_kes=CASE WHEN $4::bigint>0 THEN $4 ELSE provider_fee_kes END,provider_message=$3,updated_at=NOW() WHERE id=$5",
      [provider.transaction_id || null, providerStatus, String(provider.message || "M-Pesa prompt submitted").slice(0,300), safeFee, donation.id]
    );
    return res.status(202).json({
      donation: donation.public_id,
      amount: body.amount,
      status: providerStatus,
      transactionId: provider.transaction_id || null,
      message: "M-Pesa prompt sent. Approve the exact amount on your phone. Meza will issue a receipt only after Paylix confirms the payment."
    });
  } catch (error) {
    if (error.ambiguous) {
      await query(
        "UPDATE donations SET status=CASE WHEN status IN ('completed','failed','cancelled','reversed') THEN status ELSE 'processing' END,provider_message=$1,updated_at=NOW() WHERE id=$2",
        [String(error.message).slice(0,300), donation.id]
      );
      return res.status(202).json({
        donation: donation.public_id,
        amount: body.amount,
        status: "processing",
        message: "The payment provider did not return a definitive response. Check this same donation's status before attempting another payment."
      });
    }
    await query(
      "UPDATE donations SET status=CASE WHEN status IN ('completed','failed','cancelled','reversed') THEN status ELSE 'failed' END,provider_message=$1,updated_at=NOW() WHERE id=$2",
      [String(error.message).slice(0,300), donation.id]
    );
    throw error;
  }
});

router.get("/donations/:id", async (req, res) => {
  const result = await query("SELECT public_id,amount_kes,status,provider_transaction_id,external_reference,mpesa_receipt,provider_message,created_at,completed_at FROM donations WHERE public_id=$1", [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: "NOT_FOUND", message: "Donation not found." });
  res.json(publicDonation(result.rows[0]));
});

router.post("/feedback", async (req, res) => {
  if (!process.env.PII_ENCRYPTION_KEY) {
    return res.status(503).json({ error: "PII_ENCRYPTION_NOT_CONFIGURED", message: "Secure message storage is not configured. Please use the published support contact while the administrator completes encryption setup." });
  }
  const body = z.object({
    category: z.enum(["general","contribution","student","institution","feedback","privacy"]),
    name: z.string().trim().max(100).optional().default(""),
    email: z.union([z.string().trim().email().max(254), z.literal("")]).optional().default(""),
    message: z.string().trim().min(10).max(3000),
    page: z.string().trim().max(120).optional().default("/")
  }).parse(req.body);

  const id = crypto.randomUUID();
  const reference = "MZ-FB-" + id.replace(/-/g,"").slice(0,10).toUpperCase();
  const payload = {
    category: body.category,
    name: body.name || null,
    email: body.email || null,
    message: body.message,
    page: body.page || "/"
  };
  await query(
    "INSERT INTO feedback_submissions(id,public_reference,payload_ciphertext) VALUES($1,$2,$3)",
    [id, reference, encryptPII(JSON.stringify(payload))]
  );
  res.status(201).json({ received: true, reference });
});

router.get("/admin/feedback", requireAuth, requireAdmin, async (req, res) => {
  const status = String(req.query.status || "all");
  const allowed = new Set(["all","new","in_review","resolved","closed"]);
  if (!allowed.has(status)) return res.status(400).json({ error: "INVALID_FEEDBACK_STATUS", message: "Choose a valid feedback status." });
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const result = await query(
    "SELECT id,public_reference,payload_ciphertext,status,admin_note_ciphertext,submitted_by_firebase_uid,created_at,updated_at FROM feedback_submissions WHERE ($1='all' OR status=$1) ORDER BY created_at DESC LIMIT $2",
    [status, limit]
  );
  const items = result.rows.map((row) => {
    let payload = {};
    let adminNote = null;
    try { payload = JSON.parse(decryptPII(row.payload_ciphertext) || "{}"); }
    catch { payload = { message: "[This encrypted feedback record could not be opened. Check the encryption key and audit the record.]" }; }
    try { adminNote = row.admin_note_ciphertext ? decryptPII(row.admin_note_ciphertext) : null; }
    catch { adminNote = "[Unable to decrypt admin note]"; }
    return {
      id: row.id,
      reference: row.public_reference,
      category: payload.category || "general",
      name: payload.name || null,
      email: payload.email || null,
      message: payload.message || "",
      page: payload.page || "/",
      status: row.status,
      adminNote,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  });
  res.json({ feedback: items });
});

router.patch("/admin/feedback/:id", requireAuth, requireAdmin, async (req, res) => {
  const body = z.object({
    status: z.enum(["new","in_review","resolved","closed"]),
    adminNote: z.string().trim().max(1000).optional().default("")
  }).parse(req.body);
  const adminNote = body.adminNote ? encryptPII(body.adminNote) : null;
  const result = await query(
    "UPDATE feedback_submissions SET status=$1,admin_note_ciphertext=$2,updated_at=NOW() WHERE id=$3 RETURNING id,public_reference,status,updated_at",
    [body.status, adminNote, req.params.id]
  );
  if (!result.rowCount) return res.status(404).json({ error: "FEEDBACK_NOT_FOUND", message: "Feedback record not found." });
  await audit(req, "feedback.updated", "feedback", req.params.id, { status: body.status });
  res.json({ updated: true, reference: result.rows[0].public_reference, status: result.rows[0].status });
});

router.get("/admin/verifications", requireAuth, requireAdmin, async (req, res) => {
  res.json({ reviews: await listVerificationReviews() });
});

router.get("/admin/verifications/:id/document", requireAuth, requireAdmin, async (req, res) => {
  const document = await getReviewDocument(req.params.id);
  if (!document) return res.status(404).json({ error: "DOCUMENT_UNAVAILABLE", message: "The document is missing or its retention period has ended." });
  let imageBytes;
  try {
    if (document.buffer) {
      imageBytes = document.buffer;
    } else {
      await fs.access(document.path);
      const encryptedDocument = await fs.readFile(document.path, "utf8");
      imageBytes = Buffer.from(decryptPII(encryptedDocument), "base64");
    }
    if (!imageBytes.length) throw new Error("The decrypted verification image is empty.");
  } catch (error) {
    if (error.code === "ENOENT") return res.status(404).json({ error: "DOCUMENT_MISSING", message: "The private document is no longer available." });
    console.error("Private verification document could not be decrypted:", error.message);
    return res.status(500).json({ error: "DOCUMENT_DECRYPTION_FAILED", message: "The private student document could not be opened. Contact an administrator." });
  }
  res.setHeader("Content-Type", document.mimeType);
  res.setHeader("Cache-Control", "private, no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const extension = document.mimeType === "application/pdf" ? "pdf" : "jpg";
  res.setHeader("Content-Disposition", "inline; filename=\"student-verification." + extension + "\"");
  res.status(200).send(imageBytes);
});

router.post("/admin/verifications/:id/decision", requireAuth, requireAdmin, async (req, res) => {
  const body = z.object({ decision: z.enum(["approved","rejected"]), notes: z.string().max(1000).optional() }).parse(req.body);
  const result = await decideVerification({ requestId: req.params.id, decision: body.decision, reviewerUid: req.firebaseUser.uid, notes: body.notes });
  if (result.storageKey) {
    const root = process.env.KYC_STORAGE_DIR || path.resolve(".private/kyc");
    await fs.unlink(path.join(root, result.storageKey)).catch(() => {});
  }
  await audit(req, "verification.decision", "verification", req.params.id, { decision: body.decision });
  res.json({ requestId: result.requestId, status: result.status, verifiedUntil: result.verifiedUntil });
});

router.get("/admin/students", requireAuth, requireAdmin, async (req, res) => {
  const status = String(req.query.status || "all");
  const allowed = new Set(["all","approved","pending_manual_review","email_verified","rejected","expired","not_started"]);
  if (!allowed.has(status)) {
    return res.status(400).json({ error: "INVALID_STATUS", message: "Choose a supported student status." });
  }

  const search = String(req.query.q || "").trim().slice(0,100);
  const params = [];
  const where = [];

  if (status !== "all") {
    params.push(status);
    where.push("verification_status=$" + params.length);
  }

  if (search) {
    params.push(search);
    const index = params.length;
    where.push(
      "(position(lower($" + index + ") in lower(public_handle)) > 0 OR " +
      "position(lower($" + index + ") in lower(COALESCE(display_name,''))) > 0 OR " +
      "position(lower($" + index + ") in lower(COALESCE(email,''))) > 0)"
    );
  }

  params.push(Math.max(1, Math.min(500, Number.parseInt(req.query.limit,10) || 300)));
  const result = await query(
    "SELECT id,public_handle,display_name,email,institution_code,verification_status,verified_until,created_at FROM users " +
    (where.length ? "WHERE " + where.join(" AND ") + " " : "") +
    "ORDER BY created_at DESC LIMIT $" + params.length,
    params
  );
  res.json({ students: result.rows });
});

router.post("/admin/allocations", requireAuth, requireAdmin, async (req, res) => {
  const body = z.object({ userId: z.string().uuid(), amount: z.number().int().min(10).max(70000), note: z.string().max(300).optional() }).parse(req.body);
  const result = await allocateMealFunds({ userId: body.userId, amount: body.amount, actorUid: req.firebaseUser.uid, note: body.note || "" });
  await audit(req, "allocation.created", "user", body.userId, { amount: body.amount });
  res.status(201).json(result);
});

router.post("/admin/paylix/payout-wallet/topups", requireAuth, requireAdmin, async (req, res) => {
  if (process.env.PAYOUTS_ENABLED !== "true") {
    return res.status(503).json({ error: "PAYOUTS_DISABLED", message: "Provider wallet funding is disabled until the payout operation is activated." });
  }
  if (!process.env.PII_ENCRYPTION_KEY) {
    return res.status(503).json({ error: "PII_ENCRYPTION_NOT_CONFIGURED", message: "Secure phone-number storage is not configured." });
  }
  const body = z.object({
    amount: z.number().int().min(10).max(250000),
    phone: z.string().min(9).max(20),
    wallet: z.enum(["payout","service"]).default("payout")
  }).parse(req.body);

  if (!process.env.PAYLIX_API_KEY || !process.env.PAYLIX_CALLBACK_SECRET ||
      !process.env.PAYLIX_CALLBACK_URL?.startsWith("https://")) {
    return res.status(503).json({
      error: "PAYLIX_NOT_CONFIGURED",
      message: "Configure the Paylix API key, callback secret and HTTPS callback before funding a provider wallet."
    });
  }

  const phone = (await import("../services/security.js")).normalizeKenyanPhone(body.phone);
  const id = crypto.randomUUID();
  const reference = "MEZA-" + body.wallet.toUpperCase() + "-TOPUP-" + id.replace(/-/g, "").slice(0,24).toUpperCase();
  await query(
    "INSERT INTO paylix_wallet_topups(id,created_by_user_id,phone_ciphertext,amount_kes,external_reference,wallet,status) VALUES($1,$2,$3,$4,$5,$6,'pending')",
    [id, req.user.id, encryptPII(phone), body.amount, reference, body.wallet]
  );
  try {
    const provider = await initiatePayoutWalletTopup({ amount: body.amount, phone, reference, wallet: body.wallet });
    await query(
      "UPDATE paylix_wallet_topups SET provider_transaction_id=COALESCE(provider_transaction_id,$1),status=CASE WHEN status IN ('completed','failed','cancelled','reversed','pending_review') THEN status WHEN $2 IN ('failed','cancelled') THEN $2 ELSE 'processing' END,provider_message=$3,updated_at=NOW() WHERE id=$4",
      [provider.transaction_id || null, provider.status, provider.message || "STK prompt requested", id]
    );
    res.status(202).json({
      reference,
      transactionId: provider.transaction_id || null,
      status: provider.status || "pending",
      wallet: body.wallet,
      message: "Approve the M-Pesa prompt. The " + body.wallet + " wallet ledger is credited only after Paylix confirms the deposit."
    });
  } catch (error) {
    await query(
      "UPDATE paylix_wallet_topups SET status=CASE WHEN status IN ('completed','failed','cancelled','reversed') THEN status ELSE $1 END,provider_message=$2,updated_at=NOW() WHERE id=$3",
      [error.ambiguous ? "submission_unknown" : "failed", error.message.slice(0,300), id]
    );
    throw error;
  }
});

router.get("/admin/finance/summary", requireAuth, requireAdmin, async (req, res) => {
  const result = await query(
    "SELECT a.code,a.label,a.kind,COALESCE(SUM(CASE WHEN a.kind IN ('asset','expense') AND e.side='debit' THEN e.amount_kes WHEN a.kind IN ('asset','expense') AND e.side='credit' THEN -e.amount_kes WHEN a.kind NOT IN ('asset','expense') AND e.side='credit' THEN e.amount_kes ELSE -e.amount_kes END),0)::bigint AS balance_kes FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id=a.id WHERE a.owner_user_id IS NULL GROUP BY a.id ORDER BY a.code"
  );
  const incidents = await query("SELECT COUNT(*)::int AS count FROM finance_incidents WHERE resolved_at IS NULL");
  const topups = await query(
    "SELECT wallet,status,COUNT(*)::int AS count,COALESCE(SUM(amount_kes),0)::bigint AS amount_kes FROM paylix_wallet_topups GROUP BY wallet,status ORDER BY wallet,status"
  );
  res.json({
    accounts: result.rows.map((row) => ({ ...row, balanceKes: Number(row.balance_kes) })),
    walletTopups: topups.rows.map((row) => ({ ...row, amountKes: Number(row.amount_kes) })),
    unresolvedIncidents: incidents.rows[0].count
  });
});

router.get("/admin/dashboard", requireAuth, requireAdmin, async (req, res) => {
  const [donations, payouts, students, verifications, incidents, allocations, daily] = await Promise.all([
    query("SELECT COUNT(*)::int AS count,COALESCE(SUM(amount_kes),0)::bigint AS amount FROM donations WHERE status='completed'"),
    query("SELECT COUNT(*) FILTER (WHERE status='completed')::int AS count,COALESCE(SUM(amount_kes) FILTER (WHERE status='completed'),0)::bigint AS amount,COUNT(*) FILTER (WHERE status IN ('reserved','pending','processing','pending_review','submission_unknown'))::int AS pending_count FROM payouts"),
    query("SELECT COUNT(*) FILTER (WHERE verification_status='approved' AND verified_until>NOW())::int AS approved,COUNT(*) FILTER (WHERE verification_status IN ('pending_manual_review','document_submitted','ocr_processing'))::int AS pending,COUNT(*)::int AS total FROM users WHERE role='student'"),
    query("SELECT COUNT(*)::int AS count FROM verification_requests WHERE status='pending_manual_review'"),
    query("SELECT COUNT(*)::int AS count FROM finance_incidents WHERE resolved_at IS NULL"),
    query("SELECT COALESCE(SUM(le.amount_kes),0)::bigint AS amount FROM ledger_entries le JOIN ledger_transactions lt ON lt.id=le.transaction_id WHERE lt.event_type='student_allocation' AND le.side='credit'"),
    query("WITH days AS (SELECT generate_series(current_date-INTERVAL '13 days',current_date,INTERVAL '1 day')::date AS day) SELECT to_char(days.day,'YYYY-MM-DD') AS day,COALESCE(d.amount,0)::bigint AS donations_kes,COALESCE(p.amount,0)::bigint AS payouts_kes FROM days LEFT JOIN (SELECT created_at::date AS day,SUM(amount_kes) AS amount FROM donations WHERE status='completed' AND created_at>=current_date-INTERVAL '13 days' GROUP BY 1) d ON d.day=days.day LEFT JOIN (SELECT created_at::date AS day,SUM(amount_kes) AS amount FROM payouts WHERE status='completed' AND created_at>=current_date-INTERVAL '13 days' GROUP BY 1) p ON p.day=days.day ORDER BY days.day")
  ]);
  res.json({
    contributions: { count: donations.rows[0].count, amountKes: Number(donations.rows[0].amount) },
    payouts: { count: payouts.rows[0].count, pendingCount: payouts.rows[0].pending_count, amountKes: Number(payouts.rows[0].amount) },
    students: students.rows[0],
    pendingReviews: verifications.rows[0].count,
    unresolvedIncidents: incidents.rows[0].count,
    allocatedKes: Number(allocations.rows[0].amount),
    daily: daily.rows.map((row) => ({ day: row.day, donationsKes: Number(row.donations_kes), payoutsKes: Number(row.payouts_kes) })),
    generatedAt: new Date().toISOString()
  });
});

router.get("/admin/donations", requireAuth, requireAdmin, async (req, res) => {
  const result = await query("SELECT public_id,amount_kes,status,provider_transaction_id,mpesa_receipt,provider_fee_kes,provider_message,external_reference,created_at,completed_at FROM donations ORDER BY created_at DESC LIMIT 500");
  res.json({ donations: result.rows });
});

router.get("/admin/payouts", requireAuth, requireAdmin, async (req, res) => {
  const result = await query("SELECT p.public_id,p.amount_kes,p.status,p.provider_transaction_id,p.provider_fee_kes,p.provider_message,p.external_reference,p.created_at,p.completed_at,u.public_handle FROM payouts p JOIN users u ON u.id=p.user_id ORDER BY p.created_at DESC LIMIT 500");
  res.json({ payouts: result.rows });
});

router.get("/admin/wallet-topups", requireAuth, requireAdmin, async (req, res) => {
  const result = await query("SELECT id,amount_kes,wallet,status,provider_transaction_id,provider_message,external_reference,created_at,completed_at FROM paylix_wallet_topups ORDER BY created_at DESC LIMIT 300");
  res.json({ topups: result.rows.map((row) => ({ ...row, amount_kes: Number(row.amount_kes) })) });
});

router.get("/admin/incidents", requireAuth, requireAdmin, async (req, res) => {
  const result = await query("SELECT id,source_type,source_id,incident_type,details,created_at,resolved_at,resolution_note,resolved_by_firebase_uid FROM finance_incidents ORDER BY created_at DESC LIMIT 300");
  res.json({ incidents: result.rows });
});

router.post("/admin/incidents/:id/resolve", requireAuth, requireAdmin, async (req, res) => {
  const body = z.object({ resolutionNote: z.string().min(5).max(1000) }).parse(req.body);
  const result = await query(
    "UPDATE finance_incidents SET resolved_at=NOW(),resolution_note=$1,resolved_by_firebase_uid=$2 WHERE id=$3 AND resolved_at IS NULL RETURNING id",
    [body.resolutionNote, req.firebaseUser.uid, req.params.id]
  );
  if (!result.rowCount) return res.status(409).json({ error: "INCIDENT_ALREADY_RESOLVED", message: "The incident is already resolved or no longer exists." });
  await audit(req, "finance.incident.resolved", "finance_incident", req.params.id, { resolutionNote: body.resolutionNote });
  res.json({ resolved: true, id: result.rows[0].id });
});

router.get("/admin/ledger", requireAuth, requireAdmin, async (req, res) => {
  const limit = Math.max(1, Math.min(200, Number.parseInt(req.query.limit,10) || 100));
  const result = await query(
    "SELECT lt.id AS transaction_id,lt.reference,lt.event_type,lt.description,lt.created_at,la.code AS account_code,la.label AS account_label,le.side,le.amount_kes,lt.metadata FROM ledger_entries le JOIN ledger_transactions lt ON lt.id=le.transaction_id JOIN ledger_accounts la ON la.id=le.account_id ORDER BY lt.created_at DESC,le.created_at DESC LIMIT $1",
    [limit]
  );
  res.json({ entries: result.rows.map((row) => ({ ...row, amount_kes: Number(row.amount_kes) })) });
});

router.post("/admin/paylix/reconcile/:kind/:id", requireAuth, requireAdmin, async (req, res) => {
  const tableMap = {
    donations: { table: "donations", idColumn: "public_id" },
    payouts: { table: "payouts", idColumn: "public_id" },
    topups: { table: "paylix_wallet_topups", idColumn: "id" }
  };
  const config = tableMap[req.params.kind];
  if (!config) return res.status(400).json({ error: "INVALID_KIND", message: "Choose donations, payouts or topups." });
  const result = await query("SELECT id,provider_transaction_id,status,amount_kes FROM " + config.table + " WHERE " + config.idColumn + "=$1", [req.params.id]);
  if (!result.rowCount) return res.status(404).json({ error: "NOT_FOUND" });
  const local = result.rows[0];
  if (!local.provider_transaction_id) return res.status(409).json({ error: "NO_PROVIDER_REFERENCE", message: "No Paylix transaction reference is recorded for this entry." });
  const provider = await getPaylixTransaction(local.provider_transaction_id);
  const providerAmount = Number(provider.amount);
  const amountMatches = providerAmount === Number(local.amount_kes) && String(provider.currency || "KES") === "KES";
  if (!amountMatches) {
    await query(
      "INSERT INTO finance_incidents(source_type,source_id,incident_type,details) VALUES($1,$2,'reconciliation_amount_mismatch',$3)",
      [req.params.kind === "topups" ? "wallet_topup" : req.params.kind.slice(0,-1), local.id, {
        localAmount: Number(local.amount_kes), providerAmount, providerCurrency: provider.currency || null,
        providerTransactionId: provider.transaction_id || local.provider_transaction_id
      }]
    );
  }
  await audit(req, "paylix.reconciliation", req.params.kind, req.params.id, {
    localStatus: local.status, providerStatus: provider.status, amountMatches
  });
  res.json({
    transactionId: provider.transaction_id,
    localStatus: local.status,
    providerStatus: provider.status,
    localAmountKes: Number(local.amount_kes),
    providerAmountKes: providerAmount,
    amountMatches,
    note: "This check is read-only. A signature-verified callback remains the authority for ledger posting."
  });
});

export default router;
