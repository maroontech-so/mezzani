import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, signInAnonymously, EmailAuthProvider, linkWithCredential, updateProfile
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

const $ = (id) => document.getElementById(id);
const notice = $("signup-notice");
const statusBox = $("kyc-status");
const DRAFT_KEY = "meza.signupDraft.v2";
const DRAFT_FIELDS = [
  "reg-institution", "reg-name", "reg-age", "reg-year", "reg-gender",
  "reg-phone", "reg-location", "reg-address", "reg-email", "reg-student-number",
  "reg-document-type"
];
const STEPS = ["profile", "contacts", "kyc", "email", "account", "done"];
const PUBLIC_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "outlook.com",
  "hotmail.com", "live.com", "icloud.com", "me.com", "proton.me", "protonmail.com"
]);

let auth = null;
let signupToken = sessionStorage.getItem("meza.signupToken") || "";
let pendingEmail = "";
let institutions = [];
let currentStep = "profile";
let currentKycStatus = null;
let saveTimer = null;
let pageLoaderTimer = null;
let documentPreviewUrl = "";
let authenticatedCompletion = false;
let existingProfile = null;
let verifiedInstitutionalEmail = "";
let verifiedInstitutionCode = "";
let completionReturnStep = "kyc";
let completionOtpSent = false;

function showNotice(message, type = "info", target = notice) {
  if (!target) return;
  if (target === notice && type !== "error") {
    target.hidden = true;
    return;
  }
  target.hidden = false;
  target.className = "notice " + type;
  target.textContent = String(message || "");
  target.setAttribute("role", type === "error" ? "alert" : "status");
}
function setKycDetail(message) {
  const detail = $("kyc-status-detail");
  if (detail) detail.textContent = String(message || "");
}
function isCompletionEmailVerified() {
  return authenticatedCompletion &&
    Boolean(verifiedInstitutionalEmail) &&
    verifiedInstitutionalEmail === value("reg-email").toLowerCase() &&
    verifiedInstitutionCode === value("reg-institution");
}
function showCompletionEmailPanel(visible, message = "") {
  if (!authenticatedCompletion) return;
  const panel = $("completion-email-panel");
  const oldSignupOtp = $("email-otp-panel");
  const oldSendButton = $("check-kyc-status");
  if (panel) panel.hidden = !visible;
  if (oldSignupOtp) oldSignupOtp.hidden = true;
  if (oldSendButton) oldSendButton.hidden = true;
  if (message && $("completion-email-copy")) $("completion-email-copy").textContent = message;
  const input = $("completion-institutional-email");
  if (input && !input.value) input.value = value("reg-email");
}
function setCompletionEmailVerified(email, institutionCode) {
  verifiedInstitutionalEmail = String(email || "").trim().toLowerCase();
  verifiedInstitutionCode = String(institutionCode || "");
  if (currentKycStatus) {
    currentKycStatus.institutionalEmailVerified = true;
    currentKycStatus.institutionalEmail = verifiedInstitutionalEmail;
    currentKycStatus.institutionCode = verifiedInstitutionCode;
  }
  $("reg-email").value = verifiedInstitutionalEmail;
  if ($("completion-institutional-email")) $("completion-institutional-email").value = verifiedInstitutionalEmail;
  updateInstitutionalEmailFeedback();
}
function prefillAuthenticatedRegistration(status, savedValues = {}) {
  existingProfile = status.profile || {};
  const profile = existingProfile;
  const values = {
    "reg-institution": profile.institutionCode || status.institutionCode,
    "reg-name": profile.displayName || auth?.currentUser?.displayName,
    "reg-age": profile.age,
    "reg-year": profile.yearOfStudy,
    "reg-gender": profile.gender,
    "reg-phone": profile.phone,
    "reg-location": profile.location,
    "reg-address": profile.address,
    "reg-email": profile.institutionalEmail || status.institutionalEmail
  };
  for (const [id, nextValue] of Object.entries(values)) {
    const element = $(id);
    const hasDraftValue = Object.prototype.hasOwnProperty.call(savedValues || {}, id);
    const resolvedValue = hasDraftValue ? savedValues[id] : nextValue;
    if (element && (hasDraftValue || (resolvedValue !== undefined && resolvedValue !== null && String(resolvedValue) !== ""))) {
      element.value = String(resolvedValue ?? "");
    }
  }
  if (status.institutionalEmailVerified && (profile.institutionalEmail || status.institutionalEmail)) {
    setCompletionEmailVerified(profile.institutionalEmail || status.institutionalEmail, profile.institutionCode || status.institutionCode);
  }
  if ($("completion-institutional-email")) $("completion-institutional-email").value = value("reg-email");
  if ($("registration-title")) $("registration-title").textContent = "Complete your student registration.";
  if ($("new-account-password-fields")) $("new-account-password-fields").hidden = true;
  if ($("existing-account-completion-note")) $("existing-account-completion-note").hidden = false;
  const completeButton = $("complete-registration");
  if (completeButton) completeButton.textContent = "Complete registration";
  updateInstitutionalEmailFeedback();
}
function showAuthenticatedRegistrationStatus(status, afterEmailVerification = false, resumeStep = null) {
  currentKycStatus = status;
  if (status.registrationComplete) {
    showStep("done");
    const heading = $("step-done")?.querySelector("h3");
    const copy = $("step-done")?.querySelector("p");
    if (heading) heading.textContent = "Your registration is complete.";
    if (copy) copy.textContent = "Your student ID and institutional email have been verified. Your Meza student dashboard is ready.";
    return;
  }
  if (status.applicationStatus === "pending_manual_review") {
    showStep("email");
    showNotice("Your student ID is already submitted and is awaiting administrator review.", "warning", statusBox);
    setKycDetail(status.institutionalEmailVerified
      ? "Your institutional email is verified. No further upload is needed while Meza reviews your student ID. Refresh this page to see the review decision."
      : "Verify your institutional email below. Your existing student ID application stays in the review queue; do not submit another document.");
    showCompletionEmailPanel(!status.institutionalEmailVerified, "Verify the institutional email saved with your student application. Your student ID is already in the review queue.");
    if ($("completion-email-code-row")) $("completion-email-code-row").hidden = true;
    completionOtpSent = false;
    return;
  }
  if (status.applicationStatus === "approved") {
    if (!status.institutionalEmailVerified) {
      showStep("email");
      showNotice("Your student ID is approved. Verify your institutional email to finish registration.", "success", statusBox);
      setKycDetail("Your student ID has passed review. Confirm the institutional inbox to activate your student account.");
      showCompletionEmailPanel(true, "Your student ID is approved. Verify your university email to finish registration.");
      return;
    }
    showStep("account");
    $("new-account-password-fields").hidden = true;
    $("existing-account-completion-note").hidden = false;
    return;
  }
  const requestedStep = resumeStep || currentStep;
  const stepToResume = requestedStep === "contacts" || requestedStep === "kyc"
    ? requestedStep
    : requestedStep === "email"
      ? "kyc"
      : "profile";
  showStep(stepToResume);
  if (status.applicationStatus === "rejected" || status.applicationStatus === "expired") {
    showNotice(
      status.applicationStatus === "rejected"
        ? "Your previous student ID was not approved. Update your details and upload corrected evidence."
        : "Your previous student verification has expired. Upload current student evidence to renew it.",
      "warning"
    );
  } else if (afterEmailVerification) {
    showStep(completionReturnStep === "kyc" ? "kyc" : stepToResume);
  }
}
function loadingMessages(button, label) {
  const common = ["Processing…", "Almost done…"];
  const byId = {
    "submit-kyc": ["Securing document…", "Submitting for review…", "Finishing submission…"],
    "check-kyc-status": ["Checking your review…", "Refreshing your application…", "Confirming your status…"],
    "confirm-email-otp": ["Checking your code…", "Verifying your inbox…", "Finalising email verification…"],
    "complete-registration": ["Securing your account…", "Linking your student profile…", "Finishing registration…"]
  };
  const variants = [label || "Please wait…", ...(byId[button.id] || common)];
  return variants.filter((message, index) => variants.indexOf(message) === index);
}
function busy(button, active, label) {
  if (!button) return;
  if (active) {
    if (button.getAttribute("aria-busy") === "true") return;
    button._idleHTML = button.innerHTML;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.replaceChildren();
    const spinner = document.createElement("span");
    spinner.className = "button-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    copy.textContent = label || "Please wait…";
    button.append(spinner, copy);
    const messages = loadingMessages(button, label);
    let index = 1;
    button._busyTimer = window.setInterval(() => {
      copy.textContent = messages[index % messages.length];
      index += 1;
    }, 1150);
  } else {
    if (button._busyTimer) window.clearInterval(button._busyTimer);
    button._busyTimer = null;
    if (button._idleHTML !== undefined) button.innerHTML = button._idleHTML;
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}
function setPageLoader(active, state = {}) {
  const loader = $("page-loader");
  if (!loader) return;
  loader.hidden = !active;
  if (!active) return;
  const spinner = $("loader-spinner");
  const success = $("loader-success");
  const title = $("loader-title");
  const description = $("loader-description");
  if (title) title.textContent = state.title || "Preparing registration…";
  if (description) description.textContent = state.description || "";
  if (spinner) spinner.hidden = Boolean(state.success);
  if (success) success.hidden = !state.success;
  loader.setAttribute("aria-label", state.title || "Processing");
}
function showProcessingSuccess(title, description) {
  if (pageLoaderTimer) window.clearTimeout(pageLoaderTimer);
  setPageLoader(true, { title, description, success: true });
  return new Promise((resolve) => {
    pageLoaderTimer = window.setTimeout(() => {
      pageLoaderTimer = null;
      setPageLoader(false);
      resolve();
    }, 700);
  });
}
function showPendingKycStatus(status, justSubmitted = false) {
  const button = $("check-kyc-status");
  button.dataset.approved = "false";
  button._idleHTML = "Send institutional email code";
  button.textContent = "Send institutional email code";
  showNotice(justSubmitted ? "Application received." : "Student ID review in progress.", justSubmitted ? "success" : "warning", statusBox);
  const reason = status?.reviewReason || "A Meza reviewer needs to confirm your student ID.";
  setKycDetail(reason + " Your application is saved. You can verify your institutional email now; student registration remains incomplete until the ID review is approved.");
}
function value(id) {
  return String($(id)?.value || "").trim();
}
function e164(rawValue) {
  let digits = String(rawValue || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "254" + digits.slice(1);
  else if (digits.startsWith("7") || digits.startsWith("1")) digits = "254" + digits;
  if (!/^254[17]\d{8}$/.test(digits)) {
    throw new Error("Enter a valid Kenyan mobile number, for example 0712 345 678.");
  }
  return "+" + digits;
}
function friendlyFirebaseError(error) {
  const messages = {
    "auth/network-request-failed": "Meza could not reach Firebase Authentication. Check that your network allows secure connections to Google's authentication services.",
    "auth/operation-not-allowed": "Anonymous registration is not enabled in Meza's Firebase project. Contact Meza support.",
    "auth/unauthorized-domain": "This website is not authorised in Firebase Authentication. Add meza.studenthubmku.xyz to Firebase's authorised domains.",
    "auth/api-key-not-valid.-please-pass-a-valid-api-key.": "Meza's Firebase web API key is not valid for this project. Contact Meza support.",
    "auth/too-many-requests": "Firebase has temporarily limited sign-in attempts. Wait a little before trying again."
  };
  return messages[error?.code] || error?.message || "The request could not be completed. Please try again.";
}
async function api(path, options = {}) {
  const baseHeaders = new Headers(options.headers || {});
  const isForm = options.body instanceof FormData;
  if (options.body && !isForm) baseHeaders.set("Content-Type", "application/json");
  if (auth) await auth.authStateReady();
  const user = auth?.currentUser || null;
  if (!user) {
    throw Object.assign(new Error("Your secure registration session is not active. Refresh this page to restore it. Your saved application has not been deleted."), { code: "AUTH_REQUIRED", status: 401 });
  }
  const execute = async (token) => {
    const headers = new Headers(baseHeaders);
    headers.set("Authorization", "Bearer " + token);
    return fetch("/api" + path, { ...options, headers, cache: "no-store" });
  };
  try {
    let response = await execute(await user.getIdToken());
    if (response.status === 401) response = await execute(await user.getIdToken(true));
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.message || "The request could not be completed.");
      error.code = data.error || "REQUEST_FAILED";
      error.status = response.status;
      error.requestId = data.requestId || null;
      throw error;
    }
    return data;
  } catch (error) {
    if (error instanceof TypeError) throw Object.assign(new Error("Meza could not connect to its server. Check your connection and try again."), { code: "NETWORK_UNAVAILABLE", status: 0 });
    throw error;
  }
}
function profileData() {
  return {
    institution_code: $("reg-institution").value,
    declared_name: value("reg-name"),
    age: Number(value("reg-age")),
    year_of_study: Number(value("reg-year")),
    gender: value("reg-gender")
  };
}
function contactData() {
  return {
    phone: e164(value("reg-phone")),
    location: value("reg-location"),
    address: value("reg-address")
  };
}
function validateProfile() {
  const profile = profileData();
  if (!profile.institution_code) throw new Error("Choose your university or college from the official register.");
  if (profile.declared_name.length < 3) throw new Error("Enter your full name as shown on your student record.");
  if (!Number.isInteger(profile.age) || profile.age < 18 || profile.age > 100) throw new Error("Age must be between 18 and 100.");
  if (!Number.isInteger(profile.year_of_study) || profile.year_of_study < 1 || profile.year_of_study > 4) throw new Error("Choose a year of study from 1 to 4.");
  if (!profile.gender) throw new Error("Choose a gender option or select prefer not to say.");
}
function validateContacts() {
  const contacts = contactData();
  if (contacts.location.length < 2) throw new Error("Enter your current town or county.");
  if (contacts.address.length < 3) throw new Error("Enter your physical or residential address.");
  return contacts;
}
function selectedInstitution() {
  return institutions.find((item) => item.code === value("reg-institution")) || null;
}
function institutionEmailIssue(email) {
  if (!email) return "Enter your institutional email address.";
  const normalized = email.trim().toLowerCase();
  if (normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized)) {
    return "Enter a complete email address, for example name@university.ac.ke.";
  }
  const institution = selectedInstitution();
  if (!institution) return "Choose your university or college before entering your institutional email.";
  if (!institution.institutional_email_enabled || !Array.isArray(institution.email_domains) || !institution.email_domains.length) {
    return "Meza has not enabled institutional email verification for this institution yet. Contact support for assistance.";
  }
  const domain = normalized.split("@").pop();
  if (PUBLIC_EMAIL_DOMAINS.has(domain)) return "Use the email address issued by your university or college, not a personal email account.";
  const approved = institution.email_domains.some((base) => domain === String(base).toLowerCase() || domain.endsWith("." + String(base).toLowerCase()));
  if (!approved) return "This email domain does not match the selected institution. Check your official student email address.";
  return "";
}
function updateInstitutionalEmailFeedback() {
  const input = $("reg-email");
  const feedback = $("reg-email-feedback");
  if (!input || !feedback) return true;
  const email = value("reg-email").toLowerCase();
  if (!email) {
    input.removeAttribute("aria-invalid");
    feedback.className = "field-hint";
    feedback.textContent = "Use your university email.";
    return false;
  }
  const issue = institutionEmailIssue(email);
  input.setAttribute("aria-invalid", issue ? "true" : "false");
  feedback.className = "field-hint " + (issue ? "error" : "success");
  feedback.textContent = issue || "Valid institutional email.";
  return !issue;
}
function validateInstitutionalEmail() {
  const email = value("reg-email").toLowerCase();
  const valid = updateInstitutionalEmailFeedback();
  if (!valid) throw new Error($("reg-email-feedback")?.textContent || "Enter a valid institutional email address.");
  return email;
}
function validateDocument(file) {
  if (!file) throw new Error("Choose your student ID image or PDF before submitting.");
  if (file.size > 5 * 1024 * 1024) throw new Error("Your student document must not exceed 5 MB.");
  const name = String(file.name || "").toLowerCase();
  const isPdf = file.type === "application/pdf" || name.endsWith(".pdf");
  const isImage = ["image/jpeg", "image/png", "image/webp"].includes(file.type) ||
    /\.(jpe?g|png|webp)$/.test(name);
  if (!isPdf && !isImage) throw new Error("Upload a JPEG, PNG, WebP or PDF student document.");
  if (isPdf && file.type && file.type !== "application/pdf") throw new Error("The selected file does not appear to be a valid PDF.");
  if (isImage && file.type && !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("The selected image must be JPEG, PNG or WebP.");
  }
  return isPdf ? "pdf" : "image";
}
async function ensureAnonymousAuth() {
  if (!auth) throw new Error("Firebase Authentication is not configured for this Meza deployment.");
  if (auth.currentUser && !auth.currentUser.isAnonymous) {
    throw new Error("You are already signed in to an account. Sign out first, then start a new student registration.");
  }
  try {
    if (!auth.currentUser) await signInAnonymously(auth);
  } catch (error) {
    throw new Error(friendlyFirebaseError(error));
  }
  if (!auth.currentUser?.isAnonymous) throw new Error("Meza could not start a secure registration session. Refresh and try again.");
}
function showStep(name) {
  if (!STEPS.includes(name)) name = "profile";
  if (notice) notice.hidden = true;
  currentStep = name;
  document.querySelectorAll(".step").forEach((node) => { node.hidden = node.id !== "step-" + name; });
  const index = STEPS.indexOf(name);
  document.querySelectorAll("[data-progress-item]").forEach((node) => {
    const step = Number(node.dataset.progressItem);
    node.classList.toggle("active", step === index + 1);
    node.classList.toggle("complete", step < index + 1 || name === "done");
  });
  document.querySelectorAll("[data-progress]").forEach((node) => {
    const step = Number(node.dataset.progress);
    node.style.width = step <= index + 1 ? "100%" : "0%";
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
  if (name !== "done") scheduleDraftSave();
}
function draftValues() {
  const values = {};
  for (const id of DRAFT_FIELDS) {
    const element = $(id);
    if (element) values[id] = element.value;
  }
  return values;
}
function saveDraft() {
  if (currentStep === "done") return;
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      version: 2,
      step: currentStep,
      values: draftValues(),
      updatedAt: Date.now()
    }));
  } catch {
    // Browser storage can be unavailable in private browsing; registration can continue.
  }
}
function scheduleDraftSave() {
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveDraft, 280);
}
function restoreDraft() {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const draft = JSON.parse(raw);
    if (draft?.version !== 2 || !draft.values || Date.now() - Number(draft.updatedAt || 0) > 30 * 24 * 60 * 60 * 1000) {
      localStorage.removeItem(DRAFT_KEY);
      return null;
    }
    for (const [id, savedValue] of Object.entries(draft.values)) {
      const element = $(id);
      if (element && DRAFT_FIELDS.includes(id)) element.value = String(savedValue ?? "");
    }
    if (value("reg-email")) updateInstitutionalEmailFeedback();
    return {
      step: STEPS.includes(draft.step) && !["done", "account"].includes(draft.step) ? draft.step : "profile",
      values: draft.values,
      updatedAt: Number(draft.updatedAt || 0)
    };
  } catch {
    try { localStorage.removeItem(DRAFT_KEY); } catch { /* Storage unavailable. */ }
    return null;
  }
}
function clearDraft() {
  const confirmed = window.confirm("Clear saved draft from this browser?");
  if (!confirmed) return;
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* Storage may be unavailable. */ }
  for (const id of DRAFT_FIELDS) {
    const element = $(id);
    if (element) element.value = "";
  }
  clearDocumentPreview();
  updateInstitutionalEmailFeedback();
  showStep("profile");
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = null;
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* Storage may be unavailable. */ }
}
function formatFileSize(bytes) {
  return bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / (1024 * 1024)).toFixed(2) + " MB";
}
function clearDocumentPreview() {
  if (documentPreviewUrl) URL.revokeObjectURL(documentPreviewUrl);
  documentPreviewUrl = "";
  const input = $("reg-document");
  if (input) input.value = "";
  $("document-preview").hidden = true;
  $("document-empty-state").hidden = false;
  $("document-image-preview").hidden = true;
  $("document-image-preview").removeAttribute("src");
  $("document-pdf-preview").hidden = true;
  $("document-pdf-preview").removeAttribute("src");
  $("document-file-name").textContent = "";
  $("document-file-size").textContent = "";
  $("document-dropzone").classList.remove("has-file");
}
function previewDocument(file) {
  const kind = validateDocument(file);
  if (documentPreviewUrl) URL.revokeObjectURL(documentPreviewUrl);
  documentPreviewUrl = URL.createObjectURL(file);
  $("document-file-name").textContent = file.name;
  $("document-file-size").textContent = formatFileSize(file.size) + " · " + (kind === "pdf" ? "PDF document" : "Image document");
  $("document-type-icon").textContent = kind === "pdf" ? "PDF" : "IMG";
  $("document-empty-state").hidden = true;
  $("document-preview").hidden = false;
  if (kind === "pdf") {
    $("document-image-preview").hidden = true;
    $("document-image-preview").removeAttribute("src");
    $("document-pdf-preview").src = documentPreviewUrl;
    $("document-pdf-preview").hidden = false;
  } else {
    $("document-pdf-preview").hidden = true;
    $("document-pdf-preview").removeAttribute("src");
    $("document-image-preview").src = documentPreviewUrl;
    $("document-image-preview").hidden = false;
  }
  $("document-dropzone").classList.add("has-file");
}
function chooseDocument(file) {
  if (!file) return;
  try {
    validateDocument(file);
    const input = $("reg-document");
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    previewDocument(file);
    scheduleDraftSave();
  } catch (error) {
    clearDocumentPreview();
    showNotice(error.message, "error");
  }
}
function initializeDocumentPicker() {
  const input = $("reg-document");
  const dropzone = $("document-dropzone");
  input.addEventListener("change", () => chooseDocument(input.files?.[0]));
  dropzone.addEventListener("click", () => input.click());
  dropzone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      input.click();
    }
  });
  ["dragenter", "dragover"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.add("dragover");
  }));
  ["dragleave", "drop"].forEach((eventName) => dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.remove("dragover");
  }));
  dropzone.addEventListener("drop", (event) => chooseDocument(event.dataTransfer?.files?.[0]));
  $("remove-document").addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    clearDocumentPreview();

  });
}
async function loadInstitutions() {
  const select = $("reg-institution");
  try {
    const response = await fetch("/api/institutions", { cache: "no-store" });
    if (!response.ok) throw new Error("The institution register is temporarily unavailable. Refresh to try again.");
    const data = await response.json();
    institutions = Array.isArray(data.institutions) ? data.institutions : [];
    select.replaceChildren(new Option("Choose your university or college", ""));
    for (const item of institutions) select.add(new Option(item.name, item.code));
    if (!institutions.length) throw new Error("The institution register is empty. Contact Meza support.");

  } catch (error) {
    select.replaceChildren(new Option("Institution list unavailable", ""));
    throw error;
  }
}
function validateKyc() {
  const institutionalEmail = validateInstitutionalEmail();
  if (value("reg-student-number").length < 4) throw new Error("Enter a valid student registration or ID number.");
  const file = $("reg-document").files?.[0];
  validateDocument(file);
  if (!$("reg-kyc-consent").checked) throw new Error("Please consent to the secure processing of your student document.");
  if (!$("reg-adult").checked) throw new Error("Confirm that you are at least 18 years old.");
  return { institutionalEmail, file };
}
async function requestAuthenticatedEmailOtp() {
  if (!authenticatedCompletion) return;
  const input = $("completion-institutional-email");
  const email = String(input?.value || value("reg-email")).trim().toLowerCase();
  $("reg-email").value = email;
  const issue = institutionEmailIssue(email);
  if (issue) {
    if ($("completion-email-feedback")) {
      $("completion-email-feedback").className = "field-hint error";
      $("completion-email-feedback").textContent = issue;
    }
    throw new Error(issue);
  }
  const button = $("request-completion-email-otp");
  busy(button, true, "Sending verification code…");
  try {
    const result = await api("/verification/email/request-otp", {
      method: "POST",
      body: JSON.stringify({ institutionalEmail: email, institutionCode: value("reg-institution") })
    });
    completionOtpSent = true;
    $("completion-email-code-row").hidden = false;
    $("completion-email-otp").value = "";
    $("completion-email-copy").textContent = "A six-digit code was sent to " + (result.email || email) + ". It expires in 10 minutes.";
    $("completion-email-feedback").className = "field-hint success";
    $("completion-email-feedback").textContent = "Verification code sent.";
    showNotice("Check your institutional inbox for the six-digit code.", "success", statusBox);
  } finally {
    busy(button, false);
    button.textContent = "Resend verification code";
  }
}
async function confirmAuthenticatedEmailOtp() {
  if (!completionOtpSent) throw new Error("Request an institutional email code first.");
  const email = String($("completion-institutional-email")?.value || value("reg-email")).trim().toLowerCase();
  const otp = value("completion-email-otp");
  if (!/^\d{6}$/.test(otp)) throw new Error("Enter the six-digit code sent to your institutional email.");
  const button = $("confirm-completion-email-otp");
  busy(button, true, "Verifying email…");
  try {
    await api("/verification/email/confirm-otp", {
      method: "POST",
      body: JSON.stringify({ institutionalEmail: email, institutionCode: value("reg-institution"), otp })
    });
    setCompletionEmailVerified(email, value("reg-institution"));
    completionOtpSent = false;
    const status = await api("/signup/kyc/status");
    currentKycStatus = status;
    await showProcessingSuccess("Institutional email verified", "Your email has been confirmed securely. Updating your registration status.");
    showAuthenticatedRegistrationStatus(status, true);
    if (!status.registrationComplete && status.applicationStatus === "pending_manual_review") {
      showNotice("Email verified. Your student ID remains under administrator review.", "success", statusBox);
    }
  } finally {
    busy(button, false);
  }
}

$("reg-institution").addEventListener("change", () => {
  const item = selectedInstitution();

  if (value("reg-email")) updateInstitutionalEmailFeedback();
  scheduleDraftSave();
});
$("reg-email").addEventListener("input", () => {
  updateInstitutionalEmailFeedback();
  scheduleDraftSave();
});
$("reg-email").addEventListener("blur", updateInstitutionalEmailFeedback);

$("to-contacts").addEventListener("click", () => {
  try {
    validateProfile();
    showStep("contacts");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
$("to-kyc").addEventListener("click", (event) => {
  const button = event.currentTarget;
  try {
    validateContacts();
    showStep("kyc");
  } catch (error) {
    showNotice(error.message, "error");
  }
});
document.querySelectorAll("[data-back]").forEach((button) => button.addEventListener("click", () => showStep(button.dataset.back)));

$("submit-kyc").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  busy(button, true, "Submitting student ID…");
  setPageLoader(true, {
    title: "Submitting your student ID",
    description: "Securing your document and checking the details. Keep this page open."
  });
  try {
    validateProfile();
    const contacts = validateContacts();
    const { institutionalEmail, file } = validateKyc();
    const profile = profileData();
    const form = new FormData();
    form.set("institution_code", profile.institution_code);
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
    form.set("consent_version", "meza-kyc-privacy-v3");
    form.set("is_adult", "true");
    form.set("document", file);

    if (authenticatedCompletion) {
      if (currentKycStatus?.applicationStatus === "pending_manual_review") {
        throw new Error("Your student ID is already awaiting review. Verify your institutional email if needed, then wait for Meza's decision instead of submitting a duplicate.");
      }
      if (!isCompletionEmailVerified()) {
        completionReturnStep = "kyc";
        setPageLoader(false);
        $("completion-institutional-email").value = institutionalEmail;
        showStep("email");
        showCompletionEmailPanel(true, "Verify your institutional email before we submit your student ID.");
        showNotice("Verify your institutional email first. Your student document has not been submitted yet.", "warning", statusBox);
        return;
      }
      await api("/student/verification/submit", { method: "POST", body: form });
      const status = await api("/signup/kyc/status");
      currentKycStatus = status;
      await showProcessingSuccess(
        status.registrationComplete ? "Registration complete" : status.approved ? "Student ID approved" : "Application received",
        status.registrationComplete
          ? "Your student ID and institutional email are verified."
          : status.approved
            ? "Your student ID is approved. Confirming the remaining registration requirements."
            : "Your document is securely stored. " + (status.reviewReason || "A Meza reviewer will check it.")
      );
      showAuthenticatedRegistrationStatus(status);
      return;
    }

    await ensureAnonymousAuth();
    form.set("institutional_email", institutionalEmail);
    await api("/signup/kyc/submit", { method: "POST", body: form });
    const status = await api("/signup/kyc/status");
    currentKycStatus = status;
    await showProcessingSuccess(
      status.approved ? "Student ID approved" : "Application received",
      status.approved
        ? "Your student details passed the automatic checks. Moving to email verification."
        : "Your document is securely stored. " + (status.reviewReason || "A Meza reviewer will check it.")
    );
    showStep("email");
    if (status.verificationStatus === "rejected") {
      showPendingKycStatus(status, true);
      $("check-kyc-status").disabled = true;
    } else {
      if (!status.approved) showPendingKycStatus(status, true);
      else {
        showNotice("Student ID approved. Verify your institutional email to continue.", "success", statusBox);
        setKycDetail("Your student ID is approved. Verify your institutional email to finish registration.");
      }
      await requestEmailOtp();
    }
  } catch (error) {
    setPageLoader(false);
    showNotice(error.message || "Meza could not submit your student document.", "error");
  } finally {
    busy(button, false);
  }
});

async function checkKycStatus() {
  const status = await api("/signup/kyc/status");
  currentKycStatus = status;
  if (authenticatedCompletion) {
    showAuthenticatedRegistrationStatus(status);
    return status;
  }
  const button = $("check-kyc-status");
  button.disabled = status.verificationStatus === "rejected";
  if (status.approved) {
    showNotice("Student ID approved.", "success", statusBox);
    setKycDetail("Your student ID is approved. Verify your institutional email to finish registration.");
  } else if (status.verificationStatus === "rejected") {
    showNotice("Your student ID was not approved.", "error", statusBox);
    setKycDetail("Please contact Meza support for the review outcome and next steps.");
  } else {
    showPendingKycStatus(status, false);
  }
  return status;
}
$("check-kyc-status").addEventListener("click", () => authenticatedCompletion ? requestAuthenticatedEmailOtp().catch((error) => showNotice(error.message, "error", statusBox)) : requestEmailOtp());
$("request-completion-email-otp").addEventListener("click", async () => {
  try { await requestAuthenticatedEmailOtp(); }
  catch (error) { showNotice(error.message, "error", statusBox); }
});
$("confirm-completion-email-otp").addEventListener("click", async () => {
  try { await confirmAuthenticatedEmailOtp(); }
  catch (error) { showNotice(error.message, "error", statusBox); }
});
$("completion-institutional-email").addEventListener("input", () => {
  const email = value("completion-institutional-email").toLowerCase();
  $("reg-email").value = email;
  const issue = institutionEmailIssue(email);
  const feedback = $("completion-email-feedback");
  if (feedback) {
    feedback.className = "field-hint " + (issue ? "error" : "success");
    feedback.textContent = issue || "Valid institutional email.";
  }
});
$("refresh-kyc-status").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  busy(button, true, "Refreshing review status…");
  try { await checkKycStatus(); }
  catch (error) { showNotice(error.message, "error", statusBox); }
  finally { busy(button, false); }
});
async function requestEmailOtp() {
  const button = $("check-kyc-status");
  if (currentKycStatus?.verificationStatus === "rejected") {
    showNotice("Your student ID was not approved.", "error", statusBox);
    return;
  }
  busy(button, true, "Requesting email code…");
  try {
    const result = await api("/signup/email/request-otp", { method: "POST", body: JSON.stringify({}) });
    if (result.alreadyVerified) {
      sessionStorage.setItem("meza.signupEmailVerified", "true");
      if (auth?.currentUser && !auth.currentUser.isAnonymous) {
        showStep("done");
        const heading = $("step-done")?.querySelector("h3");
        const copy = $("step-done")?.querySelector("p");
        if (heading) heading.textContent = "Account created.";
        if (copy) copy.textContent = "Your institutional email is verified. Check your student dashboard for the current ID-review status and remaining registration requirements.";
      } else showStep("account");
      return;
    }
    signupToken = result.signupToken;
    if (!signupToken) throw new Error("Meza did not return a valid email verification session. Refresh and try again.");
    pendingEmail = result.accountEmail || value("reg-email");
    sessionStorage.setItem("meza.signupToken", signupToken);
    $("email-otp-panel").hidden = false;
    showNotice("A six-digit code was sent to " + (result.email || pendingEmail) + ". It expires in 10 minutes.", "success", statusBox);
    setKycDetail(currentKycStatus?.approved
      ? "Your student ID is approved. Verify this code to complete registration."
      : "Your email verification can finish now. Your student ID remains in the administrator review queue, so registration is not complete until approval.");
  } catch (error) { showNotice(error.message, "error", statusBox); }
  finally {
    busy(button, false);
    button.textContent = "Send institutional email code";
  }
}
$("confirm-email-otp").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const otp = value("reg-email-otp");
  if (!/^\d{6}$/.test(otp)) {
    showNotice("Enter the six-digit code sent to your institutional email.", "error", statusBox);
    $("reg-email-otp").focus();
    return;
  }
  if (!signupToken) signupToken = sessionStorage.getItem("meza.signupToken") || "";
  if (!signupToken) {
    showNotice("Your email verification session has expired. Request a new code.", "error", statusBox);
    return;
  }
  busy(button, true, "Verifying institutional email…");
  try {
    const result = await api("/signup/email/confirm-otp", {
      method: "POST",
      body: JSON.stringify({ signupToken, otp })
    });
    if (!result.verified) throw new Error("The institutional email code could not be confirmed.");
    sessionStorage.setItem("meza.signupEmailVerified", "true");
    showStep("account");
  } catch (error) {
    showNotice(error.message, "error", statusBox);
  } finally {
    busy(button, false);
  }
});
$("resend-email-otp").addEventListener("click", requestEmailOtp);

$("complete-registration").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  busy(button, true, "Creating your secure account…");
  try {
    if (authenticatedCompletion) {
      if (!$("reg-terms").checked || !$("reg-privacy").checked) throw new Error("Accept both the Terms of Service and Privacy Notice to complete registration.");
      const result = await api("/student/registration/complete", {
        method: "POST",
        body: JSON.stringify({ termsAccepted: true, privacyAccepted: true })
      });
      if (!result.registrationComplete) throw new Error("Meza could not confirm that student registration is complete.");
      const status = await api("/signup/kyc/status");
      currentKycStatus = status;
      showAuthenticatedRegistrationStatus(status);
      return;
    }
    if (!signupToken) signupToken = sessionStorage.getItem("meza.signupToken") || "";
    if (sessionStorage.getItem("meza.signupEmailVerified") !== "true") throw new Error("Verify your institutional email before completing registration.");
    if (!signupToken) throw new Error("Your verified signup session has expired. Request a new email code.");
    const password = value("reg-password");
    const confirm = value("reg-password-confirm");
    if (password.length < 8) throw new Error("Your password must contain at least eight characters.");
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
        throw new Error("This registration is linked to a different account. Sign in using the same institutional email or contact Meza support.");
      }
    }
    if (accountUser.displayName !== value("reg-name")) await updateProfile(accountUser, { displayName: value("reg-name") });
    await accountUser.getIdToken(true);
    const result = await api("/signup/complete", {
      method: "POST",
      body: JSON.stringify({ signupToken, termsAccepted: true, privacyAccepted: true })
    });
    if (!result.completed) throw new Error("Meza did not confirm account creation. Sign in and contact support.");
    sessionStorage.removeItem("meza.signupToken");
    sessionStorage.removeItem("meza.signupEmailVerified");
    localStorage.removeItem(DRAFT_KEY);
    const doneHeading = $("step-done")?.querySelector("h3");
    const doneCopy = $("step-done")?.querySelector("p");
    if (result.registrationComplete) {
      if (doneHeading) doneHeading.textContent = "You're registered.";
      if (doneCopy) doneCopy.textContent = "Your student ID and institutional email are verified. Open your dashboard to confirm your payout phone and see your account activity.";
    } else {
      if (doneHeading) doneHeading.textContent = "Account created. Registration incomplete.";
      if (doneCopy) doneCopy.textContent = "Your login and institutional email are ready, but your student ID is still awaiting Meza review. Open your dashboard to track approval. Your student wallet and payouts remain locked until verification is complete.";
    }
    showStep("done");

  } catch (error) {
    const messages = {
      "auth/email-already-in-use": "A Firebase sign-in account already uses this address. Sign in to that account to continue; its institutional email still needs Meza verification.",
      "auth/credential-already-in-use": "This sign-in credential is linked to another Firebase account. Use that account to continue; do not create a duplicate student profile.",
      "auth/weak-password": "Choose a stronger password with at least eight characters.",
      "auth/network-request-failed": "Meza could not reach Firebase Authentication. Check your network and try again."
    };
    showNotice(messages[error.code] || error.message, "error");
  } finally {
    busy(button, false);
  }
});
$("open-dashboard").addEventListener("click", () => window.location.assign("/#comrade"));
$("clear-draft").addEventListener("click", clearDraft);
initializeDocumentPicker();
for (const id of DRAFT_FIELDS) {
  const element = $(id);
  if (!element) continue;
  element.addEventListener("input", scheduleDraftSave);
  element.addEventListener("change", scheduleDraftSave);
}

async function init() {
  setPageLoader(true);
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    if (!response.ok) throw new Error("Meza's authentication configuration could not be loaded. Refresh the page or contact support.");
    const config = await response.json();
    if (!config.firebase?.apiKey || !config.firebase?.projectId || !config.firebase?.appId) {
      throw new Error("Firebase Authentication is not fully configured for this Meza deployment.");
    }
    const app = getApps().length ? getApp() : initializeApp(config.firebase);
    auth = getAuth(app);
    await auth.authStateReady();
    await loadInstitutions();
    const savedDraft = restoreDraft();
    const savedStep = savedDraft?.step || "profile";
    if (auth.currentUser && !auth.currentUser.isAnonymous) {
      authenticatedCompletion = true;
      const status = await api("/signup/kyc/status");
      currentKycStatus = status;
      prefillAuthenticatedRegistration(status, savedDraft?.values || {});
      showAuthenticatedRegistrationStatus(status, false, savedDraft?.step || "profile");
    } else if (sessionStorage.getItem("meza.signupEmailVerified") === "true" && signupToken) {
      showStep("account");
    } else if (auth.currentUser) {
      try {
        const kycStatus = await checkKycStatus();
        if (kycStatus.hasApplication) {
          if (kycStatus.institutionalEmailVerified && !signupToken) {
            showStep("done");
            const heading = $("step-done")?.querySelector("h3");
            const copy = $("step-done")?.querySelector("p");
            if (heading) heading.textContent = kycStatus.profileCompleted ? "You're registered." : "Account created. Registration incomplete.";
            if (copy) copy.textContent = kycStatus.profileCompleted
              ? "Your student registration is complete. Open your dashboard to manage your Meza account."
              : "Your institutional email is verified, but your student ID is still awaiting review. Open your dashboard to track approval.";
          } else {
            showStep("email");
            if (signupToken) {
              $("email-otp-panel").hidden = false;
              showNotice("Enter the six-digit code sent to your institutional inbox.", "success", statusBox);
              setKycDetail(kycStatus.approved
                ? "Your student ID is approved. Verify your email to continue."
                : "Your student ID is in the administrator review queue. You can verify your email while that review continues.");
            } else if (kycStatus.verificationStatus !== "rejected") await requestEmailOtp();
          }
        } else showStep(savedStep);
      } catch (error) {
        showStep(savedStep);
        if (error.status === 401) showNotice(error.message, "error");
      }
    } else showStep(savedStep);
  } catch (error) {
    showNotice(error.message || "Meza could not prepare the registration page.", "error");
    document.querySelectorAll("button").forEach((button) => {
      if (button.id !== "clear-draft" && button.id !== "open-dashboard") button.disabled = true;
    });
  } finally {
    setPageLoader(false);
  }
}
init();
