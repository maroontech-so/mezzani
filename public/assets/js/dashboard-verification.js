import { getApps, getApp, initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import {
  getAuth, onAuthStateChanged, RecaptchaVerifier, linkWithPhoneNumber
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

const $ = (id) => document.getElementById(id);
let auth = null;
let phoneVerifier = null;
let phoneConfirmation = null;
let currentProfile = null;

function status(message, type = "info") {
  const node = $("payout-verification-status");
  if (!node) return;
  node.className = "mt-3 text-xs leading-5 " + (type === "error" ? "text-red-700" : type === "success" ? "text-emerald-700" : "text-slate-500");
  node.textContent = message;
}
function setButtonBusy(button, active, messages = ["Processing…", "Verifying your details…", "Almost there…"]) {
  if (!button) return;
  if (active) {
    if (button._busyTimer) window.clearInterval(button._busyTimer);
    if (button._busyOriginal === undefined) button._busyOriginal = button.innerHTML;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const spinner = document.createElement("span");
    spinner.className = "button-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    let index = 0;
    copy.textContent = messages[0] || "Processing…";
    button.replaceChildren(spinner, copy);
    button._busyTimer = window.setInterval(() => {
      index = (index + 1) % messages.length;
      copy.textContent = messages[index] || messages[0] || "Processing…";
    }, 1050);
  } else {
    if (button._busyTimer) window.clearInterval(button._busyTimer);
    button._busyTimer = null;
    if (button._busyOriginal !== undefined) {
      button.innerHTML = button._busyOriginal;
      delete button._busyOriginal;
    }
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}
async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body) headers.set("Content-Type", "application/json");
  if (auth?.currentUser) headers.set("Authorization", "Bearer " + await auth.currentUser.getIdToken());
  const response = await fetch("/api" + path, { ...options, headers, cache: "no-store" });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "Could not update your account.");
  return data;
}
function toE164(input) {
  let digits = String(input || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "254" + digits.slice(1);
  else if (digits.startsWith("7") || digits.startsWith("1")) digits = "254" + digits;
  if (!/^254[17]\d{8}$/.test(digits)) throw new Error("Enter a valid Kenyan mobile number.");
  return "+" + digits;
}
async function loadProfile() {
  if (!auth?.currentUser) return;
  const data = await api("/me");
  currentProfile = data.user || {};
  if (!currentProfile.registrationComplete) {
    $("payout-verification-panel").classList.add("hidden");
    return;
  }
  $("payout-verification-panel").classList.remove("hidden");
  const emailDone = Boolean(currentProfile.institutionalEmailVerifiedAt);
  const phoneDone = Boolean(currentProfile.phoneVerifiedAt);
  const profileDone = Boolean(currentProfile.profileCompletedAt);
  $("profile-email-state").textContent = emailDone ? "Institutional email verified" : "Institutional email verification incomplete";
  $("profile-phone-state").textContent = phoneDone ? "Payout phone verified" : "Payout phone verification required";
  $("profile-details-state").textContent = profileDone ? "Student profile complete" : "Student profile incomplete";
  $("payout-phone-form").hidden = phoneDone || !emailDone || currentProfile.verificationStatus !== "approved";
  $("payout-verified-message").hidden = !phoneDone;
  if (currentProfile.address) $("profile-address-display").textContent = currentProfile.address;
  if (currentProfile.gender) $("profile-gender-display").textContent = currentProfile.gender.replaceAll("_", " ");
}
$("dashboard-send-phone-code")?.addEventListener("click", async () => {
  const button = $("dashboard-send-phone-code");
  setButtonBusy(button, true, ["Preparing phone verification…", "Requesting a secure SMS code…", "Waiting for confirmation…"]);
  try {
    const phone = toE164($("dashboard-payout-phone").value);
    if (!auth?.currentUser) throw new Error("Sign in to verify your payout phone.");
    await auth.currentUser.reload();
    if (auth.currentUser.phoneNumber === phone) {
      await api("/student/phone/confirm", { method: "POST", body: JSON.stringify({ phone }) });
      await loadProfile();
      return status("Your phone number is already verified and ready for payouts.", "success");
    }
    if (auth.currentUser.phoneNumber && auth.currentUser.phoneNumber !== phone) {
      throw new Error("A different phone number is already linked to this account. Sign in with that number or contact Meza support.");
    }
    if (phoneVerifier) { phoneVerifier.clear(); phoneVerifier = null; }
    const container = $("dashboard-phone-recaptcha");
    container.replaceChildren();
    phoneVerifier = new RecaptchaVerifier(auth, container, { size: "normal" });
    await phoneVerifier.render();
    phoneConfirmation = await linkWithPhoneNumber(auth.currentUser, phone, phoneVerifier);
    $("dashboard-phone-code-panel").hidden = false;
    status("SMS code sent. Enter the six-digit code to confirm this payout number.", "success");
  } catch (error) { status(error.message, "error"); }
  finally { setButtonBusy(button, false); }
});
$("dashboard-confirm-phone-code")?.addEventListener("click", async () => {
  const button = $("dashboard-confirm-phone-code");
  setButtonBusy(button, true, ["Confirming SMS code…", "Linking your verified phone…", "Updating payout access…"]);
  try {
    const code = String($("dashboard-phone-code").value || "").trim();
    if (!/^\d{6}$/.test(code)) throw new Error("Enter the six-digit SMS code.");
    if (!phoneConfirmation) throw new Error("Request a new SMS code before continuing.");
    await phoneConfirmation.confirm(code);
    phoneConfirmation = null;
    if (phoneVerifier) { phoneVerifier.clear(); phoneVerifier = null; }
    const user = auth.currentUser;
    await user.reload();
    const phone = user.phoneNumber;
    await user.getIdToken(true);
    await api("/student/phone/confirm", { method: "POST", body: JSON.stringify({ phone }) });
    await loadProfile();
    status("Phone verified. Your payout contact is now confirmed.", "success");
  } catch (error) { status(error.message, "error"); }
  finally { setButtonBusy(button, false); }
});
async function init() {
  const panel = $("payout-verification-panel");
  if (!panel) return;
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    const config = await response.json();
    if (!config.firebase?.apiKey) return;
    const app = getApps().length ? getApp() : initializeApp(config.firebase);
    auth = getAuth(app);
    onAuthStateChanged(auth, async (user) => {
      if (!user || user.isAnonymous) { panel.classList.add("hidden"); return; }
      panel.classList.remove("hidden");
      try { await loadProfile(); }
      catch (error) { status(error.message, "error"); }
    });
  } catch (error) { status("Account verification is temporarily unavailable. Refresh the page and try again.", "error"); }
}
init();
