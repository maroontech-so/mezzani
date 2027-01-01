import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, sendEmailVerification, signOut, onAuthStateChanged, updateProfile,
  EmailAuthProvider, linkWithCredential, reauthenticateWithCredential,
  RecaptchaVerifier, linkWithPhoneNumber, signInWithPhoneNumber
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
let signupSessionToken = "";
let signupPhoneRecaptcha = null;
let signupPhoneConfirmation = null;
let loginPhoneRecaptcha = null;
let loginPhoneConfirmation = null;
let signupFlowInProgress = false;
let signupOtpRequestInProgress = false;
let pendingFirebaseSignupToken = "";
try {
  const returnedToken = new URLSearchParams(window.location.search).get("mezaSignupToken");
  pendingFirebaseSignupToken = returnedToken || sessionStorage.getItem("meza.pendingFirebaseSignupToken") || "";
  if (returnedToken) {
    sessionStorage.setItem("meza.pendingFirebaseSignupToken", returnedToken);
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("mezaSignupToken");
    window.history.replaceState({}, document.title, cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  }
} catch (error) {
  console.warn("[Meza] Could not persist the institutional verification return token:", error.message);
}

const initialized = Boolean(firebaseConfig.apiKey && firebaseConfig.authDomain && firebaseConfig.projectId && firebaseConfig.appId);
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
      error.requestId = payload.requestId || null;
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
  EMAIL_NOT_CONFIGURED: "Firebase email verification is not available. Check the Firebase Authentication configuration.",
  FIREBASE_EMAIL_NOT_VERIFIED: "Open the verification link sent to your institutional inbox, then return to Meza.",
  VERIFICATION_METHOD_MISMATCH: "This signup session uses a different verification method. Request a fresh verification link.",
  EMAIL_DELIVERY_FAILED: "Meza could not deliver the verification code. Check the address or contact support.",
  AUTH_NOT_CONFIGURED: "Account sign-in is temporarily unavailable. The administrator must complete Firebase configuration.",
  ACCOUNT_ALREADY_EXISTS: "An account already uses this email. Sign in using that account instead of creating another one.",
  INSTITUTION_EMAIL_NOT_SUPPORTED: "This institution does not yet have a verified email domain in Meza's register. Contact support for an assisted route.",
  SIGNUP_PHONE_NOT_VERIFIED: "Verify the same phone number entered during signup using the Firebase SMS code.",
  SIGNUP_EMAIL_MISMATCH: "The Firebase account email must be the same institutional email address verified during signup.",
  SIGNUP_SESSION_REQUIRED: "Your signup verification session is missing. Return to the first step and request a new code.",
  SIGNUP_SESSION_EXPIRED: "Your signup verification session has expired. Return to the first step and verify your institutional email again.",
  SIGNUP_DETAILS_MISMATCH: "The student details have changed since email verification. Return to the first step and check them again.",
  SIGNUP_SESSION_ALREADY_USED: "This signup session has already been completed. Sign in to your Meza account.",
  INVALID_OTP: "The verification code is incorrect. Check the six digits and try again.",
  OTP_ATTEMPT_LIMIT: "This verification code has reached its attempt limit. Request a new code.",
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
let manualReviewInstitutionCode = "";

window.setManualReviewModeUi = function (enabled) {
  const active = Boolean(enabled);
  manualInstitutionReviewRequested = active;
  if (!active) manualReviewInstitutionCode = "";
  document.getElementById("signup-password-fields")?.classList.toggle("hidden", active);
  document.getElementById("manual-review-mode-note")?.classList.toggle("hidden", !active);
  const submit = document.querySelector('#signup-step-4 button[onclick="completeKycRegistration()"]');
  if (submit) submit.textContent = active ? "Continue to phone verification and manual review" : "Continue to phone verification";
};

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

function setInstitutionalEmailActionStatus(message, stateName = "info") {
  const status = document.getElementById("signup-email-action-status");
  if (!status) return;
  status.textContent = String(message || "");
  status.dataset.state = stateName;
}

function setInstitutionalEmailButtonsBusy(busy) {
  const buttons = document.querySelectorAll('button[onclick="requestInstitutionalOtp()"]');
  const messages = ["Checking verification…", "Validating your student details…", "Preparing your email code…"];
  buttons.forEach((button) => {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent.trim();
    if (busy) {
      if (button._institutionBusyTimer) window.clearInterval(button._institutionBusyTimer);
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      const spinner = document.createElement("span");
      spinner.className = "button-spinner";
      spinner.setAttribute("aria-hidden", "true");
      const copy = document.createElement("span");
      let index = 0;
      copy.textContent = messages[0];
      button.replaceChildren(spinner, copy);
      button._institutionBusyTimer = window.setInterval(() => {
        index = (index + 1) % messages.length;
        copy.textContent = messages[index];
      }, 1050);
    } else {
      if (button._institutionBusyTimer) window.clearInterval(button._institutionBusyTimer);
      button._institutionBusyTimer = null;
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.textContent = button.dataset.idleLabel;
    }
  });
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
      manualButton.disabled = signupOtpRequestInProgress;
    }
    if (otpButton) {
      otpButton.classList.remove("hidden");
      otpButton.disabled = signupOtpRequestInProgress;
      otpButton.title = "Select an institution, then continue. Meza will check service readiness when you click.";
    }
    if (!signupOtpRequestInProgress) {
      setInstitutionalEmailActionStatus("Choose your institution first. The button will explain any verification issue instead of silently disabling itself.", "info");
    }
    return;
  }

  const hasDomain = option.dataset.emailEnabled === "true";
  if (manualInstitutionReviewRequested && manualReviewInstitutionCode !== option.value) {
    window.setManualReviewModeUi?.(false);
  }

  if (manualButton) {
    manualButton.classList.toggle("hidden", hasDomain);
    manualButton.disabled = signupOtpRequestInProgress;
  }
  if (otpButton) {
    otpButton.classList.toggle("hidden", !hasDomain);
    otpButton.disabled = signupOtpRequestInProgress;
    otpButton.title = "Continue to check the selected institution and send the Firebase verification link.";
  }

  if (hasDomain) {
    note.textContent = "Institutional email verification is available for the institution's verified email domain.";
    note.dataset.state = "ready";
    if (!signupOtpRequestInProgress) {
      if (!platformHealth) {
        setInstitutionalEmailActionStatus("Checking secure verification services… You can continue; Meza will recheck readiness when you press the button.", "info");
      } else if (!platformHealth.authConfigured) {
        setInstitutionalEmailActionStatus("Firebase Authentication is not ready. Press the button to retry the readiness check and see the exact error.", "warning");
      } else if (!platformHealth.institutionalEmailVerificationAvailable) {
        setInstitutionalEmailActionStatus("The secure signup checks are not ready. Press the button to retry and see which check is blocking verification.", "warning");
      } else {
        setInstitutionalEmailActionStatus("Ready. Continue to create or connect your account and send the Firebase verification link.", "success");
      }
    }
  } else {
    note.textContent = "This institution has no approved student-email domain in Meza. Use the manual-review option below with an existing Meza account whose email address is verified. A human reviewer must approve your evidence.";
    note.dataset.state = "unavailable";
    if (!signupOtpRequestInProgress) {
      setInstitutionalEmailActionStatus("Automatic institutional-email verification is not available for this institution. Use the manual-review route below.", "warning");
    }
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
  if (loading) {
    if (button._donationLoadingTimer) window.clearInterval(button._donationLoadingTimer);
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const spinner = document.createElement("span");
    spinner.className = "button-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    const labels = [text || "Processing…", "Securing your contribution…", "Waiting for confirmation…", "Almost there…"];
    let index = 0;
    copy.textContent = labels[0];
    button.replaceChildren(spinner, copy);
    button._donationLoadingTimer = window.setInterval(() => {
      index = (index + 1) % labels.length;
      copy.textContent = labels[index];
    }, 1150);
  } else {
    if (button._donationLoadingTimer) window.clearInterval(button._donationLoadingTimer);
    button._donationLoadingTimer = null;
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.textContent = text;
  }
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
  if (!auth?.currentUser || !currentProfile?.user?.registrationComplete) return null;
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
  const welcomeName = document.getElementById("student-welcome-name");
  if (welcomeName) welcomeName.textContent = String(currentProfile?.user?.displayName || "comrade").trim().split(/\s+/)[0] || "comrade";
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

function updateSignupAccountContext(user = auth?.currentUser) {
  const note = document.getElementById("signup-account-login-status");
  if (!note) return;
  if (!user?.email) {
    note.textContent = "";
    note.classList.add("hidden");
    return;
  }
  const verified = Boolean(currentProfile?.user?.institutionalEmailVerifiedAt);
  note.classList.remove("hidden");
  note.textContent = verified
    ? "You are signed in as " + user.email + ". Your institutional email is already verified; continue with the remaining student-registration steps."
    : user.emailVerified
      ? "You are signed in as " + user.email + ". Meza will continue with this existing account; you do not need to create another account or enter your password again."
      : "You are signed in as " + user.email + ", but Firebase has not verified this email yet. Continue below using this same address; Meza will send the institutional verification link after you submit your student details.";
}

function updateStudentRegistrationUI(profile = {}) {
  const dashboard = document.getElementById("comrade-dashboard");
  const notice = document.getElementById("student-registration-status");
  const title = document.getElementById("student-registration-status-title");
  const copy = document.getElementById("student-registration-status-copy");
  const action = document.getElementById("complete-student-registration");
  const welcomeName = document.getElementById("student-welcome-name");
  const welcomeStatus = document.getElementById("student-welcome-status");
  if (!dashboard || !notice) return;
  const complete = Boolean(profile.registrationComplete);
  dashboard.classList.toggle("is-registration-incomplete", !complete);
  notice.hidden = complete;
  const status = profile.verificationStatus || "not_started";
  if (welcomeName) welcomeName.textContent = String(profile.displayName || "comrade").trim().split(/\s+/)[0] || "comrade";
  if (welcomeStatus) welcomeStatus.textContent = complete
    ? "Verified student account"
    : status === "pending_manual_review"
      ? "Student ID under review"
      : status === "rejected"
        ? "Student ID needs attention"
        : "Registration not complete";
  if (complete) return;
  if (title) title.textContent = status === "rejected"
    ? "Your student ID needs to be resubmitted"
    : status === "pending_manual_review"
      ? "Student ID submitted · awaiting review"
      : "Complete your student registration";
  if (copy) copy.textContent = status === "rejected"
    ? "Your previous student ID was not approved. Review your details and upload corrected evidence. Your wallet and payouts remain locked until approval."
    : status === "pending_manual_review"
      ? "Your student ID is in Meza's private administrator review queue. Verify your institutional email if you have not already; then wait for the review decision. Do not submit a duplicate application."
      : "Finish your student profile, verify your institutional email and submit your student ID. Your wallet and payouts unlock only after Meza confirms your eligibility.";
  if (action) action.textContent = status === "pending_manual_review"
    ? "View registration status"
    : status === "rejected"
      ? "Resubmit student ID"
      : "Complete registration";
}

async function activateUser(user, navigate = true) {
  try {
    currentProfile = await api("/me");
    const profile = currentProfile.user || {};
    const complete = Boolean(profile.registrationComplete);
    const s = state();
    if (s) {
      s.comradeAuthenticated = true;
      s.studentRegistrationComplete = complete;
      s.institutionalEmailVerified = Boolean(profile.institutionalEmailVerifiedAt);
    }
    institutionalEmailVerified = Boolean(profile.institutionalEmailVerifiedAt);
    updateDashboardGate();
    updateStudentRegistrationUI(profile);
    const navLabel = document.getElementById("nav-account-label");
    if (navLabel) navLabel.textContent = profile.handle || "My account";
    if (navigate && typeof window.switchView === "function") window.switchView("comrade");

    if (complete) {
      await loadStudentOverview();
      updateSignupAccountContext(user);
      notify("Signed in. Your student registration is complete.", "success");
    } else {
      updateSignupAccountContext(user);
      if (profile.verificationStatus === "pending_manual_review") {
        notify("Account created. Your student ID is awaiting administrator review; registration is not complete yet.", "warning");
      } else if (profile.verificationStatus === "rejected") {
        notify("Your account is active, but student verification needs attention. Contact Meza support.", "warning");
      } else {
        notify("Your account is active, but student registration is not yet complete.", "info");
      }
    }
    return true;
  } catch (error) {
    notify(errorMessage(error), "error");
    return false;
  }
}

window.completeStudentRegistration = function () {
  if (!auth?.currentUser) return notify("Sign in before completing student registration.", "error");
  window.location.assign("/signup.html?complete=1");
};

window.refreshStudentRegistrationStatus = async function () {
  if (!auth?.currentUser) return notify("Sign in to refresh your student registration status.", "error");
  setProcessing(true, "Refreshing registration status…", "Checking the latest decision from Meza's review queue.");
  try {
    await activateUser(auth.currentUser, false);
    if (typeof window.switchView === "function") window.switchView("comrade");
  } finally {
    setProcessing(false);
  }
};

async function googleSignIn() {
  if (!auth || !provider) {
    notify("Firebase is not configured. Add the Firebase web configuration in Render.", "error");
    return;
  }
  setProcessing(true, "Connecting to Google…", "Firebase is securely checking your Google account.");
  try {
    const result = await signInWithPopup(auth, provider);
    await activateUser(result.user, true);
  } catch (error) {
    console.error("[Meza] Google sign-in failed:", {
      code: error?.code || "unknown",
      message: error?.message || "No provider message",
      customData: error?.customData || null
    });
    const code = String(error?.code || "");
    const rawMessage = String(error?.message || "").toLowerCase();
    const isOAuthConfigurationError = code === "auth/invalid-credential" ||
      rawMessage.includes("requested action is invalid") ||
      rawMessage.includes("invalid oauth") ||
      code === "auth/invalid-oauth-client-id";
    const detail = isOAuthConfigurationError
      ? "Firebase rejected the Google OAuth request. Check that Google is enabled, a support email is selected, the Firebase web app's API key/project/app ID match, and this Render hostname is listed under Authentication → Settings → Authorized domains."
      : authErrorMessage(error);
    notify(detail, "error");
  } finally {
    setProcessing(false);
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
    "auth/unauthorized-continue-uri": "Add this Render hostname to Firebase Authentication authorised domains so the email link can return to Meza.",
    "auth/invalid-continue-uri": "Firebase rejected the verification return URL. Check the authorised domain for this Render hostname.",
    "auth/popup-closed-by-user": "The Google sign-in window was closed before completing.",
    "auth/operation-not-allowed": "This sign-in method is disabled in Firebase Authentication. Enable Email/Password, Phone and Google providers in the Firebase console.",
    "auth/invalid-app-credential": "Firebase rejected the phone verification security challenge. Check the authorised domains and try again.",
    "auth/captcha-check-failed": "The phone security check failed. Reload the page and request a new SMS code.",
    "auth/missing-verification-code": "Enter the six-digit SMS code sent by Firebase.",
    "auth/invalid-verification-id": "The phone verification session expired. Request a new SMS code.",
    "auth/web-storage-unsupported": "This browser cannot store the secure sign-in session. Enable browser storage and try again.",
    "auth/admin-restricted-operation": "Firebase has restricted this sign-in operation. Check the enabled providers and project settings.",
    "auth/invalid-api-key": "The Firebase web API key is invalid. Check FIREBASE_WEB_API_KEY in Render.",
    "auth/auth-domain-config-required": "Firebase is missing its authentication domain. Configure FIREBASE_AUTH_DOMAIN in Render.",
    "auth/popup-blocked": "Your browser blocked the Google sign-in window. Allow popups for Meza and try again.",
    "auth/cancelled-popup-request": "Another Google sign-in window is already open. Complete or close it before retrying.",
    "auth/account-exists-with-different-credential": "An account already exists with this email using another sign-in method. Sign in with that method first.",
    "auth/credential-already-in-use": "That email or phone number is already linked to another Firebase account.",
    "auth/provider-already-linked": "This sign-in method is already linked to your account.",
    "auth/invalid-phone-number": "Enter a valid Kenyan phone number, for example 0712 345 678.",
    "auth/missing-phone-number": "Enter the phone number you want to verify.",
    "auth/invalid-verification-code": "The SMS verification code is incorrect. Check the six digits and try again.",
    "auth/code-expired": "The SMS verification code has expired. Request a new code.",
    "auth/too-many-requests": "Firebase has temporarily limited verification messages. Wait before requesting another code."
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
    const activated = await activateUser(result.user, true);
    if (!activated) return;
  } catch (error) {
    if (error?.code === "auth/user-not-found") {
      const emailField = document.getElementById("kyc-email");
      if (emailField) emailField.value = email;
      if (typeof window.switchAuthTab === "function") window.switchAuthTab("kyc");
      notify("No account exists for that email yet. Complete the student signup to create one.", "info");
    } else {
      notify(authErrorMessage(error), "error");
    }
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

function normalizePhoneForFirebase(value) {
  return toE164KenyanPhone(value);
}

window.sendPhoneSignInOtp = async function () {
  if (!auth) return notify("Firebase Authentication is not configured.", "error");
  let phone;
  try {
    phone = normalizePhoneForFirebase(document.getElementById("login-phone")?.value);
  } catch (error) {
    return notify(error.message, "error");
  }
  setProcessing(true, "Sending phone sign-in code…", "Firebase is verifying your phone number and preparing an SMS code.");
  try {
    if (loginPhoneRecaptcha) {
      loginPhoneRecaptcha.clear();
      loginPhoneRecaptcha = null;
    }
    const target = document.getElementById("login-phone-recaptcha");
    if (!target) throw new Error("The phone security challenge is not available. Refresh the page.");
    target.replaceChildren();
    loginPhoneRecaptcha = new RecaptchaVerifier(auth, target, { size: "normal" });
    await loginPhoneRecaptcha.render();
    loginPhoneConfirmation = await signInWithPhoneNumber(auth, phone, loginPhoneRecaptcha);
    const wrap = document.getElementById("login-phone-otp-wrap");
    if (wrap) wrap.classList.remove("hidden");
    const status = document.getElementById("login-phone-status");
    if (status) status.textContent = "A six-digit SMS code was sent to " + phone + ".";
    notify("Phone sign-in code sent.", "success");
  } catch (error) {
    console.error("[Meza] Phone sign-in code request failed:", error);
    notify(authErrorMessage(error), "error");
    if (loginPhoneRecaptcha) {
      loginPhoneRecaptcha.clear();
      loginPhoneRecaptcha = null;
    }
  } finally {
    setProcessing(false);
  }
};

window.confirmPhoneSignInOtp = async function () {
  const code = document.getElementById("login-phone-otp")?.value.trim();
  if (!/^\d{6}$/.test(code || "")) return notify("Enter the six-digit SMS code.", "error");
  if (!loginPhoneConfirmation) return notify("Request a new SMS code before signing in.", "error");
  setProcessing(true, "Verifying your phone…", "Firebase is confirming the SMS code.");
  try {
    const result = await loginPhoneConfirmation.confirm(code);
    loginPhoneConfirmation = null;
    await activateUser(result.user, true);
    notify("Signed in with your verified phone number.", "success");
  } catch (error) {
    console.error("[Meza] Phone sign-in failed:", error);
    notify(authErrorMessage(error), "error");
  } finally {
    setProcessing(false);
  }
};

window.triggerGoogleSignIn = googleSignIn;
window.sendOtp = emailSignIn;
window.registerEmailAccount = emailRegister;

window.syncComradeGate = function () {
  updateDashboardGate();
  if (auth?.currentUser && state()?.comradeAuthenticated && currentProfile?.user?.registrationComplete) {
    loadStudentOverview().catch((error) => notify(errorMessage(error), "error"));
  }
};

window.verifyOtpLogin = function () {
  notify("Use Firebase email/password or Google sign-in. Firebase email verification is reserved for student eligibility, not login.", "info");
};

window.resetOtpStep = function () {
  document.getElementById("login-step-phone")?.classList.remove("hidden");
  document.getElementById("login-step-otp")?.classList.add("hidden");
};

function showSignupValidationError(message, field, stateName = "error") {
  const detail = String(message || "Check the highlighted field and try again.");
  setInstitutionalEmailActionStatus("Cannot continue yet: " + detail, stateName);
  if (field) {
    field.setAttribute("aria-invalid", "true");
    try {
      field.focus({ preventScroll: true });
    } catch {
      field.focus();
    }
    field.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }
  notify(detail, stateName);
  return false;
}

function normalizeInstitutionLabel(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

window.requestInstitutionalOtp = async function () {
  if (signupOtpRequestInProgress) {
    notify("Your institutional-email request is already being processed. Please wait for its result.", "info");
    return;
  }

  const emailField = document.getElementById("kyc-email");
  const email = emailField?.value.trim().toLowerCase() || "";
  const institutionSearch = document.getElementById("kyc-institution-search");
  const code = institutionCode();
  const institutionOption = document.getElementById("kyc-campus")?.selectedOptions?.[0];
  const typedInstitution = institutionSearch?.value.trim() || "";
  const selectedInstitutionName = institutionOption?.textContent?.trim() || "";
  const nameField = document.getElementById("kyc-declared-name");
  const ageField = document.getElementById("kyc-age");
  const locationField = document.getElementById("kyc-location");
  const yearField = document.getElementById("kyc-year-of-study");
  const phoneField = document.getElementById("kyc-phone");
  const name = nameField?.value.trim() || "";
  const age = Number(ageField?.value);
  const locationValue = locationField?.value.trim() || "";
  const yearOfStudy = Number(yearField?.value);
  const phone = phoneField?.value.trim() || "";

  if (!typedInstitution) {
    return showSignupValidationError("Choose your university or college. Start typing its name, then select one of the dropdown results.", institutionSearch);
  }
  if (!code || !institutionOption?.value) {
    return showSignupValidationError(
      "“" + typedInstitution + "” is only a search entry; it has not been selected from the official institution results. Click the matching dropdown result to confirm it.",
      institutionSearch
    );
  }
  if (
    normalizeInstitutionLabel(typedInstitution) !== normalizeInstitutionLabel(selectedInstitutionName) ||
    institutionSearch?.dataset.selectedInstitutionCode !== code
  ) {
    return showSignupValidationError(
      "The institution shown in the search field does not match the selected institution record. Select “" + selectedInstitutionName + "” again from the dropdown.",
      institutionSearch
    );
  }
  if (institutionOption.dataset.emailEnabled !== "true") {
    return showSignupValidationError(
      "“" + selectedInstitutionName + "” does not have an approved institutional email domain in Meza yet, so email verification cannot continue. Use the assisted/manual-review route shown below the institution field.",
      institutionSearch,
      "warning"
    );
  }
  if (!name || name.length < 3 || name.length > 150) {
    return showSignupValidationError("Enter your full name as it appears on your student record (3–150 characters).", nameField);
  }
  if (!Number.isInteger(age) || age < 18 || age > 100) {
    return showSignupValidationError("Enter a valid age between 18 and 100.", ageField);
  }
  if (!locationValue || locationValue.length < 2 || locationValue.length > 120) {
    return showSignupValidationError("Enter your current town or county (2–120 characters).", locationField);
  }
  if (!Number.isInteger(yearOfStudy) || yearOfStudy < 1 || yearOfStudy > 12) {
    return showSignupValidationError("Select a valid year of study (1–12).", yearField);
  }
  if (!phone) {
    return showSignupValidationError("Enter the phone number you will verify with an SMS code.", phoneField);
  }
  if (!email || !emailField?.checkValidity()) {
    emailField?.reportValidity();
    return showSignupValidationError("Enter a valid institutional email address.", emailField);
  }
  try {
    toE164KenyanPhone(phone);
  } catch (error) {
    return showSignupValidationError(error.message, phoneField);
  }

  signupOtpRequestInProgress = true;
  setInstitutionalEmailButtonsBusy(true);
  setInstitutionalEmailActionStatus("Checking Firebase, database security and the selected institution…", "info");
  setProcessing(true, "Preparing institutional email verification…", "Meza is checking account readiness before creating or connecting your account.");
  try {
    if (!platformHealth || platformHealth.healthCheckFailed) {
      await loadPlatformHealth();
    }
    if (platformHealth?.healthCheckFailed) {
      throw Object.assign(new Error("Meza could not confirm verification readiness. Check your connection and press the button again."), { code: "HEALTH_CHECK_FAILED" });
    }
    if (!auth || !platformHealth?.authConfigured) {
      throw Object.assign(new Error("Firebase Authentication is not ready. The administrator must check the Firebase Web and Admin configuration."), { code: "AUTH_NOT_CONFIGURED" });
    }
    if (!platformHealth?.institutionalEmailVerificationAvailable) {
      throw Object.assign(new Error("Institutional email verification is blocked by incomplete PII encryption, OTP signing, identity-hashing or Firebase configuration. No verification link was sent."), { code: "INSTITUTIONAL_EMAIL_NOT_READY" });
    }

    signupFlowInProgress = true;
    setInstitutionalEmailActionStatus("Account checks passed. Preparing the Firebase verification link…", "info");
    let user = auth.currentUser || null;

    if (signupSessionToken && user && String(user.email || "").trim().toLowerCase() === email) {
      await user.reload();
      user = auth.currentUser;
      if (user.emailVerified) {
        await completeFirebaseInstitutionalSignup(signupSessionToken);
        return;
      }
      await user.getIdToken(true);
      const refreshedSession = await api("/signup/institutional-email/request-firebase-verification", {
        method: "POST",
        body: JSON.stringify({
          institutionalEmail: email,
          institutionCode: code,
          declaredName: name,
          age,
          location: locationValue,
          yearOfStudy,
          phone
        })
      });
      if (!refreshedSession.signupToken) throw new Error("Meza could not refresh your institutional verification session.");
      signupSessionToken = refreshedSession.signupToken;
      const continueUrl = window.location.origin + "/?mezaSignupToken=" + encodeURIComponent(signupSessionToken);
      await sendEmailVerification(user, { url: continueUrl, handleCodeInApp: false });
      const display = document.getElementById("signup-email-display");
      if (display) display.textContent = refreshedSession.email || email;
      if (typeof window.goSignupStep === "function") window.goSignupStep(2);
      setInstitutionalEmailActionStatus("Verification link sent to " + email + ". Check your inbox and Spam/Junk, then open the link.", "success");
      notify("A new Firebase verification link has been sent to " + email + ".", "success");
      return;
    }

    await createOrLinkSignupPassword();
    user = auth?.currentUser || null;
    if (!user) throw new Error("Firebase did not finish creating or connecting your account.");
    await user.reload();
    user = auth.currentUser;
    if (!user?.email || String(user.email).trim().toLowerCase() !== email) {
      throw Object.assign(new Error("Your Firebase account must use the same institutional email address entered above."), { code: "SIGNUP_EMAIL_MISMATCH" });
    }
    await user.getIdToken(true);

    const result = await api("/signup/institutional-email/request-firebase-verification", {
      method: "POST",
      body: JSON.stringify({
        institutionalEmail: email,
        institutionCode: code,
        declaredName: name,
        age,
        location: locationValue,
        yearOfStudy,
        phone
      })
    });
    if (!result.signupToken) throw new Error("Meza did not create a student verification session. Please try again.");
    signupSessionToken = result.signupToken;
    pendingFirebaseSignupToken = "";

    const display = document.getElementById("signup-email-display");
    if (display) display.textContent = result.email || email;

    if (user.emailVerified) {
      await completeFirebaseInstitutionalSignup(signupSessionToken);
      return;
    }

    const continueUrl = window.location.origin + "/?mezaSignupToken=" + encodeURIComponent(signupSessionToken);
    await sendEmailVerification(user, { url: continueUrl, handleCodeInApp: false });
    if (typeof window.goSignupStep === "function") window.goSignupStep(2);
    setInstitutionalEmailActionStatus("Verification link sent to " + email + ". Open it, verify your address, then return to Meza to continue.", "success");
    notify("A Firebase verification link has been sent to " + email + ". Open it, verify your address, then return to Meza.", "success");
  } catch (error) {
    const message = authErrorMessage(error);
    const failureCode = String(error?.code || "UNKNOWN_ERROR");
    const httpStatus = Number.isFinite(Number(error?.status)) ? Number(error.status) : "n/a";
    const requestId = error?.requestId ? String(error.requestId) : "none";
    const diagnosticMessage = String(error?.message || "No provider message");
    console.error(
      "[Meza] Institutional email verification request failed | code=" + failureCode +
      " | HTTP=" + httpStatus +
      " | requestId=" + requestId +
      " | message=" + diagnosticMessage,
      error
    );
    setInstitutionalEmailActionStatus(message + " No verification link was confirmed as sent.", "error");
    notify(message, "error");
  } finally {
    signupOtpRequestInProgress = false;
    signupFlowInProgress = false;
    setInstitutionalEmailButtonsBusy(false);
    setProcessing(false);
  }
};
window.requestManualInstitutionReview = async function () {
  const option = document.getElementById("kyc-campus")?.selectedOptions?.[0];
  const name = document.getElementById("kyc-declared-name")?.value.trim() || "";
  const age = Number(document.getElementById("kyc-age")?.value);
  const location = document.getElementById("kyc-location")?.value.trim() || "";
  const yearOfStudy = Number(document.getElementById("kyc-year-of-study")?.value);
  const phone = document.getElementById("kyc-phone")?.value.trim() || "";
  if (!option?.value) return notify("Select your university or college first.", "error");
  if (option.dataset.emailEnabled === "true") return notify("This institution supports automatic institutional-email verification. Use the standard signup route.", "warning");
  if (!name || name.length < 3 || name.length > 150) return notify("Enter your full name as it appears on your student record.", "error");
  if (!Number.isInteger(age) || age < 18 || age > 100) return notify("Enter a valid age between 18 and 100.", "error");
  if (!location || location.length < 2 || location.length > 120) return notify("Enter your current town or county.", "error");
  if (!Number.isInteger(yearOfStudy) || yearOfStudy < 1 || yearOfStudy > 12) return notify("Select a valid year of study.", "error");
  if (!phone) return notify("Enter the phone number you will verify with an SMS code.", "error");
  try { toE164KenyanPhone(phone); } catch (error) { return notify(error.message, "error"); }
  if (!platformHealth?.authConfigured) return notify("Firebase Authentication is not ready. Please try again later.", "error");
  if (!platformHealth?.kycSubmissionsAvailable) return notify("Manual review is unavailable until secure, durable student-document storage is configured.", "error");
  if (!auth?.currentUser) {
    if (typeof window.switchAuthTab === "function") window.switchAuthTab("login");
    return notify("Manual review requires an existing Meza account. Sign in first, then return here and select manual review again.", "info");
  }
  try {
    await auth.currentUser.reload();
    if (auth.currentUser.emailVerified !== true) {
      if (auth.currentUser.email) {
        await sendEmailVerification(auth.currentUser);
        return notify("Verify your existing Meza account email using the link just sent, then return and select manual review again.", "warning");
      }
      return notify("Manual review requires an existing Meza account with a verified email address. Sign in with a verified email account.", "warning");
    }
    await auth.currentUser.getIdToken(true);
  } catch (error) {
    return notify(authErrorMessage(error), "error");
  }
  manualInstitutionReviewRequested = true;
  manualReviewInstitutionCode = option.value;
  signupSessionToken = "";
  institutionalEmailVerified = false;
  const s = state();
  if (s) s.institutionalEmailVerified = false;
  window.setManualReviewModeUi?.(true);
  notify("Manual review selected. Meza will verify your phone and send your student evidence to an authorised human reviewer.", "info");
  if (typeof window.goSignupStep === "function") window.goSignupStep(3);
};

window.isManualInstitutionReviewRequested = function () {
  return manualInstitutionReviewRequested;
};

window.backFromStudentEvidence = function () {
  if (manualInstitutionReviewRequested) {
    manualInstitutionReviewRequested = false;
    window.setManualReviewModeUi?.(false);
    if (typeof window.goSignupStep === "function") window.goSignupStep(1);
  } else if (typeof window.goSignupStep === "function") {
    window.goSignupStep(2);
  }
};

async function completeFirebaseInstitutionalSignup(token) {
  if (!auth?.currentUser) {
    notify("Your email link is verified. Sign in with the same institutional email account to continue this registration.", "warning");
    return false;
  }
  await auth.currentUser.reload();
  if (auth.currentUser.emailVerified !== true) {
    notify("Firebase has not confirmed this email address yet. Open the verification link in your inbox and try again.", "warning");
    return false;
  }

  await auth.currentUser.getIdToken(true);
  const result = await api("/signup/institutional-email/confirm-firebase", {
    method: "POST",
    body: JSON.stringify({ signupToken: token })
  });

  signupSessionToken = token;
  institutionalEmailVerified = true;
  pendingFirebaseSignupToken = "";
  try { sessionStorage.removeItem("meza.pendingFirebaseSignupToken"); } catch { /* Session storage may be disabled. */ }

  const details = result.details || {};
  const assignValue = (id, value) => {
    const field = document.getElementById(id);
    if (field && value !== undefined && value !== null) field.value = String(value);
  };
  assignValue("kyc-email", result.email || details.institutionalEmail || auth.currentUser.email);
  assignValue("kyc-declared-name", details.declaredName);
  assignValue("kyc-age", details.age);
  assignValue("kyc-location", details.location);
  assignValue("kyc-year-of-study", details.yearOfStudy);
  assignValue("kyc-phone", details.phone);
  const display = document.getElementById("signup-email-display");
  if (display) display.textContent = result.email || details.institutionalEmail || auth.currentUser.email;

  const institutionCodeValue = result.institutionCode || details.institutionCode;
  if (institutionCodeValue && typeof window.restoreMezaInstitutionSelection === "function") {
    const restored = await window.restoreMezaInstitutionSelection(institutionCodeValue);
    if (!restored) throw new Error("Your institution could not be restored from the official register. Refresh the page and try again.");
  } else if (institutionCodeValue) {
    const select = document.getElementById("kyc-campus");
    const option = new Option(result.institutionName || institutionCodeValue, institutionCodeValue);
    option.dataset.emailEnabled = "true";
    select?.replaceChildren(new Option("Choose your institution", ""), option);
    if (select) select.value = institutionCodeValue;
    const search = document.getElementById("kyc-institution-search");
    if (search) search.value = result.institutionName || institutionCodeValue;
    updateInstitutionDomainNote();
  }

  const current = state();
  if (current) current.institutionalEmailVerified = true;
  if (typeof window.goSignupStep === "function") window.goSignupStep(3);
  notify("Institutional email verified successfully. Continue with your student evidence.", "success");
  return true;
}

window.confirmInstitutionalOtp = async function () {
  const token = signupSessionToken || pendingFirebaseSignupToken;
  if (!token) return notify("Your institutional verification session is missing. Return to your details and request a new verification link.", "error");
  if (!auth?.currentUser) return notify("Sign in with the institutional email account you used to request this link, then continue.", "warning");

  setProcessing(true, "Verifying institutional email…", "Meza is checking the Firebase email-verification result.");
  signupFlowInProgress = true;
  try {
    const completed = await completeFirebaseInstitutionalSignup(token);
    if (completed) {
      const current = state();
      if (current) current.signupStep = 3;
    }
  } catch (error) {
    console.error("[Meza] Institutional email confirmation failed:", error);
    notify(errorMessage(error), "error");
  } finally {
    signupFlowInProgress = false;
    setProcessing(false);
  }
};
function toE164KenyanPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "254" + digits.slice(1);
  else if (digits.startsWith("7") || digits.startsWith("1")) digits = "254" + digits;
  if (!/^254[17]\d{8}$/.test(digits)) {
    throw Object.assign(new Error("Enter a valid Kenyan mobile number, for example 0712 345 678."), { code: "auth/invalid-phone-number" });
  }
  return "+" + digits;
}

async function createOrLinkSignupPassword() {
  if (!auth) throw new Error("Firebase Authentication is not configured.");
  const email = document.getElementById("kyc-email")?.value.trim().toLowerCase();
  if (!email) throw new Error("Enter your institutional email address.");

  const displayName = document.getElementById("kyc-declared-name")?.value.trim() || "";
  let current = auth.currentUser || null;

  if (current) {
    await current.reload();
    current = auth.currentUser;
    if (current.email && String(current.email).trim().toLowerCase() !== email) {
      throw Object.assign(new Error("Your signed-in Firebase email must match the institutional email address entered above. Sign out and use the matching account."), { code: "SIGNUP_EMAIL_MISMATCH" });
    }

    const hasPassword = (current.providerData || []).some((providerData) => providerData.providerId === "password");
    if (hasPassword) {
      // Login has already authenticated this existing password account; do not ask for the password twice.
      await current.getIdToken(true);
      if (displayName && current.displayName !== displayName) {
        await updateProfile(current, { displayName });
        await current.getIdToken(true);
      }
      currentProfile = await api("/me");
      return;
    }
  }

  const password = document.getElementById("kyc-password")?.value || "";
  const confirm = document.getElementById("kyc-password-confirm")?.value || "";
  if (password.length < 8) throw new Error("Create a password with at least eight characters.");
  if (password !== confirm) throw new Error("The passwords do not match.");

  if (!current) {
    const created = await createUserWithEmailAndPassword(auth, email, password);
    await updateProfile(created.user, { displayName });
    await created.user.getIdToken(true);
    currentProfile = await api("/me");
    return;
  }

  const credential = EmailAuthProvider.credential(email, password);
  await linkWithCredential(current, credential);
  await auth.currentUser.getIdToken(true);
  await updateProfile(auth.currentUser, { displayName });
  await auth.currentUser.getIdToken(true);
  currentProfile = await api("/me");
}

async function sendSignupPhoneOtp() {
  if (!auth?.currentUser) throw new Error("Create or connect your Firebase account before verifying your phone.");
  const phone = toE164KenyanPhone(document.getElementById("kyc-phone")?.value);
  await auth.currentUser.reload();
  if (auth.currentUser.phoneNumber === phone) {
    signupPhoneConfirmation = null;
    notify("This phone number is already verified on your Firebase account.", "success");
    return true;
  }
  if (auth.currentUser.phoneNumber && auth.currentUser.phoneNumber !== phone) {
    throw Object.assign(new Error("This Firebase account already has a different verified phone number. Sign in with the number you entered, or update the account phone before registering."), { code: "SIGNUP_PHONE_MISMATCH" });
  }
  if (signupPhoneRecaptcha) {
    signupPhoneRecaptcha.clear();
    signupPhoneRecaptcha = null;
  }
  signupPhoneConfirmation = null;
  const container = document.getElementById("signup-recaptcha-container");
  if (!container) throw new Error("The phone verification security check could not be loaded. Refresh the page and try again.");
  container.replaceChildren();
  signupPhoneRecaptcha = new RecaptchaVerifier(auth, container, { size: "normal" });
  await signupPhoneRecaptcha.render();
  signupPhoneConfirmation = await linkWithPhoneNumber(auth.currentUser, phone, signupPhoneRecaptcha);
  const display = document.getElementById("signup-phone-display");
  if (display) display.textContent = phone.replace(/^(\+254)(\d{3})\d{4}(\d{2})$/, "$1 $2 •••• $3");
  const status = document.getElementById("signup-phone-status");
  if (status) status.textContent = "SMS code sent. Enter it below to verify the number and continue.";
  return false;
}

function buildStudentSubmissionFormData(manualReview) {
  const body = new FormData();
  const file = document.getElementById("kyc-document")?.files?.[0];
  body.set("institution_code", institutionCode());
  body.set("registration_number", document.getElementById("kyc-student-id")?.value.trim() || "");
  body.set("declared_name", document.getElementById("kyc-declared-name")?.value.trim() || "");
  body.set("document_type", document.getElementById("kyc-document-type")?.value || "student_id");
  body.set("consent_accepted", "true");
  body.set("consent_version", "meza-privacy-v2");
  body.set("is_adult", "true");
  body.set("manual_email_review", manualReview ? "true" : "false");
  if (!manualReview) body.set("signup_token", signupSessionToken);
  body.set("age", String(document.getElementById("kyc-age")?.value || ""));
  body.set("location", document.getElementById("kyc-location")?.value.trim() || "");
  body.set("year_of_study", String(document.getElementById("kyc-year-of-study")?.value || ""));
  body.set("phone", document.getElementById("kyc-phone")?.value.trim() || "");
  if (file) body.set("document", file);
  return body;
}

async function finalizeStudentSignup(result, manualReview) {
  if (!manualReview) signupSessionToken = "";
  institutionalEmailVerified = !manualReview;
  manualInstitutionReviewRequested = false;
  window.setManualReviewModeUi?.(false);
  const s = state();
  if (s) {
    s.signupStep = 6;
    s.institutionalEmailVerified = !manualReview;
  }
  if (typeof window.updateSignupStepUI === "function") window.updateSignupStepUI();
  const headline = document.querySelector("#signup-step-6 h3");
  const paragraph = document.querySelector("#signup-step-6 p");
  if (headline) headline.textContent = result.status === "approved" ? "Your student account is ready" : manualReview ? "Your application is with our review team" : "Your account is created";
  if (paragraph) {
    paragraph.textContent = result.status === "approved"
      ? "Your student details have been verified. Your secure Meza student account has been created."
      : manualReview
        ? "Your evidence has been submitted for human review. Your student wallet becomes available only after approval."
        : "Your account is set up and your student ID is in Meza's private review queue. Your student wallet will unlock after approval.";
  }
  const handle = document.getElementById("new-handle-display");
  if (handle) handle.textContent = currentProfile?.user?.handle || auth.currentUser.uid.slice(0, 6);
  signupFlowInProgress = false;
  await activateUser(auth.currentUser, false);
  if (state()) state().signupStep = 6;
  if (typeof window.updateSignupStepUI === "function") window.updateSignupStepUI();
  notify(result.status === "approved" ? "Student account created and verified." : manualReview ? "Your evidence has been submitted for human review." : "Your account has been created. Student verification is pending review.", "success");
}

async function finishStudentSignup() {
  if (!auth?.currentUser) throw new Error("Your Firebase account is no longer signed in.");
  if (!signupSessionToken) throw Object.assign(new Error("Your verified signup session has expired. Start registration again."), { code: "SIGNUP_SESSION_EXPIRED" });
  await auth.currentUser.reload();
  await auth.currentUser.getIdToken(true);
  setProcessing(true, "Submitting your student application…", "Your verified email, confirmed phone and encrypted student evidence are being linked to your account.");
  try {
    const result = await api("/student/verification/submit", { method: "POST", timeoutMs: 45000, body: buildStudentSubmissionFormData(false) });
    await finalizeStudentSignup(result, false);
    return result;
  } finally {
    setProcessing(false);
  }
}

async function finishManualStudentReview() {
  if (!auth?.currentUser) throw new Error("Sign in to your existing Meza account before submitting manual review.");
  await auth.currentUser.reload();
  if (auth.currentUser.emailVerified !== true) throw new Error("Verify your existing Meza account email before submitting manual review.");
  const expectedPhone = toE164KenyanPhone(document.getElementById("kyc-phone")?.value);
  if (auth.currentUser.phoneNumber !== expectedPhone) throw Object.assign(new Error("Verify the same phone number entered in your student details."), { code: "SIGNUP_PHONE_NOT_VERIFIED" });
  await auth.currentUser.getIdToken(true);
  setProcessing(true, "Submitting for manual review…", "Meza is securely submitting your student evidence to an authorised human reviewer.");
  try {
    const result = await api("/student/verification/submit", { method: "POST", timeoutMs: 45000, body: buildStudentSubmissionFormData(true) });
    await finalizeStudentSignup(result, true);
    return result;
  } finally {
    setProcessing(false);
  }
}

window.completeKycRegistration = async function () {
  const manualReview = manualInstitutionReviewRequested;
  if (!platformHealth?.kycSubmissionsAvailable) return notify("Student registration is paused until secure, durable document storage and the required encryption settings are available.", "error");
  if (!manualReview && (!signupSessionToken || !institutionalEmailVerified)) return notify("Verify your institutional email before continuing.", "error");
  if (!manualReview && !auth?.currentUser) return notify("Sign in with the institutional email account used for this signup before continuing.", "error");
  const registrationNumber = document.getElementById("kyc-student-id")?.value.trim() || "";
  if (registrationNumber.length < 4 || registrationNumber.length > 80) return notify("Enter a student registration or ID number between 4 and 80 characters.", "error");
  const file = document.getElementById("kyc-document")?.files?.[0];
  if (!file) return notify("Upload a clear photo of your student ID or student portal header.", "error");
  if (file.size > 5 * 1024 * 1024) return notify("Your student ID image must not exceed 5 MB.", "error");
  if (file.type && !["image/jpeg", "image/png", "image/webp"].includes(file.type)) return notify("Upload a JPEG, PNG or WebP image.", "error");
  if (!["student_id", "portal_header"].includes(document.getElementById("kyc-document-type")?.value)) return notify("Choose the correct type of student evidence.", "error");
  if (!document.getElementById("kyc-consent")?.checked) return notify("Read and accept the verification privacy notice to continue.", "error");
  if (!document.getElementById("kyc-adult")?.checked) return notify("Confirm that you are at least 18 years old.", "error");
  const age = Number(document.getElementById("kyc-age")?.value);
  if (!Number.isInteger(age) || age < 18 || age > 100) return notify("Your age is not valid. Return to the first step and correct it.", "error");
  const declaredName = document.getElementById("kyc-declared-name")?.value.trim() || "";
  const location = document.getElementById("kyc-location")?.value.trim() || "";
  const yearOfStudy = Number(document.getElementById("kyc-year-of-study")?.value);
  if (declaredName.length < 3 || declaredName.length > 150) return notify("Enter your full name as it appears on your student record.", "error");
  if (location.length < 2 || location.length > 120) return notify("Enter your current town or county.", "error");
  if (!Number.isInteger(yearOfStudy) || yearOfStudy < 1 || yearOfStudy > 12) return notify("Select a valid year of study.", "error");
  try { toE164KenyanPhone(document.getElementById("kyc-phone")?.value); } catch (error) { return notify(error.message, "error"); }
  if (!manualReview && !auth?.currentUser) {
    return notify("Sign in with your verified institutional email account before continuing.", "error");
  } else if (manualReview && !auth?.currentUser) {
    return notify("Sign in to your existing verified Meza account before using manual review.", "error");
  }
  setProcessing(true, manualReview ? "Preparing manual review…" : "Preparing phone verification…", manualReview ? "Meza is preparing phone verification for your existing account." : "Your institutional email is verified. Meza is preparing the SMS security check.");
  signupFlowInProgress = true;
  try {
    if (manualReview) {
      await auth.currentUser.reload();
      if (auth.currentUser.emailVerified !== true) throw new Error("Verify your existing Meza account email before submitting manual review.");
    } else {
      await auth.currentUser.reload();
      if (auth.currentUser.emailVerified !== true) throw Object.assign(new Error("Verify your institutional email using the Firebase link before continuing."), { code: "FIREBASE_EMAIL_NOT_VERIFIED" });
      await auth.currentUser.getIdToken(true);
    }
    if (typeof window.goSignupStep === "function") window.goSignupStep(5);
    const alreadyVerified = await sendSignupPhoneOtp();
    if (alreadyVerified) {
      if (manualReview) await finishManualStudentReview();
      else await finishStudentSignup();
    } else {
      notify("A Firebase SMS code has been sent to your phone. Enter it below to finish registration.", "success");
    }
  } catch (error) {
    console.error("[Meza] Account setup failed:", error);
    notify(authErrorMessage(error), "error");
  } finally {
    signupFlowInProgress = false;
    setProcessing(false);
  }
};

window.confirmSignupPhoneOtp = async function () {
  const code = document.getElementById("kyc-phone-otp")?.value.trim();
  if (!/^\d{6}$/.test(code || "")) return notify("Enter the six-digit SMS code sent to your phone.", "error");
  if (!signupPhoneConfirmation) return notify("Request a new SMS code before continuing.", "error");
  setProcessing(true, "Confirming phone number…", "Firebase is verifying the SMS code and linking this number to your account.");
  signupFlowInProgress = true;
  try {
    await signupPhoneConfirmation.confirm(code);
    signupPhoneConfirmation = null;
    if (signupPhoneRecaptcha) {
      signupPhoneRecaptcha.clear();
      signupPhoneRecaptcha = null;
    }
    if (manualInstitutionReviewRequested) await finishManualStudentReview();
    else await finishStudentSignup();
  } catch (error) {
    console.error("[Meza] Phone verification or student submission failed:", error);
    notify(authErrorMessage(error), "error");
  } finally {
    signupFlowInProgress = false;
    setProcessing(false);
  }
};

window.resendSignupPhoneOtp = async function () {
  setProcessing(true, "Sending a new SMS code…", "Firebase is preparing another phone verification message.");
  signupFlowInProgress = true;
  try {
    const alreadyVerified = await sendSignupPhoneOtp();
    if (alreadyVerified) {
      if (manualInstitutionReviewRequested) await finishManualStudentReview();
      else await finishStudentSignup();
    } else notify("A new SMS code has been sent.", "success");
  } catch (error) {
    console.error("[Meza] Phone OTP resend failed:", error);
    notify(authErrorMessage(error), "error");
  } finally {
    signupFlowInProgress = false;
    setProcessing(false);
  }
};

window.updateSignupStepUI = window.updateSignupStepUI || function () {};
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
      notify("Your account could not be loaded. Sign in again and retry.", "error");
      return;
    }
    if (typeof window.switchView === "function") window.switchView("comrade");
    if (state()?.studentRegistrationComplete) notify("Your verified student account is ready.", "success");
    else notify("Your dashboard is ready. Student registration remains incomplete until ID approval.", "warning");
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
document.getElementById("kyc-campus")?.addEventListener("change", updateInstitutionDomainNote);

async function loadPlatformHealth() {
  const banner = document.getElementById("platform-status");
  const bannerText = document.getElementById("platform-status-text");
  const paymentNote = document.getElementById("donation-payment-status");
  const paymentButton = document.getElementById("donation-submit");
  try {
    platformHealth = await api("/health", { timeoutMs: 12000 });
    const paymentsReady = Boolean(platformHealth.donationsAvailable);
    const kycReady = Boolean(platformHealth.kycSubmissionsAvailable);
    const emailReady = Boolean(platformHealth.institutionalEmailVerificationAvailable);
    const authReady = Boolean(platformHealth.authConfigured);
    const notes = [];
    if (paymentsReady) notes.push("M-Pesa collection is available");
    else notes.push("M-Pesa collection is disabled or not fully verified");
    if (!authReady) notes.push("account authentication is unavailable");
    if (!emailReady) notes.push("institutional email verification needs Firebase and secure database configuration");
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
    const storageWarning = document.getElementById("signup-storage-warning");
    if (verificationNote) {
      verificationNote.textContent = !authReady
        ? "Student verification is unavailable because Firebase Authentication is not configured."
        : !emailReady
          ? "Institutional email verification is unavailable. Check Firebase Authentication, PII encryption, OTP signing and identity-hashing keys."
          : !kycReady
            ? "Institutional email verification is available. Student evidence submission remains paused until secure, durable document storage is configured."
            : "Secure student verification is available. Select your institution to see its approved verification route.";
    }
    if (storageWarning) storageWarning.classList.toggle("hidden", kycReady);
    if (otpButton) {
      otpButton.disabled = signupOtpRequestInProgress;
      otpButton.title = !authReady
        ? "Firebase Authentication is not configured. Click to retry and view the exact readiness error."
        : !emailReady
          ? "Institutional verification security configuration is incomplete. Click to view the exact readiness error."
          : "Create your account and send a Firebase email-verification link";
    }
    if (manualButton) manualButton.disabled = signupOtpRequestInProgress;
    updateInstitutionDomainNote();
    return platformHealth;
  } catch (error) {
    platformHealth = {
      healthCheckFailed: true,
      donationsAvailable: false,
      authConfigured: false,
      institutionalEmailVerificationAvailable: false,
      kycSubmissionsAvailable: false
    };
    if (banner) banner.dataset.state = "error";
    if (bannerText) bannerText.textContent = "Meza could not verify service readiness. Payment checkout is disabled.";
    if (paymentNote) paymentNote.textContent = "Service status could not be checked. Refresh the page before attempting a payment.";
    if (paymentButton) paymentButton.disabled = true;
    const verificationNote = document.getElementById("student-verification-readiness");
    if (verificationNote) verificationNote.textContent = "Meza could not confirm the secure verification services. The signup button remains available so you can retry the check and receive an explanation.";
    const otpButton = document.getElementById("request-institutional-otp-button");
    const manualButton = document.getElementById("manual-institution-review-button");
    if (otpButton) otpButton.disabled = signupOtpRequestInProgress;
    if (manualButton) manualButton.disabled = signupOtpRequestInProgress;
    updateInstitutionDomainNote();
    setInstitutionalEmailActionStatus("Could not check verification services. Press the button to retry; Meza will show the exact problem.", "error");
    return platformHealth;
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
  let feedbackTimer = null;
  if (button) {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const spinner = document.createElement("span");
    spinner.className = "button-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    const messages = ["Sending message…", "Encrypting your feedback…", "Delivering securely…"];
    let index = 0;
    copy.textContent = messages[0];
    button.replaceChildren(spinner, copy);
    feedbackTimer = window.setInterval(() => {
      index = (index + 1) % messages.length;
      copy.textContent = messages[index];
    }, 1050);
  }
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
    if (feedbackTimer) window.clearInterval(feedbackTimer);
    if (button) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.textContent = "Send message ↗";
    }
  }
}

document.getElementById("meza-feedback-form")?.addEventListener("submit", submitFeedback);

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
    if (signupFlowInProgress) return;
    if (!user) {
      const s = state();
      if (s) s.comradeAuthenticated = false;
      currentProfile = null;
      updateSignupAccountContext(null);
      updateDashboardGate();
      const pendingToken = pendingFirebaseSignupToken || (() => {
        try { return sessionStorage.getItem("meza.pendingFirebaseSignupToken") || ""; }
        catch { return ""; }
      })();
      if (pendingToken) {
        notify("Your institutional email link has returned to Meza. Sign in with the same institutional email account to resume your registration.", "info");
      }
      return;
    }
    await activateUser(user, false);
    const pendingToken = pendingFirebaseSignupToken || (() => {
      try { return sessionStorage.getItem("meza.pendingFirebaseSignupToken") || ""; }
      catch { return ""; }
    })();
    if (pendingToken && !signupFlowInProgress) {
      signupFlowInProgress = true;
      try {
        await completeFirebaseInstitutionalSignup(pendingToken);
      } catch (error) {
        console.error("[Meza] Could not resume verified institutional signup:", error);
        notify(errorMessage(error), "error");
      } finally {
        signupFlowInProgress = false;
      }
    }
  });
} else {
  updateDashboardGate();
}
