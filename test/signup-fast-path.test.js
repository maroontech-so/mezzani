import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const verification = fs.readFileSync(root + "/src/services/verification.js", "utf8");
const api = fs.readFileSync(root + "/src/routes/api.js", "utf8");
const signup = fs.readFileSync(root + "/public/assets/js/signup-flow.js", "utf8");
const html = fs.readFileSync(root + "/public/signup.html", "utf8");
const render = fs.readFileSync(root + "/render.yaml", "utf8");

test("high-confidence OCR approval is independent of the later email OTP", () => {
  assert.match(verification, /const autoApprove = !manualReview && process\.env\.OCR_AUTO_APPROVE === "true" && ocrOutcome\.passed/);
  assert.match(verification, /Boolean\(signupSession && !preEmailOtp\)/);
  assert.match(api, /pre_email_otp: true/);
  assert.match(api, /autoApprovePendingStudentVerification\(req\.user\.id\)/);
});

test("only pending OCR matches can be promoted by the automatic review path", () => {
  const start = verification.indexOf("export async function autoApprovePendingStudentVerification");
  const end = verification.indexOf("export async function listVerificationReviews", start);
  assert.ok(start >= 0 && end > start);
  const handler = verification.slice(start, end);
  assert.match(handler, /OCR_AUTO_APPROVE !== "true"/);
  assert.match(handler, /status='pending_manual_review'/);
  assert.match(handler, /verification_method<>'manual_institution_review'/);
  assert.match(handler, /ocr_outcome='likely_match'/);
  assert.match(handler, /verification_requests SET status='approved'/);
});

test("signup displays processing and success, then follows the server's KYC decision", () => {
  assert.match(signup, /setPageLoader\(true,\s*\{\s*title: "Submitting your student ID"/);
  assert.match(signup, /showProcessingSuccess\(/);
  assert.match(signup, /const status = await api\("\/signup\/kyc\/status"\)/);
  assert.match(signup, /if \(status\.approved\)[\s\S]*?await requestEmailOtp\(\)/);
  assert.match(signup, /showPendingKycStatus\(status, true\)/);
  assert.match(signup, /status\.reviewReason/);
});

test("email OTP is requested only after KYC approval", () => {
  const start = signup.indexOf("async function requestEmailOtp()");
  const end = signup.indexOf('$("confirm-email-otp")', start);
  assert.ok(start >= 0 && end > start);
  assert.match(api, /user\.verification_status !== "approved"/);
  assert.match(signup.slice(start, end), /\/signup\/email\/request-otp/);
  assert.match(signup, /if \(kycStatus\.approved\)/);
});

test("mobile signup removes the decorative sidebar and heavy panel framing", () => {
  assert.match(html, /@media\(max-width:720px\)[\s\S]*?\.story\{display:none\}/);
  assert.match(html, /@media\(max-width:720px\)[\s\S]*?\.panel\{padding:26px 0 24px;border:0;border-radius:0;box-shadow:none\}/);
  assert.match(html, /id="kyc-status-detail"/);
  assert.match(html, /id="loader-success"/);
});
