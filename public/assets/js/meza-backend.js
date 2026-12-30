import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendEmailVerification, signOut, onAuthStateChanged, updateProfile
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

let configData = {};
try {
  const configResponse = await fetch("/api/config", { cache: "no-store" });
  if (!configResponse.ok) throw new Error("Service configuration is unavailable.");
  configData = await configResponse.json();
} catch (error) {
  console.error("Meza configuration could not be loaded:", error.message);
}
const firebaseConfig = configData.firebase || {};
let auth = null;
let provider = null;
let currentProfile = null;
let institutionalEmailVerified = false;
let pollingDonation = false;

const initialized = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.appId);
if (initialized) {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
}

function notify(message, type = "info") {
  if (typeof window.showToast === "function") window.showToast(message, type);
  else console.warn("[Meza]", message);
}

function state() {
  return window.MezaState || null;
}

function updateDashboardGate() {
  const s = state();
  const gate = document.getElementById("comrade-auth-gate");
  const dashboard = document.getElementById("comrade-dashboard");
  if (gate) gate.classList.toggle("hidden", Boolean(s?.comradeAuthenticated));
  if (dashboard) dashboard.classList.toggle("hidden", !s?.comradeAuthenticated);
}

async function api(path, options = {}) {
  const controller = new AbortController();
  const timeoutMs = Number(options.timeoutMs || 15000);
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (auth?.currentUser) headers.set("Authorization", "Bearer " + await auth.currentUser.getIdToken());
  const { timeoutMs: ignoredTimeout, ...fetchOptions } = options;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch("/api" + path, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
      cache: fetchOptions.method && fetchOptions.method !== "GET" ? fetchOptions.cache : (fetchOptions.cache || "no-store")
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.message || "The request could not be completed.");
      error.status = response.status;
      error.code = payload.error || "REQUEST_FAILED";
      throw error;
    }
    return payload;
  } catch (error) {
    if (error.name === "AbortError") {
      throw Object.assign(new Error("The server took too long to respond. Check the existing request before trying again."), { code: "REQUEST_TIMEOUT", status: 408 });
    }
    if (error instanceof TypeError) {
      throw Object.assign(new Error("A network connection could not be established. Check your connection and retry the same request."), { code: "NETWORK_UNAVAILABLE", status: 0 });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function errorMessage(error) {
  const messages = {
    PAYMENTS_DISABLED: "M-Pesa contributions are temporarily unavailable. Please try again later.",
    PAYLIX_NOT_CONFIGURED: "M-Pesa payments are not configured yet. No payment has been requested.",
  INSTITUTION_REGISTER_INCOMPLETE: "The institution register could not be validated. Refresh the page or contact Meza support.",
  INVALID_INSTITUTIONAL_EMAIL: "Enter a valid institutional email address.",
  PUBLIC_EMAIL_NOT_ALLOWED: "Use the email address issued by your university or college.",
  INSTITUTION_EMAIL_DOMAIN_NOT_ALLOWED: "This email domain is not approved for the selected institution. Check your official student email address.",
  ACCOUNT_EMAIL_UNVERIFIED: "Verify the email address on your Meza account before requesting manual institution review.",
  KYC_STORAGE_NOT_DURABLE: "Student document storage is not durably configured. Meza cannot accept identity documents until persistent encrypted storage is available.",
  EMAIL_NOT_CONFIGURED: "Student email verification is not available until a verified email-sending provider is configured.",
  EMAIL_DELIVERY_FAILED: "Meza could not deliver the verification code. Check the address or contact support.",
  AUTH_NOT_CONFIGURED: "Account sign-in is temporarily unavailable. The administrator must complete Firebase configuration.",
    INVALID_MPESA_PHONE: "Enter a valid Kenyan Safaricom number, for example 0712 345 678.",
    RATE_LIMITED: "Too many attempts. Wait a few minutes before trying again.",
    VALIDATION_ERROR: error?.message || "Some submitted information is invalid. Check the highlighted fields.",
    IDEMPOTENCY_CONFLICT: "This payment reference is already linked to different details. Check the pending payment before starting another one.",
    REQUEST_TIMEOUT: "The server response timed out. Check the same payment again; do not submit a second payment.",
    NETWORK_UNAVAILABLE: "The network connection failed. Your request may still be processing. Check the same payment before trying again.",
    INTERNAL_ERROR: "Meza could not complete the request due to a server error. No success has been assumed."
  };
  if (error?.code && messages[error.code]) return messages[error.code];
  if (error?.status === 401) return "Your sign-in session has expired. Sign in again and retry.";
  if (error?.status === 403) return "Your account is not authorised to perform this action.";
  if (error?.status === 404) return "The requested record could not be found.";
  if (error?.status === 429) return messages.RATE_LIMITED;
  return error?.message || "An unexpected error occurred. Please try again.";
}

function institutionCode() {
  return document.getElementById("kyc-campus")?.value || "";
}

const institutionState = { items: [], loaded: false, failed: false };
let manualInstitutionReviewRequested = false;

const institutionLabels = {
  public_chartered: "Public chartered universities",
  private_chartered: "Private chartered universities",
  specialized_public: "Specialized degree-awarding institutions",
  public_constituent_college: "Public constituent colleges",
  private_constituent_college: "Private constituent colleges",
  letter_of_interim_authority: "Institutions with interim authority"
};

async function loadInstitutionRegister() {
  const select = document.getElementById("kyc-campus");
  const search = document.getElementById("kyc-institution-search");
  const note = document.getElementById("institution-domain-note");
  if (!select) return;
  const setNote = (message, stateName = "") => {
    if (!note) return;
    note.textContent = message;
    if (stateName) note.dataset.state = stateName;
    else delete note.dataset.state;
  };
  const render = (filter = "") => {
    const needle = String(filter || "").trim().toLowerCase();
    const prior = select.value;
    const visible = institutionState.items.filter((item) =>
      !needle || [item.name, item.code, item.kind, item.recognition_status].some((value) => String(value || "").toLowerCase().includes(needle))
    );
    const groups = new Map();
    visible.forEach((item) => {
      if (!groups.has(item.kind)) groups.set(item.kind, []);
      groups.get(item.kind).push(item);
    });
    select.replaceChildren(new Option(visible.length ? "Choose your institution" : "No matching institutions", ""));
    groups.forEach((items, kind) => {
      const group = document.createElement("optgroup");
      group.label = institutionLabels[kind] || "Other recognised institutions";
      items.forEach((item) => {
        const option = new Option(item.name, item.code);
        option.dataset.emailEnabled = item.institutional_email_enabled ? "true" : "false";
        option.dataset.recognition = item.recognition_status || "";
        group.appendChild(option);
      });
      select.appendChild(group);
    });
    if (prior && visible.some((item) => item.code === prior)) select.value = prior;
    updateInstitutionDomainNote();
  };
  try {
    const result = await api("/institutions", { timeoutMs: 15000 });
    if (!Array.isArray(result.institutions) || result.institutions.length < 50) {
      throw Object.assign(new Error("The official institution register is incomplete."), { code: "INSTITUTION_REGISTER_INCOMPLETE" });
    }
    institutionState.items = result.institutions;
    institutionState.loaded = true;
    institutionState.failed = false;
    render(search?.value || "");
    if (search && !search.dataset.bound) {
      search.addEventListener("input", () => render(search.value));
      search.dataset.bound = "true";
    }
    select.addEventListener("change", updateInstitutionDomainNote);
    setNote("Choose your institution. Institutional email verification is enabled only where a verified institution domain is on file.", "ready");
  } catch (error) {
    institutionState.failed = true;
    select.replaceChildren(new Option("Institution register unavailable — retry page", ""));
    setNote("The institution register could not be loaded. Refresh the page before submitting student verification.", "unavailable");
    notify(errorMessage(error), "error");
  }
}

function updateInstitutionDomainNote() {
  const select = document.getElementById("kyc-campus");
  const note = document.getElementById("institution-domain-note");
  if (!select || !note) return;
  const option = select.selectedOptions?.[0];
  const manualButton = document.getElementById("manual-institution-review-button");
  const otpButton = document.getElementById("request-institutional-otp-button");
  if (!option || !option.value) {
    note.textContent = "Select your institution to check whether institutional email verification is supported.";
    delete note.dataset.state;
    if (manualButton) {
      manualButton.classList.add("hidden");
      manualButton.disabled = true;
    }
    if (otpButton) {
      otpButton.classList.remove("hidden");
      otpButton.disabled = true;
    }
    return;
  }
  const hasDomain = option.dataset.emailEnabled === "true";
  if (manualButton) {
    manualButton.classList.toggle("hidden", hasDomain);
    manualButton.disabled = !platformHealth?.kycSubmissionsAvailable;
  }
  if (otpButton) {
    otpButton.classList.toggle("hidden", !hasDomain);
    otpButton.disabled = !hasDomain || !platformHealth?.kycSubmissionsAvailable || !platformHealth?.institutionalOtpAvailable;
  }
  if (hasDomain) {
    note.textContent = "Institutional email verification is available for the institution's verified email domain.";
    note.dataset.state = "ready";
  } else {
    note.textContent = "No verified institutional email domain is published for this institution. You may request a manual review using your verified Meza account email and student evidence. A human reviewer must approve it.";
    note.dataset.state = "unavailable";
  }
}

function setProcessing(active, title = "", description = "", reference = "") {
  const modal = document.getElementById("proc-modal");
  if (!modal) return;
  const titleEl = document.getElementById("proc-title");
  const descEl = document.getElementById("proc-desc");
  const refEl = document.getElementById("proc-reference");
  if (titleEl && title) titleEl.textContent = title;
  if (descEl && description) descEl.textContent = description;
  if (refEl) refEl.textContent = reference ? "Meza reference: " + reference : "";
  modal.classList.toggle("hidden", !active);
  modal.classList.toggle("flex", Boolean(active));
  document.body.classList.toggle("overflow-hidden", Boolean(active));
}

function setDonationButton(button, loading, text) {
  if (!button) return;
  button.disabled = Boolean(loading);
  button.setAttribute("aria-busy", loading ? "true" : "false");
  if (loading) button.innerHTML = '<span class="button-spinner" aria-hidden="true"></span>' + text;
  else button.textContent = text;
}

async function hashDonationPhone(phone) {
  let canonical = String(phone || "").replace(/\D/g, "");
  if (canonical.startsWith("0")) canonical = "254" + canonical.slice(1);
  else if (canonical.startsWith("7") || canonical.startsWith("1")) canonical = "254" + canonical;
  const data = new TextEncoder().encode(canonical);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function pendingDonationStore() {
  try {
    const raw = sessionStorage.getItem("meza.pendingDonation");
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function savePendingDonation(value) {
  try { sessionStorage.setItem("meza.pendingDonation", JSON.stringify(value)); }
  catch { /* Session storage may be unavailable; the current page still tracks the request. */ }
}

function clearPendingDonation() {
  try { sessionStorage.removeItem("meza.pendingDonation"); }
  catch { /* Nothing else is required. */ }
  const checkButton = document.getElementById("check-donation-status");
  if (checkButton) checkButton.classList.add("hidden");
}

function showDonationSuccess(receipt) {
  const setText = (id, value) => {
    const node = document.getElementById(id);
    if (node) node.textContent = String(value ?? "—");
  };
  setText("receipt-amount", formatKes(receipt.amount));
  setText("receipt-reference", receipt.externalReference || receipt.id || "—");
  setText("receipt-mpesa", receipt.receipt || "Provider confirmed; M-Pesa receipt unavailable");
  setText("receipt-transaction", receipt.providerTransactionId || "—");
  setText("receipt-date", receipt.completedAt ? new Date(receipt.completedAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" }) : new Date().toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" }));
  const panel = document.getElementById("donation-success");
  if (panel) {
    panel.classList.remove("hidden");
    document.body.classList.add("overflow-hidden");
  }
  notify("Your M-Pesa contribution has been confirmed. Thank you.", "success");
}

window.printDonationReceipt = function () { window.print(); };
window.dismissDonationSuccess = function () {
  document.getElementById("donation-success")?.classList.add("hidden");
  document.body.classList.remove("overflow-hidden");
  if (typeof window.switchView === "function") window.switchView("home");
};

async function checkDonationStatus(donationId, timeoutCount = 24) {
  if (!donationId) return null;
  for (let attempt = 0; attempt < timeoutCount; attempt += 1) {
    let status;
    try {
      status = await api("/donations/" + encodeURIComponent(donationId), { timeoutMs: 10000 });
    } catch (error) {
      if (attempt === timeoutCount - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5000));
      continue;
    }
    if (status.status === "completed") {
      clearPendingDonation();
      showDonationSuccess(status);
      const log = document.getElementById("last-allocation-log");
      if (log) log.textContent = "Payment confirmed by Paylix. Receipt: " + (status.receipt || status.providerTransactionId || "confirmed") + ". Thank you for supporting Meza.";
      return status;
    }
    if (["failed", "cancelled", "reversed"].includes(status.status)) {
      clearPendingDonation();
      notify(status.status === "reversed" ? "This payment was reversed by the provider. It has not been counted as a successful contribution." : "This M-Pesa request was " + status.status + ". No student allocation was created.", "error");
      const log = document.getElementById("last-allocation-log");
      if (log) log.textContent = status.providerMessage || ("Payment status: " + status.status + ".");
      return status;
    }
    const description = status.status === "pending_review"
      ? "Paylix has placed this payment under review. Meza is waiting for the provider's final confirmation."
      : "Waiting for Paylix to confirm the payment. Do not initiate a second payment.";
    const log = document.getElementById("last-allocation-log");
    if (log) log.textContent = description + " Current status: " + status.status + ".";
    if (attempt < timeoutCount - 1) await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  const checkButton = document.getElementById("check-donation-status");
  if (checkButton) checkButton.classList.remove("hidden");
  notify("Your payment is still awaiting provider confirmation. Check this same payment again; do not submit a new donation.", "warning");
  return null;
}

window.checkLastDonationStatus = async function () {
  const pending = pendingDonationStore();
  if (!pending?.donationId) {
    notify("There is no saved payment reference to check.", "warning");
    return;
  }
  setProcessing(true, "Checking your payment…", "Checking the existing Paylix transaction. No new M-Pesa request will be sent.", pending.donationId);
  try {
    await checkDonationStatus(pending.donationId, 1);
  } catch (error) {
    notify(errorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
}

function institutionCode() {
  return document.getElementById("kyc-campus")?.value || "";
}

function formatKes(amount) {
  return "KES " + Number(amount || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function loadPublicSummary() {
  try {
    const summary = await api("/public/summary");
    const s = state();
    if (s) {
      s.totalDisbursedKes = Number(summary.successfulPayoutsKes || 0);
      s.lunchesShared = Math.floor(s.totalDisbursedKes / 100);
      s.approvedStudentCount = Number(summary.approvedStudents || 0);
      s.approvedStudentCount = Number(summary.approvedStudents || 0);
      let cumulativePayouts = 0;
      const payoutPoints = (summary.weeklyPayouts || []).map((item) => {
        cumulativePayouts += Number(item.amountKes || 0);
        return {
          label: new Date(item.day + "T00:00:00").toLocaleDateString("en-KE", { day: "numeric", month: "short" }),
          kes: cumulativePayouts
        };
      });
      s.impactSeries = cumulativePayouts > 0 ? payoutPoints : [];
      if (typeof window.renderAll === "function") window.renderAll();
    }
  } catch (error) {
    console.warn("Meza public metrics are temporarily unavailable:", error.message);
  }
}

async function loadStudentOverview() {
  if (!auth?.currentUser) return null;
  const data = await api("/student/overview");
  const s = state();
  if (!s) return data;

  const user = data.user || {};
  const wallet = data.wallet || {};
  const daysWaiting = Math.max(0, Number(user.daysWaiting || 0));

  s.comrades = [{
    handle: user.handle || currentProfile?.handle || "student",
    campus: user.institutionCode || "Pending verification",
    daysWaiting,
    helbDelayed: Boolean(user.helbDelayed),
    cookingBan: Boolean(user.cookingRestricted),
    integrity: user.status === "approved" ? 100 : 0,
    wallet: Number(wallet.balanceKes || 0),
    isCurrent: true
  }];

  s.comradeHistory = (data.transactions || []).map((item) => ({
    time: new Date(item.date).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" }),
    label: item.label,
    amount: String(item.amount).startsWith("-") ? "KES " + String(item.amount).slice(1) : "+KES " + String(item.amount).replace(/^\+/, ""),
    status: item.status
  }));

  const handle = user.handle || currentProfile?.handle || "student";
  const navLabel = document.getElementById("nav-account-label");
  if (navLabel) navLabel.textContent = handle;
  const campus = document.getElementById("comrade-campus-badge");
  if (campus) campus.textContent = (user.status === "approved" ? "Verified · " : "Verification · ") + (user.institutionCode || "Pending review");
  const balance = document.getElementById("comrade-balance");
  if (balance) balance.textContent = formatKes(wallet.balanceKes);
  const priority = document.getElementById("comrade-priority-total");
  if (priority) priority.textContent = Number(data.priority?.total || 0).toFixed(1);
  const helb = document.getElementById("flag-helb");
  const cooking = document.getElementById("flag-cooking");
  if (helb) helb.checked = Boolean(user.helbDelayed);
  if (cooking) cooking.checked = Boolean(user.cookingRestricted);

  if (typeof window.renderAll === "function") window.renderAll();
  return data;
}

async function activateUser(user, navigate = true) {
  try {
    currentProfile = await api("/me");
    const profile = currentProfile.user || {};
    const verified = profile.verificationStatus === "approved" &&
      profile.verifiedUntil && new Date(profile.verifiedUntil) > new Date();
    const s = state();
    if (s) {
      s.comradeAuthenticated = Boolean(verified);
      s.institutionalEmailVerified = Boolean(profile.institutionalEmailVerifiedAt);
    }
    institutionalEmailVerified = Boolean(profile.institutionalEmailVerifiedAt);
    updateDashboardGate();

    const navLabel = document.getElementById("nav-account-label");
    if (navLabel) navLabel.textContent = profile.handle || "My account";
    if (navigate && typeof window.switchView === "function") window.switchView("comrade");

    if (verified) {
      await loadStudentOverview();
      notify("Signed in. Your student account is verified.");
    } else {
      if (typeof window.switchAuthTab === "function") window.switchAuthTab("kyc");
      if (profile.verificationStatus === "pending_manual_review" || profile.verificationStatus === "document_submitted") {
        const current = state();
        if (current) current.signupStep = 5;
        if (typeof window.updateSignupStepUI === "function") window.updateSignupStepUI();
        const headline = document.querySelector("#signup-step-5 h3");
        const paragraph = document.querySelector("#signup-step-5 p");
        if (headline) headline.textContent = "Verification is under review";
        if (paragraph) paragraph.textContent = "Your submission is in Meza's private review queue. Your student wallet becomes available after approval.";
      } else if (profile.institutionalEmailVerifiedAt && typeof window.goSignupStep === "function") {
        window.goSignupStep(3);
      }
      notify("Signed in. Complete or check your student verification.");
    }
  } catch (error) {
    notify(errorMessage(error), "error");
  }
}

async function googleSignIn() {
  if (!auth || !provider) {
    notify("Firebase is not configured. Add the Firebase web configuration in Render.");
    return;
  }
  try {
    const result = await signInWithPopup(auth, provider);
    await activateUser(result.user, true);
  } catch (error) {
    console.error("Google sign-in failed:", error);
    notify(error.code === "auth/unauthorized-domain"
      ? "Add this Render hostname to Firebase Authentication's authorised domains."
      : error.message || "Google sign-in failed.");
  }
}

function authErrorMessage(error) {
  const messages = {
    "auth/invalid-credential": "The email or password is incorrect.",
    "auth/user-not-found": "No account exists for this email. Create an account or use Google sign-in.",
    "auth/email-already-in-use": "An account already exists for this email. Sign in instead.",
    "auth/weak-password": "Choose a stronger password with at least eight characters.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/too-many-requests": "Firebase has temporarily limited sign-in attempts. Wait before trying again.",
    "auth/network-request-failed": "Firebase could not be reached. Check your internet connection.",
    "auth/unauthorized-domain": "Add this Render hostname to Firebase Authentication's authorised domains.",
    "auth/popup-closed-by-user": "The Google sign-in window was closed before completing."
  };
  return messages[error?.code] || errorMessage(error);
}

async function emailSignIn() {
  if (!auth) return notify("Firebase is not configured.", "error");
  const email = document.getElementById("login-email")?.value.trim();
  const password = document.getElementById("login-password")?.value || "";
  if (!email || password.length < 8) return notify("Enter your email and password (at least eight characters).", "error");
  setProcessing(true, "Signing in…", "Firebase is securely verifying your account.");
  try {
    const result = await signInWithEmailAndPassword(auth, email, password);
    await activateUser(result.user, true);
    notify("Signed in successfully.", "success");
  } catch (error) {
    notify(authErrorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
}

async function emailRegister() {
  if (!auth) return notify("Firebase is not configured.", "error");
  const email = document.getElementById("login-email")?.value.trim();
  const password = document.getElementById("login-password")?.value || "";
  if (!email || password.length < 8) return notify("Enter your email and a password of at least eight characters.", "error");
  setProcessing(true, "Creating your account…", "Firebase is creating your secure Meza account and sending an email-verification link.");
  try {
    const result = await createUserWithEmailAndPassword(auth, email, password);
    await sendEmailVerification(result.user);
    await activateUser(result.user, true);
    notify("Account created. Open the verification link sent to your email before requesting manual institution review.", "success");
  } catch (error) {
    notify(authErrorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
}

window.resendAccountVerification = async function () {
  if (!auth?.currentUser) return notify("Sign in to your Meza account first.", "error");
  try {
    await auth.currentUser.reload();
    if (auth.currentUser.emailVerified) {
      await auth.currentUser.getIdToken(true);
      return notify("Your account email is already verified.", "success");
    }
    await sendEmailVerification(auth.currentUser);
    notify("A new verification link has been sent to your Meza account email.", "success");
  } catch (error) {
    notify(authErrorMessage(error), "error");
  }
};

window.triggerGoogleSignIn = googleSignIn;
window.sendOtp = emailSignIn;
window.registerEmailAccount = emailRegister;

window.syncComradeGate = function () {
  updateDashboardGate();
  if (auth?.currentUser && state()?.comradeAuthenticated) {
    loadStudentOverview().catch((error) => notify(errorMessage(error), "error"));
  }
};

window.verifyOtpLogin = function () {
  notify("Use Firebase email/password or Google sign-in. Institutional email codes are reserved for student eligibility verification.", "info");
};

window.resetOtpStep = function () {
  document.getElementById("login-step-phone")?.classList.remove("hidden");
  document.getElementById("login-step-otp")?.classList.add("hidden");
};

window.requestInstitutionalOtp = async function () {
  if (!auth?.currentUser) return notify("Sign in with Google or email before starting student verification.");
  const email = document.getElementById("kyc-email")?.value.trim();
  const code = institutionCode();
  const institutionOption = document.getElementById("kyc-campus")?.selectedOptions?.[0];
  if (!platformHealth?.kycSubmissionsAvailable) return notify("Student applications are temporarily unavailable because private, durable document storage has not passed the server readiness check. No documents have been accepted.", "error");
  if (!platformHealth?.institutionalOtpAvailable) return notify("Institutional email verification is not ready. The server needs an approved email provider, OTP signing key, identity fingerprint key and Firebase configuration.", "error");
  if (!institutionState.loaded || institutionState.failed) return notify("The official institution register is unavailable. Refresh the page before continuing.", "error");
  if (!code || !institutionOption?.value) return notify("Select your university or college before continuing.", "error");
  if (institutionOption.dataset.emailEnabled !== "true") return notify("Meza does not yet have a verified institutional email domain for this institution. Contact support for an alternative manual verification route.", "warning");
  if (!email) return notify("Enter your institutional email address.", "error");
  if (!institutionOption.dataset.recognition) return notify("The selected institution is missing its recognition classification. Contact support.", "error");
  manualInstitutionReviewRequested = false;
  setProcessing(true, "Sending verification code…", "Meza is sending a one-time code to the institution email address you supplied.");
  try {
    const result = await api("/verification/email/request-otp", {
      method: "POST",
      body: JSON.stringify({ institutionalEmail: email, institutionCode: code })
    });
    notify("Verification code sent to " + result.email + ".");
    const s = state();
    if (typeof window.goSignupStep === "function") window.goSignupStep(2);
  } catch (error) {
    notify(errorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
};

window.requestManualInstitutionReview = async function () {
  if (!auth?.currentUser) return notify("Sign in with Firebase before requesting manual student review.", "error");
  if (!platformHealth?.kycSubmissionsAvailable) return notify("Student applications are temporarily unavailable because private, durable document storage has not passed the server readiness check.", "error");
  const option = document.getElementById("kyc-campus")?.selectedOptions?.[0];
  if (!option?.value) return notify("Select your university or college first.", "error");
  if (option.dataset.emailEnabled === "true") return notify("This institution supports verified institutional email. Use the standard email verification route.", "warning");
  try {
    await auth.currentUser.reload();
    if (auth.currentUser.emailVerified !== true) {
      return notify("Verify your Meza account email first. Use the verification link sent during account creation, or resend it below.", "warning");
    }
    await auth.currentUser.getIdToken(true);
  } catch (error) {
    return notify(authErrorMessage(error), "error");
  }
  manualInstitutionReviewRequested = true;
  institutionalEmailVerified = false;
  const s = state();
  if (s) s.institutionalEmailVerified = false;
  notify("Manual institution review selected. Your evidence will be checked by an authorised reviewer and cannot be automatically approved.", "info");
  if (typeof window.goSignupStep === "function") window.goSignupStep(3);
};

window.isManualInstitutionReviewRequested = function () {
  return manualInstitutionReviewRequested;
};

window.backFromStudentEvidence = function () {
  if (manualInstitutionReviewRequested) {
    manualInstitutionReviewRequested = false;
    if (typeof window.goSignupStep === "function") window.goSignupStep(1);
  } else if (typeof window.goSignupStep === "function") {
    window.goSignupStep(2);
  }
};

window.confirmInstitutionalOtp = async function () {
  if (!auth?.currentUser) return notify("Sign in before verifying your institution email.");
  const email = document.getElementById("kyc-email")?.value.trim();
  const otp = document.getElementById("kyc-email-otp")?.value.trim();
  if (!/^\d{6}$/.test(otp || "")) return notify("Enter the six-digit code from your institution inbox.");
  setProcessing(true, "Verifying institution email…", "Checking the one-time code against the server.");
  try {
    await api("/verification/email/confirm-otp", {
      method: "POST",
      body: JSON.stringify({ institutionalEmail: email, institutionCode: institutionCode(), otp })
    });
    institutionalEmailVerified = true;
    const s = state();
    if (s) s.institutionalEmailVerified = true;
    notify("Institutional email verified.");
    if (typeof window.goSignupStep === "function") window.goSignupStep(3);
  } catch (error) {
    notify(errorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
};

window.completeKycRegistration = async function () {
  if (!auth?.currentUser) return notify("Sign in with Google or email before submitting verification.");
  if (!platformHealth?.kycSubmissionsAvailable) return notify("Student applications are temporarily unavailable because private, durable document storage has not passed the server readiness check.", "error");
  if (!institutionalEmailVerified && !state()?.institutionalEmailVerified && !manualInstitutionReviewRequested) return notify("Verify your institutional email or select the supported manual review route.", "error");
  if (!document.getElementById("kyc-consent")?.checked) return notify("Accept the document-processing privacy notice to continue.");
  if (!document.getElementById("kyc-adult")?.checked) return notify("Meza's current verification pilot is limited to applicants aged 18 and above.");
  const registrationNumber = document.getElementById("kyc-student-id")?.value.trim();
  const file = document.getElementById("kyc-document")?.files?.[0];
  const phone = document.getElementById("kyc-phone")?.value.trim();
  const selectedInstitution = document.getElementById("kyc-campus")?.value;
  if (!selectedInstitution) return notify("Choose your university or college from the official register.", "error");
  if (!registrationNumber || !file || !phone) return notify("Provide your registration number, M-Pesa number and one student proof image.", "error");

  const body = new FormData();
  body.set("institution_code", institutionCode());
  body.set("registration_number", registrationNumber);
  body.set("declared_name", document.getElementById("kyc-declared-name")?.value.trim() || currentProfile?.user?.displayName || auth.currentUser.displayName || "");
  body.set("document_type", "student_id");
  body.set("consent_accepted", "true");
  body.set("consent_version", "meza-privacy-v1");
  body.set("is_adult", "true");
  body.set("manual_email_review", manualInstitutionReviewRequested ? "true" : "false");
  body.set("phone", phone);
  body.set("document", file);

  setProcessing(true, "Submitting student evidence…", "Encrypting your document and sending it for an eligibility review. Do not close this page.");
  try {
    const result = await api("/student/verification/submit", { method: "POST", timeoutMs: 45000, body });
    const s = state();
    if (s) s.signupStep = 5;
    if (typeof window.updateSignupStepUI === "function") window.updateSignupStepUI();
    const headline = document.querySelector("#signup-step-5 h3");
    const paragraph = document.querySelector("#signup-step-5 p");
    if (headline) headline.textContent = result.status === "approved" ? "Student verification approved" : "Verification submitted";
    if (paragraph) paragraph.textContent = result.status === "approved"
      ? "Your student status has been verified. Your private student handle is shown below."
      : result.verificationMethod === "manual_institution_review"
        ? "Your evidence has been submitted for manual institution review because no verified institutional email domain is published for your institution. An authorised reviewer must approve it."
        : "Your document has been received for private review. Meza will update your verification status when a reviewer makes a decision.";
    const handle = document.getElementById("new-handle-display");
    if (handle) handle.textContent = currentProfile?.user?.handle || auth.currentUser.uid.slice(0, 6);
    notify(result.status === "approved" ? "Student verification approved." : result.verificationMethod === "manual_institution_review" ? "Manual institution review submitted." : "Verification submitted for review.", result.status === "approved" ? "success" : "info");
    manualInstitutionReviewRequested = false;
    await activateUser(auth.currentUser, false);
  } catch (error) {
    notify(errorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
};

window.recomputeComradeUI = async function () {
  const helb = Boolean(document.getElementById("flag-helb")?.checked);
  const cooking = Boolean(document.getElementById("flag-cooking")?.checked);
  try {
    await api("/student/preferences", {
      method: "PATCH",
      body: JSON.stringify({ helbDelayed: helb, cookingRestricted: cooking })
    });
    await loadStudentOverview();
  } catch (error) {
    notify(errorMessage(error), "error");
  }
};

window.withdrawComradeB2C = async function () {
  if (!auth?.currentUser) return notify("Sign in to request a student payout.");
  try {
    const overview = await loadStudentOverview();
    const amount = Math.min(70000, Math.floor(Number(overview?.wallet?.balanceKes || 0)));
    if (amount < 10) return notify("Your available balance is below the Paylix M-Pesa payout minimum of KES 10.");
    const result = await api("/student/payouts", { method: "POST", body: JSON.stringify({ amount }) });
    notify(result.message || "Payout request submitted. Waiting for Paylix confirmation.");
    await loadStudentOverview();
  } catch (error) {
    notify(errorMessage(error), "error");
  }
};

window.logoutComrade = async function () {
  if (auth) await signOut(auth).catch(() => {});
  const s = state();
  if (s) s.comradeAuthenticated = false;
  currentProfile = null;
  updateDashboardGate();
  const label = document.getElementById("nav-account-label");
  if (label) label.textContent = "Comrade Login";
  if (typeof window.showToast === "function") window.showToast("Signed out.");
};

window.enterNewDashboard = async function () {
  if (!auth?.currentUser) return notify("Sign in with your Firebase account before opening your student wallet.", "error");
  setProcessing(true, "Checking student account…", "Meza is confirming your current student-approval status with the server.");
  try {
    await activateUser(auth.currentUser, false);
    if (!state()?.comradeAuthenticated) {
      notify("Your student verification is not yet approved. The wallet remains locked until an authorised reviewer approves your application.", "warning");
      return;
    }
    if (typeof window.switchView === "function") window.switchView("comrade");
    notify("Your verified student wallet is ready.", "success");
  } catch (error) {
    notify(errorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
};

window.executeDonation = async function (rail) {
  if (rail && rail !== "mpesa") return notify("Only M-Pesa STK Push is available for this checkout.", "warning");
  if (pollingDonation) return;
  const button = document.getElementById("donation-submit");
  const log = document.getElementById("last-allocation-log");
  const pending = pendingDonationStore();
  const amount = Math.floor(Number(state()?.amount || document.getElementById("custom-amount")?.value || 0));
  const phone = document.getElementById("mpesa-phone")?.value.trim() || "";
  if (!Number.isInteger(amount) || amount < 100 || amount > 250000) return notify("Enter a contribution between KES 100 and KES 250,000.", "error");
  if (!phone) return notify("Enter the Safaricom number that will approve the M-Pesa prompt.", "error");
  if (!platformHealth?.donationsAvailable) return notify("M-Pesa collections are not available yet. The payment provider has not passed the server readiness check.", "error");
  const phoneHash = await hashDonationPhone(phone);

  if (pending) {
    const sameAmount = amount === pending.amount;
    const samePhone = pending.phoneHash
      ? phoneHash === pending.phoneHash
      : phone === pending.phoneInput;
    if (!sameAmount || !samePhone) {
      notify("A previous M-Pesa request is still pending for different details. Check that existing payment before starting another one.", "warning");
      const check = document.getElementById("check-donation-status");
      if (check) check.classList.remove("hidden");
      return;
    }
  }

  let requestState = pending
    ? { key: pending.key, donationId: pending.donationId || null, amount: pending.amount, phoneHash }
    : {
        key: crypto.randomUUID(),
        donationId: null,
        amount,
        phoneHash
      };

  if (requestState.donationId) {
    savePendingDonation(requestState);
    setProcessing(true, "Checking existing M-Pesa payment…", "Checking the saved Paylix transaction. No new STK prompt will be sent.", requestState.donationId);
    pollingDonation = true;
    try {
      await checkDonationStatus(requestState.donationId, 24);
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      pollingDonation = false;
      setProcessing(false);
      const saved = pendingDonationStore();
      setDonationButton(button, false, saved ? "Check existing payment" : "Request M-Pesa prompt");
    }
    return;
  }

  savePendingDonation(requestState);
  pollingDonation = true;
  setDonationButton(button, true, "Requesting M-Pesa prompt…");
  setProcessing(true, requestState.donationId ? "Checking payment status…" : "Sending M-Pesa prompt…",
    "Meza is communicating with Paylix. No contribution is recorded until the provider confirms it.",
    requestState.donationId || requestState.key);
  if (log) log.textContent = "Securely submitting your M-Pesa request. Approve only the exact amount shown on your phone.";

  try {
    const result = await api("/donations/stk", {
      method: "POST",
      timeoutMs: 30000,
      body: JSON.stringify({
        amount,
        phone,
        idempotencyKey: requestState.key,
        allocationPreference: state()?.mode === "weighted_random" ? "weighted_random" : "equal_pool"
      })
    });
    requestState.donationId = result.donation || requestState.donationId;
    savePendingDonation(requestState);
    const checkButton = document.getElementById("check-donation-status");
    if (checkButton) checkButton.classList.remove("hidden");
    if (log) log.textContent = result.message || "M-Pesa request submitted. Approve the prompt on your phone.";
    setProcessing(true, "M-Pesa request submitted", "Check your phone and approve the exact amount using your M-Pesa PIN. Meza will wait for Paylix's signed confirmation.", result.donation);
    notify("M-Pesa prompt requested. Approve it on your phone.", "success");
    await checkDonationStatus(result.donation, 24);
  } catch (error) {
    if (log) log.textContent = errorMessage(error);
    notify(errorMessage(error), error.status >= 400 && error.status < 500 ? "warning" : "error");
    if (requestState.donationId || ["REQUEST_TIMEOUT", "NETWORK_UNAVAILABLE"].includes(error.code)) {
      savePendingDonation(requestState);
      const checkButton = document.getElementById("check-donation-status");
      if (checkButton) checkButton.classList.remove("hidden");
    } else if (error.code !== "INTERNAL_ERROR") {
      // Preserve the idempotency key so a safe retry cannot create a second STK request.
      savePendingDonation(requestState);
    }
  } finally {
    pollingDonation = false;
    setProcessing(false);
    if (!pendingDonationStore()) setDonationButton(button, false, "Request M-Pesa prompt");
    else setDonationButton(button, false, "Check existing payment");
  }
};

let platformHealth = null;

async function loadPlatformHealth() {
  const banner = document.getElementById("platform-status");
  const bannerText = document.getElementById("platform-status-text");
  const paymentNote = document.getElementById("donation-payment-status");
  const paymentButton = document.getElementById("donation-submit");
  try {
    platformHealth = await api("/health", { timeoutMs: 12000 });
    const paymentsReady = Boolean(platformHealth.donationsAvailable);
    const kycReady = Boolean(platformHealth.kycSubmissionsAvailable);
    const emailReady = Boolean(platformHealth.institutionalOtpAvailable);
    const authReady = Boolean(platformHealth.authConfigured);
    const notes = [];
    if (paymentsReady) notes.push("M-Pesa collection is available");
    else notes.push("M-Pesa collection is disabled or not fully verified");
    if (!authReady) notes.push("account authentication is unavailable");
    if (!emailReady) notes.push("institutional email verification needs an email provider");
    if (!kycReady) notes.push("student applications are paused until private durable document storage is configured");
    if (banner) banner.dataset.state = paymentsReady && authReady && emailReady && kycReady ? "ready" : "warning";
    if (bannerText) bannerText.textContent = notes.join("; ") + ".";
    if (paymentNote) paymentNote.textContent = paymentsReady
      ? "M-Pesa STK Push is available through the verified Paylix collection channel. A contribution enters the meal-support fund only after the signed provider callback confirms it."
      : "M-Pesa checkout is disabled until Paylix credentials, the collection channel, callback verification and financial encryption pass the server readiness check.";
    if (paymentButton) {
      paymentButton.disabled = !paymentsReady;
      paymentButton.title = paymentsReady ? "Request a secure M-Pesa STK prompt" : "M-Pesa collection is not available";
    }
    const verificationNote = document.getElementById("student-verification-readiness");
    const otpButton = document.getElementById("request-institutional-otp-button");
    const manualButton = document.getElementById("manual-institution-review-button");
    if (verificationNote) {
      verificationNote.textContent = !authReady
        ? "Student verification is unavailable because Firebase Authentication is not configured."
        : !kycReady
          ? "Student applications are temporarily paused. This deployment does not have verified durable private document storage and the required encryption configuration."
          : !emailReady
            ? "Institutional email codes are unavailable. An email provider must be configured before standard student verification can proceed."
            : "Secure student verification is available. Select your institution to see its approved verification route.";
    }
    if (otpButton) otpButton.disabled = !authReady || !kycReady || !emailReady;
    if (manualButton) manualButton.disabled = !authReady || !kycReady;
    updateInstitutionDomainNote();
  } catch (error) {
    platformHealth = { donationsAvailable: false };
    if (banner) banner.dataset.state = "error";
    if (bannerText) bannerText.textContent = "Meza could not verify service readiness. Payment checkout is disabled.";
    if (paymentNote) paymentNote.textContent = "Service status could not be checked. Refresh the page before attempting a payment.";
    if (paymentButton) paymentButton.disabled = true;
    const verificationNote = document.getElementById("student-verification-readiness");
    if (verificationNote) verificationNote.textContent = "Secure service readiness could not be verified. Student verification and payment actions are disabled until the service responds.";
    const otpButton = document.getElementById("request-institutional-otp-button");
    const manualButton = document.getElementById("manual-institution-review-button");
    if (otpButton) otpButton.disabled = true;
    if (manualButton) manualButton.disabled = true;
  }
}

async function submitFeedback(event) {
  event.preventDefault();
  const form = document.getElementById("meza-feedback-form");
  const button = document.getElementById("feedback-submit");
  const status = document.getElementById("feedback-status");
  const category = document.getElementById("feedback-category")?.value;
  const name = document.getElementById("feedback-name")?.value.trim();
  const email = document.getElementById("feedback-email")?.value.trim();
  const message = document.getElementById("feedback-message")?.value.trim();
  if (!message || message.length < 10) return notify("Please enter a message of at least 10 characters.", "error");
  if (button) { button.disabled = true; button.textContent = "Sending message…"; }
  if (status) status.textContent = "Sending securely…";
  try {
    const result = await api("/feedback", {
      method: "POST",
      body: JSON.stringify({ category, name, email, message, page: window.location.pathname })
    });
    form.reset();
    if (status) status.textContent = "Your message has been received. Reference: " + result.reference;
    notify("Thank you. Your message has been received.", "success");
  } catch (error) {
    if (status) status.textContent = errorMessage(error);
    notify(errorMessage(error), "error");
  } finally {
    if (button) { button.disabled = false; button.textContent = "Send message ↗"; }
  }
}

document.getElementById("meza-feedback-form")?.addEventListener("submit", submitFeedback);

loadInstitutionRegister();
loadPlatformHealth();
const savedDonation = pendingDonationStore();
if (savedDonation?.donationId) {
  const checkButton = document.getElementById("check-donation-status");
  const paymentButton = document.getElementById("donation-submit");
  if (checkButton) checkButton.classList.remove("hidden");
  if (paymentButton) setDonationButton(paymentButton, false, "Check existing payment");
}
loadPublicSummary();
if (auth) {
  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      const s = state();
      if (s) s.comradeAuthenticated = false;
      currentProfile = null;
      updateDashboardGate();
      return;
    }
    await activateUser(user, false);
  });
} else {
  updateDashboardGate();
}
