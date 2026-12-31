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

  const input = document.getElementById("kyc-institution-search");
  const select = document.getElementById("kyc-campus");
  const listbox = document.getElementById("kyc-institution-options");
  const note = document.getElementById("institution-domain-note");
  if (!input || !select || !listbox) return;

  let institutions = [];
  let requestInProgress = false;
  let activeIndex = -1;
  let visibleItems = [];
  let selectedName = "";

  function setNote(message, state) {
    if (!note) return;
    note.textContent = message;
    if (state) note.dataset.state = state;
    else delete note.dataset.state;
  }

  function closeList() {
    listbox.classList.add("hidden");
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    activeIndex = -1;
  }

  function openList() {
    if (select.disabled || !institutions.length) return;
    listbox.classList.remove("hidden");
    input.setAttribute("aria-expanded", "true");
  }

  function selectInstitution(item) {
    if (!item || !item.code || !item.name) return;

    const option = new Option(item.name, item.code);
    option.dataset.emailEnabled = item.institutional_email_enabled ? "true" : "false";
    option.dataset.recognition = item.recognition_status || "";
    select.replaceChildren(new Option("Choose your institution", ""), option);
    select.value = item.code;
    selectedName = item.name;
    input.value = item.name;
    input.dataset.selectedInstitutionCode = item.code;
    input.dataset.selectedInstitutionName = item.name;
    input.setAttribute("aria-valuetext", item.name);
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    closeList();
    input.setCustomValidity("");
    select.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function render(filter) {
    const term = String(filter || "").trim().toLocaleLowerCase();
    visibleItems = institutions.filter((item) =>
      [item.name, item.code, item.kind, item.recognition_status]
        .some((value) => String(value || "").toLocaleLowerCase().includes(term))
    );
    activeIndex = -1;
    listbox.replaceChildren();

    if (!visibleItems.length) {
      const empty = document.createElement("div");
      empty.className = "px-4 py-3 text-xs text-[#6B7280]";
      empty.textContent = "No institutions match that search. Check the spelling or try the official name.";
      listbox.appendChild(empty);
      openList();
      return;
    }

    const grouped = new Map();
    visibleItems.forEach((item, index) => {
      const kind = item.kind || "other";
      if (!grouped.has(kind)) grouped.set(kind, []);
      grouped.get(kind).push({ item, index });
    });

    for (const [kind, records] of grouped) {
      const heading = document.createElement("div");
      heading.className = "sticky top-0 z-10 bg-[#f4f6f8] px-4 py-2 text-[9px] font-extrabold uppercase tracking-[.08em] text-[#637083]";
      heading.textContent = labels[kind] || "Other recognised institutions";
      listbox.appendChild(heading);

      for (const record of records) {
        const button = document.createElement("button");
        button.type = "button";
        button.id = "institution-option-" + record.index;
        button.className = "w-full px-4 py-3 text-left text-xs font-semibold text-[#253142] hover:bg-[#eef3f8] focus:bg-[#eef3f8] focus:outline-none border-b border-[#edf0f3]";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", "false");
        button.textContent = record.item.name;
        button.addEventListener("click", () => selectInstitution(record.item));
        listbox.appendChild(button);
      }
    }
    openList();
  }

  function setActive(index) {
    const buttons = [...listbox.querySelectorAll('button[role="option"]')];
    if (!buttons.length) return;
    activeIndex = Math.max(0, Math.min(index, buttons.length - 1));
    buttons.forEach((button, i) => {
      const active = i === activeIndex;
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.classList.toggle("bg-[#eef3f8]", active);
    });
    const active = buttons[activeIndex];
    input.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  }

  function showRetry(message) {
    select.replaceChildren(new Option("Choose your institution", ""));
    select.disabled = true;
    input.disabled = true;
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
        const error = new Error(payload?.message || "The institution service returned HTTP " + response.status + ".");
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
    input.disabled = true;
    input.placeholder = "Loading the official institution register…";
    listbox.replaceChildren();
    closeList();
    setNote("Loading the official institution register…", "loading");

    let lastError;
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          institutions = await requestRegister();
          select.replaceChildren(new Option("Choose your institution", ""));
          select.disabled = false;
          input.disabled = false;
          input.placeholder = "Start typing your institution name…";
          setNote("Type your university or college name, then select the exact match from the results.", "ready");
          const retryButton = document.getElementById("retry-institution-register");
          if (retryButton) retryButton.hidden = true;
          if (selectedName && select.value) input.value = selectedName;
          requestInProgress = false;
          return;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 650 * (attempt + 1)));
        }
      }
      const detail = lastError?.name === "AbortError"
        ? "The institution service timed out."
        : lastError?.status === 404
          ? "This deployment does not yet have the institution-register API. Deploy the latest application release."
          : lastError?.status >= 500
            ? "The institution service is temporarily unavailable (server error)."
            : lastError?.message || "A network error prevented the institution register from loading.";
      showRetry(detail + " Please retry in a moment. If the problem continues, contact Meza support.");
      console.error("[Meza] Institution register load failed:", lastError);
    } finally {
      requestInProgress = false;
      const registerReady = institutions.length > 0;
      select.disabled = !registerReady;
      input.disabled = !registerReady;
      const retryButton = document.getElementById("retry-institution-register");
      if (retryButton) {
        retryButton.disabled = false;
        retryButton.textContent = "Retry loading institutions";
      }
    }
  }

  input.addEventListener("focus", () => {
    if (!select.value) render(input.value);
  });
  input.addEventListener("input", () => {
    if (select.value && input.value.trim() !== selectedName) {
      select.replaceChildren(new Option("Choose your institution", ""));
      selectedName = "";
      delete input.dataset.selectedInstitutionCode;
      delete input.dataset.selectedInstitutionName;
      input.removeAttribute("aria-valuetext");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (!select.value) {
      delete input.dataset.selectedInstitutionCode;
      delete input.dataset.selectedInstitutionName;
      input.removeAttribute("aria-valuetext");
    }
    render(input.value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openList();
      setActive(activeIndex + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(activeIndex < 0 ? 0 : activeIndex - 1);
    } else if (event.key === "Enter" && !listbox.classList.contains("hidden")) {
      event.preventDefault();
      const active = listbox.querySelectorAll('button[role="option"]')[activeIndex];
      if (active) active.click();
    } else if (event.key === "Escape") {
      closeList();
    }
  });
  // Do not let the input's blur race the suggestion click. Pointer selection below
  // keeps focus on the search field until the option's click handler has run.
  listbox.addEventListener("pointerdown", (event) => {
    const optionButton = event.target.closest?.('button[role="option"]');
    if (optionButton && listbox.contains(optionButton)) event.preventDefault();
  });
  input.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (listbox.contains(document.activeElement)) return;
      closeList();
    }, 180);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!listbox.contains(event.target) && event.target !== input) closeList();
  });
  select.addEventListener("change", () => {
    const option = select.selectedOptions?.[0];
    const manualButton = document.getElementById("manual-institution-review-button");
    if (manualButton) manualButton.classList.add("hidden");
    if (!option?.value) {
      setNote("Choose your institution to check its approved student-email domain.", "");
      return;
    }
    const item = institutions.find((entry) => entry.code === option.value);
    if (!item) return;
    const hasDomain = Boolean(item.institutional_email_enabled);
    setNote(
      hasDomain
        ? item.name + " selected. This institution has an approved email domain; your address will be checked before verification is sent."
        : item.name + " selected, but Meza does not yet have a verified institutional email domain for it. Use the assisted verification route or contact support.",
      hasDomain ? "ready" : "unavailable"
    );
  });

  window.restoreMezaInstitutionSelection = async function (institutionCode) {
    const target = String(institutionCode || "").trim();
    if (!target) return false;

    for (let attempt = 0; attempt < 120 && institutions.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const item = institutions.find((entry) => entry.code === target);
    if (!item) return false;
    selectInstitution(item);
    return true;
  };

  load(false);
})();
