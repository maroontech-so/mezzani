(() => {
  "use strict";

  const labels = {
    public_chartered: "Public chartered universities",
    private_chartered: "Private chartered universities",
    specialized_public: "Specialized degree-awarding institutions",
    public_constituent_college: "Public constituent colleges",
    private_constituent_college: "Private constituent colleges",
    letter_of_interim_authority: "Institutions with interim authority"
  };

  const select = document.getElementById("kyc-campus");
  const search = document.getElementById("kyc-institution-search");
  const note = document.getElementById("institution-domain-note");
  if (!select) return;

  let institutions = [];
  let requestInProgress = false;

  function setNote(message, state) {
    if (!note) return;
    note.textContent = message;
    if (state) note.dataset.state = state;
    else delete note.dataset.state;
  }

  function render(filter) {
    const term = String(filter || "").trim().toLocaleLowerCase();
    const previous = select.value;
    const visible = institutions.filter((item) =>
      [item.name, item.code, item.kind, item.recognition_status]
        .some((value) => String(value || "").toLocaleLowerCase().includes(term))
    );
    const groups = new Map();
    visible.forEach((item) => {
      const kind = item.kind || "other";
      if (!groups.has(kind)) groups.set(kind, []);
      groups.get(kind).push(item);
    });

    const fragment = document.createDocumentFragment();
    fragment.appendChild(new Option(visible.length ? "Choose your institution" : "No matching institutions", ""));
    for (const [kind, items] of groups) {
      const group = document.createElement("optgroup");
      group.label = labels[kind] || "Other recognised institutions";
      for (const item of items) {
        const option = new Option(item.name, item.code);
        option.dataset.emailEnabled = item.institutional_email_enabled ? "true" : "false";
        option.dataset.recognition = item.recognition_status || "";
        group.appendChild(option);
      }
      fragment.appendChild(group);
    }
    select.replaceChildren(fragment);
    if (previous && visible.some((item) => item.code === previous)) select.value = previous;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    if (!select.value) {
      setNote("Choose your institution. Institutional email verification is enabled only where a verified institution domain is on file.", "ready");
    }
  }

  function showRetry(message) {
    select.replaceChildren(new Option("Institution register unavailable — retry", ""));
    setNote(message, "unavailable");
    let retry = document.getElementById("retry-institution-register");
    if (!retry) {
      retry = document.createElement("button");
      retry.id = "retry-institution-register";
      retry.type = "button";
      retry.className = "mt-2 text-xs font-bold underline";
      retry.textContent = "Retry loading institutions";
      retry.addEventListener("click", () => load(true));
      if (note?.parentNode) note.parentNode.insertBefore(retry, note.nextSibling);
    }
    retry.hidden = false;
  }

  async function requestRegister() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch("/api/institutions", {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const error = new Error(payload?.message || "The server returned HTTP " + response.status + ".");
        error.status = response.status;
        throw error;
      }
      if (!Array.isArray(payload?.institutions) || payload.institutions.length < 50) {
        throw new Error("The server returned an incomplete institution register.");
      }
      if (payload.institutions.some((item) => !item || !item.code || !item.name || !item.kind)) {
        throw new Error("The institution register contains an invalid record.");
      }
      return payload.institutions;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function load(isRetry) {
    if (requestInProgress) return;
    requestInProgress = true;
    const retry = document.getElementById("retry-institution-register");
    if (retry) {
      retry.disabled = true;
      retry.textContent = "Loading…";
    }
    select.disabled = true;
    select.replaceChildren(new Option("Loading institution register…", ""));
    setNote("Connecting to the official institution register…", "loading");

    let lastError;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          institutions = await requestRegister();
          render(search?.value || "");
          select.disabled = false;
          setNote("Choose your institution. Institutional email verification is enabled only where a verified institution domain is on file.", "ready");
          const retryButton = document.getElementById("retry-institution-register");
          if (retryButton) retryButton.hidden = true;
          if (search && !search.dataset.institutionRegisterBound) {
            search.addEventListener("input", () => render(search.value));
            search.dataset.institutionRegisterBound = "true";
          }
          requestInProgress = false;
          return;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 700 * (attempt + 1)));
        }
      }
      const detail = lastError?.name === "AbortError"
        ? "The institution service timed out."
        : lastError?.status === 404
          ? "This deployment does not yet have the institution-register API. The latest application release must be deployed."
          : lastError?.status >= 500
            ? "The institution service is temporarily unavailable (server error)."
            : lastError?.message || "A network error prevented the institution register from loading.";
      showRetry(detail + " Please retry in a moment. If the problem continues, contact Meza support.");
      console.error("[Meza] Institution register load failed:", lastError);
    } finally {
      requestInProgress = false;
      select.disabled = false;
      const retryButton = document.getElementById("retry-institution-register");
      if (retryButton) {
        retryButton.disabled = false;
        retryButton.textContent = "Retry loading institutions";
      }
    }
  }

  load(false);
})();
