import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const verification = fs.readFileSync(root + "/src/services/verification.js", "utf8");
const api = fs.readFileSync(root + "/src/routes/api.js", "utf8");
const signup = fs.readFileSync(root + "/public/assets/js/signup-flow.js", "utf8");
const html = fs.readFileSync(root + "/public/signup.html", "utf8");

test("high-confidence OCR approval is independent of the later email OTP", () => {
  assert.match(verification, /const autoApprove = !manualReview && process\.env\.OCR_AUTO_APPROVE === "true" && ocrOutcome\.passed/);
  assert.match(api, /pre_email_otp: true/);
  assert.match(api, /autoApprovePendingStudentVerification\(req\.user\.id\)/);
});

test("50 percent name matching requires the selected institution and submitted registration number", () => {
  assert.match(verification, /nameScore < 0\.5/);
  assert.match(verification, /nameScore >= 0\.5 && institutionFound && regPresent/);
  assert.match(verification, /institutionCandidates = \[institution\?\.name/);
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

test("signup displays processing feedback and requests email OTP even while KYC is pending", () => {
  assert.match(signup, /title: "Submitting your student ID"/);
  assert.match(signup, /showProcessingSuccess\(/);
  assert.match(signup, /const status = await api\("\/signup\/kyc\/status"\)/);
  assert.match(signup, /await requestEmailOtp\(\)/);
  assert.match(signup, /You can verify your institutional email now/);
  assert.match(signup, /refresh-kyc-status/);
});

test("email OTP is available for approved and pending-review applications but rejected applications are blocked", () => {
  const routeStart = api.indexOf('router.post("/signup/email/request-otp"');
  const routeEnd = api.indexOf('router.post("/signup/email/confirm-otp"', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  const route = api.slice(routeStart, routeEnd);
  assert.match(route, /kycApproved/);
  assert.match(route, /kycPendingReview/);
  assert.match(route, /applicationStatus === "pending_manual_review"/);
  assert.match(route, /STUDENT_KYC_NOT_READY/);
});

test("account creation during review remains incomplete until ID approval", () => {
  assert.match(verification, /const kycPendingReview = user\?\.verification_status === "pending_manual_review"/);
  assert.match(verification, /registrationComplete/);
  assert.match(verification, /profile_completed_at=CASE WHEN \$3 THEN COALESCE/);
  assert.match(api, /registrationComplete = Boolean\(kycApproved && institutionalEmailVerified/);
});

test("mobile signup keeps the clean layout and both review controls", () => {
  assert.match(html, /@media\(max-width:720px\)[\s\S]*?\.story\{display:none\}/);
  assert.match(html, /id="kyc-status-detail"/);
  assert.match(html, /id="check-kyc-status"/);
  assert.match(html, /id="refresh-kyc-status"/);
  assert.match(html, /id="loader-success"/);
});


test("logged-in applicants verify an institutional inbox and resume student ID submission on the same account", () => {
  assert.match(api, /router\.post\("\/student\/verification\/submit", requireAuth/);
  assert.match(api, /router\.post\("\/student\/registration\/complete"/);
  assert.match(verification, /verification_status=CASE WHEN verification_status IN \('pending_manual_review','approved','rejected'\)/);
  assert.match(signup, /prefillAuthenticatedRegistration\(status, savedDraft\?\.values \|\| \{\}\)/);
  assert.match(signup, /isCompletionEmailVerified\(\)/);
  assert.match(signup, /await api\("\/student\/verification\/submit"/);
  assert.match(signup, /await api\("\/student\/registration\/complete"/);
  assert.match(signup, /Your student ID is already awaiting review/);
  assert.match(html, /id="completion-email-panel"/);
  assert.match(html, /id="existing-account-completion-note"/);
});


test("existing-account registration is not marked complete before terms and privacy consent", () => {
  const otpUpdate = verification.slice(
    verification.indexOf("export async function confirmInstitutionalOtp"),
    verification.indexOf("export async function sendInstitutionalOtp")
  );
  const submitUpdate = verification.slice(
    verification.indexOf("export async function submitStudentVerification"),
    verification.indexOf("export async function autoApprovePendingStudentVerification")
  );
  const autoApprove = verification.slice(
    verification.indexOf("export async function autoApprovePendingStudentVerification"),
    verification.indexOf("export async function listVerificationReviews")
  );
  const decide = verification.slice(
    verification.indexOf("export async function decideVerification"),
  );
  assert.doesNotMatch(otpUpdate, /profile_completed_at=/);
  assert.doesNotMatch(submitUpdate, /profile_completed_at=/);
  assert.match(autoApprove, /purpose='terms_of_service'/);
  assert.match(autoApprove, /purpose='account_privacy'/);
  assert.match(decide, /purpose='terms_of_service'/);
  assert.match(decide, /purpose='account_privacy'/);
  assert.match(api, /router\.post\("\/student\/registration\/complete"/);
});
