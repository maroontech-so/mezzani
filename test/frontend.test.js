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
  assert.match(html, /id="signup-email-display"/);
  assert.match(html, /Firebase verification link/);
  assert.doesNotMatch(html, /kyc-email-otp/);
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

test("existing signed-in email accounts can continue institutional verification without entering their password twice", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /id="signup-account-login-status"[^>]*role="status"[^>]*aria-live="polite"/);
  const helperStart = backendSource.indexOf("async function createOrLinkSignupPassword()");
  const helperEnd = backendSource.indexOf("async function sendSignupPhoneOtp()", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = backendSource.slice(helperStart, helperEnd);
  assert.match(helper, /await current\.reload\(\)/);
  assert.match(helper, /const hasPassword = .*providerId === "password"/);
  assert.match(helper, /if \(hasPassword\) \{[\s\S]*?await current\.getIdToken\(true\)[\s\S]*?return;/);
  assert.doesNotMatch(helper, /if \(hasPassword\) await reauthenticateWithCredential/);
  assert.match(backendSource, /updateSignupAccountContext\(user\)/);
  assert.match(backendSource, /Meza will send the institutional verification link after you submit your student details/);
});

test("institutional email button stays clickable and reports readiness and request outcomes", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  const buttonMatch = html.match(/<button[^>]*id="request-institutional-otp-button"[^>]*>/);
  assert.ok(buttonMatch, "Institutional email action button must exist.");
  assert.doesNotMatch(buttonMatch[0], /\bdisabled\b/, "Readiness failures must not create an unclickable button.");
  assert.match(html, /id="signup-email-action-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(backendSource, /function setInstitutionalEmailButtonsBusy\(busy\)/);
  assert.match(backendSource, /function setInstitutionalEmailActionStatus\(message, stateName = "info"\)/);
  assert.match(backendSource, /await loadPlatformHealth\(\)/);
  assert.match(backendSource, /No verification link was confirmed as sent/);
});

test("browser backend has one institutionCode helper declaration", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  const declarations = [...backendSource.matchAll(/^function institutionCode\s*\(/gm)];
  assert.equal(declarations.length, 1, "A duplicate top-level institutionCode declaration prevents the module from parsing.");
});

test("browser integration verifies institutional email through Firebase action links", () => {
  const browserSource = fs.readFileSync(path.join(root,"public","assets","js","meza-backend.js"),"utf8");
  assert.match(browserSource, /sendEmailVerification\(user, \{ url: continueUrl, handleCodeInApp: false \}\)/);
  assert.match(browserSource, /auth\.currentUser\.emailVerified !== true/);
  assert.match(browserSource, /confirm-firebase/);
  assert.match(browserSource, /mezaSignupToken/);
  assert.match(browserSource, /meza\.pendingFirebaseSignupToken/);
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


test("institution selector filters as the user types and requires one selected result", () => {
  assert.match(html, /role="combobox"/);
  assert.match(html, /aria-controls="kyc-institution-options"/);
  assert.match(html, /id="kyc-institution-options" role="listbox"/);
  assert.match(html, /id="kyc-campus"[^>]*class="hidden"/);
  assert.match(institutionScript, /input\.addEventListener\("input"/);
  assert.match(institutionScript, /button\.setAttribute\("role", "option"\)/);
  assert.match(institutionScript, /selectInstitution\(record\.item\)/);
  assert.match(institutionScript, /restoreMezaInstitutionSelection/);
});

test("institutional verification failures log readable structured diagnostics", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.ok(backendSource.includes("error.requestId = payload.requestId || null"));
  assert.ok(backendSource.includes('" | HTTP=" + httpStatus'));
  assert.ok(backendSource.includes('" | requestId=" + requestId'));
  assert.ok(backendSource.includes('" | message=" + diagnosticMessage'));
});

test("Firebase token rejection is separated from database profile sync errors", () => {
  const authSource = fs.readFileSync(path.join(root, "src", "middleware", "auth.js"), "utf8");
  const start = authSource.indexOf("export async function requireAuth");
  const end = authSource.indexOf("export function requireAdmin", start);
  assert.ok(start >= 0 && end > start);
  const handler = authSource.slice(start, end);
  assert.ok(handler.includes("verifyIdToken"));
  assert.ok(handler.includes("req.user = await upsertAuthenticatedUser(decoded)"));
  assert.ok(handler.includes("return next(error)"));
  assert.ok(handler.includes('event: "firebase_authentication_rejected"'));
  assert.ok(handler.indexOf("verifyIdToken") < handler.indexOf("req.user = await upsertAuthenticatedUser(decoded)"));
});

test("homepage declares an existing local SVG favicon", () => {
  assert.ok(html.includes('rel="icon" type="image/svg+xml" href="/assets/images/meza-mark.svg"'));
  assert.ok(fs.existsSync(path.join(root, "public", "assets", "images", "meza-mark.svg")));
});

test("institution dropdown selection commits visibly and survives input blur", () => {
  assert.ok(institutionScript.includes("input.value = item.name"));
  assert.ok(institutionScript.includes("input.dataset.selectedInstitutionCode = item.code"));
  assert.ok(institutionScript.includes("select.value = item.code"));
  assert.ok(institutionScript.includes('listbox.addEventListener("pointerdown"'));
  assert.ok(institutionScript.includes("event.preventDefault()"));
  assert.ok(institutionScript.includes("listbox.contains(document.activeElement)"));
  assert.ok(institutionScript.includes("delete input.dataset.selectedInstitutionCode"));
});

test("institutional email continue identifies the exact missing or invalid signup field", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  const start = backendSource.indexOf("window.requestInstitutionalOtp = async function");
  const end = backendSource.indexOf("window.requestManualInstitutionReview = async function", start);
  assert.ok(start >= 0 && end > start);
  const handler = backendSource.slice(start, end);
  assert.match(handler, /is only a search entry; it has not been selected from the official institution results/);
  assert.match(handler, /does not match the selected institution record/);
  assert.match(handler, /does not have an approved institutional email domain in Meza yet/);
  assert.match(handler, /Enter your full name as it appears on your student record/);
  assert.match(handler, /Enter a valid age between 18 and 100/);
  assert.match(handler, /Enter your current town or county/);
  assert.match(handler, /Enter the phone number you will verify with an SMS code/);
  assert.match(backendSource, /Cannot continue yet:/);
  assert.match(backendSource, /function normalizeInstitutionLabel/);
});

test("student signup collects the required student profile and identity evidence", () => {
  for (const id of [
    "kyc-institution-search", "kyc-declared-name", "kyc-age", "kyc-location",
    "kyc-year-of-study", "kyc-phone", "kyc-email", "signup-email-display",
    "kyc-student-id", "kyc-document", "kyc-consent", "kyc-password",
    "kyc-password-confirm", "kyc-phone-otp"
  ]) assert.match(html, new RegExp('id="' + id + '"'));
  assert.match(html, /signup-step-6/);
  assert.match(html, /signup-recaptcha-container/);
  assert.ok(html.indexOf('id="signup-password-fields"') < html.indexOf('id="signup-step-2"'), "Password setup must happen before the verification link is requested.");
});

test("Firebase email, Google and phone providers are implemented in login and signup", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /data-login-method="email"/);
  assert.match(html, /data-login-method="google"/);
  assert.match(html, /data-login-method="phone"/);
  assert.match(html, /login-input-phone-wrap/);
  assert.match(backendSource, /signInWithEmailAndPassword/);
  assert.match(backendSource, /signInWithPopup/);
  assert.match(backendSource, /signInWithPhoneNumber/);
  assert.match(backendSource, /linkWithPhoneNumber/);
  assert.match(backendSource, /confirmSignupPhoneOtp/);
  assert.match(backendSource, /SIGNUP_EMAIL_MISMATCH/);
  assert.match(backendSource, /SIGNUP_PHONE_NOT_VERIFIED/);
});

test("Firebase institutional email verification and verified profile are enforced by the server", () => {
  const apiSource = fs.readFileSync(path.join(root, "src", "routes", "api.js"), "utf8");
  const verificationSource = fs.readFileSync(path.join(root, "src", "services", "verification.js"), "utf8");
  const migration = fs.readFileSync(path.join(root, "src", "db", "migrations", "008_student_signup_sessions.sql"), "utf8");
  const firebaseMethodMigration = fs.readFileSync(path.join(root, "src", "db", "migrations", "010_firebase_email_verification_method.sql"), "utf8");
  assert.match(apiSource, /\/signup\/institutional-email\/request-firebase-verification/);
  assert.match(apiSource, /\/signup\/institutional-email\/confirm-firebase/);
  assert.match(apiSource, /getVerifiedStudentSignupSession/);
  assert.match(verificationSource, /createFirebaseStudentSignupChallenge/);
  assert.match(verificationSource, /confirmFirebaseStudentSignupEmail/);
  assert.match(verificationSource, /firebaseUser\?\.email_verified !== true/);
  assert.match(verificationSource, /normalizeInstitutionalEmail|institutionalEmail/);
  assert.match(verificationSource, /firebaseUser\.phone_number/);
  assert.match(migration, /student_signup_challenges/);
  assert.match(migration, /phone_verified_at/);
  assert.match(migration, /year_of_study/);
  assert.match(firebaseMethodMigration, /institutional_email_firebase/);
});


test("Firebase institutional email verification is independent of KYC document storage readiness", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  const signupHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.match(backendSource, /const emailReady = Boolean\(platformHealth\.institutionalEmailVerificationAvailable\);/);
  assert.match(backendSource, /otpButton\.disabled = signupOtpRequestInProgress/);
  assert.doesNotMatch(backendSource, /otpButton\.disabled = !hasDomain \|\| !platformHealth\?\.authConfigured/);
  assert.doesNotMatch(backendSource, /otpButton\.disabled = !authReady \|\| !emailReady/);
  const requestHandler = backendSource.slice(
    backendSource.indexOf("window.requestInstitutionalOtp = async function"),
    backendSource.indexOf("window.requestManualInstitutionReview = async function")
  );
  assert.doesNotMatch(requestHandler, /kycSubmissionsAvailable/);
  assert.match(backendSource, /if \(!platformHealth\?\.kycSubmissionsAvailable\) return notify\("Student registration is paused until secure, durable document storage/);
  assert.match(signupHtml, /id="signup-storage-warning"/);
  assert.match(backendSource, /storageWarning\.classList\.toggle\("hidden", kycReady\)/);
});


test("signup supports a reachable, distinct manual-review route", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /id="manual-institution-review-button"[^>]*onclick="requestManualInstitutionReview\(\)"/);
  assert.match(html, /id="manual-review-mode-note"/);
  assert.match(html, /id="signup-password-fields"/);
  assert.match(backendSource, /manualInstitutionReviewRequested = active/);
  assert.match(backendSource, /emailVerified !== true/);
  assert.match(backendSource, /finishManualStudentReview/);
  assert.match(backendSource, /manualReview \? "true" : "false"/);
});

test("student evidence type is preserved through the final verification request", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  assert.match(html, /id="kyc-document-type"/);
  assert.match(backendSource, /body\.set\("document_type", document\.getElementById\("kyc-document-type"\)\?\.value \|\| "student_id"\)/);
});

test("phone verification and submission can be retried without leaving signup auth state locked", () => {
  const backendSource = fs.readFileSync(path.join(root, "public", "assets", "js", "meza-backend.js"), "utf8");
  const phoneHandler = backendSource.slice(
    backendSource.indexOf("window.confirmSignupPhoneOtp = async function"),
    backendSource.indexOf("window.resendSignupPhoneOtp = async function")
  );
  assert.match(phoneHandler, /finally \{\s*signupFlowInProgress = false;/);
  assert.match(phoneHandler, /finishManualStudentReview/);
  assert.match(phoneHandler, /finishStudentSignup/);
  assert.match(backendSource, /await auth\.currentUser\.reload\(\);\s*if \(auth\.currentUser\.phoneNumber === phone\)/);
});

test("server health reflects Firebase institutional verification prerequisites", () => {
  const apiSource = fs.readFileSync(path.join(root, "src", "routes", "api.js"), "utf8");
  assert.match(apiSource, /institutionalEmailVerificationAvailable = piiEncryptionConfigured && otpHmacConfigured && identityHashConfigured && authConfigured/);
  assert.match(apiSource, /institutionalOtpAvailable = emailConfigured && piiEncryptionConfigured && otpHmacConfigured && identityHashConfigured && authConfigured/);
  assert.match(apiSource, /phoneVerified = true/);
  assert.match(apiSource, /phone_verified: phoneVerified/);
  const verificationSource = fs.readFileSync(path.join(root, "src", "services", "verification.js"), "utf8");
  assert.match(verificationSource, /phone_verified_at=CASE WHEN \$14 THEN NOW\(\) ELSE phone_verified_at END/);
  assert.match(verificationSource, /Boolean\(input\.phone_verified\)/);
});

test("institution register stays disabled after a failed load until retry succeeds", () => {
  assert.match(institutionScript, /const registerReady = institutions\.length > 0/);
  assert.match(institutionScript, /select\.disabled = !registerReady/);
  assert.match(institutionScript, /input\.disabled = !registerReady/);
});
