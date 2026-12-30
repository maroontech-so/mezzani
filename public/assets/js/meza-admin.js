import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

const configResponse = await fetch("/api/config");
const config = await configResponse.json();
let auth;
if (config.firebase?.apiKey && config.firebase?.projectId && config.firebase?.appId) {
  auth = getAuth(initializeApp(config.firebase));
}
const provider = new GoogleAuthProvider();
provider.setCustomParameters({ prompt: "select_account" });
let adminUser = null;

const $ = (id) => document.getElementById(id);
const money = (v) => "KES " + Number(v || 0).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function status(message) { $("status").textContent = message; }

async function request(path, options = {}) {
  if (!auth?.currentUser) throw new Error("Sign in first.");
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", "Bearer " + await auth.currentUser.getIdToken());
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetch("/api" + path, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || "Request failed.");
  return payload;
}

async function loadAll() {
  try {
    const [finance,reviews,students,donations,payouts] = await Promise.all([
      request("/admin/finance/summary"),
      request("/admin/verifications"),
      request("/admin/students"),
      request("/admin/donations"),
      request("/admin/payouts")
    ]);
    const accounts = Object.fromEntries(finance.accounts.map((a) => [a.code,a.balanceKes]));
    $("fund-balance").textContent = money(accounts.FUND_MEALS);
    $("collection-balance").textContent = money(accounts.ASSET_COLLECTIONS);
    $("payout-wallet").textContent = money(accounts.ASSET_PAYOUT_WALLET);
    $("incident-count").textContent = finance.unresolvedIncidents;
    renderReviews(reviews.reviews || []);
    renderStudents(students.students || []);
    renderTable("donations", donations.donations || [], (d) => d.public_id + " · " + money(d.amount_kes) + " · " + d.status);
    renderTable("payouts", payouts.payouts || [], (p) => p.public_handle + " · " + money(p.amount_kes) + " · " + p.status);
    status("Connected as " + (adminUser?.email || "administrator"));
  } catch (error) {
    status(error.message);
  }
}

function renderTable(id, rows, label) {
  const target = $(id);
  target.replaceChildren();
  if (!rows.length) { target.textContent = "No records yet."; return; }
  rows.slice(0,40).forEach((row) => {
    const div = document.createElement("div");
    div.className = "row";
    div.textContent = label(row);
    target.appendChild(div);
  });
}

function renderStudents(rows) {
  const target = $("students");
  target.replaceChildren();
  if (!rows.length) { target.textContent = "No approved students yet."; return; }
  rows.forEach((student) => {
    const div = document.createElement("div");
    div.className = "row";
    const left = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = student.public_handle + " · " + (student.display_name || "Student");
    const sub = document.createElement("div");
    sub.className = "muted";
    sub.textContent = "UUID: " + student.id + " · Institution: " + (student.institution_code || "—");
    left.append(title,sub);
    const button = document.createElement("button");
    button.className = "secondary";
    button.textContent = "Use UUID";
    button.onclick = () => { $("allocation-user").value = student.id; };
    div.append(left,button);
    target.appendChild(div);
  });
}

function renderReviews(rows) {
  const target = $("reviews");
  target.replaceChildren();
  if (!rows.length) { target.textContent = "No pending manual reviews."; return; }
  rows.forEach((review) => {
    const wrapper = document.createElement("article");
    wrapper.className = "review";
    const imageBox = document.createElement("div");
    const imageButton = document.createElement("button");
    imageButton.className = "secondary";
    imageButton.textContent = "Load private document";
    const image = document.createElement("img");
    image.alt = "Private student verification document";
    image.className = "hidden";
    imageButton.onclick = async () => {
      try {
        const response = await fetch("/api/admin/verifications/" + review.id + "/document", {
          headers: { Authorization: "Bearer " + await auth.currentUser.getIdToken() }
        });
        if (!response.ok) throw new Error("The document is unavailable or its retention period has ended.");
        const blob = await response.blob();
        image.src = URL.createObjectURL(blob);
        image.classList.remove("hidden");
        imageButton.textContent = "Document loaded";
      } catch (error) { status(error.message); }
    };
    imageBox.append(imageButton,image);
    const details = document.createElement("div");
    const h = document.createElement("h3");
    h.textContent = review.declared_name + " · " + review.public_handle;
    const p = document.createElement("p");
    p.textContent = review.institution_name + " · " + review.document_type + " · " + review.ocr_outcome + " · OCR match " + review.ocr_confidence + "%";
    const notes = document.createElement("textarea");
    notes.placeholder = "Reviewer notes (do not copy unnecessary identity data)";
    const actions = document.createElement("div");
    actions.className = "review-actions";
    const approve = document.createElement("button");
    approve.textContent = "Approve";
    approve.onclick = () => decide(review.id,"approved",notes.value);
    const reject = document.createElement("button");
    reject.className = "danger";
    reject.textContent = "Reject";
    reject.onclick = () => decide(review.id,"rejected",notes.value);
    actions.append(approve,reject);
    details.append(h,p,notes,actions);
    wrapper.append(imageBox,details);
    target.appendChild(wrapper);
  });
}

async function decide(id,decision,notes) {
  try {
    await request("/admin/verifications/" + id + "/decision", { method:"POST", body:JSON.stringify({decision,notes}) });
    status("Verification " + decision + ".");
    await loadAll();
  } catch (error) { status(error.message); }
}

$("sign-in").addEventListener("click", async () => {
  if (!auth) return status("Firebase client configuration is missing.");
  try { await signInWithPopup(auth,provider); } catch (error) { status(error.message); }
});
$("sign-out").addEventListener("click", () => signOut(auth));
$("topup").addEventListener("click", async () => {
  const phone = $("topup-phone").value.trim();
  const amount = Number($("topup-amount").value);
  if (!phone || !Number.isInteger(amount) || amount < 10 || amount > 250000) {
    $("topup-status").textContent = "Enter a valid Safaricom phone number and an amount between KES 10 and KES 250,000.";
    return;
  }
  const button = $("topup");
  button.disabled = true;
  $("topup-status").textContent = "Requesting Paylix wallet top-up…";
  try {
    const result = await request("/admin/paylix/payout-wallet/topups", {
      method:"POST",
      body:JSON.stringify({ phone, amount })
    });
    $("topup-status").textContent = result.message + " Reference: " + result.reference;
    $("topup-amount").value = "";
    await loadAll();
  } catch (error) {
    $("topup-status").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$("allocate").addEventListener("click", async () => {
  const userId = $("allocation-user").value.trim();
  const amount = Number($("allocation-amount").value);
  const note = $("allocation-note").value.trim();
  if (!userId || !Number.isInteger(amount) || amount < 10) return status("Enter a student UUID and a whole KES amount.");
  try {
    await request("/admin/allocations",{method:"POST",body:JSON.stringify({userId,amount,note})});
    status("Allocation recorded in the ledger.");
    $("allocation-amount").value="";
    await loadAll();
  } catch (error) { status(error.message); }
});

if (auth) {
  onAuthStateChanged(auth, async (user) => {
    $("sign-in").classList.toggle("hidden",Boolean(user));
    $("sign-out").classList.toggle("hidden",!user);
    if (!user) {
      $("admin-content").classList.add("hidden");
      $("admin-user").textContent="";
      adminUser=null;
      status("Sign in with an authorised administrator account.");
      return;
    }
    try {
      const profile = await request("/me");
      if (profile.user.role !== "admin") {
        await signOut(auth);
        throw new Error("This Firebase account is not in ADMIN_FIREBASE_UIDS on Render.");
      }
      adminUser=user;
      $("admin-user").textContent=user.email || "";
      $("admin-content").classList.remove("hidden");
      await loadAll();
    } catch (error) { status(error.message); }
  });
} else {
  status("Firebase is not configured. Add the Firebase web settings to Render.");
}
