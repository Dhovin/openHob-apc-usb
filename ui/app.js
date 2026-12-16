// openHop APC UPS Dashboard Application
(function () {
  "use strict";

  const RUNTIME_API = "/api/plugins/runtime?id=openhop.apcups";
  const SETTINGS_API = "/api/plugins/settings?id=openhop.apcups";
  const POLL_INTERVAL_MS = 2500;

  // DOM Elements
  const elStatusBadge = document.getElementById("status-badge");
  const elUpsModel = document.getElementById("ups-model");
  const elMeshDot = document.getElementById("mesh-dot");
  const elMeshLabel = document.getElementById("mesh-label");
  const elBatteryCharge = document.getElementById("battery-charge");
  const elProgressBar = document.getElementById("progress-bar");
  const elTimeLeft = document.getElementById("time-left");
  const elLineVoltage = document.getElementById("line-voltage");
  const elLoadPct = document.getElementById("load-pct");
  const elBatteryVoltage = document.getElementById("battery-voltage");
  const elInternalTemp = document.getElementById("internal-temp");
  const elEventsBody = document.getElementById("events-body");
  const elDriverType = document.getElementById("driver-type");

  // Recipient elements
  const elRecipientBadge = document.getElementById("recipient-badge");
  const elRecipientsList = document.getElementById("recipients-list");
  const elUnsavedIndicator = document.getElementById("unsaved-indicator");
  const elContactCombobox = document.getElementById("contact-combobox");
  const elContactSearch = document.getElementById("contact-search");
  const elContactToggleBtn = document.getElementById("contact-toggle-btn");
  const elContactListbox = document.getElementById("contact-listbox");
  const elContactFilterHint = document.getElementById("contact-filter-hint");
  const elRecipientPubkey = document.getElementById("recipient-pubkey");
  const elRecipientLabel = document.getElementById("recipient-label");
  const elAddRecipientBtn = document.getElementById("add-recipient-btn");
  const elSaveRecipientBtn = document.getElementById("save-recipient-btn");
  const elTestDmBtn = document.getElementById("test-dm-btn");
  const elZeroHopAdvertBtn = document.getElementById("zero-hop-advert-btn");
  const elRecipientFeedback = document.getElementById("recipient-feedback");

  // Multi-recipient & combobox state
  const ALLOWED_TEXT_TYPES = new Set(["chat", "companion", "contact", "client", "user", "adv_type_chat"]);
  let allContacts = [];
  let filteredContacts = [];
  let activeOptionIndex = -1;
  let isListboxOpen = false;
  let savedRecipients = [];
  let stagedRecipients = [];
  let recipientsHydrated = false;
  let isDirty = false;
  let feedbackTimerId = null;

  function shortPubkey(pubkey) {
    const pk = String(pubkey || "").trim();
    return pk.length > 12 ? `${pk.slice(0, 12)}...` : pk;
  }

  function isValidHexPubkey(pubkey) {
    const pk = String(pubkey || "").trim().toLowerCase();
    return /^[0-9a-f]+$/.test(pk) && pk.length >= 12;
  }

  /**
   * Keep strictly MeshCore chat/companion contacts (type 1 / ADV_TYPE_CHAT).
   * Excludes repeaters (2), room servers (3), sensors (4), and unknown nodes (0).
   */
  function isChatContact(contact) {
    if (!contact || typeof contact !== "object") return false;
    const rawKey = String(contact.public_key || contact.pubkey || "").trim();
    if (!rawKey) return false;

    if (contact.is_repeater || contact.is_room || contact.is_room_server || contact.is_sensor) {
      return false;
    }

    const rawType = contact.type ?? contact.contact_type ?? contact.adv_type ?? contact.node_type ?? contact.role;
    if (rawType === undefined || rawType === null || rawType === "") {
      return false;
    }

    if (typeof rawType === "number" || /^\d+$/.test(String(rawType).trim())) {
      return Number(rawType) === 1;
    }

    const normalized = String(rawType).trim().toLowerCase();
    if (
      normalized.includes("repeater") ||
      normalized.includes("sensor") ||
      normalized.includes("room") ||
      normalized.includes("server") ||
      normalized === "none" ||
      normalized === "unknown"
    ) {
      return false;
    }

    return ALLOWED_TEXT_TYPES.has(normalized);
  }

  function filterContacts(contacts, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return contacts.slice();
    return contacts.filter((c) => {
      const name = String(c.name || "").toLowerCase();
      const pk = String(c.public_key || "").toLowerCase();
      return name.includes(q) || pk.includes(q);
    });
  }

  function normalizeRecipients(list) {
    if (!Array.isArray(list)) return [];
    const result = [];
    const prefixIndex = new Map();

    for (const item of list) {
      let rawPk = "";
      let rawName = null;
      if (typeof item === "string") {
        rawPk = item;
      } else if (item && typeof item === "object") {
        rawPk = item.pubkey ?? item.public_key ?? "";
        rawName = item.name ?? null;
      }
      const pk = String(rawPk || "").trim().toLowerCase();
      if (!isValidHexPubkey(pk)) continue;
      const name = rawName !== null && rawName !== undefined ? (String(rawName).trim() || null) : null;
      const prefix = pk.slice(0, 12);

      if (prefixIndex.has(prefix)) {
        const idx = prefixIndex.get(prefix);
        const existing = result[idx];
        result[idx] = {
          pubkey: pk.length > existing.pubkey.length ? pk : existing.pubkey,
          name: existing.name || name,
        };
      } else {
        prefixIndex.set(prefix, result.length);
        result.push({ pubkey: pk, name });
      }
    }

    return result;
  }

  function extractRecipientsFromConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return [];
    if (Array.isArray(cfg.direct_recipients) && cfg.direct_recipients.length > 0) {
      return normalizeRecipients(cfg.direct_recipients);
    }
    if (cfg.direct_recipient_pubkey) {
      return normalizeRecipients([
        { pubkey: cfg.direct_recipient_pubkey, name: cfg.direct_recipient_name || null },
      ]);
    }
    return [];
  }

  function buildZeroHopAdvertFrame() {
    // Frame: '<' (0x3c), 2-byte LE length (1, 0), CMD_SEND_SELF_ADVERT (0x07)
    return new Uint8Array([0x3c, 0x01, 0x00, 0x07]);
  }

  function parseFrameResponseCode(buffer) {
    if (!(buffer instanceof Uint8Array)) return null;
    let offset = 0;
    while (offset < buffer.length) {
      if (buffer[offset] !== 0x3e) {
        offset += 1;
        continue;
      }
      if (offset + 3 > buffer.length) {
        return null;
      }
      const length = buffer[offset + 1] | (buffer[offset + 2] << 8);
      if (offset + 3 + length > buffer.length) {
        return null;
      }
      if (length > 0) {
        const code = buffer[offset + 3];
        if (code === 0 || code === 1) {
          const errCode = length > 1 ? buffer[offset + 4] : null;
          return { code, errCode, consumed: offset + 3 + length };
        }
      }
      offset += 3 + length;
    }
    return null;
  }

  if (typeof window !== "undefined") {
    window.__openHopApcUpsHelpers = Object.freeze({
      isChatContact,
      filterContacts,
      normalizeRecipients,
      buildZeroHopAdvertFrame,
      parseFrameResponseCode,
    });
  }

  // Notice banner elements
  const elNoticeBanner = document.getElementById("notice-banner");
  const elNoticeIcon = document.getElementById("notice-icon");
  const elNoticeTitle = document.getElementById("notice-title");
  const elNoticeMsg = document.getElementById("notice-msg");
  const elNoticeCmdBox = document.getElementById("notice-cmd-box");
  const elNoticeCmd = document.getElementById("notice-cmd");
  const elCopyCmdBtn = document.getElementById("copy-cmd-btn");

  function formatTime(timestamp) {
    if (!timestamp) return "-";
    const d = new Date(timestamp * 1000);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function getJwtToken() {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const queryToken = urlParams.get("token");
      if (queryToken) {
        window.localStorage.setItem("pymc_jwt_token", queryToken);
        return queryToken;
      }
      if (window.localStorage.getItem("pymc_jwt_token")) {
        return window.localStorage.getItem("pymc_jwt_token");
      }
      if (window.localStorage.getItem("token")) {
        return window.localStorage.getItem("token");
      }
      if (window.sessionStorage.getItem("pymc_jwt_token")) {
        return window.sessionStorage.getItem("pymc_jwt_token");
      }
      if (window.parent && window.parent.localStorage) {
        return window.parent.localStorage.getItem("pymc_jwt_token") || "";
      }
    } catch (_) {}
    return "";
  }

  async function apiFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set("Accept", "application/json");
    const token = getJwtToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
    return fetch(url, { ...options, headers, cache: "no-store" });
  }

  function showNotice(title, message, isWarn = false, cmd = null) {
    if (!elNoticeBanner) return;
    elNoticeBanner.classList.remove("hidden", "warn", "error");
    if (isWarn) elNoticeBanner.classList.add("warn");
    if (elNoticeIcon) elNoticeIcon.textContent = isWarn ? "⚠️" : "ℹ️";
    if (elNoticeTitle) elNoticeTitle.textContent = title;
    if (elNoticeMsg) elNoticeMsg.textContent = message;

    if (cmd && elNoticeCmdBox && elNoticeCmd) {
      elNoticeCmd.textContent = cmd;
      elNoticeCmdBox.classList.remove("hidden");
    } else if (elNoticeCmdBox) {
      elNoticeCmdBox.classList.add("hidden");
    }
  }

  function hideNotice() {
    if (elNoticeBanner) elNoticeBanner.classList.add("hidden");
  }

  function updateStatusBadge(statusEnum, rawStatus) {
    elStatusBadge.className = "badge";
    const s = (statusEnum || "UNKNOWN").toUpperCase();

    if (s === "ONLINE" || s.includes("ONLINE")) {
      elStatusBadge.textContent = "Online";
      elStatusBadge.classList.add("online");
    } else if (s === "ON_BATTERY" || s.includes("ONBATT")) {
      elStatusBadge.textContent = "On Battery";
      elStatusBadge.classList.add("on-battery");
    } else if (s === "LOW_BATTERY" || s.includes("LOWBATT")) {
      elStatusBadge.textContent = "Low Battery";
      elStatusBadge.classList.add("low-battery");
    } else {
      elStatusBadge.textContent = rawStatus || "Offline";
      elStatusBadge.classList.add("offline");
    }
  }

  function updateBatteryUI(chargePct, minutesLeft) {
    const charge = Math.round(chargePct || 0);
    elBatteryCharge.textContent = `${charge}%`;
    elProgressBar.style.width = `${Math.min(100, Math.max(0, charge))}%`;

    elBatteryCharge.className = "charge-value";
    elProgressBar.style.backgroundColor = "var(--accent-green)";

    if (charge <= 20) {
      elBatteryCharge.classList.add("critical");
      elProgressBar.style.backgroundColor = "var(--accent-red)";
    } else if (charge <= 35) {
      elBatteryCharge.classList.add("warning");
      elProgressBar.style.backgroundColor = "var(--accent-yellow)";
    }

    if (minutesLeft !== undefined && minutesLeft !== null && minutesLeft >= 0) {
      if (minutesLeft >= 120) {
        const hrs = Math.floor(minutesLeft / 60);
        const mins = Math.round(minutesLeft % 60);
        elTimeLeft.textContent = `${hrs}h ${mins}m`;
      } else {
        elTimeLeft.textContent = `${Math.round(minutesLeft)} min`;
      }
    } else {
      elTimeLeft.textContent = "-- min";
    }
  }

  function updateEvents(events) {
    if (!elEventsBody) return;
    const rows = [];

    if (!events || events.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 4;
      td.className = "empty-state";
      td.textContent = "No power events recorded yet";
      tr.appendChild(td);
      rows.push(tr);
      elEventsBody.replaceChildren(...rows);
      return;
    }

    for (const ev of events.slice(-10).reverse()) {
      const tr = document.createElement("tr");

      const tdTime = document.createElement("td");
      tdTime.textContent = formatTime(ev.timestamp);

      const tdEvent = document.createElement("td");
      const strong = document.createElement("strong");
      strong.textContent = (ev.event || "").replace("_", " ").toUpperCase();
      tdEvent.appendChild(strong);

      const tdMsg = document.createElement("td");
      tdMsg.textContent = ev.message || "-";

      const tdBatt = document.createElement("td");
      tdBatt.textContent = ev.battery_pct !== undefined && ev.battery_pct !== null ? `${ev.battery_pct}%` : "-";

      tr.append(tdTime, tdEvent, tdMsg, tdBatt);
      rows.push(tr);
    }

    elEventsBody.replaceChildren(...rows);
  }

  async function fetchTelemetry() {
    try {
      // 1. Query runtime endpoint
      const resp = await apiFetch(RUNTIME_API);

      if (resp.status === 401) {
        showNotice(
          "Dashboard Authentication Required",
          "Your openHop session has expired or requires authentication. Please log in to the openHop Repeater web interface and launch the plugin from the Plugins manager.",
          true
        );
        elStatusBadge.textContent = "Auth Required";
        elStatusBadge.className = "badge offline";
        return;
      }

      let payload = null;
      if (resp.ok) {
        const json = await resp.json();
        // openHop manager returns { id, exists, runtime: { ... } }
        if (json && json.runtime && json.runtime.ups) {
          payload = json.runtime;
        } else if (json && json.ups) {
          payload = json;
        }
      }

      // 2. Fallback to settings endpoint if runtime endpoint has not initialized yet
      if (!payload) {
        const settingsResp = await apiFetch(SETTINGS_API);
        if (settingsResp.ok) {
          const sJson = await settingsResp.json();
          const cfg = (sJson && sJson.config) ? sJson.config : sJson;
          if (cfg && cfg._runtime && cfg._runtime.ups) {
            payload = cfg._runtime;
          }
        }
      }

      if (payload) {
        render(payload);
      }
    } catch (err) {
      console.debug("Runtime API poll error:", err.message);
    }
  }

  function render(data) {
    if (!data) return;

    // MeshCore indicator
    if (data.meshcore && data.meshcore.enabled) {
      if (data.meshcore.connected) {
        elMeshDot.classList.add("connected");
        const namePart = data.meshcore.node_name ? `: ${data.meshcore.node_name}` : "";
        elMeshLabel.textContent = `MeshCore${namePart} (Port ${data.meshcore.port})`;
      } else {
        elMeshDot.classList.remove("connected");
        elMeshLabel.textContent = "MeshCore Disconnected (Radio Optional)";
      }
    } else {
      elMeshDot.classList.remove("connected");
      elMeshLabel.textContent = "Radio Alerts Disabled";
    }

    const ups = data.ups;
    if (ups) {
      elUpsModel.textContent = ups.model || "APC UPS";
      updateStatusBadge(ups.status_enum, ups.status);
      updateBatteryUI(ups.battery_charge_pct, ups.time_left_minutes);

      elLineVoltage.textContent = (ups.line_voltage !== null && ups.line_voltage !== undefined && ups.line_voltage > 0)
        ? `${ups.line_voltage.toFixed(1)} V`
        : "N/A";
      elLoadPct.textContent = (ups.load_pct !== null && ups.load_pct !== undefined && ups.load_pct >= 0)
        ? `${ups.load_pct.toFixed(1)}%`
        : "--%";
      elBatteryVoltage.textContent = (ups.battery_voltage !== null && ups.battery_voltage !== undefined && ups.battery_voltage > 0)
        ? `${ups.battery_voltage.toFixed(1)} V`
        : "-- V";
      elInternalTemp.textContent = (ups.internal_temp_c !== null && ups.internal_temp_c !== undefined && ups.internal_temp_c > 0)
        ? `${ups.internal_temp_c.toFixed(1)} C`
        : "N/A";

      const driverMode = (ups.driver_type || "auto").toUpperCase();
      elDriverType.textContent = driverMode;

      // Turnkey helper guidance: if connected only via Direct USB sysfs and NIS is not connected yet
      const apcupsdInfo = data.apcupsd || {};
      if (!apcupsdInfo.nis_connected && (driverMode.includes("USB") || driverMode === "AUTO")) {
        const cmd = apcupsdInfo.command || "sudo apt update && sudo apt install -y apcupsd && sudo sed -i 's/ISCONFIGURED=no/ISCONFIGURED=yes/' /etc/default/apcupsd && sudo systemctl restart apcupsd";
        showNotice(
          "APC Back-UPS Hardware Detected on USB",
          "Your Back-UPS ES 600M1 was detected on USB! To unlock real-time battery % and electrical stats, ensure apcupsd is installed and active on your repeater host:",
          false,
          cmd
        );
      } else {
        hideNotice();
      }
    }

    updateEvents(data.events);

    // Direct recipient status (never clobber staged/hydrated user edits)
    if (data.meshcore) {
      const runtimeRecipients = extractRecipientsFromConfig(data.meshcore);
      updateRecipientBadge(runtimeRecipients);
      if (!recipientsHydrated && !isDirty && runtimeRecipients.length > 0) {
        savedRecipients = runtimeRecipients;
        stagedRecipients = runtimeRecipients.map((r) => ({ ...r }));
        recipientsHydrated = true;
        renderRecipientsList();
        if (isListboxOpen) {
          renderContactOptions();
        }
      }
    }
  }

  function showFeedback(msg, isSuccess = true) {
    if (!elRecipientFeedback) return;
    if (feedbackTimerId) {
      clearTimeout(feedbackTimerId);
    }
    elRecipientFeedback.textContent = msg;
    elRecipientFeedback.className = `action-feedback ${isSuccess ? "success" : "error"}`;
    elRecipientFeedback.classList.remove("hidden");
    feedbackTimerId = setTimeout(() => {
      if (elRecipientFeedback) {
        elRecipientFeedback.classList.add("hidden");
      }
    }, 4500);
  }

  function updateRecipientBadge(recipients) {
    if (!elRecipientBadge) return;
    if (!recipients || recipients.length === 0) {
      elRecipientBadge.textContent = "No Recipients (Alerts Muted)";
      elRecipientBadge.className = "badge offline";
      return;
    }
    if (recipients.length === 1) {
      const first = recipients[0];
      elRecipientBadge.textContent = `Encrypted to ${first.name || shortPubkey(first.pubkey)}`;
      elRecipientBadge.className = "badge online";
      return;
    }
    elRecipientBadge.textContent = `Encrypted to ${recipients.length} Recipients`;
    elRecipientBadge.className = "badge online";
  }

  function updateDirtyIndicator() {
    if (!elUnsavedIndicator) return;
    if (isDirty) {
      elUnsavedIndicator.classList.remove("hidden");
    } else {
      elUnsavedIndicator.classList.add("hidden");
    }
  }

  function hasRecipientPrefix(pubkey) {
    const prefix = String(pubkey || "").trim().toLowerCase().slice(0, 12);
    if (prefix.length < 12) return false;
    return stagedRecipients.some((r) => r.pubkey.slice(0, 12) === prefix);
  }

  function renderRecipientsList() {
    if (!elRecipientsList) return;
    updateDirtyIndicator();

    if (stagedRecipients.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "recipients-empty";
      emptyLi.textContent = "No alert recipients configured. Search contacts below or enter a hex public key.";
      elRecipientsList.replaceChildren(emptyLi);
      return;
    }

    const items = stagedRecipients.map((recipient, index) => {
      const li = document.createElement("li");
      li.className = "recipient-item";

      const meta = document.createElement("div");
      meta.className = "recipient-item-meta";

      const nameSpan = document.createElement("span");
      nameSpan.className = "recipient-item-name";
      nameSpan.textContent = recipient.name || "Unnamed Contact";

      const keySpan = document.createElement("code");
      keySpan.className = "recipient-item-key";
      keySpan.textContent = shortPubkey(recipient.pubkey);
      keySpan.title = recipient.pubkey;

      meta.append(nameSpan, keySpan);

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "btn-remove";
      removeBtn.textContent = "Remove";
      removeBtn.setAttribute(
        "aria-label",
        `Remove ${recipient.name || shortPubkey(recipient.pubkey)}`
      );
      removeBtn.addEventListener("click", () => {
        removeRecipientAt(index);
      });

      li.append(meta, removeBtn);
      return li;
    });

    elRecipientsList.replaceChildren(...items);
  }

  function addRecipient(pubkey, name) {
    const pk = String(pubkey || "").trim().toLowerCase();
    const cleanName = name !== null && name !== undefined ? (String(name).trim() || null) : null;

    if (!isValidHexPubkey(pk)) {
      showFeedback("Recipient pubkey must be at least 12 hex characters (6 bytes)", false);
      return false;
    }

    if (hasRecipientPrefix(pk)) {
      showFeedback("This recipient is already in the alert list (matching 6-byte prefix)", false);
      return false;
    }

    stagedRecipients.push({ pubkey: pk, name: cleanName });
    isDirty = true;
    renderRecipientsList();
    if (isListboxOpen) {
      renderContactOptions();
    }
    return true;
  }

  function removeRecipientAt(index) {
    if (index < 0 || index >= stagedRecipients.length) return;
    stagedRecipients.splice(index, 1);
    isDirty = true;
    renderRecipientsList();
    if (isListboxOpen) {
      renderContactOptions();
    }
  }

  async function loadSavedRecipients() {
    try {
      const resp = await apiFetch(SETTINGS_API);
      if (!resp.ok) return;
      const sJson = await resp.json();
      const cfg = sJson && sJson.config ? sJson.config : sJson;
      const initial = extractRecipientsFromConfig(cfg);
      savedRecipients = initial;
      if (!isDirty) {
        stagedRecipients = initial.map((r) => ({ ...r }));
        recipientsHydrated = true;
        renderRecipientsList();
        updateRecipientBadge(savedRecipients);
      }
    } catch (_) {}
  }

  function setListboxOpen(open) {
    if (!elContactListbox || !elContactSearch) return;
    isListboxOpen = Boolean(open);
    elContactSearch.setAttribute("aria-expanded", isListboxOpen ? "true" : "false");
    if (isListboxOpen) {
      elContactListbox.classList.remove("hidden");
      renderContactOptions();
    } else {
      elContactListbox.classList.add("hidden");
      activeOptionIndex = -1;
      elContactSearch.removeAttribute("aria-activedescendant");
    }
  }

  function setActiveOption(index) {
    if (!elContactListbox || !elContactSearch) return;
    const optionEls = elContactListbox.querySelectorAll('[role="option"]');
    if (optionEls.length === 0) {
      activeOptionIndex = -1;
      elContactSearch.removeAttribute("aria-activedescendant");
      return;
    }

    const bounded = ((index % optionEls.length) + optionEls.length) % optionEls.length;
    activeOptionIndex = bounded;

    optionEls.forEach((opt, i) => {
      const isSelected = i === bounded;
      opt.classList.toggle("active", isSelected);
      opt.setAttribute("aria-selected", isSelected ? "true" : "false");
    });

    const activeEl = optionEls[bounded];
    if (activeEl) {
      elContactSearch.setAttribute("aria-activedescendant", activeEl.id);
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }

  function selectContact(contact) {
    if (!contact) return;
    const added = addRecipient(contact.public_key, contact.name);
    if (added) {
      showFeedback(`Added ${contact.name || shortPubkey(contact.public_key)} — click Save Recipients to apply`, true);
    }
    if (elContactSearch) {
      elContactSearch.value = "";
    }
    setListboxOpen(false);
  }

  function renderContactOptions() {
    if (!elContactListbox) return;
    const query = elContactSearch ? elContactSearch.value : "";
    filteredContacts = filterContacts(allContacts, query);
    activeOptionIndex = -1;
    if (elContactSearch) {
      elContactSearch.removeAttribute("aria-activedescendant");
    }

    if (allContacts.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "combobox-empty";
      emptyLi.textContent = "No MeshCore contacts loaded (enter hex key below)";
      elContactListbox.replaceChildren(emptyLi);
      return;
    }

    if (filteredContacts.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.className = "combobox-empty";
      emptyLi.textContent = `No contacts matching "${query.trim()}"`;
      elContactListbox.replaceChildren(emptyLi);
      return;
    }

    const items = filteredContacts.map((contact, idx) => {
      const li = document.createElement("li");
      const alreadyAdded = hasRecipientPrefix(contact.public_key);
      li.id = `contact-opt-${idx}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", "false");
      li.className = alreadyAdded ? "combobox-option added" : "combobox-option";

      const mainWrap = document.createElement("div");
      mainWrap.className = "combobox-option-main";

      const nameSpan = document.createElement("span");
      nameSpan.className = "combobox-option-name";
      nameSpan.textContent = contact.name || "Unknown Contact";

      const keySpan = document.createElement("code");
      keySpan.className = "combobox-option-key";
      keySpan.textContent = shortPubkey(contact.public_key);

      mainWrap.append(nameSpan, keySpan);
      li.appendChild(mainWrap);

      if (alreadyAdded) {
        const badgeSpan = document.createElement("span");
        badgeSpan.className = "combobox-option-badge";
        badgeSpan.textContent = "Added";
        li.appendChild(badgeSpan);
      }

      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
      });
      li.addEventListener("click", () => {
        selectContact(contact);
      });

      return li;
    });

    elContactListbox.replaceChildren(...items);
  }

  function updateContactHint(text) {
    if (elContactFilterHint) {
      elContactFilterHint.textContent = text;
    }
  }

  async function loadContacts() {
    if (!elContactSearch) return;
    try {
      let resp = await apiFetch("/api/companion/contacts");
      if (!resp.ok) {
        resp = await apiFetch("/api/contacts");
      }
      if (!resp.ok) {
        allContacts = [];
        updateContactHint("No companion contacts loaded (enter hex public key below).");
        return;
      }

      const res = await resp.json();
      const rawContacts = Array.isArray(res)
        ? res
        : res && Array.isArray(res.data)
          ? res.data
          : res && Array.isArray(res.contacts)
            ? res.contacts
            : [];

      const deduped = [];
      const seenKeys = new Set();
      for (const c of rawContacts) {
        if (!isChatContact(c)) continue;
        const pk = String(c.public_key || c.pubkey || "").trim().toLowerCase();
        if (!pk || seenKeys.has(pk)) continue;
        seenKeys.add(pk);
        deduped.push({
          public_key: pk,
          name: String(c.name || c.node_name || "Unknown").trim() || "Unknown",
        });
      }

      deduped.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      allContacts = deduped;

      const excludedCount = Math.max(0, rawContacts.length - allContacts.length);
      if (rawContacts.length === 0) {
        updateContactHint("No contacts found in MeshCore (enter hex public key below).");
      } else if (allContacts.length === 0) {
        updateContactHint(`0 chat contacts available (${excludedCount} repeaters, sensors & room servers hidden).`);
      } else if (excludedCount > 0) {
        updateContactHint(
          `${allContacts.length} contact${allContacts.length === 1 ? "" : "s"} available (${excludedCount} repeaters, sensors & room servers hidden).`
        );
      } else {
        updateContactHint(`${allContacts.length} contact${allContacts.length === 1 ? "" : "s"} available.`);
      }

      if (isListboxOpen) {
        renderContactOptions();
      }
    } catch (_) {
      allContacts = [];
      updateContactHint("Unable to load companion contacts (enter hex public key below).");
    }
  }

  // Searchable combobox events
  if (elContactSearch) {
    elContactSearch.addEventListener("focus", () => {
      setListboxOpen(true);
    });

    elContactSearch.addEventListener("input", () => {
      setListboxOpen(true);
    });

    elContactSearch.addEventListener("keydown", (e) => {
      if (e.isComposing) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!isListboxOpen) {
          setListboxOpen(true);
        }
        setActiveOption(activeOptionIndex + 1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (!isListboxOpen) {
          setListboxOpen(true);
        }
        setActiveOption(activeOptionIndex <= 0 ? filteredContacts.length - 1 : activeOptionIndex - 1);
      } else if (e.key === "Enter") {
        if (isListboxOpen && filteredContacts.length > 0) {
          e.preventDefault();
          const targetIdx = activeOptionIndex >= 0 ? activeOptionIndex : 0;
          if (activeOptionIndex >= 0 || filteredContacts.length === 1) {
            selectContact(filteredContacts[targetIdx]);
          }
        }
      } else if (e.key === "Escape") {
        if (isListboxOpen) {
          e.preventDefault();
          setListboxOpen(false);
        } else if (elContactSearch.value) {
          e.preventDefault();
          elContactSearch.value = "";
        }
      }
    });
  }

  if (elContactToggleBtn) {
    elContactToggleBtn.addEventListener("click", () => {
      if (isListboxOpen) {
        setListboxOpen(false);
      } else {
        setListboxOpen(true);
        if (elContactSearch) elContactSearch.focus();
      }
    });
  }

  document.addEventListener("pointerdown", (e) => {
    if (isListboxOpen && elContactCombobox && !elContactCombobox.contains(e.target)) {
      setListboxOpen(false);
    }
  });

  // Manual "+ Add Recipient" handler
  function commitPendingManualInput() {
    const rawPubkey = elRecipientPubkey ? elRecipientPubkey.value.trim().toLowerCase() : "";
    const rawName = elRecipientLabel ? elRecipientLabel.value.trim() : "";
    if (!rawPubkey) {
      return { hadInput: false, ok: true };
    }
    const ok = addRecipient(rawPubkey, rawName || null);
    if (ok) {
      if (elRecipientPubkey) elRecipientPubkey.value = "";
      if (elRecipientLabel) elRecipientLabel.value = "";
    }
    return { hadInput: true, ok };
  }

  if (elAddRecipientBtn) {
    elAddRecipientBtn.addEventListener("click", () => {
      const pubkey = elRecipientPubkey ? elRecipientPubkey.value.trim().toLowerCase() : "";
      if (!pubkey) {
        showFeedback("Enter a recipient public key (at least 12 hex characters) first", false);
        if (elRecipientPubkey) elRecipientPubkey.focus();
        return;
      }
      const res = commitPendingManualInput();
      if (res.ok) {
        showFeedback("Recipient added to list — click Save Recipients to apply", true);
      }
    });
  }

  // Save recipients button handler
  if (elSaveRecipientBtn) {
    elSaveRecipientBtn.addEventListener("click", async () => {
      const pending = commitPendingManualInput();
      if (pending.hadInput && !pending.ok) {
        return;
      }

      const payloadRecipients = normalizeRecipients(stagedRecipients);
      const primary = payloadRecipients.length > 0 ? payloadRecipients[0] : null;

      elSaveRecipientBtn.disabled = true;
      showFeedback("Saving recipients...", true);

      try {
        let currentCfg = {};
        const getResp = await apiFetch(SETTINGS_API);
        if (getResp.ok) {
          const sJson = await getResp.json();
          currentCfg = sJson && sJson.config ? sJson.config : sJson;
        }

        currentCfg.direct_recipients = payloadRecipients.map((r) => ({
          pubkey: r.pubkey,
          name: r.name || null,
        }));
        currentCfg.direct_recipient_pubkey = primary ? primary.pubkey : null;
        currentCfg.direct_recipient_name = primary ? primary.name || null : null;
        currentCfg.telemetry_beacon_interval_seconds = 0; // ensure routine hourly beacons are silenced
        delete currentCfg._runtime;
        delete currentCfg.pending_commands;

        const postResp = await apiFetch("/api/plugins/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "openhop.apcups",
            config: currentCfg,
            restart: true,
          }),
        });

        if (postResp.ok) {
          savedRecipients = payloadRecipients.map((r) => ({ ...r }));
          stagedRecipients = payloadRecipients.map((r) => ({ ...r }));
          recipientsHydrated = true;
          isDirty = false;
          renderRecipientsList();
          updateRecipientBadge(savedRecipients);
          showFeedback(
            payloadRecipients.length > 0
              ? `Saved ${payloadRecipients.length} encrypted recipient${payloadRecipients.length === 1 ? "" : "s"}!`
              : "All recipients cleared. Alerts muted.",
            true
          );
        } else {
          showFeedback("Failed to save recipients to openHop settings", false);
        }
      } catch (err) {
        showFeedback(`Save error: ${err.message}`, false);
      } finally {
        elSaveRecipientBtn.disabled = false;
      }
    });
  }

  // Test DM button handler (dispatches to all configured/staged recipients)
  if (elTestDmBtn) {
    elTestDmBtn.addEventListener("click", async () => {
      let targets = normalizeRecipients(stagedRecipients);
      const pendingPk = elRecipientPubkey ? elRecipientPubkey.value.trim().toLowerCase() : "";
      const pendingName = elRecipientLabel ? elRecipientLabel.value.trim() : "";

      if (targets.length === 0 && pendingPk) {
        if (!isValidHexPubkey(pendingPk)) {
          showFeedback("Recipient pubkey must be at least 12 hex characters (6 bytes)", false);
          return;
        }
        targets = [{ pubkey: pendingPk, name: pendingName || null }];
      }

      if (targets.length === 0) {
        showFeedback("Add at least one recipient before sending a test DM", false);
        return;
      }

      elTestDmBtn.disabled = true;
      showFeedback(
        `Transmitting test encrypted DM to ${targets.length} recipient${targets.length === 1 ? "" : "s"}...`,
        true
      );

      const succeeded = [];
      const failed = [];

      try {
        for (const target of targets) {
          const displayName = target.name || shortPubkey(target.pubkey);
          const testText = `[UPS TEST] Encrypted alert test from openHop APC UPS Monitor to ${displayName}. Power alerts are configured!`;
          try {
            const resp = await apiFetch("/api/companion/send_text", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                pub_key: target.pubkey,
                text: testText,
              }),
            });
            if (resp.ok) {
              succeeded.push(displayName);
            } else {
              failed.push(displayName);
            }
          } catch (_) {
            failed.push(displayName);
          }
        }

        if (succeeded.length > 0 && failed.length === 0) {
          showFeedback(
            succeeded.length === 1
              ? `Encrypted test DM sent to ${succeeded[0]}!`
              : `Encrypted test DM sent to all ${succeeded.length} recipients!`,
            true
          );
        } else if (succeeded.length > 0 && failed.length > 0) {
          showFeedback(
            `Test DM sent to ${succeeded.join(", ")}; failed for ${failed.join(", ")}`,
            false
          );
        } else {
          showFeedback(`Test failed for ${failed.join(", ")} (Companion unreachable)`, false);
        }
      } finally {
        elTestDmBtn.disabled = false;
      }
    });
  }

  async function fetchCompanionInfo() {
    try {
      const resp = await apiFetch("/api/companion");
      if (!resp.ok) return null;
      const json = await resp.json();
      const items = Array.isArray(json)
        ? json
        : json && Array.isArray(json.data)
          ? json.data
          : [];
      if (items.length === 0) return null;
      const active =
        items.find((c) => c && c.companion_name && c.is_running !== false) ||
        items.find((c) => c && c.companion_name) ||
        items[0];
      if (!active || !active.companion_name) return null;
      return {
        companion_name: String(active.companion_name),
        node_name: active.node_name ? String(active.node_name) : String(active.companion_name),
        public_key: active.public_key ? String(active.public_key) : null,
      };
    } catch (_) {
      return null;
    }
  }

  async function fetchCompanionPacketStats(companionName) {
    try {
      const qs = companionName
        ? `?type=packets&companion_name=${encodeURIComponent(companionName)}`
        : "?type=packets";
      const resp = await apiFetch(`/api/companion/stats${qs}`);
      if (!resp.ok) return null;
      const json = await resp.json();
      const stats = json && json.data && typeof json.data === "object" ? json.data : json;
      return stats && typeof stats.direct_tx === "number" ? stats : null;
    } catch (_) {
      return null;
    }
  }

  function sendZeroHopAdvertViaWebSocket(companionName, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === "undefined") {
        reject(new Error("WebSocket not supported"));
        return;
      }

      const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const token = getJwtToken();
      const params = new URLSearchParams({ companion_name: companionName });
      if (token) {
        params.set("token", token);
      }
      const wsUrl = `${wsProto}//${window.location.host}/ws/companion_frame?${params.toString()}`;

      let ws = null;
      let settled = false;
      let rxBuffer = new Uint8Array(0);

      const cleanup = () => {
        clearTimeout(timerId);
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
          try {
            ws.close(1000, "done");
          } catch (_) {}
        }
      };

      const timerId = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error("WebSocket advert timed out"));
        }
      }, timeoutMs);

      try {
        ws = new WebSocket(wsUrl);
        ws.binaryType = "arraybuffer";
      } catch (err) {
        clearTimeout(timerId);
        reject(err);
        return;
      }

      const appendAndParse = (chunkBytes) => {
        const merged = new Uint8Array(rxBuffer.length + chunkBytes.length);
        merged.set(rxBuffer, 0);
        merged.set(chunkBytes, rxBuffer.length);
        rxBuffer = merged;

        const parsed = parseFrameResponseCode(rxBuffer);
        if (parsed && !settled) {
          settled = true;
          cleanup();
          resolve({ ok: parsed.code === 0, errCode: parsed.errCode });
        }
      };

      ws.addEventListener("open", () => {
        try {
          ws.send(buildZeroHopAdvertFrame());
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        }
      });

      ws.addEventListener("message", async (event) => {
        if (settled) return;
        try {
          if (event.data instanceof ArrayBuffer) {
            appendAndParse(new Uint8Array(event.data));
          } else if (typeof Blob !== "undefined" && event.data instanceof Blob) {
            const buf = await event.data.arrayBuffer();
            appendAndParse(new Uint8Array(buf));
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        }
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error("Companion frame WebSocket error"));
        }
      });

      ws.addEventListener("close", (ev) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(ev.reason || `Companion frame WebSocket closed (${ev.code})`));
        }
      });
    });
  }

  async function pollCommandResult(cmdId, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        let cmdResults = null;
        const runtimeResp = await apiFetch(RUNTIME_API);
        if (runtimeResp.ok) {
          const rJson = await runtimeResp.json();
          const rt = rJson && rJson.runtime ? rJson.runtime : rJson;
          if (rt && Array.isArray(rt.cmd_results)) {
            cmdResults = rt.cmd_results;
          }
        }
        if (!cmdResults) {
          const settingsResp = await apiFetch(SETTINGS_API);
          if (settingsResp.ok) {
            const sJson = await settingsResp.json();
            const cfg = sJson && sJson.config ? sJson.config : sJson;
            if (cfg && cfg._runtime && Array.isArray(cfg._runtime.cmd_results)) {
              cmdResults = cfg._runtime.cmd_results;
            }
          }
        }
        if (cmdResults) {
          const match = cmdResults.find((item) => item && item.id === cmdId);
          if (match) return match;
        }
      } catch (_) {}
    }
    return null;
  }

  // Zero-hop advert button handler (Primary: /ws/companion_frame; Fallback: Daemon Command Mailbox)
  if (elZeroHopAdvertBtn) {
    elZeroHopAdvertBtn.addEventListener("click", async () => {
      elZeroHopAdvertBtn.disabled = true;
      showFeedback("Sending zero-hop advert...", true);

      try {
        // 1. Primary path: direct WebSocket frame to openHop Companion Frame Proxy
        const companion = await fetchCompanionInfo();
        if (companion && companion.companion_name && typeof WebSocket !== "undefined") {
          try {
            const beforeStats = await fetchCompanionPacketStats(companion.companion_name);
            const wsRes = await sendZeroHopAdvertViaWebSocket(companion.companion_name, 6000);
            if (!wsRes.ok) {
              showFeedback(`Companion ${companion.node_name} rejected zero-hop advert`, false);
              return;
            }
            const afterStats = await fetchCompanionPacketStats(companion.companion_name);
            if (beforeStats && afterStats) {
              if (afterStats.direct_tx > beforeStats.direct_tx) {
                showFeedback(
                  `Zero-hop advert transmitted from ${companion.node_name} (direct TX #${afterStats.direct_tx})!`,
                  true
                );
              } else {
                showFeedback(
                  `Companion ${companion.node_name} returned OK, but direct TX count did not increase — check repeater TX mode`,
                  false
                );
              }
            } else {
              showFeedback(`Zero-hop advert sent from ${companion.node_name}!`, true);
            }
            return;
          } catch (wsErr) {
            console.debug("Direct WS zero-hop advert fallback to daemon mailbox:", wsErr.message);
          }
        }

        // 2. Fallback path: Plugin Daemon Command Mailbox
        const cmdId = `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        let currentCfg = {};
        const getResp = await apiFetch(SETTINGS_API);
        if (getResp.ok) {
          const sJson = await getResp.json();
          currentCfg = sJson && sJson.config ? sJson.config : sJson;
        }

        delete currentCfg._runtime;
        const existingQueue = Array.isArray(currentCfg.pending_commands)
          ? currentCfg.pending_commands.slice(-9)
          : [];
        existingQueue.push({
          id: cmdId,
          type: "send_zero_hop_advert",
          timestamp: Math.floor(Date.now() / 1000),
        });
        currentCfg.pending_commands = existingQueue;

        const postResp = await apiFetch("/api/plugins/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: "openhop.apcups",
            config: currentCfg,
            restart: false,
          }),
        });

        if (!postResp.ok) {
          showFeedback("Failed to queue zero-hop advert command", false);
          return;
        }

        const result = await pollCommandResult(cmdId, 10000);
        if (result) {
          showFeedback(result.message || (result.ok ? "Zero-hop advert sent!" : "Zero-hop advert failed"), Boolean(result.ok));
        } else {
          showFeedback("Zero-hop advert queued, but plugin daemon did not report back in time", false);
        }
      } catch (err) {
        showFeedback(`Zero-hop advert error: ${err.message}`, false);
      } finally {
        elZeroHopAdvertBtn.disabled = false;
      }
    });
  }

  // Setup command copy button
  if (elCopyCmdBtn) {
    elCopyCmdBtn.addEventListener("click", async () => {
      if (!elNoticeCmd) return;
      try {
        await navigator.clipboard.writeText(elNoticeCmd.textContent.trim());
        elCopyCmdBtn.textContent = "Copied!";
        setTimeout(() => {
          elCopyCmdBtn.textContent = "Copy";
        }, 2000);
      } catch (_) {
        elCopyCmdBtn.textContent = "Copied!";
        setTimeout(() => {
          elCopyCmdBtn.textContent = "Copy";
        }, 2000);
      }
    });
  }

  // Initial fetch and interval
  renderRecipientsList();
  fetchTelemetry();
  setInterval(fetchTelemetry, POLL_INTERVAL_MS);
  loadSavedRecipients();
  loadContacts();
})();
