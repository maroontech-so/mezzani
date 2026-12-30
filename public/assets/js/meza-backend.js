import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signOut, onAuthStateChanged, updateProfile
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

let configData = {};
try {
  const configResponse = await fetch("/api/config", { cache: "no-store" });
  if (!configResponse.ok) throw new Error("Application configuration request failed with HTTP " + configResponse.status + ".");
  configData = await configResponse.json();
} catch (error) {
  console.error("Meza configuration could not be loaded:", error);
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
  else console[type === "error" ? "error" : "info"]("[Meza]", message);
}

async function withButtonLoading(button, label, task) {
  if (typeof task !== "function") return;
  if (!button) return task();
  if (button.dataset.loading === "true") return;
  const original = button.innerHTML;
  button.dataset.loading = "true";
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.innerHTML = '<span class="meza-inline-spinner" aria-hidden="true"></span><span>' +
    String(label).replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]) +
    '</span>';
  try {
    return await task();
  } finally {
    button.innerHTML = original;
    button.disabled = false;
    button.removeAttribute("aria-busy");
    delete button.dataset.loading;
  }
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
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (auth?.currentUser) headers.set("Authorization", "Bearer " + await auth.currentUser.getIdToken());
  let response;
  try {
    response = await fetch("/api" + path, { ...options, headers });
  } catch (cause) {
    const error = new Error("Meza could not reach the server. Check your connection and try again.");
    error.cause = cause;
    throw error;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message || "The request could not be completed.");
    error.status = response.status;
    error.code = payload.error;
    throw error;
  }
  return payload;
}

function institutionCode() {
  return String(document.getElementById("kyc-campus")?.value || "").trim().toLowerCase();
}

async function loadInstitutions() {
  const input = document.getElementById("kyc-campus-search");
  const select = document.getElementById("kyc-campus");
  const datalist = document.getElementById("kyc-campus-options");
  const feedback = document.getElementById("kyc-campus-feedback");
  if (!input || !select || !datalist) return;

  input.disabled = true;
  if (feedback) feedback.textContent = "Loading recognised universities…";

  try {
    const data = await api("/public/institutions");
    const institutions = Array.isArray(data.institutions) ? data.institutions : [];
    if (!institutions.length) throw new Error("The university directory is currently unavailable.");

    const byName = new Map();
    const options = document.createDocumentFragment();
    const selectOptions = document.createDocumentFragment();
    selectOptions.append(new Option("Select a university", ""));
    for (const institution of institutions) {
      const code = String(institution.code || "").trim().toLowerCase();
      const name = String(institution.name || "").trim();
      if (!code || !name) continue;
      const canonical = name.toLocaleLowerCase("en-KE");
      byName.set(canonical, { code, name });
      const categoryLabel = institution.category === "public_chartered" ? "Public chartered" : "Private chartered";
      const datalistOption = new Option(name);
      datalistOption.label = name + " · " + categoryLabel;
      const selectOption = new Option(name, code);
      selectOption.label = name + " · " + categoryLabel;
      options.append(datalistOption);
      selectOptions.append(selectOption);
    }
    datalist.replaceChildren(options);
    select.replaceChildren(selectOptions);

    const syncSelection = () => {
      const typed = input.value.trim().toLocaleLowerCase("en-KE");
      const selected = byName.get(typed);
      const nextCode = selected?.code || "";
      if (select.value !== nextCode) {
        institutionalEmailVerified = false;
        const accountState = state();
        if (accountState) accountState.institutionalEmailVerified = false;
        const otpField = document.getElementById("kyc-email-otp");
        if (otpField) otpField.value = "";
      }
      select.value = nextCode;
      input.setCustomValidity(selected ? "" : "Choose a university from the recognised list.");
      if (feedback) {
        feedback.textContent = selected
          ? selected.name + " selected."
          : (typed ? "Choose an exact match from the recognised university list." : institutions.length + " CUE-chartered universities available.");
      }
    };

    input.addEventListener("input", syncSelection);
    input.addEventListener("change", syncSelection);
    input.disabled = false;
    syncSelection();
  } catch (error) {
    input.disabled = true;
    if (feedback) feedback.textContent = "The university directory could not be loaded. Refresh the page or try again.";
    notify(error.message || "Unable to load the university directory.", "error");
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
      notify("Signed in. Your student account is verified.", "success");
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
      notify("Signed in. Complete or check your student verification.", "info");
    }
  } catch (error) {
    notify(error.message, "error");
  }
}

async function googleSignIn() {
  if (!auth || !provider) {
    notify("Firebase is not configured. Add the Firebase web configuration in Render.", "error");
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

async function emailSignIn() {
  if (!auth) return notify("Firebase is not configured. Add the Firebase web configuration in Render.", "error");
  const email = document.getElementById("login-email")?.value.trim();
  const password = document.getElementById("login-password")?.value || "";
  if (!email || password.length < 6) return notify("Enter your email and password (at least 6 characters).", "error");
  try {
    const result = await signInWithEmailAndPassword(auth, email, password);
    await activateUser(result.user, true);
  } catch (error) {
    notify(error.code === "auth/invalid-credential"
      ? "Email or password is incorrect. Use Google sign-in or create an email account."
      : error.message);
  }
}

async function emailRegister() {
  if (!auth) return notify("Firebase is not configured. Add the Firebase web configuration in Render.", "error");
  const email = document.getElementById("login-email")?.value.trim();
  const password = document.getElementById("login-password")?.value || "";
  if (!email || password.length < 8) return notify("Enter your email and a password of at least 8 characters.", "error");
  try {
    const result = await createUserWithEmailAndPassword(auth, email, password);
    await activateUser(result.user, true);
    notify("Account created. Continue with student verification.", "success");
  } catch (error) {
    notify(error.message, "error");
  }
}

window.triggerGoogleSignIn = () => withButtonLoading(document.getElementById("btn-login-google"), "Connecting to Google…", googleSignIn);
window.sendOtp = () => withButtonLoading(document.getElementById("btn-login-email"), "Signing in…", emailSignIn);
window.registerEmailAccount = () => withButtonLoading(document.getElementById("btn-register-email"), "Creating account…", emailRegister);

window.syncComradeGate = function () {
  updateDashboardGate();
  if (auth?.currentUser && state()?.comradeAuthenticated) {
    loadStudentOverview().catch((error) => notify(error.message, "error"));
  }
};

window.verifyOtpLogin = function () {
  notify("Use Google or your Firebase email and password to sign in.", "info");
};

window.resetOtpStep = function () {
  document.getElementById("login-step-phone")?.classList.remove("hidden");
  document.getElementById("login-step-otp")?.classList.add("hidden");
};

window.requestInstitutionalOtp = async function () {
  if (!auth?.currentUser) return notify("Sign in with Google or email before starting student verification.", "error");
  const email = document.getElementById("kyc-email")?.value.trim();
  const code = institutionCode();
  if (!email) return notify("Enter your institutional email address.", "error");
  try {
    const result = await api("/verification/email/request-otp", {
      method: "POST",
      body: JSON.stringify({ institutionalEmail: email, institutionCode: code })
    });
    notify("Verification code sent to " + result.email + ".", "success");
    const s = state();
    if (typeof window.goSignupStep === "function") window.goSignupStep(2);
  } catch (error) {
    notify(error.message, "error");
  }
};

window.confirmInstitutionalOtp = async function () {
  if (!auth?.currentUser) return notify("Sign in before verifying your institution email.", "error");
  const email = document.getElementById("kyc-email")?.value.trim();
  const otp = document.getElementById("kyc-email-otp")?.value.trim();
  if (!/^\d{6}$/.test(otp || "")) return notify("Enter the six-digit code from your institution inbox.", "error");
  try {
    await api("/verification/email/confirm-otp", {
      method: "POST",
      body: JSON.stringify({ institutionalEmail: email, institutionCode: institutionCode(), otp })
    });
    institutionalEmailVerified = true;
    const s = state();
    if (s) s.institutionalEmailVerified = true;
    notify("Institutional email verified.", "success");
    if (typeof window.goSignupStep === "function") window.goSignupStep(3);
  } catch (error) {
    notify(error.message, "error");
  }
};

window.completeKycRegistration = async function () {
  if (!auth?.currentUser) return notify("Sign in with Google or email before submitting verification.", "error");
  if (!institutionalEmailVerified && !state()?.institutionalEmailVerified) return notify("Verify your institutional email first.", "error");
  if (!document.getElementById("kyc-consent")?.checked) return notify("Accept the document-processing privacy notice to continue.", "error");
  if (!document.getElementById("kyc-adult")?.checked) return notify("Confirm that you are 18 years of age or older to continue.", "error");
  const registrationNumber = document.getElementById("kyc-student-id")?.value.trim();
  const file = document.getElementById("kyc-document")?.files?.[0];
  const phone = document.getElementById("kyc-phone")?.value.trim();
  const institution = institutionCode();
  const declaredName = document.getElementById("kyc-declared-name")?.value.trim() || currentProfile?.user?.displayName || auth.currentUser.displayName || "";
  if (!institution) return notify("Choose a recognised university from the list.", "error");
  if (!registrationNumber || !declaredName || !file || !phone) return notify("Provide your full name, registration number, M-Pesa number and one student proof image.", "error");
  if (!/^image\\/(jpeg|png|webp)$/.test(file.type) || file.size > 5 * 1024 * 1024) return notify("Upload a JPG, PNG or WebP student document no larger than 5 MB.", "error");

  const body = new FormData();
  body.set("institution_code", institution);
  body.set("registration_number", registrationNumber);
  body.set("declared_name", declaredName);
  body.set("document_type", "student_id");
  body.set("consent_accepted", "true");
  body.set("consent_version", "meza-privacy-v1");
  body.set("is_adult", "true");
  body.set("phone", phone);
  body.set("document", file);

  try {
    const result = await api("/student/verification/submit", { method: "POST", body });
    const s = state();
    if (s) s.signupStep = 5;
    if (typeof window.updateSignupStepUI === "function") window.updateSignupStepUI();
    const headline = document.querySelector("#signup-step-5 h3");
    const paragraph = document.querySelector("#signup-step-5 p");
    if (headline) headline.textContent = result.status === "approved" ? "Student verification approved" : "Verification submitted";
    if (paragraph) paragraph.textContent = result.status === "approved"
      ? "Your student status has been verified. Your private student handle is shown below."
      : "Your document has been received for private review. Meza will update your verification status when a reviewer makes a decision.";
    const handle = document.getElementById("new-handle-display");
    if (handle) handle.textContent = currentProfile?.user?.handle || auth.currentUser.uid.slice(0, 6);
    notify(result.status === "approved" ? "Student verification approved." : "Verification submitted for review.", "success");
    await activateUser(auth.currentUser, false);
  } catch (error) {
    notify(error.message, "error");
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
    notify(error.message, "error");
  }
};

window.withdrawComradeB2C = async function () {
  if (!auth?.currentUser) return notify("Sign in to request a student payout.", "error");
  try {
    const overview = await loadStudentOverview();
    const amount = Math.min(70000, Math.floor(Number(overview?.wallet?.balanceKes || 0)));
    if (amount < 10) return notify("Your available balance is below the Paylix M-Pesa payout minimum of KES 10.", "error");
    const result = await api("/student/payouts", { method: "POST", body: JSON.stringify({ amount }) });
    notify(result.message || "Payout request submitted. Waiting for Paylix confirmation.", "info");
    await loadStudentOverview();
  } catch (error) {
    notify(error.message, "error");
  }
};

window.logoutComrade = async function () {
  try {
    if (auth) await signOut(auth);
    const s = state();
    if (s) s.comradeAuthenticated = false;
    currentProfile = null;
    updateDashboardGate();
    const label = document.getElementById("nav-account-label");
    if (label) label.textContent = "Comrade Login";
    notify("Signed out.", "success");
  } catch (error) {
    notify(error.message, "error");
  }
};

function showDonationSuccess(amount, receipt) {
  const overlay = document.getElementById("donation-success-overlay");
  const amountNode = document.getElementById("donation-success-amount");
  const receiptNode = document.getElementById("donation-success-receipt");
  if (amountNode) amountNode.textContent = formatKes(amount);
  if (receiptNode) receiptNode.textContent = receipt ? "M-Pesa receipt: " + receipt : "Your payment has been confirmed by the payment provider.";
  if (!overlay) {
    notify("Your donation has been confirmed. Thank you for supporting students.", "success");
    return;
  }
  overlay.hidden = false;
  overlay.setAttribute("aria-hidden", "false");
  document.body.classList.add("donation-success-open");
  window.setTimeout(() => document.getElementById("donation-success-close")?.focus(), 250);
  loadPublicSummary().catch(() => {});
}

window.closeDonationSuccess = function () {
  const overlay = document.getElementById("donation-success-overlay");
  if (!overlay) return;
  overlay.hidden = true;
  overlay.setAttribute("aria-hidden", "true");
  document.body.classList.remove("donation-success-open");
};

window.executeDonation = async function (rail) {
  if (rail && rail !== "mpesa") return notify("Select M-Pesa to make a contribution.", "error");
  const s = state();
  const amount = Math.floor(Number(s?.amount || document.getElementById("custom-amount")?.value || 0));
  const phone = document.getElementById("mpesa-phone")?.value.trim();
  if (!Number.isInteger(amount) || amount < 100 || amount > 250000) return notify("Enter a contribution between KES 100 and KES 250,000.", "error");
  if (!phone) return notify("Enter the Safaricom number that will approve the M-Pesa prompt.", "error");

  const button = document.getElementById("btn-donation-submit") || document.querySelector("#panel-mpesa button[onclick*='executeDonation']");
  if (button?.dataset.loading === "true") return;
  const originalButton = button?.innerHTML;
  if (button) {
    button.dataset.loading = "true";
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.innerHTML = '<span class="meza-inline-spinner" aria-hidden="true"></span><span>Connecting to M-Pesa…</span>';
  }
  const log = document.getElementById("last-allocation-log");
  if (log) log.textContent = "Connecting securely to Paylix. No money is recorded until M-Pesa confirms the payment.";
  try {
    const result = await api("/donations/stk", {
      method: "POST",
      body: JSON.stringify({ amount, phone, allocationPreference: s?.mode === "weighted_random" ? "weighted_random" : "equal_pool" })
    });
    if (log) log.textContent = "M-Pesa prompt requested. Check your phone and enter your PIN. Donation status: " + (result.status || "pending") + ".";
    notify("M-Pesa prompt sent. Approve it on your phone to complete the payment.", "info");
    if (log) log.textContent = "M-Pesa prompt sent. Approve the request on your phone. We will show confirmation only after Paylix verifies the payment.";
    pollingDonation = true;
    let finalStatus = "pending";
    for (let attempt = 0; attempt < 24 && pollingDonation; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const status = await api("/donations/" + encodeURIComponent(result.donation));
      finalStatus = String(status.status || "pending").toLowerCase();
      if (finalStatus === "completed") {
        const receipt = status.receipt || status.mpesaReceipt || status.receiptNumber || "";
        if (log) log.textContent = "Payment confirmed by Paylix. Receipt: " + (receipt || "confirmation recorded") + ". Thank you for supporting Meza.";
        showDonationSuccess(amount, receipt);
        break;
      }
      if (["failed","cancelled","reversed"].includes(finalStatus)) {
        if (log) log.textContent = "The payment was " + finalStatus + ". No donation credit was recorded.";
        notify("Payment " + finalStatus + ". No donation was recorded.", "error");
        break;
      }
      if (log) log.textContent = "Waiting for provider confirmation. Current payment status: " + finalStatus + ".";
    }
    if (finalStatus !== "completed" && !["failed","cancelled","reversed"].includes(finalStatus)) {
      if (log) log.textContent = "Your payment is still awaiting provider confirmation. Do not send another payment for the same request. Check this donation again later.";
      notify("Your payment is still pending confirmation. Do not repeat the payment yet.", "info");
    }
  } catch (error) {
    if (log) log.textContent = "Payment request could not be completed: " + error.message;
    notify(error.message, "error");
  } finally {
    pollingDonation = false;
    if (button) {
      button.innerHTML = originalButton;
      button.disabled = false;
      button.removeAttribute("aria-busy");
      delete button.dataset.loading;
    }
  }
};

const requestInstitutionalOtp = window.requestInstitutionalOtp;
window.requestInstitutionalOtp = () => withButtonLoading(
  document.getElementById("btn-otp-request"),
  "Sending verification code…",
  requestInstitutionalOtp
);

const confirmInstitutionalOtp = window.confirmInstitutionalOtp;
window.confirmInstitutionalOtp = () => withButtonLoading(
  document.getElementById("btn-otp-confirm"),
  "Verifying email…",
  confirmInstitutionalOtp
);

const submitStudentVerification = window.completeKycRegistration;
window.completeKycRegistration = () => withButtonLoading(
  document.getElementById("btn-kyc-submit"),
  "Submitting private verification…",
  submitStudentVerification
);

const requestStudentPayout = window.withdrawComradeB2C;
window.withdrawComradeB2C = () => withButtonLoading(
  document.getElementById("btn-student-payout"),
  "Requesting M-Pesa payout…",
  requestStudentPayout
);

loadPublicSummary();
loadInstitutions();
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
