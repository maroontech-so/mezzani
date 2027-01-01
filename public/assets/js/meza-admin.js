import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

const $ = (id) => document.getElementById(id);
const money = (value) => "KES " + Number(value || 0).toLocaleString("en-KE");
const dateTime = (value) => value ? new Date(value).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" }) : "—";
const shortDate = (value) => value ? new Date(value).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric" }) : "—";
const cache = { dashboard:null, finance:null, reviews:[], students:[], donations:[], payouts:[], topups:[], ledger:[], incidents:[], feedback:[], health:null };
let auth = null;
let provider = null;
let adminUser = null;

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.add("hidden"), 4200);
}
function status(message) {
  const el = $("health-label");
  if (el) el.textContent = message;
}
function setButtonBusy(button, active, messages = ["Processing…", "Saving changes…", "Almost there…"]) {
  if (!button) return;
  if (active) {
    if (button._mezaBusyTimer) window.clearInterval(button._mezaBusyTimer);
    if (button._mezaBusyOriginal === undefined) button._mezaBusyOriginal = button.innerHTML;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const spinner = document.createElement("span");
    spinner.className = "admin-button-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const copy = document.createElement("span");
    let index = 0;
    copy.textContent = messages[0] || "Processing…";
    button.replaceChildren(spinner, copy);
    button._mezaBusyTimer = window.setInterval(() => {
      index = (index + 1) % messages.length;
      copy.textContent = messages[index] || messages[0] || "Processing…";
    }, 1050);
  } else {
    if (button._mezaBusyTimer) window.clearInterval(button._mezaBusyTimer);
    button._mezaBusyTimer = null;
    if (button._mezaBusyOriginal !== undefined) {
      button.innerHTML = button._mezaBusyOriginal;
      delete button._mezaBusyOriginal;
    }
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
  })[char]);
}
function badge(value) {
  return '<span class="status ' + esc(String(value || "unknown").toLowerCase()) + '">' + esc(String(value || "unknown").replaceAll("_"," ")) + "</span>";
}
async function request(path, options = {}) {
  if (!auth?.currentUser) throw new Error("Sign in first.");
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", "Bearer " + await auth.currentUser.getIdToken());
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  const response = await fetch("/api" + path, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message || "The request could not be completed.");
    error.status = response.status;
    error.code = payload.error;
    error.requestId = payload.requestId;
    throw error;
  }
  return payload;
}

function switchTab(name) {
  document.querySelectorAll("[data-tab]").forEach((button) => button.classList.toggle("active", button.dataset.tab === name));
  document.querySelectorAll(".view").forEach((view) => view.classList.toggle("active", view.id === "view-" + name));
  $("breadcrumb").textContent = "MEZA / " + name.replaceAll("-"," ").toUpperCase();
  const titles = { overview:"Overview",verifications:"Verification queue",students:"Students",donations:"Donations",payouts:"Student payouts",finance:"Finance & ledger",incidents:"Finance incidents",feedback:"Feedback inbox" };
  document.title = "Meza | " + (titles[name] || "Administration");
}
document.querySelectorAll("[data-tab]").forEach((button) => button.addEventListener("click", () => switchTab(button.dataset.tab)));

function renderChart(rows) {
  const container = $("overview-chart");
  container.replaceChildren();
  if (!rows?.length || !rows.some((row) => row.donationsKes || row.payoutsKes)) {
    container.innerHTML = '<div class="empty" style="width:100%;align-self:center">No confirmed payment activity in the last 14 days.</div>';
    return;
  }
  const max = Math.max(1, ...rows.flatMap((row) => [row.donationsKes,row.payoutsKes]));
  rows.forEach((row) => {
    const col = document.createElement("div");
    col.className = "chart-col";
    const bars = document.createElement("div");
    bars.className = "bars";
    for (const [value,cls] of [[row.donationsKes,"bar"],[row.payoutsKes,"bar alt"]]) {
      const bar = document.createElement("i");
      bar.className = cls;
      bar.style.height = Math.max(value ? 4 : 2,(value/max)*100) + "%";
      bar.title = money(value);
      bars.appendChild(bar);
    }
    const label = document.createElement("span");
    label.className = "chart-label";
    label.textContent = new Date(row.day + "T00:00:00").toLocaleDateString("en-KE",{day:"numeric",month:"short"});
    col.append(bars,label);
    container.appendChild(col);
  });
}
function accountList(accounts) {
  const labels = {
    ASSET_COLLECTIONS:["Collection channel clearing","Incoming money confirmed by Paylix"],
    ASSET_PAYOUT_WALLET:["Payout wallet","Provider money available for student transfers"],
    ASSET_SERVICE_WALLET:["Service-fee wallet","Provider wallet used for Paylix fees"],
    ASSET_PAYOUT_RESERVED:["Payout liquidity reserved","Paylix payout funds held for pending student transfers"],
    FUND_MEALS:["Unallocated meal-support fund","Funds available for admin allocation"],
    PAYOUTS_PAYABLE:["Payouts reserved","Funds reserved for payout settlement"],
    OPERATING_FUNDING:["Operating funding control","Offset for provider wallet top-ups"]
  };
  const rows = accounts.filter((item) => labels[item.code]);
  return rows.map((item) => {
    const [label,hint] = labels[item.code];
    return '<div class="wallet"><div><div class="wallet-name">' + esc(label) + '</div><div class="wallet-hint">' + esc(hint) + '</div></div><div class="wallet-value">' + money(item.balanceKes) + '</div></div>';
  }).join("") || '<div class="empty">No ledger accounts have been created.</div>';
}
function renderOverview() {
  const d = cache.dashboard || {};
  $("kpi-contributions").textContent = money(d.contributions?.amountKes);
  $("kpi-contribution-count").textContent = (d.contributions?.count || 0) + " confirmed donations";
  $("kpi-allocated").textContent = money(d.allocatedKes);
  $("kpi-payouts").textContent = money(d.payouts?.amountKes);
  $("kpi-payout-count").textContent = (d.payouts?.count || 0) + " successful · " + (d.payouts?.pendingCount || 0) + " pending";
  $("kpi-students").textContent = Number(d.students?.approved || 0).toLocaleString("en-KE");
  $("kpi-reviews").textContent = d.pendingReviews ?? 0;
  $("kpi-incidents").textContent = d.unresolvedIncidents ?? 0;
  $("nav-review-count").textContent = d.pendingReviews ?? 0;
  $("nav-incident-count").textContent = d.unresolvedIncidents ?? 0;
  $("nav-feedback-count").textContent = cache.feedback.filter((item) => item.status === "new").length;
  $("updated-at").textContent = "Updated " + dateTime(d.generatedAt);
  $("overview-wallets").innerHTML = accountList(cache.finance?.accounts || []);
  renderChart(d.daily || []);
  renderReadiness(cache.health || {});
}
function renderReadiness(health) {
  const items = [
    ["API",health.ok ? "Connected" : "Unavailable",Boolean(health.ok)],
    ["PostgreSQL",health.database || "Unknown",health.database === "connected"],
    ["Firebase Admin",health.authConfigured ? "Configured" : "Missing",Boolean(health.authConfigured)],
    ["Email delivery",health.emailProvider || (health.emailConfigured ? "Configured" : "Missing"),Boolean(health.emailConfigured)],
    ["Personal-data encryption",health.piiEncryptionConfigured ? "Configured" : "Missing",Boolean(health.piiEncryptionConfigured)],
    ["OTP signing key",health.otpHmacConfigured ? "Configured" : "Missing",Boolean(health.otpHmacConfigured)],
    ["Identity fingerprint key",health.identityHashConfigured ? "Configured" : "Missing",Boolean(health.identityHashConfigured)],
    ["Private KYC storage",health.kycStorageConfigured ? "Durable storage ready" : "No durable disk",Boolean(health.kycStorageConfigured)],
    ["Student verification",health.kycSubmissionsAvailable ? "Available" : "Unavailable",Boolean(health.kycSubmissionsAvailable)],
    ["Paylix credentials",health.paylixConfigured ? "Present" : "Missing",Boolean(health.paylixConfigured)],
    ["Paylix collection channel",health.paylixCollectionChannelStatus || "Not checked",Boolean(health.paylixCollectionChannelReady)],
    ["M-Pesa collections",health.donationsAvailable ? "Enabled and verified" : "Disabled or not verified",Boolean(health.donationsAvailable)],
    ["Student payouts",health.studentPayoutsAvailable ? "Enabled and configured" : "Disabled or not configured",Boolean(health.studentPayoutsAvailable)]
  ];
  $("health-dot").className = "dot " + (health.ok && health.database === "connected" ? "ok" : "bad");
  status(health.ok ? "Services responding" : "Service unavailable");
  $("readiness").innerHTML = items.map(([label,value,ok]) =>
    '<div class="wallet"><div class="wallet-name">' + esc(label) + '</div><div>' + badge(ok ? "ready" : "not configured") + ' <span class="notice">' + esc(value) + '</span></div></div>'
  ).join("");
}
function renderReviews() {
  const target = $("reviews");
  target.replaceChildren();
  if (!cache.reviews.length) {
    target.innerHTML = '<div class="panel empty">There are no pending student verifications.</div>';
    return;
  }
  cache.reviews.forEach((review) => {
    const article = document.createElement("article");
    article.className = "review";
    const imageBox = document.createElement("div");
    imageBox.className = "review-image";
    const load = document.createElement("button");
    load.className = "btn";
    load.textContent = "Open private document";
    const image = document.createElement("img");
    image.className = "hidden";
    image.alt = "Private student verification evidence";
    const pdfFrame = document.createElement("iframe");
    pdfFrame.className = "hidden";
    pdfFrame.title = "Private student verification PDF";
    pdfFrame.setAttribute("loading", "lazy");
    const previewLink = document.createElement("a");
    previewLink.className = "btn hidden";
    previewLink.target = "_blank";
    previewLink.rel = "noopener noreferrer";
    previewLink.textContent = "Open PDF in a new tab";
    let previewUrl = "";
    load.addEventListener("click", async () => {
      load.disabled = true;
      load.setAttribute("aria-busy", "true");
      const originalText = load.textContent;
      const spinner = document.createElement("span");
      spinner.className = "admin-button-spinner";
      spinner.setAttribute("aria-hidden", "true");
      const copy = document.createElement("span");
      copy.textContent = "Opening private document…";
      load.replaceChildren(spinner, copy);
      const messages = ["Opening private document…", "Decrypting secure evidence…", "Preparing the preview…"];
      let messageIndex = 0;
      const timer = window.setInterval(() => {
        messageIndex = (messageIndex + 1) % messages.length;
        copy.textContent = messages[messageIndex];
      }, 1000);
      try {
        const response = await fetch("/api/admin/verifications/" + encodeURIComponent(review.id) + "/document", {
          headers: { Authorization: "Bearer " + await auth.currentUser.getIdToken() },
          cache: "no-store"
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          throw new Error(payload.message || "Private document unavailable or past its retention date.");
        }
        const blob = await response.blob();
        const mimeType = (blob.type || response.headers.get("content-type") || "").split(";")[0].toLowerCase();
        if (!mimeType.startsWith("image/") && mimeType !== "application/pdf") {
          throw new Error("Meza received an unsupported student document format.");
        }
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(blob);
        image.classList.add("hidden");
        pdfFrame.classList.add("hidden");
        previewLink.classList.add("hidden");
        if (mimeType === "application/pdf") {
          pdfFrame.src = previewUrl;
          pdfFrame.classList.remove("hidden");
          previewLink.href = previewUrl;
          previewLink.classList.remove("hidden");
        } else {
          image.src = previewUrl;
          image.classList.remove("hidden");
        }
        load.replaceChildren(document.createTextNode("Reload document"));
      } catch (error) {
        showToast(error.message || "Could not open the private student document.");
        load.replaceChildren(document.createTextNode(originalText));
      } finally {
        window.clearInterval(timer);
        load.disabled = false;
        load.removeAttribute("aria-busy");
      }
    });
    imageBox.append(load,image,pdfFrame,previewLink);

    const detail = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = (review.declared_name || "Student") + " · " + review.public_handle;
    const meta = document.createElement("div");
    meta.className = "review-meta";
    meta.textContent = [
      review.institution_name,
      review.document_type,
      review.verification_method === "manual_institution_review" ? "Manual institution review (no verified email domain)" : "Institutional email verified",
      "OCR: " + review.ocr_outcome,
      "Confidence: " + Number(review.ocr_confidence || 0) + "%",
      "Submitted: " + dateTime(review.created_at),
      "Retention ends: " + dateTime(review.purge_after)
    ].join(" · ");
    const notes = document.createElement("textarea");
    notes.placeholder = "Reviewer notes. Record the reason for your decision without copying unnecessary identity data.";
    const actions = document.createElement("div");
    actions.className = "actions";
    const approve = document.createElement("button");
    approve.className = "btn primary tiny";
    approve.textContent = "Approve student";
    approve.addEventListener("click", () => decideReview(review.id,"approved",notes.value,approve));
    const reject = document.createElement("button");
    reject.className = "btn danger tiny";
    reject.textContent = "Reject submission";
    reject.addEventListener("click", () => decideReview(review.id,"rejected",notes.value,reject));
    actions.append(approve,reject);
    detail.append(title,meta,notes,actions);
    article.append(imageBox,detail);
    target.appendChild(article);
  });
}
async function decideReview(id,decision,notes,button) {
  if (decision === "rejected" && notes.trim().length < 5) return showToast("Add a clear reason before rejecting a student.");
  const original = button.innerHTML;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.replaceChildren();
  const spinner = document.createElement("span");
  spinner.className = "admin-button-spinner";
  spinner.setAttribute("aria-hidden", "true");
  const copy = document.createElement("span");
  const messages = decision === "approved"
    ? ["Approving student…", "Updating verification…", "Finishing review…"]
    : ["Recording decision…", "Updating verification…", "Finishing review…"];
  let messageIndex = 0;
  copy.textContent = messages[0];
  button.append(spinner, copy);
  const timer = window.setInterval(() => {
    messageIndex = (messageIndex + 1) % messages.length;
    copy.textContent = messages[messageIndex];
  }, 1050);
  try {
    await request("/admin/verifications/" + encodeURIComponent(id) + "/decision", {
      method:"POST",body:JSON.stringify({decision,notes})
    });
    showToast("Student verification " + decision + ".");
    await loadAll();
  } catch (error) {
    showToast(error.message || "The verification decision could not be saved.");
    button.innerHTML = original;
  } finally {
    window.clearInterval(timer);
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}
function renderStudents() {
  const body = $("students");
  body.replaceChildren();
  const q = $("student-search").value.trim().toLowerCase();
  const statusFilter = $("student-status").value;
  const rows = cache.students.filter((item) => {
    const text = [item.public_handle,item.display_name,item.email,item.institution_code,item.id].join(" ").toLowerCase();
    return (!q || text.includes(q)) && (statusFilter === "all" || item.verification_status === statusFilter);
  });
  if (!rows.length) return body.innerHTML = '<tr><td class="empty" colspan="6">No matching student records.</td></tr>';
  rows.forEach((student) => {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td><strong>' + esc(student.public_handle) + '</strong><span class="sub">' + esc(student.display_name || student.email || "Student") + '</span></td>' +
      '<td>' + esc(student.institution_code || "—") + '</td><td>' + badge(student.verification_status) + '</td>' +
      '<td>' + esc(shortDate(student.verified_until)) + '</td><td>' + esc(shortDate(student.created_at)) + '</td><td><div class="actions"><button class="btn tiny" data-copy="' + esc(student.id) + '">Copy UUID</button>' +
      (student.verification_status === "approved" ? '<button class="btn primary tiny" data-allocate="' + esc(student.id) + '">Allocate</button>' : '') + '</div></td>';
    body.appendChild(tr);
  });
  body.querySelectorAll("[data-copy]").forEach((button) => button.addEventListener("click", async () => {
    await navigator.clipboard.writeText(button.dataset.copy);
    showToast("Student UUID copied.");
  }));
  body.querySelectorAll("[data-allocate]").forEach((button) => button.addEventListener("click", () => {
    $("allocation-user").value = button.dataset.allocate;
    $("allocation-amount").focus();
  }));
}
function filteredRows(type) {
  const map = {
    donation:{rows:cache.donations,q:$("donation-search").value.trim().toLowerCase(),status:$("donation-status").value},
    payout:{rows:cache.payouts,q:$("payout-search").value.trim().toLowerCase(),status:$("payout-status").value}
  };
  const spec = map[type];
  return spec.rows.filter((row) => {
    const text = Object.values(row).join(" ").toLowerCase();
    return (!spec.q || text.includes(spec.q)) && (spec.status === "all" || row.status === spec.status);
  });
}
function reconcileButton(kind,id) {
  return '<button class="btn tiny" data-reconcile="' + esc(kind) + '" data-id="' + esc(id) + '">Reconcile</button>';
}
function renderDonations() {
  const body = $("donations");
  body.replaceChildren();
  const rows = filteredRows("donation");
  if (!rows.length) return body.innerHTML = '<tr><td colspan="8" class="empty">No donations match this filter.</td></tr>';
  rows.forEach((d) => {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td>' + esc(dateTime(d.created_at)) + '</td><td><strong>' + esc(d.external_reference || d.public_id) + '</strong><span class="sub">' + esc(d.public_id) + '</span></td>' +
      '<td class="number">' + money(d.amount_kes) + '</td><td class="number">' + money(d.provider_fee_kes) + '</td><td>' + esc(d.mpesa_receipt || "—") + '</td><td>' + badge(d.status) + '</td>' +
      '<td>' + esc(d.provider_transaction_id || "—") + '</td><td>' + reconcileButton("donations",d.public_id) + '</td>';
    body.appendChild(tr);
  });
  bindReconcile(body);
}
function renderPayouts() {
  const body = $("payouts");
  body.replaceChildren();
  const rows = filteredRows("payout");
  if (!rows.length) return body.innerHTML = '<tr><td colspan="7" class="empty">No payout records match this filter.</td></tr>';
  rows.forEach((p) => {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td>' + esc(dateTime(p.created_at)) + '</td><td><strong>' + esc(p.public_handle) + '</strong></td>' +
      '<td>' + esc(p.external_reference || p.public_id) + '</td><td class="number">' + money(p.amount_kes) + '</td><td>' + badge(p.status) + '</td>' +
      '<td>' + esc(p.provider_transaction_id || "—") + '</td><td>' + reconcileButton("payouts",p.public_id) + '</td>';
    body.appendChild(tr);
  });
  bindReconcile(body);
}
function bindReconcile(container) {
  container.querySelectorAll("[data-reconcile]").forEach((button) => button.addEventListener("click", async () => {
    setButtonBusy(button, true, ["Checking provider status…", "Reconciling the transaction…", "Comparing records…"]);
    try {
      const result = await request("/admin/paylix/reconcile/" + button.dataset.reconcile + "/" + encodeURIComponent(button.dataset.id), {method:"POST",body:"{}"});
      const message = "Local: " + result.localStatus + " · Paylix: " + result.providerStatus + " · Amount matches: " + result.amountMatches;
      showToast(message);
      await loadAll();
    } catch (error) { showToast(error.message); }
    finally { setButtonBusy(button, false); }
  }));
}
function renderTopups() {
  const body = $("topups");
  body.replaceChildren();
  if (!cache.topups.length) return body.innerHTML = '<tr><td colspan="7" class="empty">No wallet top-ups have been requested.</td></tr>';
  cache.topups.forEach((t) => {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td>' + esc(dateTime(t.created_at)) + '</td><td>' + esc(t.wallet) + '</td><td>' + esc(t.external_reference) + '</td>' +
      '<td class="number">' + money(t.amount_kes) + '</td><td>' + badge(t.status) + '</td><td>' + esc(t.provider_transaction_id || "—") + '</td>' +
      '<td>' + reconcileButton("topups",t.id) + '</td>';
    body.appendChild(tr);
  });
  bindReconcile(body);
}
function renderLedger() {
  const body = $("ledger");
  body.replaceChildren();
  if (!cache.ledger.length) return body.innerHTML = '<tr><td colspan="6" class="empty">No ledger transactions have been posted.</td></tr>';
  cache.ledger.forEach((entry) => {
    const tr = document.createElement("tr");
    tr.innerHTML = '<td>' + esc(dateTime(entry.created_at)) + '</td><td>' + badge(entry.event_type) + '</td><td>' + esc(entry.description) + '</td>' +
      '<td>' + esc(entry.account_label) + '<span class="sub">' + esc(entry.account_code) + '</span></td><td class="number">' +
      (entry.side === "debit" ? "Dr " : "Cr ") + money(entry.amount_kes) + '</td><td>' + esc(entry.reference) + '</td>';
    body.appendChild(tr);
  });
}
function renderFeedback() {
  const target = $("feedback-list");
  if (!target) return;
  target.replaceChildren();
  const filter = $("feedback-status-filter")?.value || "all";
  const rows = cache.feedback.filter((item) => filter === "all" || item.status === filter);
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "panel empty";
    empty.textContent = filter === "all" ? "There are no feedback submissions yet." : "There are no messages with this status.";
    target.appendChild(empty);
    return;
  }
  rows.forEach((item) => {
    const article = document.createElement("article");
    article.className = "incident";
    const heading = document.createElement("div");
    heading.className = "incident-title";
    heading.textContent = item.category.replaceAll("_"," ") + " · " + item.reference;
    const meta = document.createElement("div");
    meta.className = "incident-meta";
    meta.textContent = dateTime(item.createdAt) + " · " + (item.name || "Anonymous") + (item.email ? " · " + item.email : "") + " · " + item.page;
    const message = document.createElement("div");
    message.className = "incident-details";
    message.style.whiteSpace = "pre-wrap";
    message.style.overflowWrap = "anywhere";
    message.textContent = item.message || "[Message unavailable]";
    const form = document.createElement("div");
    form.className = "feedback-review-controls";
    form.style.cssText = "display:grid;grid-template-columns:minmax(140px,220px) minmax(180px,1fr) auto;gap:10px;margin-top:12px;align-items:start";
    const statusSelect = document.createElement("select");
    statusSelect.className = "field";
    statusSelect.style.cssText = "min-height:40px;padding:8px;border:1px solid #d3dbe3;border-radius:6px;background:white";
    [["new","New"],["in_review","In review"],["resolved","Resolved"],["closed","Closed"]].forEach(([value,label]) => {
      const option = new Option(label,value);
      statusSelect.appendChild(option);
    });
    statusSelect.value = item.status;
    const note = document.createElement("textarea");
    note.rows = 2;
    note.maxLength = 1000;
    note.placeholder = "Internal resolution note (optional)";
    note.value = item.adminNote || "";
    note.style.cssText = "width:100%;min-width:0;padding:9px;border:1px solid #d3dbe3;border-radius:6px;resize:vertical;font:inherit;font-size:12px";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "btn tiny";
    save.textContent = "Save";
    save.addEventListener("click", async () => {
      setButtonBusy(save, true, ["Saving feedback…", "Updating the case…", "Finishing up…"]);
      try {
        await request("/admin/feedback/" + encodeURIComponent(item.id), {
          method: "PATCH",
          body: JSON.stringify({ status: statusSelect.value, adminNote: note.value.trim() })
        });
        showToast("Feedback " + item.reference + " updated.");
        await loadFeedback();
      } catch (error) {
        showToast(error.message);
      } finally {
        setButtonBusy(save, false);
      }
    });
    form.append(statusSelect,note,save);
    article.append(heading,meta,message,form);
    if (item.adminNote) {
      const previous = document.createElement("div");
      previous.className = "notice";
      previous.textContent = "Internal note: " + item.adminNote;
      article.appendChild(previous);
    }
    target.appendChild(article);
  });
}

async function loadFeedback() {
  const result = await request("/admin/feedback?status=all&limit=200");
  cache.feedback = result.feedback || [];
  renderFeedback();
  $("nav-feedback-count").textContent = cache.feedback.filter((item) => item.status === "new").length;
}

function renderIncidents() {
  const target = $("incidents");
  target.replaceChildren();
  if (!cache.incidents.length) return target.innerHTML = '<div class="panel empty">There are no finance incidents recorded.</div>';
  cache.incidents.forEach((incident) => {
    const article = document.createElement("article");
    article.className = "incident";
    const heading = document.createElement("div");
    heading.className = "incident-title";
    heading.textContent = incident.incident_type.replaceAll("_"," ");
    const meta = document.createElement("div");
    meta.className = "incident-meta";
    meta.textContent = incident.source_type + " · " + dateTime(incident.created_at) + (incident.resolved_at ? " · Resolved " + dateTime(incident.resolved_at) : " · Open");
    const detail = document.createElement("div");
    detail.className = "incident-details";
    detail.textContent = JSON.stringify(incident.details || {},null,2);
    article.append(heading,meta,detail);
    if (!incident.resolved_at) {
      const button = document.createElement("button");
      button.className = "btn tiny";
      button.textContent = "Resolve incident";
      button.addEventListener("click", async () => {
        const note = prompt("Record the checks performed and how the incident was resolved:");
        if (!note || note.trim().length < 5) return;
        setButtonBusy(button, true, ["Recording resolution…", "Updating incident status…", "Finishing up…"]);
        try {
          await request("/admin/incidents/" + incident.id + "/resolve", {method:"POST",body:JSON.stringify({resolutionNote:note.trim()})});
          showToast("Incident resolved and recorded.");
          await loadAll();
        } catch (error) { showToast(error.message); }
        finally { setButtonBusy(button, false); }
      });
      article.append(button);
    } else {
      const note = document.createElement("div");
      note.className = "notice";
      note.textContent = "Resolution: " + (incident.resolution_note || "Recorded");
      article.append(note);
    }
    target.appendChild(article);
  });
}
async function loadAll() {
  setButtonBusy($("refresh"), true, ["Refreshing operations…", "Loading student records…", "Checking payments and balances…"]);
  status("Refreshing operations data");
  try {
    const [dashboard,finance,reviews,students,donations,payouts,topups,ledger,incidents,feedback,health] = await Promise.all([
      request("/admin/dashboard"),
      request("/admin/finance/summary"),
      request("/admin/verifications"),
      request("/admin/students?status=all&limit=500"),
      request("/admin/donations"),
      request("/admin/payouts"),
      request("/admin/wallet-topups"),
      request("/admin/ledger?limit=150"),
      request("/admin/incidents"),
      request("/admin/feedback?status=all&limit=200"),
      fetch("/api/health",{cache:"no-store"}).then(async (r) => {if(!r.ok)throw new Error("Health check failed");return r.json();})
    ]);
    Object.assign(cache,{dashboard,finance,reviews:reviews.reviews || [],students:students.students || [],donations:donations.donations || [],payouts:payouts.payouts || [],topups:topups.topups || [],ledger:ledger.entries || [],incidents:incidents.incidents || [],feedback:feedback.feedback || [],health});
    renderOverview();
    renderReviews();
    renderStudents();
    renderDonations();
    renderPayouts();
    renderTopups();
    renderLedger();
    renderIncidents();
    renderFeedback();
    status("All systems checked");
  } catch (error) {
    status("Refresh failed");
    showToast(error.message);
  } finally {
    setButtonBusy($("refresh"), false);
  }
}
function exportCsv(name, rows, columns) {
  if (!rows.length) return showToast("There are no rows to export.");
  const values = [columns.map((col) => col[0]).join(",")].concat(rows.map((row) => columns.map((col) => {
    const value = String(col[1](row) ?? "");
    return '"' + value.replaceAll('"','""') + '"';
  }).join(",")));
  const blob = new Blob([values.join("\r\n")],{type:"text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
}

$("refresh").addEventListener("click",loadAll);
$("feedback-refresh").addEventListener("click",async () => {
  const button = $("feedback-refresh");
  setButtonBusy(button, true, ["Refreshing feedback…", "Loading messages…", "Almost ready…"]);
  try { await loadFeedback(); showToast("Feedback inbox refreshed."); }
  catch (error) { showToast(error.message); }
  finally { setButtonBusy(button, false); }
});
$("feedback-status-filter").addEventListener("change",renderFeedback);
$("student-search").addEventListener("input",renderStudents);
$("student-status").addEventListener("change",renderStudents);
$("donation-search").addEventListener("input",renderDonations);
$("donation-status").addEventListener("change",renderDonations);
$("payout-search").addEventListener("input",renderPayouts);
$("payout-status").addEventListener("change",renderPayouts);
$("student-export").addEventListener("click",() => exportCsv("meza-students.csv",cache.students,[["Handle",x=>x.public_handle],["Name",x=>x.display_name],["Email",x=>x.email],["Institution",x=>x.institution_code],["Status",x=>x.verification_status],["Verified until",x=>x.verified_until]]));
$("donation-export").addEventListener("click",() => exportCsv("meza-donations.csv",cache.donations,[["Reference",x=>x.external_reference],["Amount KES",x=>x.amount_kes],["Status",x=>x.status],["Provider transaction",x=>x.provider_transaction_id],["M-Pesa receipt",x=>x.mpesa_receipt],["Provider fee",x=>x.provider_fee_kes],["Created",x=>x.created_at]]));
$("payout-export").addEventListener("click",() => exportCsv("meza-payouts.csv",cache.payouts,[["Student",x=>x.public_handle],["Reference",x=>x.external_reference],["Amount KES",x=>x.amount_kes],["Status",x=>x.status],["Provider transaction",x=>x.provider_transaction_id],["Created",x=>x.created_at]]));
$("ledger-export").addEventListener("click",() => exportCsv("meza-ledger.csv",cache.ledger,[["Journal",x=>x.event_type],["Reference",x=>x.reference],["Description",x=>x.description],["Account",x=>x.account_code],["Side",x=>x.side],["Amount KES",x=>x.amount_kes],["Date",x=>x.created_at]]));

$("allocate").addEventListener("click",async () => {
  const userId = $("allocation-user").value.trim();
  const amount = Number($("allocation-amount").value);
  const note = $("allocation-note").value.trim();
  if (!userId || !Number.isInteger(amount) || amount < 10 || amount > 70000) return showToast("Choose an approved student and enter a whole KES amount between 10 and 70,000.");
  const button = $("allocate");
  setButtonBusy(button, true, ["Allocating student support…", "Posting wallet entries…", "Confirming the new balance…"]);
  try {
    const result = await request("/admin/allocations",{method:"POST",body:JSON.stringify({userId,amount,note})});
    showToast("KES " + result.allocated.toLocaleString("en-KE") + " allocated. New wallet balance: " + money(result.balance));
    $("allocation-amount").value="";
    $("allocation-note").value="";
    await loadAll();
  } catch (error) { showToast(error.message); }
  finally { setButtonBusy(button, false); }
});
$("topup").addEventListener("click",async () => {
  const amount = Number($("topup-amount").value);
  const phone = $("topup-phone").value.trim();
  const wallet = $("topup-wallet").value;
  if (!phone || !Number.isInteger(amount) || amount < 10 || amount > 250000) return showToast("Enter a valid Safaricom number and a top-up between KES 10 and 250,000.");
  const button = $("topup");
  setButtonBusy(button, true, ["Requesting M-Pesa prompt…", "Waiting for Paylix…", "Checking wallet funding…"]);
  $("topup-status").textContent = "Requesting M-Pesa prompt…";
  try {
    const result = await request("/admin/paylix/payout-wallet/topups",{method:"POST",body:JSON.stringify({amount,phone,wallet})});
    $("topup-status").textContent = result.message + " · " + result.reference;
    $("topup-amount").value="";
    showToast("Wallet top-up initiated. Awaiting Paylix confirmation.");
    await loadAll();
  } catch (error) {
    $("topup-status").textContent = error.message;
    showToast(error.message);
  } finally { setButtonBusy(button, false); }
});

$("sign-in").addEventListener("click",async () => {
  if (!auth || !provider) return showToast("Firebase Web configuration is missing on the server.");
  const button = $("sign-in");
  setButtonBusy(button, true, ["Connecting to Firebase…", "Checking your account…", "Opening Meza administration…"]);
  try { await signInWithPopup(auth,provider); }
  catch (error) { showToast(error.code === "auth/unauthorized-domain" ? "Add this hostname to Firebase Authentication's authorised domains." : error.message); }
  finally { setButtonBusy(button, false); }
});
$("sign-in-email").addEventListener("click",async () => {
  if (!auth) return showToast("Firebase Web configuration is missing on the server.");
  const email = $("admin-email").value.trim();
  const password = $("admin-password").value;
  if (!email || !password) return showToast("Enter the administrator email and password.");
  const button = $("sign-in-email");
  setButtonBusy(button, true, ["Verifying administrator…", "Signing you in securely…", "Opening your dashboard…"]);
  try {
    await signInWithEmailAndPassword(auth,email,password);
  } catch (error) {
    showToast(error.code === "auth/invalid-credential" ? "The administrator email or password is incorrect." : error.message);
  } finally {
    setButtonBusy(button, false);
  }
});
$("sign-out").addEventListener("click",() => signOut(auth));

const configResponse = await fetch("/api/config",{cache:"no-store"});
const configResult = await configResponse.json().catch(() => ({}));
if (configResult.firebase?.apiKey && configResult.firebase?.projectId && configResult.firebase?.appId) {
  auth = getAuth(initializeApp(configResult.firebase));
  provider = new GoogleAuthProvider();
  provider.setCustomParameters({prompt:"select_account"});
  onAuthStateChanged(auth,async (user) => {
    $("admin-app").classList.toggle("hidden",!user);
    $("auth-gate").classList.toggle("hidden",Boolean(user));
    if (!user) {
      adminUser=null;
      return;
    }
    try {
      const profile=await request("/me");
      if (profile.user?.role !== "admin") {
        await signOut(auth);
        showToast("This Firebase account is not an authorised Meza administrator.");
        return;
      }
      adminUser=user;
      $("admin-user").textContent=user.email || "Administrator";
      $("avatar").textContent=(user.displayName || user.email || "A").slice(0,1).toUpperCase();
      await loadAll();
    } catch (error) {
      await signOut(auth).catch(() => {});
      showToast(error.message);
    }
  });
} else {
  $("auth-gate").classList.remove("hidden");
  $("auth-gate").querySelector("p").textContent="Firebase is not configured. Add your Firebase Web App settings to the Render environment.";
  $("sign-in").disabled=true;
}
