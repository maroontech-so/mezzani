import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, signInAnonymously, signOut, EmailAuthProvider, linkWithCredential, updateProfile
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

const $ = (id) => document.getElementById(id);
const notice = $("signup-notice");
const statusBox = $("kyc-status");
let auth = null;
let signupToken = sessionStorage.getItem("meza.signupToken") || "";
let pendingEmail = "";
let institutions = [];

function showNotice(message, type = "info", target = notice) {
  if (!target) return;
  target.className = "notice " + type;
  target.textContent = String(message || "");
}
function showStep(name) {
  document.querySelectorAll(".step").forEach((node) => { node.hidden = node.id !== "step-" + name; });
  const index = ["profile","contacts","kyc","email","account","done"].indexOf(name);
  document.querySelectorAll("[data-progress]").forEach((node) => {
    const n = Number(node.dataset.progress);
    node.style.width = n <= index + 1 ? "100%" : "0%";
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function busy(button, active, label) {
  if (!button) return;
  if (active) {
    button.dataset.originalText = button.textContent;
    button.textContent = label || "Processing…";
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalText || button.textContent;
    button.disabled = false;
  }
}
function value(id) { return String($(id)?.value || "").trim(); }
function e164(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "254" + digits.slice(1);
  else if (digits.startsWith("7") || digits.startsWith("1")) digits = "254" + digits;
  if (!/^254[17]\d{8}$/.test(digits)) throw new Error("Enter a valid Kenyan mobile number, for example 0712 345 678.");
  return "+" + digits;
}
async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const isForm = options.body instanceof FormData;
  if (options.body && !isForm) headers.set("Content-Type", "application/json");
  if (auth?.currentUser) headers.set("Authorization", "Bearer " + await auth.currentUser.getIdToken());
  const response = await fetch("/api" + path, {
    ...options, headers, cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || "The request could not be completed.");
    error.code = data.error || "REQUEST_FAILED";
    error.status = response.status;
    throw error;
  }
  return data;
}
function profileData() {
  const institution = $("reg-institution");
  return {
    institution_code: institution.value,
    declared_name: value("reg-name"),
    age: Number(value("reg-age")),
    year_of_study: Number(value("reg-year")),
    gender: value("reg-gender")
  };
}
function contactData() {
  return {
    institutional_email: value("reg-email").toLowerCase(),
    phone: e164(value("reg-phone")),
    location: value("reg-location"),
    address: value("reg-address")
  };
}
function validateProfile() {
  const p = profileData();
  if (!p.institution_code) throw new Error("Select your university or college from the official list.");
  if (value("reg-name").length < 3) throw new Error("Enter your full name as shown on your student record.");
  if (!Number.isInteger(p.age) || p.age < 18 || p.age > 100) throw new Error("Age must be between 18 and 100.");
  if (!Number.isInteger(p.year_of_study) || p.year_of_study < 1 || p.year_of_study > 4) throw new Error("Select a year of study from 1 to 4.");
  if (!p.gender) throw new Error("Select your gender or choose prefer not to say.");
}
function validateContacts() {
  const c = contactData();
  if (!c.institutional_email || !$("reg-email").checkValidity()) throw new Error("Enter a valid institutional email address.");
  const option = $("reg-institution").selectedOptions[0];
  if (option?.dataset.emailEnabled !== "true") throw new Error("Your selected institution does not have an approved institutional email domain. Contact Meza support for assisted verification.");
  if (c.location.length < 2) throw new Error("Enter your current town or county.");
  if (c.address.length < 3) throw new Error("Enter your physical or residential address.");
  return c;
}
async function ensureAnonymousAuth() {
  if (!auth) throw new Error("Firebase Authentication is not configured.");
  if (auth.currentUser && !auth.currentUser.isAnonymous) {
    throw new Error("You are already signed in to an account. Sign out first, then start a new student registration.");
  }
  if (!auth.currentUser) await signInAnonymously(auth);
  if (!auth.currentUser?.isAnonymous) throw new Error("Meza could not start a secure registration session. Refresh and try again.");
}
async function loadInstitutions() {
  const select = $("reg-institution");
  try {
    const response = await fetch("/api/institutions", { cache: "no-store" });
    if (!response.ok) throw new Error("The institution register is temporarily unavailable.");
    const data = await response.json();
    institutions = Array.isArray(data.institutions) ? data.institutions : [];
    select.replaceChildren(new Option("Choose your university or college", ""));
    for (const item of institutions) {
      const option = new Option(item.name, item.code);
      option.dataset.emailEnabled = item.institutional_email_enabled ? "true" : "false";
      select.add(option);
    }
    showNotice("Institution list loaded. Complete the student details to continue.", "success");
  } catch (error) {
    select.replaceChildren(new Option("Institution list unavailable — refresh to retry", ""));
    showNotice(error.message, "error");
  }
}
$("reg-institution").addEventListener("change", () => {
  const item = institutions.find((entry) => entry.code === value("reg-institution"));
  $("institution-note").textContent = item
    ? (item.institutional_email_enabled ? "Institutional email verification is enabled for this institution." : "Institutional email verification is not enabled yet. Contact Meza support for assisted review.")
    : "Select your institution to validate its approved student email domain.";
});
$("to-contacts").addEventListener("click", () => {
  try { validateProfile(); showStep("contacts"); }
  catch (error) { showNotice(error.message, "error"); }
});
$("to-kyc").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  try {
    validateContacts();
    await ensureAnonymousAuth();
    showStep("kyc");
    showNotice("Contact details saved in this registration session. Submit your student ID to start institutional review.", "success");
  } catch (error) { showNotice(error.message, "error"); }
});
document.querySelectorAll("[data-back]").forEach((button) => button.addEventListener("click", () => showStep(button.dataset.back)));

$("submit-kyc").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  busy(button, true, "Encrypting and submitting ID…");
  try {
    validateProfile();
    const contacts = validateContacts();
    const file = $("reg-document").files?.[0];
    if (!file) throw new Error("Upload your current student ID or student portal header.");
    if (file.size > 5 * 1024 * 1024) throw new Error("The student ID image must not exceed 5 MB.");
    if (!["image/jpeg","image/png","image/webp"].includes(file.type)) throw new Error("Upload a JPEG, PNG or WebP image.");
    if (value("reg-student-number").length < 4) throw new Error("Enter a valid student registration or ID number.");
    if (!$("reg-kyc-consent").checked) throw new Error("Consent to secure student document verification before uploading.");
    if (!$("reg-adult").checked) throw new Error("Confirm that you are at least 18 years old.");
    await ensureAnonymousAuth();
    const form = new FormData();
    const profile = profileData();
    form.set("institution_code", profile.institution_code);
    form.set("institutional_email", contacts.institutional_email);
    form.set("registration_number", value("reg-student-number"));
    form.set("declared_name", profile.declared_name);
    form.set("document_type", value("reg-document-type"));
    form.set("gender", profile.gender);
    form.set("address", contacts.address);
    form.set("age", String(profile.age));
    form.set("location", contacts.location);
    form.set("year_of_study", String(profile.year_of_study));
    form.set("phone", contacts.phone);
    form.set("consent_accepted", "true");
    form.set("consent_version", "meza-kyc-privacy-v2");
    form.set("is_adult", "true");
    form.set("document", file);
    const result = await api("/signup/kyc/submit", { method: "POST", body: form });
    showStep("email");
    showNotice(result.message || "Your student ID was submitted for review.", "success", statusBox);
    showNotice("Student evidence submitted. Your institutional email code will be available after review.", "success");
  } catch (error) {
    showNotice(error.message, "error");
  } finally { busy(button, false); }
});

async function checkKycStatus() {
  const status = await api("/signup/kyc/status");
  if (status.approved) {
    showNotice("Student ID approved. You can now request the institutional email OTP.", "success", statusBox);
    $("check-kyc-status").dataset.approved = "true";
    $("check-kyc-status").textContent = "Request institutional email OTP";
  } else if (status.verificationStatus === "rejected") {
    $("check-kyc-status").dataset.approved = "false";
    showNotice("Your student ID was not approved. Contact Meza support or sign in to ask for a review.", "error", statusBox);
  } else {
    showNotice("Your student ID is still awaiting review. The email OTP will be sent only after approval.", "warning", statusBox);
  }
  return status;
}
$("check-kyc-status").addEventListener("click", async () => {
  if ($("check-kyc-status").dataset.approved === "true") {
    await requestEmailOtp();
    return;
  }
  const button = $("check-kyc-status");
  busy(button, true, "Checking review status…");
  try { await checkKycStatus(); }
  catch (error) { showNotice(error.message, "error", statusBox); }
  finally {
    busy(button, false);
    if (button.dataset.approved === "true") button.textContent = "Request institutional email OTP";
  }
});
async function requestEmailOtp() {
  const button = $("check-kyc-status");
  busy(button, true, "Sending OTP through Meza…");
  try {
    const result = await api("/signup/email/request-otp", { method: "POST", body: JSON.stringify({}) });
    if (result.alreadyVerified) { showStep("account"); return; }
    signupToken = result.signupToken;
    if (!signupToken) throw new Error("The email provider did not return a valid verification session.");
    pendingEmail = result.accountEmail || value("reg-email");
    sessionStorage.setItem("meza.signupToken", signupToken);
    $("email-otp-panel").hidden = false;
    showNotice("A six-digit code was sent to " + (result.email || pendingEmail) + ". It expires in 10 minutes.", "success", statusBox);
    showNotice("Check your institutional inbox and Spam/Junk. The code is valid for 10 minutes.", "success");
  } catch (error) { showNotice(error.message, "error", statusBox); }
  finally { busy(button, false); }
}
$("confirm-email-otp").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const otp = value("reg-email-otp");
  if (!/^\d{6}$/.test(otp)) return showNotice("Enter the six-digit code sent to your institutional email.", "error", statusBox);
  if (!signupToken) signupToken = sessionStorage.getItem("meza.signupToken") || "";
  if (!signupToken) return showNotice("Your OTP session has expired. Request a new code.", "error", statusBox);
  busy(button, true, "Verifying code…");
  try {
    const result = await api("/signup/email/confirm-otp", { method: "POST", body: JSON.stringify({ signupToken, otp }) });
    if (!result.verified) throw new Error("The institutional email code could not be confirmed.");
    sessionStorage.setItem("meza.signupEmailVerified", "true");
    showStep("account");
    showNotice("Institutional email verified. Create your password and accept the account terms.", "success");
  } catch (error) { showNotice(error.message, "error", statusBox); }
  finally { busy(button, false); }
});
$("resend-email-otp").addEventListener("click", requestEmailOtp);

$("complete-registration").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  busy(button, true, "Creating secure account…");
  try {
    if (!signupToken) signupToken = sessionStorage.getItem("meza.signupToken") || "";
    if (sessionStorage.getItem("meza.signupEmailVerified") !== "true") throw new Error("Verify your institutional email OTP before completing your account.");
    if (!signupToken) throw new Error("Your verified signup session has expired. Request a new code.");
    const password = value("reg-password");
    const confirm = value("reg-password-confirm");
    if (password.length < 8) throw new Error("Your password must contain at least 8 characters.");
    if (password !== confirm) throw new Error("The password confirmation does not match.");
    if (!$("reg-terms").checked || !$("reg-privacy").checked) throw new Error("Accept both the Terms of Service and Privacy Notice to complete registration.");
    const email = value("reg-email").toLowerCase();
    if (!auth?.currentUser) await ensureAnonymousAuth();
    let accountUser = auth.currentUser;
    if (accountUser.isAnonymous) {
      const credential = EmailAuthProvider.credential(email, password);
      const linked = await linkWithCredential(accountUser, credential);
      accountUser = linked.user;
    } else {
      await accountUser.reload();
      const hasPasswordProvider = (accountUser.providerData || []).some((provider) => provider.providerId === "password");
      if (String(accountUser.email || "").trim().toLowerCase() !== email || !hasPasswordProvider) {
        throw new Error("This registration is already linked to a different account. Sign in with the same institutional email or contact Meza support.");
      }
    }
    if (accountUser.displayName !== value("reg-name")) {
      await updateProfile(accountUser, { displayName: value("reg-name") });
    }
    await accountUser.getIdToken(true);
    const result = await api("/signup/complete", {
      method: "POST",
      body: JSON.stringify({ signupToken, termsAccepted: true, privacyAccepted: true })
    });
    if (!result.completed) throw new Error("The account was linked but Meza did not confirm registration completion. Sign in and contact support.");
    sessionStorage.removeItem("meza.signupToken");
    sessionStorage.removeItem("meza.signupEmailVerified");
    showStep("done");
    showNotice("Your Meza account has been created successfully.", "success");
  } catch (error) {
    const messages = {
      "auth/email-already-in-use": "This institutional email already has a Firebase account. Sign in to that account instead of creating another one.",
      "auth/credential-already-in-use": "This email credential is already linked to another account. Sign in to that account or contact Meza support.",
      "auth/weak-password": "Choose a stronger password with at least eight characters."
    };
    showNotice(messages[error.code] || error.message, "error");
  } finally { busy(button, false); }
});
$("open-dashboard").addEventListener("click", () => { window.location.assign("/#comrade"); });

async function init() {
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    if (!response.ok) throw new Error("The authentication configuration could not be loaded.");
    const config = await response.json();
    if (!config.firebase?.apiKey) throw new Error("Firebase Authentication is not configured for this Meza deployment.");
    const app = getApps().length ? getApp() : initializeApp(config.firebase);
    auth = getAuth(app);
    await loadInstitutions();
    showStep("profile");
    if (sessionStorage.getItem("meza.signupEmailVerified") === "true" && signupToken) {
      showStep("account");
    } else if (auth.currentUser && auth.currentUser.isAnonymous) {
      try {
        const kycStatus = await checkKycStatus();
        if (kycStatus.hasApplication) showStep("email");
      } catch { /* no application submitted in this session yet */ }
    }
  } catch (error) {
    showNotice(error.message, "error");
    document.querySelectorAll("button").forEach((button) => {
      if (button.id !== "open-dashboard") button.disabled = true;
    });
  }
}
init();
