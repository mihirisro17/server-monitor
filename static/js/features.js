/**
 * features.js — View Presets, Mounts Analysis Portal, Network Mesh,
 * Advanced journalctl/dmesg Log Explorer, Crash Analysis, SSH Users & Archives.
 */
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const esc = (v) =>
    String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function fmtBytes(b) {
    b = Number(b);
    if (!Number.isFinite(b) || b <= 0) return "0 B";
    const u = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    return (b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + " " + u[i];
  }

  function showDiagModal(title, htmlBody, htmlTitle = false) {
    const m = $("diag-output-modal");
    if (!m) return;
    const titleEl = $("diag-modal-title");
    if (titleEl) {
      if (htmlTitle) titleEl.innerHTML = title;
      else titleEl.textContent = title;
    }
    $("diag-modal-body").innerHTML = htmlBody;
    m.style.display = "flex";
    m.classList.add("show");
  }

  /* ═══════════════════════════════════════════════════════════════
     0. VIEW PRESETS (Per-User Isolated + Modal-Only ON/OFF Toggle)
  ═══════════════════════════════════════════════════════════════ */
  const PRESET_STORAGE_KEY = "activePresetId";
  const PRESET_ENABLED_KEY = "presetsEnabled";
  const PRESET_OWNER_KEY = "sm_preset_owner_key";
  let presetsList = [];
  let activePreset = null;
  let presetsEnabled = false;

  function getPresetOwnerKey() {
    let k = "";
    try {
      k = localStorage.getItem(PRESET_OWNER_KEY) || "";
      if (!k) {
        const rand =
          typeof crypto !== "undefined" && crypto.getRandomValues
            ? Array.from(crypto.getRandomValues(new Uint8Array(12)))
                .map((b) => b.toString(16).padStart(2, "0"))
                .join("")
            : `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
        k = `usr_${rand}`;
        localStorage.setItem(PRESET_OWNER_KEY, k);
      }
      if (typeof document !== "undefined") {
        document.cookie = `sm_owner=${encodeURIComponent(k)}; path=/; max-age=31536000; SameSite=Lax`;
      }
    } catch (_) {
      k = "usr_session";
    }
    return k;
  }

  function _presetHeaders(extra) {
    return Object.assign({ "X-Preset-Owner": getPresetOwnerKey() }, extra || {});
  }

  window.hasActivePreset = function (section) {
    if (!presetsEnabled || !activePreset) return false;
    if (!section) return true;
    return Array.isArray(activePreset.sections) && activePreset.sections.includes(section);
  };

  window.filterByActivePreset = function (items, section) {
    if (!Array.isArray(items) || !window.hasActivePreset(section)) return items || [];
    const ids = new Set((activePreset.server_ids || []).map(String));
    return items.filter((item) => {
      const aid = item.agent_id || item.id;
      return aid && ids.has(String(aid));
    });
  };

  function populatePresetSelect() {
    const sel = $("active-preset-select");
    if (sel) {
      sel.innerHTML =
        `<option value="">All Servers (${(window.currentServersData || []).length || "All"})</option>` +
        presetsList
          .map((p) => {
            const star = p.is_default ? " ★" : "";
            return `<option value="${esc(p.id)}" ${activePreset && activePreset.id === p.id ? "selected" : ""}>${esc(p.name)} (${(p.server_ids || []).length})${star}</option>`;
          })
          .join("");
    }
    const isOn = Boolean(presetsEnabled && activePreset);
    const toggleEl = $("pr-master-toggle");
    if (toggleEl) toggleEl.checked = isOn;
    const stateEl = $("pr-master-state");
    if (stateEl) stateEl.textContent = isOn ? `ON (${activePreset.name})` : "OFF";
    const pillEl = $("preset-status-pill");
    if (pillEl) {
      pillEl.textContent = isOn ? `ON: ${activePreset.name}` : "OFF";
      pillEl.className = isOn ? "preset-pill-on" : "preset-pill-off";
    }
    const bar = $("preset-bar");
    if (bar) bar.classList.toggle("preset-active", isOn);
  }

  function applyPresetObject(preset, navigateToLanding, enableFlag) {
    activePreset = preset || null;
    if (typeof enableFlag === "boolean") presetsEnabled = enableFlag && Boolean(activePreset);
    else presetsEnabled = Boolean(activePreset);
    try {
      if (activePreset) localStorage.setItem(PRESET_STORAGE_KEY, activePreset.id);
      else localStorage.removeItem(PRESET_STORAGE_KEY);
      localStorage.setItem(PRESET_ENABLED_KEY, presetsEnabled ? "1" : "0");
    } catch (_) {}
    populatePresetSelect();
    renderSavedPresetsList();
    if (typeof window.rerenderForPreset === "function") window.rerenderForPreset();
    if (typeof window.loadMountsPortal === "function" && $("mounts-page")?.classList.contains("active")) {
      window.loadMountsPortal();
    }
    if (typeof window.loadServiceStacksPage === "function" && $("services-page")?.classList.contains("active")) {
      window.loadServiceStacksPage();
    }
    if (typeof window.loadAnalyticsExtras === "function" && $("analytics-page")?.classList.contains("active")) {
      window.loadAnalyticsExtras();
    }
    if ($("diagnostics-page")?.classList.contains("active")) {
      window.loadDiagnosticsPage();
    }
    if (navigateToLanding && presetsEnabled && activePreset && activePreset.landing_page && typeof window.showPage === "function") {
      window.showPage(activePreset.landing_page);
      if (activePreset.landing_page === "mounts") window.loadMountsPortal();
      if (activePreset.landing_page === "services" && typeof window.loadServiceStacksPage === "function") window.loadServiceStacksPage();
      if (activePreset.landing_page === "diagnostics") window.loadDiagnosticsPage();
      if (activePreset.landing_page === "analytics") window.loadAnalyticsExtras();
      if (activePreset.landing_page === "overview" && typeof window.loadFleetOverview === "function") window.loadFleetOverview();
    }
  }

  window.togglePresetsEnabled = function (enabled) {
    if (enabled) {
      if (!presetsList.length) {
        if ($("pr-master-toggle")) $("pr-master-toggle").checked = false;
        showToast("Create and save a preset first before turning Presets ON.", "warning");
        return;
      }
      const target =
        activePreset ||
        presetsList.find((p) => p.is_default) ||
        presetsList[0];
      applyPresetObject(target, false, true);
      showToast(`Presets ON: "${target.name}"`, "success");
    } else {
      presetsEnabled = false;
      try {
        localStorage.setItem(PRESET_ENABLED_KEY, "0");
      } catch (_) {}
      populatePresetSelect();
      renderSavedPresetsList();
      if (typeof window.rerenderForPreset === "function") window.rerenderForPreset();
      if (typeof window.loadMountsPortal === "function" && $("mounts-page")?.classList.contains("active")) {
        window.loadMountsPortal();
      }
      if (typeof window.loadServiceStacksPage === "function" && $("services-page")?.classList.contains("active")) {
        window.loadServiceStacksPage();
      }
      if (typeof window.loadAnalyticsExtras === "function" && $("analytics-page")?.classList.contains("active")) {
        window.loadAnalyticsExtras();
      }
      if ($("diagnostics-page")?.classList.contains("active")) {
        window.loadDiagnosticsPage();
      }
      showToast("Presets turned OFF — showing all servers", "info");
    }
  };

  window.onSelectPreset = function (presetId) {
    if (!presetId) {
      window.togglePresetsEnabled(false);
      return;
    }
    const found = presetsList.find((p) => p.id === presetId) || null;
    applyPresetObject(found, Boolean(found), Boolean(found));
    showToast(found ? `Preset "${found.name}" turned ON` : "Presets turned OFF", "info");
  };

  function loadPresets(isInitial) {
    return fetch(`${API_BASE}/server_monitor/api/presets`, { cache: "no-store", headers: _presetHeaders() })
      .then((r) => r.json())
      .then((d) => {
        presetsList = d.presets || [];
        let chosen = null;
        if (isInitial) {
          let savedId = null;
          let savedEnabled = null;
          try {
            savedId = localStorage.getItem(PRESET_STORAGE_KEY);
            savedEnabled = localStorage.getItem(PRESET_ENABLED_KEY);
          } catch (_) {}
          const targetId = savedId || d.default_preset_id;
          if (targetId) chosen = presetsList.find((p) => p.id === targetId) || null;
          const shouldEnable = Boolean(chosen) && savedEnabled !== "0";
          if (chosen) {
            applyPresetObject(chosen, shouldEnable && Boolean(d.default_preset_id === chosen.id || savedId === chosen.id), shouldEnable);
          } else {
            presetsEnabled = false;
            populatePresetSelect();
          }
        } else {
          if (activePreset) {
            activePreset = presetsList.find((p) => p.id === activePreset.id) || null;
          }
          populatePresetSelect();
        }
        renderSavedPresetsList();
      })
      .catch((e) => console.warn("presets load:", e));
  }

  window.openPresetsModal = function () {
    const m = $("presets-modal");
    if (!m) return;
    m.style.display = "flex";
    renderPresetServerPicker();
    loadPresets(false);
  };

  window.closePresetsModal = function () {
    const m = $("presets-modal");
    if (m) m.style.display = "none";
  };

  function renderPresetServerPicker(selectedIds) {
    const box = $("pr-servers-picker");
    if (!box) return;
    fetch(`${API_BASE}/server_monitor/api/agents?include_hidden=1`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const agents = d.agents || [];
        const selSet = new Set((selectedIds || []).map(String));
        box.innerHTML = agents.length
          ? agents
              .map(
                (a) => `<label class="preset-srv-chip">
                  <input type="checkbox" class="pr-srv-cb" value="${esc(a.id)}" ${selSet.has(String(a.id)) ? "checked" : ""} />
                  <span><b>${esc(a.name)}</b> <small class="dim">${esc(a.ip || "")}</small></span>
                </label>`,
              )
              .join("")
          : `<div class="dim" style="font-size:12px">No agents registered yet.</div>`;
      });
  }

  window.presetSelectAllServers = function (flag) {
    document.querySelectorAll("#pr-servers-picker .pr-srv-cb").forEach((cb) => {
      cb.checked = !!flag;
    });
  };

  window.resetPresetForm = function () {
    $("pr-edit-id").value = "";
    $("pr-form-title").textContent = "Create New Preset";
    $("pr-name").value = "";
    $("pr-landing").value = "dashboard";
    $("pr-sec-dashboard").checked = true;
    $("pr-sec-mounts").checked = true;
    if ($("pr-sec-services")) $("pr-sec-services").checked = true;
    $("pr-sec-analytics").checked = true;
    $("pr-sec-diagnostics").checked = true;
    $("pr-default").checked = false;
    $("pr-cancel-edit").style.display = "none";
    presetSelectAllServers(false);
  };

  window.savePreset = function () {
    const editId = ($("pr-edit-id")?.value || "").trim();
    const name = ($("pr-name")?.value || "").trim();
    if (!name) {
      showToast("Enter a preset name", "error");
      return;
    }
    const server_ids = [...document.querySelectorAll("#pr-servers-picker .pr-srv-cb:checked")].map((c) => c.value);
    if (!server_ids.length) {
      showToast("Select at least one server", "error");
      return;
    }
    const sections = [];
    if ($("pr-sec-dashboard")?.checked) sections.push("dashboard");
    if ($("pr-sec-mounts")?.checked) sections.push("mounts");
    if ($("pr-sec-services")?.checked) sections.push("services");
    if ($("pr-sec-analytics")?.checked) sections.push("analytics");
    if ($("pr-sec-diagnostics")?.checked) sections.push("diagnostics");
    const payload = {
      name,
      server_ids,
      sections,
      landing_page: $("pr-landing")?.value || "dashboard",
      is_default: Boolean($("pr-default")?.checked),
    };

    const url = editId ? `${API_BASE}/server_monitor/api/presets/${encodeURIComponent(editId)}` : `${API_BASE}/server_monitor/api/presets`;
    fetch(url, {
      method: "POST",
      headers: _presetHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d.success) {
          showToast(d.error || "Failed saving preset", "error");
          return;
        }
        showToast(`Preset "${name}" saved`, "success");
        resetPresetForm();
        loadPresets(false).then(() => {
          if (d.preset) applyPresetObject(d.preset, false, true);
        });
      })
      .catch((e) => showToast(e.message, "error"));
  };

  window.editPresetItem = function (id) {
    const p = presetsList.find((x) => x.id === id);
    if (!p) return;
    $("pr-edit-id").value = p.id;
    $("pr-form-title").textContent = `Edit Preset: ${p.name}`;
    $("pr-name").value = p.name;
    $("pr-landing").value = p.landing_page || "dashboard";
    const secs = new Set(p.sections || []);
    $("pr-sec-dashboard").checked = secs.has("dashboard");
    $("pr-sec-mounts").checked = secs.has("mounts");
    if ($("pr-sec-services")) $("pr-sec-services").checked = secs.has("services") || secs.size === 0;
    $("pr-sec-analytics").checked = secs.has("analytics");
    $("pr-sec-diagnostics").checked = secs.has("diagnostics");
    $("pr-default").checked = Boolean(p.is_default);
    $("pr-cancel-edit").style.display = "inline-flex";
    renderPresetServerPicker(p.server_ids || []);
  };

  window.setDefaultPresetItem = function (id) {
    fetch(`${API_BASE}/server_monitor/api/presets/${encodeURIComponent(id)}/default`, { method: "POST", headers: _presetHeaders() })
      .then((r) => r.json())
      .then(() => {
        showToast("Default preset updated", "success");
        loadPresets(false);
      });
  };

  window.deletePresetItem = function (id, name) {
    if (!confirm(`Delete preset "${name}"?`)) return;
    fetch(`${API_BASE}/server_monitor/api/presets/${encodeURIComponent(id)}`, { method: "DELETE", headers: _presetHeaders() })
      .then((r) => r.json())
      .then(() => {
        if (activePreset && activePreset.id === id) applyPresetObject(null, false, false);
        showToast(`Preset "${name}" deleted`, "success");
        loadPresets(false);
      });
  };

  function renderSavedPresetsList() {
    const listEl = $("pr-saved-list");
    if (!listEl) return;
    if (!presetsList.length) {
      listEl.innerHTML = `<div class="ap-empty"><i class="fas fa-layer-group"></i><p>No personal presets yet — create one above to filter your portal view.</p></div>`;
      return;
    }
    listEl.innerHTML = presetsList
      .map(
        (p) => {
          const isThisOn = Boolean(presetsEnabled && activePreset && activePreset.id === p.id);
          return `
      <div class="agent-row" style="grid-template-columns: 1fr auto">
        <div class="agent-info">
          <div class="agent-name-row">
            <b>${esc(p.name)}</b>
            ${p.is_default ? `<span class="mnt-badge mnt-ok">Default</span>` : ""}
            ${isThisOn ? `<span class="mnt-badge mnt-ok">ON</span>` : `<span class="mnt-badge mnt-muted">OFF</span>`}
          </div>
          <div class="agent-meta">
            <span class="agent-group-tag">${(p.server_ids || []).length} servers</span>
            <span class="agent-group-tag">Landing: ${esc(p.landing_page || "dashboard")}</span>
            <span class="dim" style="font-size:11px">Scopes: ${(p.sections || []).join(", ") || "none"}</span>
          </div>
        </div>
        <div class="agent-actions">
          ${
            isThisOn
              ? `<button class="btn-warning btn-xs" onclick="togglePresetsEnabled(false)" title="Turn OFF preset filtering"><i class="fas fa-toggle-on"></i> Turn OFF</button>`
              : `<button class="btn-primary btn-xs" onclick="onSelectPreset('${esc(p.id)}')" title="Turn ON this preset"><i class="fas fa-toggle-off"></i> Turn ON</button>`
          }
          <button class="btn-secondary btn-xs" onclick="setDefaultPresetItem('${esc(p.id)}')" title="Set as default"><i class="fas fa-star"></i></button>
          <button class="btn-secondary btn-xs" onclick="editPresetItem('${esc(p.id)}')" title="Edit"><i class="fas fa-pen"></i></button>
          <button class="btn-danger btn-xs" onclick="deletePresetItem('${esc(p.id)}','${esc(p.name)}')" title="Delete"><i class="fas fa-trash"></i></button>
        </div>
      </div>`;
        },
      )
      .join("");
  }

  /* ═══════════════════════════════════════════════════════════════
     1. MOUNTS ANALYSIS PORTAL PAGE
  ═══════════════════════════════════════════════════════════════ */
  function statusBadgeClass(st) {
    const s = String(st || "").toUpperCase();
    if (s === "HEALTHY" || s === "OK") return "mnt-ok";
    if (s === "CRITICAL_SPACE") return "mnt-space-crit";
    if (s === "STALE" || s === "ERROR") return "mnt-stale";
    if (s === "UNMOUNTED") return "mnt-crit";
    if (s === "DEGRADED_RO" || s === "WARNING_SPACE" || s === "UNTRACKED_TEMP" || s === "WARNING") return "mnt-warn";
    return "mnt-muted";
  }

  function mountDotClass(st) {
    const s = String(st || "").toUpperCase();
    if (s === "HEALTHY" || s === "OK") return "dot-ok";
    if (s === "CRITICAL_SPACE") return "dot-space-crit";
    if (s === "STALE" || s === "ERROR") return "dot-stale";
    if (s === "UNMOUNTED" || s === "CRITICAL" || s === "OFFLINE") return "dot-crit";
    if (s === "WARNING_SPACE" || s === "DEGRADED_RO" || s === "UNTRACKED_TEMP" || s === "WARNING") return "dot-warn";
    return "dot-muted";
  }

  function mountCmpCellClass(st) {
    const s = String(st || "").toUpperCase();
    if (s === "HEALTHY" || s === "OK") return "ok";
    if (s === "CRITICAL_SPACE") return "space-crit";
    if (s === "STALE" || s === "ERROR") return "stale";
    if (s === "WARNING_SPACE" || s === "DEGRADED_RO" || s === "UNTRACKED_TEMP" || s === "WARNING") return "warn";
    return "bad";
  }

  function _normalizeMountSource(device) {
    let d = String(device || "").trim();
    if (!d) return "";
    if (!d.includes(":/") && !d.startsWith("//")) return "";
    d = d.replace(/^\/\//, "");
    d = d.replace(":/", "/");
    d = d.replace(/\/+$/, "");
    return d.toLowerCase();
  }

  let _lastMountsCompareServers = [];
  let _mountsCompareSelectedIds = null; // null = auto-initialize on first load
  let _mountsCompareExpanded = false; // collapsed by default
  const _expandedMountServers = new Set(); // empty = all server cards collapsed by default

  window.toggleMountCompareCollapse = function () {
    _mountsCompareExpanded = !_mountsCompareExpanded;
    const card = $("mounts-comparison-card");
    const chev = $("mounts-compare-chev");
    if (card) card.classList.toggle("collapsed", !_mountsCompareExpanded);
    if (chev) chev.className = `fas ${_mountsCompareExpanded ? "fa-chevron-down" : "fa-chevron-right"} mnt-collapse-chev`;
  };

  window.toggleMountCompareHost = function (agentId) {
    if (!_mountsCompareSelectedIds) _mountsCompareSelectedIds = new Set();
    if (_mountsCompareSelectedIds.has(agentId)) _mountsCompareSelectedIds.delete(agentId);
    else _mountsCompareSelectedIds.add(agentId);
    renderMountsComparison();
  };

  window.mountsCompareSelectAll = function (flag) {
    _mountsCompareSelectedIds = new Set(flag ? (_lastMountsCompareServers || []).map((s) => s.agent_id) : []);
    renderMountsComparison();
  };

  window.toggleMountServerCard = function (agentId) {
    if (_expandedMountServers.has(agentId)) _expandedMountServers.delete(agentId);
    else _expandedMountServers.add(agentId);
    const card = document.querySelector(`.mnt-server-card[data-agent-id="${CSS.escape(agentId)}"]`);
    if (card) {
      const open = _expandedMountServers.has(agentId);
      card.classList.toggle("collapsed", !open);
      const chev = card.querySelector(".mnt-srv-chev");
      if (chev) chev.className = `fas ${open ? "fa-chevron-down" : "fa-chevron-right"} mnt-srv-chev`;
    }
  };

  window.mountsSetAllExpanded = function (flag) {
    if (flag) (_lastMountsCompareServers || []).forEach((s) => _expandedMountServers.add(s.agent_id));
    else _expandedMountServers.clear();
    filterMountServerCards();
  };

  window.filterMountServerCards = function () {
    const srvEl = $("mounts-servers-list");
    if (!srvEl) return;
    const q = ($("mounts-host-search")?.value || "").trim().toLowerCase();
    const list = (_lastMountsCompareServers || []).filter((s) => !q || `${s.host_alias || ""} ${s.ip_address || ""}`.toLowerCase().includes(q));
    if (!list.length) {
      srvEl.innerHTML = `<div class="empty-state"><i class="fas fa-hdd"></i><h3>No matching servers</h3><p>Try clearing the host filter.</p></div>`;
      return;
    }
    srvEl.innerHTML = list.map((s) => renderMountServerCard(s)).join("");
  };

  window.renderMountsComparison = function () {
    const wrap = $("mounts-comparison-wrap");
    const picker = $("mounts-compare-host-picker");
    const sumEl = $("mounts-compare-summary");
    if (!wrap) return;
    const allServers = _lastMountsCompareServers || [];
    const diffOnly = Boolean($("mounts-compare-diff-only")?.checked);

    if (allServers.length && _mountsCompareSelectedIds === null) {
      const withMounts = allServers.filter((s) => (s.mounts || []).length > 0);
      const initList = withMounts.length >= 2 ? withMounts.slice(0, 4) : allServers.slice(0, 4);
      _mountsCompareSelectedIds = new Set(initList.map((s) => s.agent_id));
    }

    if (picker) {
      picker.innerHTML = allServers.length
        ? `<div class="mnt-picker-head">
            <span class="dim" style="font-size:11.5px;font-weight:700">Select Hosts (${_mountsCompareSelectedIds ? _mountsCompareSelectedIds.size : 0}/${allServers.length}):</span>
            <button type="button" class="msp-act-btn" onclick="mountsCompareSelectAll(true)">Select All</button>
            <button type="button" class="msp-act-btn" onclick="mountsCompareSelectAll(false)">Deselect All</button>
          </div>
          <div class="mnt-picker-chips">
            ${allServers.map((s) => {
              const sel = _mountsCompareSelectedIds && _mountsCompareSelectedIds.has(s.agent_id);
              const dCls = mountDotClass(s.overall_health);
              return `<button type="button" class="msp-chip ${sel ? "checked" : ""}" onclick="toggleMountCompareHost('${esc(s.agent_id)}')" title="${esc(s.host_alias)} (${esc(s.ip_address || "")})">
                <span class="mnt-dot ${dCls}"></span>
                <span>${esc(s.host_alias)}</span>
                <span class="mono" style="opacity:.75;font-size:10px">${esc(s.ip_address || "")}</span>
              </button>`;
            }).join("")}
          </div>`
        : "";
    }

    const servers = allServers.filter((s) => _mountsCompareSelectedIds && _mountsCompareSelectedIds.has(s.agent_id));
    if (sumEl) {
      sumEl.textContent = `${servers.length}/${allServers.length} host${allServers.length === 1 ? "" : "s"} selected`;
    }

    if (servers.length < 2) {
      wrap.innerHTML = `<div class="sess-empty">Select at least 2 hosts above to compare mounts side-by-side.</div>`;
      return;
    }

    // Merge mount entries by BOTH normalized remote source AND normalized mount point (Union-Find)
    const flatItems = [];
    servers.forEach((srv) => {
      (srv.mounts || []).forEach((m) => {
        const mp = String(m.mount_point || "").trim().replace(/\/+$/, "") || "/";
        if (!m.mount_point) return;
        const normSrc = _normalizeMountSource(m.expected_device);
        flatItems.push({ srv, m, mp, mpKey: mp.toLowerCase(), normSrc });
      });
    });

    const parent = flatItems.map((_, idx) => idx);
    const findRoot = (i) => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const unionIdx = (a, b) => {
      const ra = findRoot(a), rb = findRoot(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const byMp = new Map();
    const bySrc = new Map();
    flatItems.forEach((it, idx) => {
      if (byMp.has(it.mpKey)) unionIdx(byMp.get(it.mpKey), idx);
      else byMp.set(it.mpKey, idx);
      if (it.normSrc) {
        if (bySrc.has(it.normSrc)) unionIdx(bySrc.get(it.normSrc), idx);
        else bySrc.set(it.normSrc, idx);
      }
    });

    const mountMap = new Map();
    flatItems.forEach((it, idx) => {
      const rKey = `grp:${findRoot(idx)}`;
      if (!mountMap.has(rKey)) {
        mountMap.set(rKey, {
          key: rKey,
          mount_points: new Set(),
          sources: new Set(),
          devices: new Set(),
          byHost: {},
        });
      }
      const rec = mountMap.get(rKey);
      rec.mount_points.add(it.mp);
      if (it.normSrc) rec.sources.add(it.normSrc);
      if (it.m.expected_device) rec.devices.add(it.m.expected_device);
      (rec.byHost[it.srv.agent_id] = rec.byHost[it.srv.agent_id] || []).push(it.m);
    });

    const pickPrimaryMount = (arr) => {
      if (!arr || !arr.length) return null;
      if (arr.length === 1) return arr[0];
      const rank = { HEALTHY: 0, CRITICAL_SPACE: 1, WARNING_SPACE: 2, DEGRADED_RO: 3, UNTRACKED_TEMP: 4, STALE: 5, ERROR: 6, UNMOUNTED: 7 };
      return [...arr].sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9))[0];
    };

    let rows = Array.from(mountMap.values()).map((r) => {
      const mps = Array.from(r.mount_points).sort();
      const sources = Array.from(r.sources).sort();
      const devs = Array.from(r.devices).sort();
      return {
        ...r,
        mps,
        sources,
        devs,
        label: mps[0] || sources[0] || r.key,
      };
    }).sort((a, b) => a.label.localeCompare(b.label));

    if (diffOnly) {
      rows = rows.filter((r) => {
        const statuses = servers.map((s) => {
          const m = pickPrimaryMount(r.byHost[s.agent_id]);
          return m ? m.status : "MISSING";
        });
        return statuses.some((st) => st !== "HEALTHY") && !statuses.every((st) => st === "MISSING");
      });
    }

    if (!rows.length) {
      wrap.innerHTML = `<div class="sess-empty">${diffOnly ? "All selected mounts are healthy and consistent across selected hosts." : "No mounts detected on the selected hosts."}</div>`;
      return;
    }

    wrap.innerHTML = `
      <div class="proc-table-wrap">
        <table class="proc-table mnt-compare-table">
          <thead>
            <tr>
              <th>Share / Mount Path(s)</th>
              ${servers.map((s) => `<th><div style="display:flex;align-items:center;gap:6px"><span class="mnt-dot ${mountDotClass(s.overall_health)}"></span><span>${esc(s.host_alias)}</span></div><div class="mono dim" style="font-size:10px;font-weight:400">${esc(s.ip_address || "")}</div></th>`).join("")}
            </tr>
          </thead>
          <tbody>
            ${rows.map((r) => `
              <tr>
                <td class="mono">
                  <b>${esc(r.mps.join(" · "))}</b>
                  ${r.sources.length || r.devs.length ? `<div class="dim" style="font-size:10px;max-width:260px;overflow:hidden;text-overflow:ellipsis" title="${esc(r.devs.join(", "))}">${esc((r.sources.length ? r.sources : r.devs).join(" · "))}</div>` : ""}
                </td>
                ${servers.map((s) => {
                  const m = pickPrimaryMount(r.byHost[s.agent_id]);
                  if (!m) {
                    return `<td><span class="mnt-cmp-cell missing"><span class="mnt-dot dot-muted"></span>Not configured</span></td>`;
                  }
                  const dCls = mountDotClass(m.status);
                  const cCls = mountCmpCellClass(m.status);
                  const meta = m.status === "HEALTHY"
                    ? `${m.usage_pct ?? 0}%${m.latency_ms ? ` · ${m.latency_ms}ms` : ""}`
                    : (m.status_reason || m.status);
                  const hintParts = [];
                  if (r.mps.length > 1) hintParts.push(`@ ${m.mount_point}`);
                  if (r.sources.length > 1 && m.expected_device) hintParts.push(_normalizeMountSource(m.expected_device) || m.expected_device);
                  const pathHint = hintParts.length ? `<div class="mono dim" style="font-size:10px">${esc(hintParts.join(" · "))}</div>` : "";
                  const fstabTip = m.in_fstab !== false && m.fstab_entry ? `\n/etc/fstab: ${m.fstab_entry}` : "";
                  return `<td>
                    <div class="mnt-cmp-cell ${cCls}" title="${esc(m.expected_device || m.mount_point)} — ${esc(m.status_reason || m.status)}${esc(fstabTip)}">
                      <span class="mnt-dot ${dCls}"></span>
                      <div><b>${esc(m.status)}</b><div class="mono dim" style="font-size:10px">${esc(meta)}</div>${pathHint}</div>
                    </div>
                  </td>`;
                }).join("")}
              </tr>`).join("")}
          </tbody>
        </table>
      </div>`;
  };

  let _dailyAutoMountEnabled = true;

  function _refreshDailyAutoMountBtn() {
    fetch(`${API_BASE}/server_monitor/api/mount/automount-schedule`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        _dailyAutoMountEnabled = d.enabled !== false;
        const btn = $("mounts-daily-toggle-btn");
        if (btn) {
          btn.innerHTML = `<i class="fas fa-calendar-check"></i> Daily Auto: ${_dailyAutoMountEnabled ? "ON" : "OFF"} (5x @ 1m)`;
          btn.className = _dailyAutoMountEnabled ? "btn-success btn-sm" : "btn-secondary btn-sm";
          btn.title = d.last_run ? `Last daily check: ${d.last_run}` : "Daily 5-attempt automount @ 60s interval";
        }
      })
      .catch(() => {});
  }

  window.toggleDailyAutoMount = function () {
    const nextState = !_dailyAutoMountEnabled;
    fetch(`${API_BASE}/server_monitor/api/mount/automount-schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: nextState }),
    })
      .then((r) => r.json())
      .then((d) => {
        _dailyAutoMountEnabled = Boolean(d.enabled);
        _refreshDailyAutoMountBtn();
        showToast(`Daily Auto-Mount (5x @ 1 min) turned ${_dailyAutoMountEnabled ? "ON" : "OFF"}`, "success");
      })
      .catch((e) => showToast(e.message, "error"));
  };

  window.loadMountsPortal = function () {
    _refreshDailyAutoMountBtn();
    const kpiEl = $("mounts-kpis");
    const srvEl = $("mounts-servers-list");
    const logEl = $("mounts-op-logs");
    if (!kpiEl || !srvEl) return;

    fetch(`${API_BASE}/server_monitor/api/mounts/state`, { cache: "no-store" })
      .then((r) => r.json())
      .then((state) => {
        let servers = state.servers || [];
        let logs = state.recent_logs || [];
        const filtered = window.hasActivePreset("mounts");
        if (filtered) {
          servers = window.filterByActivePreset(servers, "mounts");
          const names = new Set(servers.map((s) => s.host_alias));
          logs = logs.filter((l) => names.has(l.host_alias));
        }
        _lastMountsCompareServers = servers;
        const cmpCard = $("mounts-comparison-card");
        const cmpChev = $("mounts-compare-chev");
        if (cmpCard) cmpCard.classList.toggle("collapsed", !_mountsCompareExpanded);
        if (cmpChev) cmpChev.className = `fas ${_mountsCompareExpanded ? "fa-chevron-down" : "fa-chevron-right"} mnt-collapse-chev`;
        renderMountsComparison();

        // Recompute KPIs over visible (preset-filtered) servers
        let totalM = 0, healthyM = 0, unmountedM = 0, staleM = 0, warnM = 0, lats = [];
        servers.forEach((srv) => {
          (srv.mounts || []).forEach((m) => {
            totalM++;
            if (m.status === "HEALTHY") healthyM++;
            else if (m.status === "UNMOUNTED") unmountedM++;
            else if (m.status === "STALE") staleM++;
            else if (["DEGRADED_RO", "WARNING_SPACE", "CRITICAL_SPACE", "ERROR", "UNTRACKED_TEMP"].includes(m.status)) warnM++;
            if ((m.latency_ms || 0) > 0) lats.push(m.latency_ms);
          });
        });
        const avgLat = lats.length ? (lats.reduce((x, y) => x + y, 0) / lats.length).toFixed(2) : "0";
        const gHealth = totalM > 0 ? ((healthyM / totalM) * 100).toFixed(1) : "100.0";

        kpiEl.innerHTML = `
          <div class="mnt-kpi"><span class="mnt-kpi-val">${totalM}</span><span class="mnt-kpi-lbl">Total Mounts</span></div>
          <div class="mnt-kpi ok"><span class="mnt-kpi-val">${healthyM}</span><span class="mnt-kpi-lbl">Healthy</span></div>
          <div class="mnt-kpi crit"><span class="mnt-kpi-val">${unmountedM}</span><span class="mnt-kpi-lbl">Unmounted</span></div>
          <div class="mnt-kpi crit"><span class="mnt-kpi-val">${staleM}</span><span class="mnt-kpi-lbl">Stale / Hung</span></div>
          <div class="mnt-kpi warn"><span class="mnt-kpi-val">${warnM}</span><span class="mnt-kpi-lbl">Warnings / Temp</span></div>
          <div class="mnt-kpi"><span class="mnt-kpi-val">${avgLat} ms</span><span class="mnt-kpi-lbl">Avg Probe Latency</span></div>
          <div class="mnt-kpi ok"><span class="mnt-kpi-val">${gHealth}%</span><span class="mnt-kpi-lbl">Global Health</span></div>
        `;

        if (!servers.length) {
          srvEl.innerHTML = `<div class="empty-state"><i class="fas fa-hdd"></i><h3>No servers in view</h3><p>${filtered ? "Adjust your preset or add servers." : "Add an agent first to monitor mounts."}</p></div>`;
        } else {
          filterMountServerCards();
        }

        if (logEl) {
          logEl.innerHTML = logs.length
            ? `<div class="proc-table-wrap"><table class="proc-table">
                <thead><tr><th>Time</th><th>Server</th><th>Action</th><th>Target</th><th>Status</th><th>Details</th></tr></thead>
                <tbody>${logs.map((l) => `<tr>
                  <td class="mono dim">${esc(String(l.timestamp || "").replace("T", " ").slice(0, 19))}</td>
                  <td><b>${esc(l.host_alias)}</b></td>
                  <td>${esc(l.action)}</td>
                  <td class="mono">${esc(l.target)}</td>
                  <td><span class="svc-badge ${l.status === "SUCCESS" ? "active" : l.status === "FAILED" ? "failed" : "inactive"}">${esc(l.status)}</span></td>
                  <td class="cmd-cell dim">${esc(l.details)}</td>
                </tr>`).join("")}</tbody></table></div>`
            : `<div class="sess-empty">No mount operations recorded yet.</div>`;
        }
      })
      .catch((e) => showToast("Failed loading mounts state: " + e.message, "error"));
  };

  function renderMountServerCard(s) {
    const mounts = s.mounts || [];
    const hCls = s.overall_health === "HEALTHY" ? "mnt-ok" : s.overall_health === "CRITICAL" || s.overall_health === "OFFLINE" ? "mnt-crit" : s.overall_health === "WARNING" ? "mnt-warn" : "mnt-muted";
    const hDot = mountDotClass(s.overall_health);
    const isExpanded = _expandedMountServers.has(s.agent_id);
    const fstabMounts = mounts.filter((m) => m.in_fstab !== false && m.status !== "UNTRACKED_TEMP");
    const healthyCnt = fstabMounts.filter((m) => m.status === "HEALTHY").length;
    const issueCnt = fstabMounts.length - healthyCnt;
    return `
      <div class="mnt-server-card ${isExpanded ? "" : "collapsed"}" data-agent-id="${esc(s.agent_id)}">
        <div class="mnt-server-head" style="cursor:pointer" onclick="toggleMountServerCard('${esc(s.agent_id)}')">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <i class="fas ${isExpanded ? "fa-chevron-down" : "fa-chevron-right"} mnt-srv-chev"></i>
            <span class="mnt-dot ${hDot}" title="${esc(s.overall_health)}"></span>
            <strong>${esc(s.host_alias)}</strong>
            <span class="mono dim">${esc(s.ip_address || "")}</span>
            <span class="mnt-badge ${hCls}"><span class="mnt-dot ${hDot}"></span>${esc(s.overall_health)}</span>
            <span class="mnt-badge ${issueCnt ? "mnt-warn" : "mnt-ok"}">${healthyCnt}/${fstabMounts.length} Healthy</span>
          </div>
          <div class="page-actions-row" onclick="event.stopPropagation()">
            <button class="btn-secondary btn-sm" onclick="mountsScanHost('${esc(s.agent_id)}')"><i class="fas fa-search"></i> Scan Fstab</button>
            <button class="btn-secondary btn-sm" onclick="mountsSyncHost('${esc(s.agent_id)}')"><i class="fas fa-sync"></i> Check Now</button>
            <button class="btn-secondary btn-sm" onclick="mountsRepairHost('${esc(s.agent_id)}', '/', 'mount_all')"><i class="fas fa-wrench"></i> Mount All</button>
            <button class="btn-secondary btn-sm" onclick="mountsInspectHidden('${esc(s.agent_id)}')" title="Bind-mount / read-only to check underlying fstab directories for hidden data &amp; verify unbind"><i class="fas fa-layer-group"></i> Check Hidden Data</button>
            <button class="btn-warning btn-sm" onclick="mountsAutoMountPrompt('${esc(s.agent_id)}', 'ALL')"><i class="fas fa-redo"></i> Auto-Mount (5x)</button>
          </div>
        </div>
        <div class="mnt-server-body">
          ${mounts.length ? renderMountsTableHTML(s.agent_id, s.host_alias, mounts) : `<div class="sess-empty" style="padding:12px">No network mounts in /etc/fstab or /proc/mounts. Click "Scan Fstab" to refresh.</div>`}
        </div>
      </div>`;
  }

  window.copyFstabEntry = function (btn) {
    const entry = btn?.dataset?.entry || "";
    if (!entry) return;
    const orig = btn.innerHTML;
    const done = () => {
      btn.innerHTML = `<i class="fas fa-check" style="color:var(--success)"></i>`;
      showToast("Copied /etc/fstab entry", "success");
      setTimeout(() => { btn.innerHTML = orig; }, 1600);
    };
    const fallbackCopy = () => {
      const ta = document.createElement("textarea");
      ta.value = entry;
      ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try { document.execCommand("copy"); done(); } catch (_) {}
      document.body.removeChild(ta);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(entry).then(done).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  };

  function renderMountsTableHTML(agentId, serverName, mounts) {
    return `
      <div class="proc-table-wrap">
        <table class="proc-table">
          <thead>
            <tr>
              <th>Mount Point &amp; Fstab Entry</th><th>Device</th><th>FS / Mode</th><th>Status</th>
              <th>Host Ping</th><th>Usage / Inodes</th><th>Latency</th><th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${mounts.map((m) => {
              const stCls = statusBadgeClass(m.status);
              const dCls = mountDotClass(m.status);
              const pingTxt = m.host_reachable === true
                ? `<span style="color:var(--success);display:inline-flex;align-items:center;gap:5px"><span class="mnt-dot dot-ok"></span>OK ${m.ping_latency_ms != null ? m.ping_latency_ms + "ms" : ""}</span>`
                : m.host_reachable === false
                  ? `<span style="color:var(--danger);display:inline-flex;align-items:center;gap:5px"><span class="mnt-dot dot-crit"></span>Unreachable</span>`
                  : "—";
              const strategy = m.status === "STALE" ? "force_remount" : m.status === "DEGRADED_RO" ? "remount_rw" : "standard_mount";
              const repairLbl = m.status === "STALE" ? "Force Remount" : m.status === "DEGRADED_RO" ? "Remount RW" : "Mount";
              const reasonTxt = m.status_reason || "";
              const srvObj = (window.currentServersData || []).find((sv) => sv.agent_id === agentId);
              const liveMt = (srvObj && (srvObj.network_mounts || []).find((x) => x.mount_point === m.mount_point)) || {};
              const inFstab = m.in_fstab !== false && m.status !== "UNTRACKED_TEMP";
              const rawFstab = m.fstab_entry || liveMt.fstab_entry || "";
              const fstabDev = m.expected_device || liveMt.expected_device || "";
              const fstabFs = m.expected_fs_type || liveMt.expected_fs_type || m.active_fs_type || "auto";
              const fstabOpts = m.expected_options || liveMt.expected_options || "defaults";
              const fstabEntry = inFstab
                ? (rawFstab || (fstabDev && m.mount_point ? `${fstabDev} ${m.mount_point} ${fstabFs} ${fstabOpts} 0 0` : ""))
                : "";
              const fstabHtml = inFstab && fstabEntry
                ? `<div class="mnt-fstab-box" title="/etc/fstab entry: ${esc(fstabEntry)}">
                    <span class="mnt-fstab-tag"><i class="fas fa-file-alt"></i> fstab</span>
                    <code class="mnt-fstab-code">${esc(fstabEntry)}</code>
                    <button type="button" class="mnt-fstab-copy" data-entry="${esc(fstabEntry)}" onclick="copyFstabEntry(this)" title="Copy /etc/fstab entry"><i class="fas fa-copy"></i></button>
                  </div>`
                : (!inFstab ? `<div class="mnt-fstab-none"><i class="fas fa-info-circle"></i> Not in /etc/fstab</div>` : "");
              const tmpBkp = m.tmp_backup || liveMt.tmp_backup || null;
              const hiddenInfo = m.hidden_under_mount || liveMt.hidden_under_mount || null;
              const hasTmpNote = !!(tmpBkp || reasonTxt.includes("/tmp/mount_backup") || reasonTxt.includes("Pre-existing data moved"));
              let lsDuHtml = "";
              if (tmpBkp && (tmpBkp.ls_items || []).length) {
                const chips = tmpBkp.ls_items.slice(0, 5).map((it) => `<span class="mnt-lsdu-chip"><i class="fas ${it.type === "dir" ? "fa-folder" : "fa-file"}"></i>${esc(it.name)} <b>${esc(it.size_human)}</b></span>`).join("");
                const moreCnt = Math.max(0, (tmpBkp.item_count || tmpBkp.ls_items.length) - 5);
                lsDuHtml += `<div class="mnt-lsdu-wrap">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
                    <span><i class="fas fa-archive" style="color:#38bdf8"></i> Tmp Folder <code>${esc(tmpBkp.tmp_path)}</code> · <b>DU: ${esc(tmpBkp.du_human || "?")}</b></span>
                    <button type="button" class="btn-secondary btn-xs" onclick="showTmpLsDuModal('${esc(agentId)}','${esc(m.mount_point)}')"><i class="fas fa-list"></i> ls / du</button>
                  </div>
                  <div class="mnt-lsdu-chips">${chips}${moreCnt ? `<span class="mnt-lsdu-chip">+${moreCnt} more</span>` : ""}</div>
                </div>`;
              }
              if (hiddenInfo && hiddenInfo.has_data) {
                const hChips = (hiddenInfo.ls_items || []).slice(0, 4).map((it) => `<span class="mnt-lsdu-chip">${esc(it.name)} <b>${esc(it.size_human)}</b></span>`).join("");
                lsDuHtml += `<div class="mnt-lsdu-wrap" style="border-color:rgba(245,158,11,0.35)">
                  <div><i class="fas fa-eye-slash" style="color:#f59e0b"></i> <b>Hidden files underneath active mount</b> (${hiddenInfo.item_count} item(s), <b>DU: ${esc(hiddenInfo.du_human || "?")}</b>)</div>
                  ${hChips ? `<div class="mnt-lsdu-chips">${hChips}</div>` : ""}
                </div>`;
              }
              const subNote = fstabHtml + (hasTmpNote
                ? `<div class="mnt-tmp-note"><i class="fas fa-folder-open"></i> ${esc(reasonTxt)}</div>`
                : (m.status !== "HEALTHY" && reasonTxt ? `<div class="dim" style="font-size:10.5px;margin-top:2px">${esc(reasonTxt)}</div>` : "")) + lsDuHtml;
              return `<tr>
                <td class="mono"><span style="display:inline-flex;align-items:center;gap:7px"><span class="mnt-dot ${dCls}"></span><b>${esc(m.mount_point)}</b></span>${subNote}</td>
                <td class="mono dim" style="max-width:220px;overflow:hidden;text-overflow:ellipsis" title="${esc(m.expected_device)}">${esc(m.expected_device || "—")}</td>
                <td>${esc(m.active_fs_type || m.expected_fs_type || "—")} <span class="dim">(${esc(m.active_mode || "—")})</span></td>
                <td><span class="mnt-badge ${stCls}" title="${esc(reasonTxt)}"><span class="mnt-dot ${dCls}"></span>${esc(m.status)}</span></td>
                <td>${pingTxt}</td>
                <td>${m.total_bytes > 0 ? `${m.usage_pct}% (${fmtBytes(m.used_bytes)}/${fmtBytes(m.total_bytes)}) · inodes ${m.inode_pct}%` : "—"}</td>
                <td class="mono dim">${m.latency_ms ? m.latency_ms + " ms" : "—"}</td>
                <td style="white-space:nowrap">
                  <button class="btn-secondary btn-xs" onclick="mountsRepairHost('${esc(agentId)}','${esc(m.mount_point)}','${strategy}')"><i class="fas fa-wrench"></i> ${repairLbl}</button>
                  <button class="btn-secondary btn-xs" onclick="mountsDiagnoseHost('${esc(agentId)}','${esc(m.mount_point)}','${esc(m.expected_device || "")}')"><i class="fas fa-stethoscope"></i> Diagnose</button>
                  <button class="btn-secondary btn-xs" onclick="mountsSpeedTest('${esc(serverName)}','${esc(m.mount_point)}')"><i class="fas fa-tachometer-alt"></i> Speed</button>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`;
  }

  window.mountsScanAll = function () {
    showToast("Scanning /etc/fstab on all online agents…", "info");
    fetch(`${API_BASE}/server_monitor/api/fstab/scan-all`, { method: "POST" })
      .then((r) => r.json())
      .then(() => { setTimeout(loadMountsPortal, 2500); showToast("Fstab scan queued", "success"); })
      .catch((e) => showToast(e.message, "error"));
  };

  window.mountsSyncAll = function () {
    showToast("Syncing mount telemetry on all online agents…", "info");
    fetch(`${API_BASE}/server_monitor/api/telemetry/sync-all`, { method: "POST" })
      .then((r) => r.json())
      .then(() => { setTimeout(loadMountsPortal, 2500); showToast("Mount sync queued", "success"); })
      .catch((e) => showToast(e.message, "error"));
  };

  window.mountsScanHost = function (agentId) {
    showToast("Scanning /etc/fstab…", "info");
    fetch(`${API_BASE}/server_monitor/api/fstab/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_id: agentId }),
    }).then((r) => r.json()).then((d) => {
      if (d.error) showToast(d.error, "error");
      else showToast(`Fstab scanned (${d.scanned_mounts ?? 0} mounts)`, "success");
      loadMountsPortal();
      if (typeof window.refreshCurrentMountsTab === "function") window.refreshCurrentMountsTab();
    }).catch((e) => showToast(e.message, "error"));
  };

  window.mountsSyncHost = function (agentId) {
    showToast("Running mount check on agent…", "info");
    fetch(`${API_BASE}/server_monitor/api/telemetry/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_id: agentId }),
    }).then((r) => r.json()).then((d) => {
      if (d.error) showToast(d.error, "error");
      else showToast("Mount check complete", "success");
      loadMountsPortal();
      if (typeof window.refreshCurrentMountsTab === "function") window.refreshCurrentMountsTab();
    }).catch((e) => showToast(e.message, "error"));
  };

  window.mountsRepairHost = function (agentId, mountPoint, strategy) {
    if (!confirm(`Run repair (${strategy}) on ${mountPoint}?\n(If local files exist at an unmounted path, they will be safely moved to /tmp/mount_backup first.)`)) return;
    showToast(`Executing ${strategy} on ${mountPoint}…`, "info");
    fetch(`${API_BASE}/server_monitor/api/mount/repair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_id: agentId, mount_point: mountPoint, strategy }),
    }).then((r) => r.json()).then((d) => {
      if (d.error) {
        showToast(d.error, "error");
        return;
      }
      const res = d.result || {};
      const ok = res.repair_status !== "FAILED";
      showToast(`Repair status: ${res.repair_status || d.status}`, ok ? "success" : "error");
      if ((res.tmp_backups && res.tmp_backups.length) || !ok) {
        const bkpHtml = (res.tmp_backups || []).map((b) => `
          <div class="mnt-tmp-banner">
            <i class="fas fa-archive"></i>
            <div>
              <b>Local Data Moved to /tmp Before Mounting</b>
              <div>${esc(b.description || `Moved ${b.item_count} item(s) to ${b.tmp_path}`)}</div>
              <div class="mono" style="font-size:11px;margin-top:3px">Backup Path: <b>${esc(b.tmp_path)}</b></div>
            </div>
          </div>`).join("");
        const actionHtml = !ok ? `<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn-warning btn-sm" onclick="mountsAutoMountPrompt('${esc(agentId)}','${esc(mountPoint)}')"><i class="fas fa-redo"></i> Retry Auto-Mount (5x) &amp; Diagnose</button>
          <button type="button" class="btn-secondary btn-sm" onclick="mountsDiagnoseHost('${esc(agentId)}','${esc(mountPoint)}','')"><i class="fas fa-stethoscope"></i> Diagnose Now</button>
        </div>` : "";
        showDiagModal(`Mount Repair Result — ${mountPoint}`, `${bkpHtml}<pre class="diag-pre">${esc(res.command_output || JSON.stringify(res, null, 2))}</pre>${actionHtml}`);
      }
      loadMountsPortal();
      if (typeof window.refreshCurrentMountsTab === "function") window.refreshCurrentMountsTab();
    }).catch((e) => showToast(e.message, "error"));
  };

  window.showTmpLsDuModal = function (agentId, mountPoint) {
    const srv = (window.currentServersData || []).find((sv) => sv.agent_id === agentId);
    const mt = srv && (srv.network_mounts || []).find((x) => x.mount_point === mountPoint);
    const bkp = mt && mt.tmp_backup;
    const hid = mt && mt.hidden_under_mount;
    let body = "";
    if (bkp) {
      const rows = (bkp.ls_items || []).map((it) => `<tr><td><i class="fas ${it.type === "dir" ? "fa-folder" : "fa-file"}" style="margin-right:6px;color:${it.type === "dir" ? "#38bdf8" : "#94a3b8"}"></i>${esc(it.name)}</td><td>${esc(it.type)}</td><td class="mono"><b>${esc(it.size_human)}</b></td></tr>`).join("");
      body += `<div style="margin-bottom:12px"><b>Backup Path:</b> <code>${esc(bkp.tmp_path)}</code> · <b>Total DU:</b> ${esc(bkp.du_human || "?")} (${bkp.item_count || 0} item(s))</div>
        ${rows ? `<div class="proc-table-wrap"><table class="proc-table"><thead><tr><th>Name</th><th>Type</th><th>Size (du)</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<div class="dim">${esc(bkp.description || bkp.ls_preview || "Empty")}</div>`}`;
    }
    if (hid && hid.has_data) {
      const hRows = (hid.ls_items || []).map((it) => `<tr><td>${esc(it.name)}</td><td>${esc(it.type)}</td><td class="mono"><b>${esc(it.size_human)}</b></td></tr>`).join("");
      body += `<div style="margin:14px 0 8px"><b>Hidden Underneath Mount:</b> ${hid.item_count} item(s) · <b>DU:</b> ${esc(hid.du_human || "?")}</div>
        ${hRows ? `<div class="proc-table-wrap"><table class="proc-table"><thead><tr><th>Name</th><th>Type</th><th>Size (du)</th></tr></thead><tbody>${hRows}</tbody></table></div>` : ""}`;
    }
    if (!body) body = `<div class="dim">No backup or hidden directory items recorded for ${esc(mountPoint)}.</div>`;
    showDiagModal(`ls / du Contents — ${mountPoint}`, body);
  };

  window.mountsDiagnoseHost = function (agentId, mountPoint, expectedDevice) {
    showDiagModal(`Mount Diagnostics — ${mountPoint}`, `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Running network ping, TCP port check, fstab, /proc/mounts, dmesg &amp; journal checks on agent…</div>`);
    fetch(`${API_BASE}/server_monitor/api/mount/diagnose`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_id: agentId, mount_point: mountPoint, expected_device: expectedDevice }),
    }).then((r) => r.json()).then((d) => {
      if (d.error) {
        showDiagModal(`Diagnostics Error — ${mountPoint}`, `<div class="analysis-error">${esc(d.error)}</div>`);
        return;
      }
      const diag = d.diagnostics || {};
      const issues = Array.isArray(diag.issues) ? diag.issues : [];
      const issuesHtml = issues.length
        ? `<div class="mnt-issue-box">
            <div class="mnt-issue-title"><i class="fas fa-exclamation-triangle"></i> Issues Detected</div>
            <ul class="mnt-issue-list">${issues.map((it) => `<li>${esc(it)}</li>`).join("")}</ul>
          </div>`
        : "";
      const txt = diag.diagnostics_output || JSON.stringify(d, null, 2);
      showDiagModal(`Mount Diagnostics — ${mountPoint}`, `${issuesHtml}<pre class="diag-pre">${esc(txt)}</pre>`);
    }).catch((e) => showDiagModal("Diagnostics Error", `<div class="analysis-error">${esc(e.message)}</div>`));
  };

  function _renderHiddenInspectionModal(label, ins) {
    if (!ins || typeof ins !== "object" || ins.total_checked == null) {
      showDiagModal(`Underlying Mount Check — ${label}`, `<div class="analysis-error">Inspection did not return results (${esc((ins && ins.error) || "timeout or missing payload")}). Please retry.</div>`);
      return;
    }
    if (ins.error) {
      showDiagModal(`Underlying Mount Check Error — ${label}`, `<div class="analysis-error">${esc(ins.error)}</div>`);
      return;
    }
    const rows = ins.results || [];
    const unbindBadge = ins.unbind_verified
      ? `<span class="mnt-badge mnt-ok"><i class="fas fa-check-circle"></i> Unbind Verified</span>`
      : `<span class="mnt-badge mnt-crit"><i class="fas fa-exclamation-triangle"></i> Unbind Check Failed</span>`;
    const summaryHtml = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:12px">
        <div style="font-size:12.5px">
          Checked <b>${ins.total_checked || 0}</b> fstab entry(s) ·
          Hidden under mounted: <b style="color:${ins.hidden_mounted_count ? "#f87171" : "#10b981"}">${ins.hidden_mounted_count || 0}</b> ·
          Non-empty unmounted: <b style="color:${ins.nonempty_unmounted_count ? "#f59e0b" : "#10b981"}">${ins.nonempty_unmounted_count || 0}</b> ·
          Total hidden size: <b>${fmtBytes(ins.total_hidden_bytes || 0)}</b>
        </div>
        ${unbindBadge}
      </div>
      ${ins.unbind_note ? `<div class="dim" style="font-size:11.5px;margin-bottom:10px">${esc(ins.unbind_note)}</div>` : ""}`;

    const tableHtml = rows.length
      ? `<div class="proc-table-wrap"><table class="proc-table">
          <thead><tr><th>Mount Point</th><th>Source</th><th>Live State</th><th>Underlying DU</th><th>Status</th><th>Underlying Items</th></tr></thead>
          <tbody>
            ${rows.map((r) => {
              const stCls = r.status === "CLEAN" ? "mnt-ok" : r.status === "HIDDEN_DATA_UNDER_MOUNT" ? "mnt-crit" : r.status === "NON_EMPTY_BEFORE_MOUNT" ? "mnt-warn" : "mnt-muted";
              const itemsTxt = (r.sample_items || []).length
                ? `${r.item_count} item(s): ${(r.sample_items || []).slice(0, 5).join(", ")}${r.item_count > 5 ? "…" : ""}`
                : "—";
              return `<tr>
                <td class="mono"><b>${esc(r.mount_point)}</b></td>
                <td class="mono dim">${esc(r.device || "—")}</td>
                <td><span class="mnt-badge ${r.live_state === "MOUNTED" ? "mnt-ok" : "mnt-muted"}">${esc(r.live_state)}</span></td>
                <td class="mono"><b>${esc(r.du_human || "0B")}</b></td>
                <td><span class="mnt-badge ${stCls}">${esc(r.status)}</span></td>
                <td class="mono dim" style="font-size:11px">${esc(itemsTxt)}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table></div>`
      : `<div class="sess-empty">No matching /etc/fstab entries found on ${esc(label)}.</div>`;

    showDiagModal(`Underlying Mount Data Check — ${label}`, summaryHtml + tableHtml);
  }

  window.mountsInspectHidden = function (agentId, mountPoint = "ALL") {
    const srv = (window.currentServersData || []).find((s) => s.agent_id === agentId);
    const label = srv ? srv.name : agentId;
    showDiagModal(
      `Underlying Mount Data Check — ${label}`,
      `<div class="ap-loading"><div class="sm-skel-wave" style="margin-right:10px"><span></span><span></span><span></span><span></span><span></span></div> Creating read-only bind mount of <code>/</code>, running <code>du</code> on fstab mount points, and verifying clean unbind on <b>${esc(label)}</b>…</div>`
    );

    const pollCmd = (cmdId, attempt = 0) => {
      if (attempt > 60) {
        showDiagModal(`Underlying Mount Check Timeout — ${label}`, `<div class="analysis-error">Timed out waiting for agent ${esc(label)} to complete inspection (cmd ${esc(cmdId)}).</div>`);
        return;
      }
      fetch(`${API_BASE}/server_monitor/api/commands/${encodeURIComponent(cmdId)}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((c) => {
          if (c.status === "completed" || c.status === "error") {
            _renderHiddenInspectionModal(label, c.result || {});
          } else {
            setTimeout(() => pollCmd(cmdId, attempt + 1), 1500);
          }
        })
        .catch((e) => showDiagModal(`Underlying Mount Check Error — ${label}`, `<div class="analysis-error">${esc(e.message)}</div>`));
    };

    fetch(`${API_BASE}/server_monitor/api/mount/inspect-hidden`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_id: agentId, mount_point: mountPoint }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.error) {
          showDiagModal(`Underlying Mount Check Error — ${label}`, `<div class="analysis-error">${esc(d.error)}</div>`);
          return;
        }
        if (d.status === "pending" && d.cmd_id) {
          pollCmd(d.cmd_id, 0);
          return;
        }
        _renderHiddenInspectionModal(label, d.inspection || {});
      })
      .catch((e) => showDiagModal(`Underlying Mount Check Error — ${label}`, `<div class="analysis-error">${esc(e.message)}</div>`));
  };

  window.mountsAutoMountPrompt = function (targetIdent = "ALL", mountPoint = "ALL") {
    const isAll = String(targetIdent || "ALL").toUpperCase() === "ALL";
    const srv = !isAll ? (window.currentServersData || []).find((s) => s.agent_id === targetIdent || s.name === targetIdent) : null;
    const scopeLbl = isAll ? "All Online Servers" : (srv ? `${srv.name} (${srv.ip || srv.agent_id})` : targetIdent);
    const mpLbl = mountPoint === "ALL" || mountPoint === "/" ? "All Unmounted / Stale /etc/fstab Mounts" : mountPoint;

    showDiagModal(
      `Auto-Mount (${scopeLbl})`,
      `
      <div class="automount-prompt">
        <p class="dim" style="font-size:12.5px;margin-bottom:12px">
          Attempts to mount <b>${esc(mpLbl)}</b> up to <b>5</b> times at a <b>1-minute (60s)</b> interval on <b>${esc(scopeLbl)}</b> (plus runs automatically once daily when enabled).<br/>
          Before mounting, checks if the mount location is empty; if not empty, bind-mounts it to <code>/tmp/mount_backup/&lt;path&gt;_&lt;ts&gt;</code>, logs clearly, and then mounts the target share.
          If any mount still fails after all attempts, full diagnostics (ping, TCP port, fstab, dmesg, journal) are shown.
        </p>
        <div class="automount-form-grid" style="grid-template-columns:auto auto 1fr">
          <div class="setting-group" style="margin:0">
            <label>Retry Attempts</label>
            <input type="number" id="am-max-attempts" value="5" min="1" max="10" style="width:95px" />
          </div>
          <div class="setting-group" style="margin:0">
            <label>Interval (sec)</label>
            <input type="number" id="am-retry-delay" value="60" min="1" max="300" style="width:95px" title="60s = 1 minute between retries" />
          </div>
          <label class="checkbox-label" style="margin:0;align-self:end;padding-bottom:6px">
            <input type="checkbox" id="am-auto-reboot" onchange="document.getElementById('am-power-creds').style.display = this.checked ? 'grid' : 'none'" />
            Auto-restart server if still unmounted / stale
          </label>
        </div>
        <div id="am-power-creds" class="automount-power-creds" style="display:none">
          <div class="setting-group" style="margin:0">
            <label>Power Admin ID</label>
            <input type="text" id="am-admin-id" placeholder="admin" autocomplete="username" />
          </div>
          <div class="setting-group" style="margin:0">
            <label>Power Admin Password</label>
            <input type="password" id="am-admin-pass" placeholder="Enter Power Control password" autocomplete="current-password" />
          </div>
        </div>
        <div id="am-live-results" style="margin-top:14px"></div>
        <div class="page-actions-row" style="margin-top:14px;justify-content:flex-end">
          <button type="button" class="btn-secondary btn-sm" onclick="document.getElementById('diag-output-modal').style.display='none'">Close</button>
          <button type="button" class="btn-warning btn-sm" id="am-start-btn" onclick="executeAutoMount('${esc(targetIdent)}','${esc(mountPoint)}')"><i class="fas fa-redo"></i> Run Auto-Mount Now</button>
        </div>
      </div>`,
    );
  };

  window.executeAutoMount = async function (targetIdent, mountPoint) {
    const attemptsEl = document.getElementById("am-max-attempts");
    const delayEl = document.getElementById("am-retry-delay");
    const rebootEl = document.getElementById("am-auto-reboot");
    const adminIdEl = document.getElementById("am-admin-id");
    const adminPassEl = document.getElementById("am-admin-pass");
    const startBtn = document.getElementById("am-start-btn");
    const box = document.getElementById("am-live-results");

    const maxAttempts = Math.max(1, Math.min(10, parseInt(attemptsEl?.value || "5", 10) || 5));
    const retryDelay = Math.max(1, Math.min(300, parseInt(delayEl?.value || "60", 10) || 60));
    const autoReboot = Boolean(rebootEl?.checked);
    const payload = {
      agent_id: targetIdent || "ALL",
      mount_point: mountPoint || "ALL",
      max_attempts: maxAttempts,
      retry_delay: retryDelay,
      auto_reboot: autoReboot,
    };
    if (autoReboot) {
      payload.admin_id = (adminIdEl?.value || "").trim();
      payload.admin_password = adminPassEl?.value || "";
      if (!payload.admin_id || !payload.admin_password) {
        showToast("Enter Power Admin ID & Password to enable auto-restart on failure.", "error");
        return;
      }
    }

    if (startBtn) startBtn.disabled = true;
    if (box) box.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Dispatching ${maxAttempts}-attempt auto-mount (${retryDelay}s interval)…</div>`;

    try {
      const res = await fetch(`${API_BASE}/server_monitor/api/mount/automount`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        if (box) box.innerHTML = `<div class="analysis-error">${esc(data.error || "Auto-mount failed to start")}</div>`;
        if (startBtn) startBtn.disabled = false;
        return;
      }
      const queued = data.queued || [];
      const offline = data.offline || [];
      if (!queued.length) {
        if (box) box.innerHTML = `<div class="analysis-error">No online agents available (${offline.length} offline).</div>`;
        if (startBtn) startBtn.disabled = false;
        return;
      }

      const jobMap = {};
      queued.forEach((q) => {
        jobMap[q.cmd_id] = { ...q, status: "running", result: null };
      });
      const renderJobs = () => {
        if (!box) return;
        const rowsHtml = Object.values(jobMap).map((j) => {
          if (j.status === "running") {
            return `<div class="automount-srv-card">
              <div class="automount-srv-head"><b>${esc(j.server_name)}</b> <span class="mono dim">${esc(j.ip_address)}</span> <span class="mnt-badge mnt-warn"><i class="fas fa-spinner fa-spin"></i> Retrying (${maxAttempts}x @ ${retryDelay}s)…</span></div>
            </div>`;
          }
          const r = j.result || {};
          const st = r.status || (j.status === "error" ? "FAILED" : "COMPLETED");
          const bCls = st === "FAILED" ? "mnt-crit" : st === "PARTIAL" ? "mnt-warn" : "mnt-ok";
          const mountedHtml = (r.mounted || []).map((m) => `
            <div class="automount-item ok">
              <div><span class="mnt-dot dot-ok"></span> <b>${esc(m.mount_point)}</b> <span class="mono dim">(${esc(m.expected_device)})</span></div>
              <div style="font-size:11.5px;margin-top:3px">${esc(m.description)}</div>
              ${m.tmp_backup ? `<div class="mnt-tmp-note"><i class="fas fa-folder-open"></i> Non-empty mountpoint mounted at tmp: <b>${esc(m.tmp_backup.tmp_path)}</b> (${m.tmp_backup.item_count} item(s))</div>` : ""}
            </div>`).join("");
          const failedHtml = (r.failed || []).map((f) => `
            <div class="automount-item err">
              <div><span class="mnt-dot dot-crit"></span> <b>${esc(f.mount_point)}</b> <span class="mono dim">(${esc(f.expected_device)})</span> — Failed after ${f.attempts_used} attempts</div>
              ${f.tmp_backup ? `<div class="mnt-tmp-note"><i class="fas fa-folder-open"></i> Non-empty mountpoint mounted at tmp: <b>${esc(f.tmp_backup.tmp_path)}</b> before mount attempts</div>` : ""}
              ${(f.issues && f.issues.length) ? `<ul class="mnt-issue-list">${f.issues.map((it) => `<li>${esc(it)}</li>`).join("")}</ul>` : ""}
              ${f.last_error ? `<div class="dim mono" style="font-size:11px;margin-top:4px">Last error: ${esc(f.last_error)}</div>` : ""}
              <details style="margin-top:6px">
                <summary style="cursor:pointer;font-size:11px;color:var(--accent-light)">View Full Diagnostics Output (ping, TCP port, fstab, dmesg, journalctl)</summary>
                <pre class="diag-pre" style="margin-top:6px;max-height:220px">${esc(f.diagnostics_output || "No output")}</pre>
              </details>
            </div>`).join("");
          const restartBtn = (r.failed_count > 0 && !r.reboot_scheduled)
            ? `<button type="button" class="btn-danger btn-xs" onclick="document.getElementById('diag-output-modal').style.display='none';if(typeof openPowerControlModal==='function')openPowerControlModal(['${esc(j.agent_id)}'],'reboot')"><i class="fas fa-power-off"></i> Restart Server</button>`
            : (r.reboot_scheduled ? `<span class="mnt-badge mnt-warn"><i class="fas fa-power-off"></i> Reboot Scheduled (3s)</span>` : "");

          return `<div class="automount-srv-card">
            <div class="automount-srv-head">
              <div><b>${esc(j.server_name)}</b> <span class="mono dim">${esc(j.ip_address)}</span></div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="mnt-badge ${bCls}">${esc(st)}</span>
                ${restartBtn}
              </div>
            </div>
            <div class="dim" style="font-size:11.5px;margin-bottom:6px">${esc(r.summary || j.error || "")}</div>
            ${mountedHtml}
            ${failedHtml}
          </div>`;
        }).join("");

        const offlineHtml = offline.length
          ? `<div class="dim" style="font-size:11.5px;margin-top:8px">Skipped offline agent(s): ${offline.map((o) => esc(o.server_name)).join(", ")}</div>`
          : "";
        box.innerHTML = rowsHtml + offlineHtml;
      };

      renderJobs();
      const deadline = Date.now() + (maxAttempts * retryDelay + 120) * 1000;
      const pollLoop = async () => {
        const pendingIds = Object.values(jobMap).filter((j) => j.status === "running").map((j) => j.cmd_id);
        if (!pendingIds.length || Date.now() > deadline) {
          if (pendingIds.length) {
            pendingIds.forEach((cid) => {
              jobMap[cid].status = "error";
              jobMap[cid].error = "Timed out waiting for agent response";
            });
            renderJobs();
          }
          if (startBtn) startBtn.disabled = false;
          loadMountsPortal();
          if (typeof window.refreshCurrentMountsTab === "function") window.refreshCurrentMountsTab();
          return;
        }
        await Promise.all(
          pendingIds.map(async (cid) => {
            try {
              const r = await fetch(`${API_BASE}/server_monitor/api/commands/${encodeURIComponent(cid)}`);
              if (!r.ok) return;
              const info = await r.json();
              if (info.status === "completed" || info.status === "error") {
                jobMap[cid].status = info.status;
                jobMap[cid].result = info.result || {};
              }
            } catch (_) {}
          }),
        );
        renderJobs();
        if (Object.values(jobMap).some((j) => j.status === "running")) {
          setTimeout(pollLoop, 1200);
        } else {
          if (startBtn) startBtn.disabled = false;
          loadMountsPortal();
          if (typeof window.refreshCurrentMountsTab === "function") window.refreshCurrentMountsTab();
        }
      };
      setTimeout(pollLoop, 1200);
    } catch (e) {
      if (box) box.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      if (startBtn) startBtn.disabled = false;
    }
  };

  window.mountsSpeedTest = function (serverName, mountpoint) {
    const mb = prompt(`Run write/read throughput test on ${serverName}:${mountpoint}\nTest size in MB (16 - 2048):`, "128");
    if (!mb) return;
    showDiagModal(`Mount I/O Speed Test — ${serverName}:${mountpoint}`, `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Running ${esc(mb)}MB write(fsync) &amp; read benchmark…</div>`);
    fetch(`${API_BASE}/server_monitor/api/mount_speed_test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: serverName, mountpoint, count_mb: parseInt(mb, 10) || 128 }),
    }).then((r) => r.json()).then((d) => {
      if (!d.success && !d.tx_mbps) {
        showDiagModal(`Speed Test — ${mountpoint}`, `<div class="analysis-error">${esc(d.error || "Test pending or failed")}</div>`);
        return;
      }
      showDiagModal(`Mount I/O Speed Test — ${serverName}:${mountpoint}`, `
        <div class="mounts-kpi-grid">
          <div class="mnt-kpi ok"><span class="mnt-kpi-val">${d.tx_mbps ?? "—"} MB/s</span><span class="mnt-kpi-lbl">Write (TX): ${esc(d.tx_raw || "")}</span></div>
          <div class="mnt-kpi ok"><span class="mnt-kpi-val">${d.rx_mbps ?? "—"} MB/s</span><span class="mnt-kpi-lbl">Read (RX): ${esc(d.rx_raw || "")}</span></div>
          <div class="mnt-kpi"><span class="mnt-kpi-val">${d.cache_dropped ? "Bypassed" : "Cached"}</span><span class="mnt-kpi-lbl">Page Cache</span></div>
        </div>
      `);
    }).catch((e) => showDiagModal("Speed Test Error", `<div class="analysis-error">${esc(e.message)}</div>`));
  };

  /* ═══════════════════════════════════════════════════════════════
     2. ADVANCED JOURNALCTL & DMESG LOG EXPLORER + TRAVERSAL
  ═══════════════════════════════════════════════════════════════ */
  const _logViewerState = {}; // keyed by prefix ("modal" | "page")
  const _fetchedUnitsCache = {}; // serverName -> [unitNames...]

  function getServerServicesOptionsHTML(serverName, selectedVal) {
    const srv = (window.currentServersData || []).find((s) => s.name === serverName);
    const svcMap = new Map();
    const rawSvcs = (srv && srv.latest_metrics && srv.latest_metrics.services) || [];
    rawSvcs.forEach((s) => {
      const n = (s.name || "").trim();
      if (!n) return;
      const unit = n.endsWith(".service") ? n : `${n}.service`;
      svcMap.set(unit, s.active || "");
    });
    (_fetchedUnitsCache[serverName] || []).forEach((u) => {
      if (u && !svcMap.has(u)) svcMap.set(u, "");
    });

    const rank = (st) => (st === "failed" ? 0 : st === "active" ? 1 : 2);
    const items = [...svcMap.entries()].sort((a, b) => rank(a[1]) - rank(b[1]) || a[0].localeCompare(b[0]));

    return (
      `<option value="">-- Select a service --</option>` +
      items
        .map(([u, st]) => {
          const tag = st ? ` (${st})` : "";
          return `<option value="${esc(u)}" ${selectedVal === u ? "selected" : ""}>${esc(u)}${esc(tag)}</option>`;
        })
        .join("") +
      `<option value="__custom__" ${selectedVal === "__custom__" ? "selected" : ""}>Custom / multiple units…</option>`
    );
  }

  window.onLogServerChange = function (prefix) {
    const srv = $(`${prefix}-log-server`)?.value || "";
    const unitSel = $(`${prefix}-jc-unit-select`);
    if (unitSel) {
      unitSel.innerHTML = getServerServicesOptionsHTML(srv, "");
    }
    const unitInp = $(`${prefix}-jc-unit`);
    if (unitInp) {
      unitInp.value = "";
      unitInp.style.display = "none";
    }
    const useUnit = $(`${prefix}-jc-use-unit`);
    if (useUnit) useUnit.checked = false;
    updateCmdPreview(prefix);
  };

  window.onJournalUnitSelect = function (prefix) {
    const sel = $(`${prefix}-jc-unit-select`);
    const inp = $(`${prefix}-jc-unit`);
    const chk = $(`${prefix}-jc-use-unit`);
    if (!sel || !inp || !chk) return;
    const v = sel.value;
    if (v === "__custom__") {
      inp.style.display = "block";
      inp.focus();
      chk.checked = true;
    } else if (v) {
      inp.style.display = "none";
      inp.value = v;
      chk.checked = true;
    } else {
      inp.style.display = "none";
      inp.value = "";
      chk.checked = false;
    }
    updateCmdPreview(prefix);
  };

  window.refreshJournalUnits = function (prefix) {
    const srv = $(`${prefix}-log-server`)?.value;
    if (!srv) return;
    const btn = $(`${prefix}-jc-refresh-units`);
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i>`;
    }
    fetch(`${API_BASE}/server_monitor/api/journalctl`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv, options: { mode: "list_units" } }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.units && d.units.length) {
          _fetchedUnitsCache[srv] = d.units;
          const unitSel = $(`${prefix}-jc-unit-select`);
          const cur = unitSel ? unitSel.value : "";
          if (unitSel) unitSel.innerHTML = getServerServicesOptionsHTML(srv, cur);
          showToast(`Loaded ${d.units.length} systemd units from ${srv}`, "success");
        } else {
          showToast(d.error || "Could not fetch unit list", "warning");
        }
      })
      .catch((e) => showToast(e.message, "error"))
      .finally(() => {
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `<i class="fas fa-sync"></i> Fetch All`;
        }
      });
  };

  function buildLogExplorerHTML(prefix, fixedServerName) {
    const initialSrv = fixedServerName || (getDiagServers()[0] ? getDiagServers()[0].name : "");
    const srvPick = fixedServerName
      ? `<input type="hidden" id="${prefix}-log-server" value="${esc(fixedServerName)}" />`
      : `<div class="log-opt"><label>Server</label><select id="${prefix}-log-server" onchange="onLogServerChange('${prefix}')">${serverSelectOptions()}</select></div>`;

    return `
      <div class="log-explorer" id="${prefix}-log-explorer">
        <div class="log-tool-tabs">
          <button type="button" class="log-tool-btn active" data-tool="journalctl" onclick="switchLogTool('${prefix}','journalctl')"><i class="fas fa-book-open"></i> journalctl (Advanced)</button>
          <button type="button" class="log-tool-btn" data-tool="dmesg" onclick="switchLogTool('${prefix}','dmesg')"><i class="fas fa-microchip"></i> dmesg (Advanced)</button>
          <button type="button" class="log-tool-btn" data-tool="gpu" onclick="switchLogTool('${prefix}','gpu')"><i class="fas fa-tv"></i> GPU (nvidia-smi)</button>
        </div>

        <!-- JOURNALCTL OPTIONS PANEL -->
        <div id="${prefix}-panel-journalctl" class="log-opts-panel">
          <div class="log-opts-grid">
            ${srvPick}
            <div class="log-opt">
              <label>Mode</label>
              <select id="${prefix}-jc-mode" onchange="updateCmdPreview('${prefix}')">
                <option value="logs" selected>Log Entries</option>
                <option value="list_boots">--list-boots</option>
                <option value="disk_usage">--disk-usage</option>
              </select>
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-lines" checked onchange="updateCmdPreview('${prefix}')"> -n / --lines</label>
              <input type="text" id="${prefix}-jc-lines" value="200" placeholder="200 or all" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label style="justify-content:space-between;width:100%">
                <span><input type="checkbox" id="${prefix}-jc-use-unit" onchange="updateCmdPreview('${prefix}')"> -u / --unit (Service)</span>
                <button type="button" class="btn-secondary btn-xs" id="${prefix}-jc-refresh-units" onclick="refreshJournalUnits('${prefix}')" title="Fetch full systemd unit list from agent" style="padding:2px 6px;font-size:10px"><i class="fas fa-sync"></i> Fetch All</button>
              </label>
              <select id="${prefix}-jc-unit-select" onchange="onJournalUnitSelect('${prefix}')">
                ${getServerServicesOptionsHTML(initialSrv, "")}
              </select>
              <input type="text" id="${prefix}-jc-unit" style="display:none;margin-top:4px" placeholder="e.g. ssh.service,nginx.service" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-prio" onchange="updateCmdPreview('${prefix}')"> -p / --priority</label>
              <select id="${prefix}-jc-prio" onchange="updateCmdPreview('${prefix}')">
                <option value="emerg">0: emerg</option>
                <option value="alert">1: alert</option>
                <option value="crit">2: crit</option>
                <option value="err" selected>3: err</option>
                <option value="warning">4: warning</option>
                <option value="notice">5: notice</option>
                <option value="info">6: info</option>
                <option value="debug">7: debug</option>
                <option value="err..emerg">err..emerg</option>
                <option value="warning..emerg">warning..emerg</option>
              </select>
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-boot" onchange="updateCmdPreview('${prefix}')"> -b / --boot</label>
              <input type="text" id="${prefix}-jc-boot" value="0" placeholder="0, -1, -2, boot_id" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-since" onchange="updateCmdPreview('${prefix}')"> --since</label>
              <input type="text" id="${prefix}-jc-since" value="1 hour ago" placeholder="today, 1 hour ago, YYYY-MM-DD" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-until" onchange="updateCmdPreview('${prefix}')"> --until</label>
              <input type="text" id="${prefix}-jc-until" value="now" placeholder="now or YYYY-MM-DD HH:MM" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-ident" onchange="updateCmdPreview('${prefix}')"> -t / --identifier</label>
              <input type="text" id="${prefix}-jc-ident" placeholder="e.g. kernel, sshd, sudo" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-grep" onchange="updateCmdPreview('${prefix}')"> -g / --grep (regex)</label>
              <input type="text" id="${prefix}-jc-grep" placeholder="e.g. failed|timeout|oom" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-out" onchange="updateCmdPreview('${prefix}')"> -o / --output</label>
              <select id="${prefix}-jc-out" onchange="updateCmdPreview('${prefix}')">
                <option value="short">short</option>
                <option value="short-iso" selected>short-iso</option>
                <option value="short-precise">short-precise</option>
                <option value="short-monotonic">short-monotonic</option>
                <option value="verbose">verbose</option>
                <option value="json">json</option>
                <option value="cat">cat</option>
              </select>
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-jc-use-field" onchange="updateCmdPreview('${prefix}')"> Journal Field Match</label>
              <input type="text" id="${prefix}-jc-field" placeholder="_COMM=sshd _UID=0" oninput="updateCmdPreview('${prefix}')" />
            </div>
          </div>
          <div class="log-flags-row">
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-jc-k" onchange="updateCmdPreview('${prefix}')"> -k (Kernel)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-jc-r" onchange="updateCmdPreview('${prefix}')"> -r (Reverse / Newest First)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-jc-x" onchange="updateCmdPreview('${prefix}')"> -x (Catalog)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-jc-utc" onchange="updateCmdPreview('${prefix}')"> --utc</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-jc-nohost" onchange="updateCmdPreview('${prefix}')"> --no-hostname</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-jc-case" onchange="updateCmdPreview('${prefix}')"> Case-sensitive grep</label>
          </div>
          <div class="log-cmd-bar">
            <code id="${prefix}-jc-preview" class="log-cmd-preview">journalctl --no-pager -n 200</code>
            <button type="button" class="btn-primary btn-sm" onclick="executeJournalctl('${prefix}')"><i class="fas fa-play"></i> Run journalctl</button>
          </div>
        </div>

        <!-- DMESG OPTIONS PANEL -->
        <div id="${prefix}-panel-dmesg" class="log-opts-panel" style="display:none">
          <div class="log-opts-grid">
            ${fixedServerName ? "" : `<div class="log-opt"><label>Server</label><select id="${prefix}-dm-server">${serverSelectOptions()}</select></div>`}
            <div class="log-opt">
              <label>Timestamp Format</label>
              <select id="${prefix}-dm-ts" onchange="updateCmdPreview('${prefix}')">
                <option value="ctime" selected>-T (Human ctime)</option>
                <option value="iso">--time-format=iso</option>
                <option value="reltime">--reltime</option>
                <option value="delta">-d (Time delta)</option>
                <option value="notime">-t (No timestamps)</option>
                <option value="raw">-r (Raw buffer)</option>
              </select>
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-dm-use-level" onchange="updateCmdPreview('${prefix}')"> -l / --level</label>
              <select id="${prefix}-dm-level" onchange="updateCmdPreview('${prefix}')">
                <option value="emerg">emerg</option>
                <option value="alert">alert</option>
                <option value="crit">crit</option>
                <option value="err" selected>err</option>
                <option value="warn">warn</option>
                <option value="notice">notice</option>
                <option value="info">info</option>
                <option value="debug">debug</option>
                <option value="emerg,alert,crit,err">emerg..err</option>
                <option value="emerg,alert,crit,err,warn">emerg..warn</option>
              </select>
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-dm-use-fac" onchange="updateCmdPreview('${prefix}')"> -f / --facility</label>
              <select id="${prefix}-dm-fac" onchange="updateCmdPreview('${prefix}')">
                <option value="kern" selected>kern</option>
                <option value="user">user</option>
                <option value="daemon">daemon</option>
                <option value="auth">auth</option>
                <option value="syslog">syslog</option>
                <option value="mail">mail</option>
              </select>
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-dm-use-since" onchange="updateCmdPreview('${prefix}')"> --since</label>
              <input type="text" id="${prefix}-dm-since" value="1 hour ago" placeholder="1 hour ago, today" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-dm-use-until" onchange="updateCmdPreview('${prefix}')"> --until</label>
              <input type="text" id="${prefix}-dm-until" value="now" placeholder="now" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label><input type="checkbox" id="${prefix}-dm-use-grep" onchange="updateCmdPreview('${prefix}')"> Filter / Grep (regex)</label>
              <input type="text" id="${prefix}-dm-grep" placeholder="e.g. nfs|i/o|oom|nvme|usb" oninput="updateCmdPreview('${prefix}')" />
            </div>
            <div class="log-opt">
              <label>Max Lines (tail)</label>
              <input type="number" id="${prefix}-dm-lines" value="300" min="10" max="5000" oninput="updateCmdPreview('${prefix}')" />
            </div>
          </div>
          <div class="log-flags-row">
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-dm-k" onchange="updateCmdPreview('${prefix}')"> -k (Kernel)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-dm-u" onchange="updateCmdPreview('${prefix}')"> -u (Userspace)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-dm-x" onchange="updateCmdPreview('${prefix}')"> -x (Decode facility/level)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-dm-H" onchange="updateCmdPreview('${prefix}')"> -H (Human)</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-dm-rev" onchange="updateCmdPreview('${prefix}')"> Newest First</label>
            <label class="log-flag-chip"><input type="checkbox" id="${prefix}-dm-icase" checked onchange="updateCmdPreview('${prefix}')"> Ignore case grep</label>
          </div>
          <div class="log-cmd-bar">
            <code id="${prefix}-dm-preview" class="log-cmd-preview">dmesg -T | tail -n 300</code>
            <button type="button" class="btn-primary btn-sm" onclick="executeDmesg('${prefix}')"><i class="fas fa-play"></i> Run dmesg</button>
          </div>
        </div>

        <!-- GPU PANEL -->
        <div id="${prefix}-panel-gpu" class="log-opts-panel" style="display:none">
          <div class="log-cmd-bar">
            <span class="dim" style="font-size:12px">Fetch live GPU count, utilization, VRAM, temperature, chart, and running GPU processes via <code>nvidia-smi</code></span>
            <button type="button" class="btn-primary btn-sm" onclick="executeLogExplorerGpu('${prefix}')"><i class="fas fa-microchip"></i> Run nvidia-smi</button>
          </div>
        </div>

        <!-- TRAVERSAL TOOLBAR & OUTPUT -->
        <div id="${prefix}-traversal-bar" class="log-traversal-bar" style="display:none">
          <div class="log-search-group">
            <i class="fas fa-search"></i>
            <input type="text" id="${prefix}-trav-query" placeholder="Traverse / highlight in output…" oninput="renderLogOutput('${prefix}')" />
            <span id="${prefix}-trav-count" class="dim" style="font-size:11px;white-space:nowrap">0 matches</span>
            <button type="button" class="btn-secondary btn-xs" onclick="jumpLogMatch('${prefix}', -1)" title="Previous match"><i class="fas fa-chevron-up"></i></button>
            <button type="button" class="btn-secondary btn-xs" onclick="jumpLogMatch('${prefix}', 1)" title="Next match"><i class="fas fa-chevron-down"></i></button>
          </div>
          <div class="log-sev-pills">
            <button type="button" class="log-sev-pill active" data-sev="all" onclick="setLogSevFilter('${prefix}','all',this)">All</button>
            <button type="button" class="log-sev-pill" data-sev="err" onclick="setLogSevFilter('${prefix}','err',this)">Errors</button>
            <button type="button" class="log-sev-pill" data-sev="warn" onclick="setLogSevFilter('${prefix}','warn',this)">Warnings</button>
          </div>
          <div class="page-actions-row">
            <button type="button" class="btn-secondary btn-xs" onclick="copyLogOutput('${prefix}')"><i class="fas fa-copy"></i> Copy</button>
            <button type="button" class="btn-secondary btn-xs" onclick="downloadLogOutput('${prefix}')"><i class="fas fa-download"></i> .log</button>
          </div>
        </div>
        <div id="${prefix}-log-output" style="margin-top:10px"></div>
      </div>`;
  }

  window.switchLogTool = function (prefix, tool) {
    const root = $(`${prefix}-log-explorer`);
    if (!root) return;
    root.querySelectorAll(".log-tool-btn").forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
    ["journalctl", "dmesg", "gpu"].forEach((t) => {
      const p = $(`${prefix}-panel-${t}`);
      if (p) p.style.display = t === tool ? "block" : "none";
    });
    updateCmdPreview(prefix);
  };

  function buildJournalctlOptions(prefix) {
    const g = (id) => $(`${prefix}-${id}`);
    const opts = { mode: g("jc-mode")?.value || "logs" };
    if (g("jc-use-lines")?.checked) opts.lines = g("jc-lines")?.value || "200";
    if (g("jc-use-unit")?.checked && g("jc-unit")?.value.trim()) opts.unit = g("jc-unit").value.trim();
    if (g("jc-use-prio")?.checked) opts.priority = g("jc-prio")?.value;
    if (g("jc-use-boot")?.checked && g("jc-boot")?.value.trim()) opts.boot = g("jc-boot").value.trim();
    if (g("jc-use-since")?.checked && g("jc-since")?.value.trim()) opts.since = g("jc-since").value.trim();
    if (g("jc-use-until")?.checked && g("jc-until")?.value.trim()) opts.until = g("jc-until").value.trim();
    if (g("jc-use-ident")?.checked && g("jc-ident")?.value.trim()) opts.identifier = g("jc-ident").value.trim();
    if (g("jc-use-grep")?.checked && g("jc-grep")?.value.trim()) opts.grep = g("jc-grep").value.trim();
    if (g("jc-use-out")?.checked) opts.output = g("jc-out")?.value;
    if (g("jc-use-field")?.checked && g("jc-field")?.value.trim()) opts.field_match = g("jc-field").value.trim();
    if (g("jc-k")?.checked) opts.kernel = true;
    if (g("jc-r")?.checked) opts.reverse = true;
    if (g("jc-x")?.checked) opts.catalog = true;
    if (g("jc-utc")?.checked) opts.utc = true;
    if (g("jc-nohost")?.checked) opts.no_hostname = true;
    if (g("jc-case")?.checked) opts.case_sensitive = true;
    return opts;
  }

  function buildDmesgOptions(prefix) {
    const g = (id) => $(`${prefix}-${id}`);
    const opts = {
      timestamp_mode: g("dm-ts")?.value || "ctime",
      lines: parseInt(g("dm-lines")?.value || "300", 10) || 300,
    };
    if (g("dm-use-level")?.checked) opts.level = g("dm-level")?.value;
    if (g("dm-use-fac")?.checked) opts.facility = g("dm-fac")?.value;
    if (g("dm-use-since")?.checked && g("dm-since")?.value.trim()) opts.since = g("dm-since").value.trim();
    if (g("dm-use-until")?.checked && g("dm-until")?.value.trim()) opts.until = g("dm-until").value.trim();
    if (g("dm-use-grep")?.checked && g("dm-grep")?.value.trim()) opts.grep = g("dm-grep").value.trim();
    if (g("dm-k")?.checked) opts.kernel = true;
    if (g("dm-u")?.checked) opts.userspace = true;
    if (g("dm-x")?.checked) opts.decode = true;
    if (g("dm-H")?.checked) opts.human = true;
    if (g("dm-rev")?.checked) opts.reverse = true;
    opts.grep_ignore_case = Boolean(g("dm-icase")?.checked);
    return opts;
  }

  window.updateCmdPreview = function (prefix) {
    const jc = buildJournalctlOptions(prefix);
    const jcEl = $(`${prefix}-jc-preview`);
    if (jcEl) {
      if (jc.mode === "list_boots") jcEl.textContent = "journalctl --no-pager --list-boots";
      else if (jc.mode === "disk_usage") jcEl.textContent = "journalctl --no-pager --disk-usage";
      else {
        const p = ["journalctl", "--no-pager"];
        if (jc.lines && jc.lines !== "all") p.push(`-n ${jc.lines}`);
        if (jc.unit) p.push(`-u ${jc.unit}`);
        if (jc.priority) p.push(`-p ${jc.priority}`);
        if (jc.boot) p.push(`-b ${jc.boot}`);
        if (jc.since) p.push(`--since "${jc.since}"`);
        if (jc.until) p.push(`--until "${jc.until}"`);
        if (jc.identifier) p.push(`-t ${jc.identifier}`);
        if (jc.output) p.push(`-o ${jc.output}`);
        if (jc.kernel) p.push("-k");
        if (jc.reverse) p.push("-r");
        if (jc.catalog) p.push("-x");
        if (jc.utc) p.push("--utc");
        if (jc.no_hostname) p.push("--no-hostname");
        if (jc.grep) p.push(`-g "${jc.grep}"`);
        if (jc.field_match) p.push(jc.field_match);
        jcEl.textContent = p.join(" ");
      }
    }

    const dm = buildDmesgOptions(prefix);
    const dmEl = $(`${prefix}-dm-preview`);
    if (dmEl) {
      const p = ["dmesg"];
      const tsFlag = { ctime: "-T", reltime: "--reltime", delta: "-d", iso: "--time-format=iso", notime: "-t", raw: "-r" }[dm.timestamp_mode];
      if (tsFlag) p.push(tsFlag);
      if (dm.level) p.push(`-l ${dm.level}`);
      if (dm.facility) p.push(`-f ${dm.facility}`);
      if (dm.kernel) p.push("-k");
      if (dm.userspace) p.push("-u");
      if (dm.decode) p.push("-x");
      if (dm.human) p.push("-H");
      if (dm.since) p.push(`--since "${dm.since}"`);
      if (dm.until) p.push(`--until "${dm.until}"`);
      if (dm.grep) p.push(`| grep ${dm.grep_ignore_case ? "-i " : ""}"${dm.grep}"`);
      p.push(`| tail -n ${dm.lines}`);
      dmEl.textContent = p.join(" ");
    }
  };

  window.executeJournalctl = function (prefix) {
    const srv = $(`${prefix}-log-server`)?.value;
    if (!srv) return;
    const opts = buildJournalctlOptions(prefix);
    const out = $(`${prefix}-log-output`);
    if (out) out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Running journalctl on ${esc(srv)}…</div>`;
    fetch(`${API_BASE}/server_monitor/api/journalctl`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv, options: opts }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d.success) {
          if (out) out.innerHTML = `<div class="analysis-error">${esc(d.error || "journalctl failed")}</div>`;
          const tb = $(`${prefix}-traversal-bar`);
          if (tb) tb.style.display = "none";
          return;
        }
        _logViewerState[prefix] = {
          lines: d.logs || [],
          cmd: d.command || "",
          sevFilter: "all",
          matchIndex: 0,
          matches: [],
          filename: `${srv}_journalctl.log`,
        };
        const tb = $(`${prefix}-traversal-bar`);
        if (tb) tb.style.display = "flex";
        renderLogOutput(prefix);
      })
      .catch((e) => {
        if (out) out.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      });
  };

  window.executeDmesg = function (prefix) {
    const srv = $(`${prefix}-dm-server`)?.value || $(`${prefix}-log-server`)?.value;
    if (!srv) return;
    const opts = buildDmesgOptions(prefix);
    const out = $(`${prefix}-log-output`);
    if (out) out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Running dmesg on ${esc(srv)}…</div>`;
    fetch(`${API_BASE}/server_monitor/api/dmesg`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv, options: opts }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d.success) {
          if (out) out.innerHTML = `<div class="analysis-error">${esc(d.error || "dmesg failed")}</div>`;
          const tb = $(`${prefix}-traversal-bar`);
          if (tb) tb.style.display = "none";
          return;
        }
        _logViewerState[prefix] = {
          lines: d.logs || [],
          cmd: d.command || "",
          sevFilter: "all",
          matchIndex: 0,
          matches: [],
          filename: `${srv}_dmesg.log`,
        };
        const tb = $(`${prefix}-traversal-bar`);
        if (tb) tb.style.display = "flex";
        renderLogOutput(prefix);
      })
      .catch((e) => {
        if (out) out.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      });
  };

  function renderGpuChartsAndCards(containerEl, chartId, serverLabel, gpus, procs, rawOutput) {
    if (!containerEl) return;
    const totalVram = gpus.reduce((s, g) => s + (g.memory_total || 0), 0);
    const usedVram = gpus.reduce((s, g) => s + (g.memory_used || 0), 0);
    const avgUtil = gpus.length ? (gpus.reduce((s, g) => s + (g.utilization_gpu || 0), 0) / gpus.length).toFixed(1) : "0.0";
    const maxTemp = gpus.length ? Math.max(...gpus.map((g) => g.temperature || 0)).toFixed(0) : "0";
    const vramPct = totalVram ? ((usedVram / totalVram) * 100).toFixed(1) : "0.0";

    containerEl.innerHTML = `
      <div class="gpu-summary-wrap">
        <div class="mounts-kpi-grid" style="margin-bottom:12px">
          <div class="mnt-kpi ok"><span class="mnt-kpi-val">${gpus.length} GPU${gpus.length === 1 ? "" : "s"}</span><span class="mnt-kpi-lbl">${esc(serverLabel || "GPUs Detected")}</span></div>
          <div class="mnt-kpi"><span class="mnt-kpi-val">${avgUtil}%</span><span class="mnt-kpi-lbl">Avg GPU Utilization</span></div>
          <div class="mnt-kpi"><span class="mnt-kpi-val">${usedVram} / ${totalVram} MB</span><span class="mnt-kpi-lbl">VRAM Used (${vramPct}%)</span></div>
          <div class="mnt-kpi ${Number(maxTemp) >= 80 ? "crit" : Number(maxTemp) >= 70 ? "warn" : ""}"><span class="mnt-kpi-val">${maxTemp}°C</span><span class="mnt-kpi-lbl">Peak GPU Temp</span></div>
          <div class="mnt-kpi"><span class="mnt-kpi-val">${(procs || []).length}</span><span class="mnt-kpi-lbl">GPU Processes</span></div>
        </div>
        <div id="${chartId}" style="height:240px;margin-bottom:12px"></div>
        <div class="proc-table-wrap" style="margin-bottom:12px">
          <table class="proc-table">
            <thead><tr><th>GPU #</th><th>Model</th><th>Util %</th><th>VRAM Used / Total</th><th>Temp</th><th>Power</th></tr></thead>
            <tbody>
              ${gpus.map((g) => {
                const vp = g.memory_total ? ((g.memory_used / g.memory_total) * 100).toFixed(1) : "0.0";
                const pwr = g.power_limit_w ? `${g.power_draw_w || 0}W / ${g.power_limit_w}W` : (g.power_draw_w ? `${g.power_draw_w}W` : "—");
                return `<tr>
                  <td class="mono"><b>#${esc(g.index)}</b></td>
                  <td>${esc(g.name)}</td>
                  <td>${_miniProgBar(Number(g.utilization_gpu || 0), 75, 90)}</td>
                  <td class="mono">${g.memory_used || 0} / ${g.memory_total || 0} MB (${vp}%)</td>
                  <td class="mono">${g.temperature || 0}°C</td>
                  <td class="mono dim">${esc(pwr)}</td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
        ${(procs || []).length ? `
          <div class="proc-table-wrap" style="margin-bottom:12px">
            <table class="proc-table">
              <thead><tr><th>GPU #</th><th>PID</th><th>Process</th><th>VRAM Used</th></tr></thead>
              <tbody>
                ${procs.map((p) => `<tr>
                  <td class="mono">#${esc(p.gpu_index)}</td>
                  <td class="mono dim">${esc(p.pid)}</td>
                  <td class="cmd-cell mono">${esc(p.process_name)}</td>
                  <td class="mono">${p.used_memory_mb || 0} MB</td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>` : ""}
        ${rawOutput ? `<details class="gpu-raw-details"><summary>Raw <code>nvidia-smi</code> Output</summary><pre class="diag-pre" style="margin-top:8px">${esc(rawOutput)}</pre></details>` : ""}
      </div>`;

    if (typeof Highcharts !== "undefined" && document.getElementById(chartId) && gpus.length) {
      Highcharts.chart(chartId, {
        chart: { type: "column", backgroundColor: "transparent", height: 235, animation: false },
        credits: { enabled: false },
        exporting: { enabled: false },
        title: { text: `Per-GPU Metrics (${gpus.length} GPU${gpus.length === 1 ? "" : "s"})`, style: { fontSize: "12px", fontWeight: "700", color: "var(--text-primary,#e2e8f0)" } },
        xAxis: {
          categories: gpus.map((g) => `GPU ${g.index}`),
          lineColor: "var(--border,#334155)",
          labels: { style: { fontSize: "11px", color: "var(--text-secondary,#94a3b8)" } },
        },
        yAxis: {
          min: 0,
          max: 100,
          title: { text: null },
          gridLineColor: "var(--border,#1e293b)",
          labels: { style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" } },
        },
        tooltip: { shared: true, backgroundColor: "#0f172a", borderColor: "#334155", style: { color: "#e2e8f0", fontSize: "12px" } },
        legend: { itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px" } },
        plotOptions: { column: { borderWidth: 0, borderRadius: 4 } },
        series: [
          { name: "GPU Util (%)", color: "#667eea", data: gpus.map((g) => Number((g.utilization_gpu || 0).toFixed(1))) },
          { name: "VRAM (%)", color: "#06b6d4", data: gpus.map((g) => g.memory_total ? Number(((g.memory_used / g.memory_total) * 100).toFixed(1)) : 0) },
          { name: "Temp (°C)", color: "#f59e0b", data: gpus.map((g) => Number((g.temperature || 0).toFixed(1))) },
        ],
      });
    }
  }

  window.executeLogExplorerGpu = function (prefix) {
    const srv = $(`${prefix}-log-server`)?.value;
    if (!srv) return;
    const out = $(`${prefix}-log-output`);
    const tb = $(`${prefix}-traversal-bar`);
    if (tb) tb.style.display = "none";
    if (out) out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Checking GPUs &amp; running nvidia-smi on ${esc(srv)}…</div>`;
    fetch(`${API_BASE}/server_monitor/api/gpu_smi_live`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!out) return;
        if (d.success) {
          const chartId = `${prefix}-gpu-live-chart`;
          const label = `${d.server || srv}${d.server_ip ? " (" + d.server_ip + ")" : ""}`;
          renderGpuChartsAndCards(out, chartId, label, d.gpus || [], d.processes || [], d.output || "");
        } else {
          const gpuHosts = (window.currentServersData || []).filter((s) => (s.gpu?.gpus || []).length > 0);
          const pciHtml = (d.pci_gpus || []).length
            ? `<div class="dim" style="font-size:11px;margin-top:6px">Detected PCI GPU(s): ${esc(d.pci_gpus.join("; "))}</div>`
            : "";
          const jumpHtml = gpuHosts.length
            ? `<div style="margin-top:10px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span class="dim" style="font-size:11px">Available GPU servers:</span>
                ${gpuHosts.map((gs) => `<button type="button" class="btn-secondary btn-xs" onclick="selectGpuServerAndRun('${prefix}','${esc(gs.name)}')"><i class="fas fa-tv"></i> ${esc(gs.name)} (${esc(gs.ip)}) · ${gs.gpu.gpus.length} GPU</button>`).join("")}
              </div>`
            : "";
          out.innerHTML = `
            <div class="gpu-info-banner">
              <i class="fas fa-info-circle"></i>
              <div>
                <div><b>${esc(srv)}</b>: ${esc(d.error || "No NVIDIA GPU / nvidia-smi available on this host.")}</div>
                ${pciHtml}
                ${jumpHtml}
              </div>
            </div>`;
        }
      })
      .catch((e) => {
        if (out) out.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      });
  };

  window.selectGpuServerAndRun = function (prefix, srvName) {
    const sel = $(`${prefix}-log-server`);
    if (sel) sel.value = srvName;
    switchLogTool(prefix, "gpu");
    executeLogExplorerGpu(prefix);
  };

  function lineSevClass(line) {
    const l = line.toLowerCase();
    if (/\b(emerg|alert|crit|critical|err|error|failed|fatal|panic|oops|segfault|killed process)\b/.test(l)) return "log-sev-err";
    if (/\b(warn|warning|timeout|timed out|retry|stale)\b/.test(l)) return "log-sev-warn";
    return "";
  }

  window.setLogSevFilter = function (prefix, sev, btn) {
    const st = _logViewerState[prefix];
    if (!st) return;
    st.sevFilter = sev;
    st.matchIndex = 0;
    btn.closest(".log-sev-pills")?.querySelectorAll(".log-sev-pill").forEach((b) => b.classList.toggle("active", b === btn));
    renderLogOutput(prefix);
  };

  window.renderLogOutput = function (prefix) {
    const st = _logViewerState[prefix];
    const out = $(`${prefix}-log-output`);
    if (!st || !out) return;
    const query = ($(`${prefix}-trav-query`)?.value || "").trim();
    const qLower = query.toLowerCase();

    let filtered = st.lines;
    if (st.sevFilter === "err") filtered = st.lines.filter((l) => lineSevClass(l) === "log-sev-err");
    else if (st.sevFilter === "warn") filtered = st.lines.filter((l) => lineSevClass(l) === "log-sev-warn");

    const matches = [];
    const htmlLines = filtered.map((ln, idx) => {
      const sevCls = lineSevClass(ln);
      const hasMatch = qLower && ln.toLowerCase().includes(qLower);
      if (hasMatch) matches.push(idx);

      let textHtml = esc(ln);
      if (qLower) {
        const reSafe = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        textHtml = textHtml.replace(new RegExp(`(${reSafe})`, "gi"), `<mark class="log-mark">$1</mark>`);
      }
      return `<div class="log-line ${sevCls} ${hasMatch ? "log-match-row" : ""}" data-line-idx="${idx}"><span class="log-lnum">${idx + 1}</span><span class="log-ltxt">${textHtml}</span></div>`;
    });

    st.matches = matches;
    if (st.matchIndex >= matches.length) st.matchIndex = 0;

    const cntEl = $(`${prefix}-trav-count`);
    if (cntEl) cntEl.textContent = query ? `${matches.length} match${matches.length === 1 ? "" : "es"}` : `${filtered.length} lines`;

    out.innerHTML = `
      <div class="log-viewer-meta"><code>$ ${esc(st.cmd)}</code><span>${filtered.length} / ${st.lines.length} lines</span></div>
      <div class="log-viewer-box" id="${prefix}-log-box">
        ${htmlLines.length ? htmlLines.join("") : `<div class="sess-empty">No lines match current filter.</div>`}
      </div>`;
  };

  window.jumpLogMatch = function (prefix, delta) {
    const st = _logViewerState[prefix];
    const box = $(`${prefix}-log-box`);
    if (!st || !box || !st.matches.length) return;
    st.matchIndex = (st.matchIndex + delta + st.matches.length) % st.matches.length;
    const targetIdx = st.matches[st.matchIndex];
    box.querySelectorAll(".log-active-match").forEach((el) => el.classList.remove("log-active-match"));
    const row = box.querySelector(`[data-line-idx="${targetIdx}"]`);
    if (row) {
      row.classList.add("log-active-match");
      row.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    const cntEl = $(`${prefix}-trav-count`);
    if (cntEl) cntEl.textContent = `Match ${st.matchIndex + 1} of ${st.matches.length}`;
  };

  window.copyLogOutput = function (prefix) {
    const st = _logViewerState[prefix];
    if (!st) return;
    const text = st.lines.join("\n");
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(() => showToast("Logs copied to clipboard", "success"));
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast("Logs copied to clipboard", "success");
    }
  };

  window.downloadLogOutput = function (prefix) {
    const st = _logViewerState[prefix];
    if (!st) return;
    const blob = new Blob([st.lines.join("\n")], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = st.filename || "server.log";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  /* ═══════════════════════════════════════════════════════════════
     3. PER-SERVER MODAL NEW TABS (Mounts & Logs/Crash)
  ═══════════════════════════════════════════════════════════════ */
  window.renderServerMountsTab = function (s, el) {
    const ma = (s.latest_metrics || {}).mounts_analysis || {};
    const mounts = ma.mounts || s.network_mounts || [];
    el.innerHTML = `
      <div class="page-header-row" style="margin-bottom:12px">
        <div class="dim" style="font-size:12px">Total: <b>${mounts.length}</b> · Healthy: <b>${ma.healthy_count ?? 0}</b> · Stale: <b>${ma.stale_count ?? 0}</b> · Unmounted: <b>${ma.unmounted_count ?? 0}</b></div>
        <div class="page-actions-row">
          <button class="btn-secondary btn-sm" onclick="mountsScanHost('${esc(s.agent_id)}')"><i class="fas fa-search"></i> Scan Fstab</button>
          <button class="btn-secondary btn-sm" onclick="mountsSyncHost('${esc(s.agent_id)}')"><i class="fas fa-sync"></i> Check Now</button>
          <button class="btn-secondary btn-sm" onclick="mountsRepairHost('${esc(s.agent_id)}','/','mount_all')"><i class="fas fa-wrench"></i> Mount All</button>
          <button class="btn-warning btn-sm" onclick="mountsAutoMountPrompt('${esc(s.agent_id)}','ALL')"><i class="fas fa-redo"></i> Auto-Mount (5x)</button>
        </div>
      </div>
      ${mounts.length ? renderMountsTableHTML(s.agent_id, s.name, mounts) : `<div class="sess-empty">No network mounts detected. Click "Scan Fstab" to discover /etc/fstab mounts.</div>`}
    `;
  };

  window.renderServerDiagnosticsTab = function (s, el) {
    const add = s.additional_params || (s.latest_metrics || {}).additional_params || {};
    const gpu = s.gpu || (s.latest_metrics || {}).gpu;
    el.innerHTML = `
      <div class="mounts-kpi-grid" style="margin-bottom:14px">
        <div class="mnt-kpi"><span class="mnt-kpi-val">${fmtBytes(add.net_io?.rx_rate_bytes_sec || 0)}/s</span><span class="mnt-kpi-lbl">Net RX Rate</span></div>
        <div class="mnt-kpi"><span class="mnt-kpi-val">${fmtBytes(add.net_io?.tx_rate_bytes_sec || 0)}/s</span><span class="mnt-kpi-lbl">Net TX Rate</span></div>
        <div class="mnt-kpi"><span class="mnt-kpi-val">${add.nfs_faults ?? 0}</span><span class="mnt-kpi-lbl">NFS RPC Faults</span></div>
        <div class="mnt-kpi"><span class="mnt-kpi-val">${add.max_nfs_latency_ms ?? 0} ms</span><span class="mnt-kpi-lbl">Max NFS Latency</span></div>
        <div class="mnt-kpi"><span class="mnt-kpi-val">${add.inlet_temp_c != null ? add.inlet_temp_c + "°C" : "—"}</span><span class="mnt-kpi-lbl">Inlet Temp</span></div>
        <div class="mnt-kpi ${gpu?.gpus?.length ? "ok" : ""}"><span class="mnt-kpi-val">${gpu?.gpus?.length ? gpu.gpus.length + " GPU" : "0 GPU"}</span><span class="mnt-kpi-lbl">NVIDIA GPUs</span></div>
      </div>
      ${gpu?.gpus?.length ? `<div id="modal-gpu-section" class="chart-card" style="margin-bottom:14px"></div>` : ""}
      <div class="diag-modal-toolbar" style="margin-bottom:14px">
        <button class="btn-secondary btn-sm" onclick="fetchModalCrashAnalysis('${esc(s.name)}', false)"><i class="fas fa-history"></i> Last Recorded Crash</button>
        <button class="btn-secondary btn-sm" onclick="fetchModalCrashAnalysis('${esc(s.name)}', true)"><i class="fas fa-bomb"></i> Live Crash Scan</button>
      </div>
      <div id="modal-crash-box" style="margin-bottom:14px"></div>
      ${buildLogExplorerHTML("modal", s.name)}
    `;
    if (gpu?.gpus?.length) {
      renderGpuChartsAndCards($("modal-gpu-section"), "modal-gpu-telemetry-chart", `${s.name} (${s.ip || ""})`, gpu.gpus, gpu.processes || [], "");
    }
    updateCmdPreview("modal");
  };

  window.fetchModalCrashAnalysis = function (serverName, live) {
    const out = $("modal-crash-box");
    if (out) out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> ${live ? "Scanning boot logs on agent…" : "Loading recorded crash…"}</div>`;
    fetch(`${API_BASE}/server_monitor/api/server_crash_analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: serverName, live }),
    }).then((r) => r.json()).then((d) => {
      if (!out) return;
      if (!d.success) {
        out.innerHTML = `<div class="analysis-error">${esc(d.error || "No crash data")}</div>`;
        return;
      }
      const c = d.crash || {};
      out.innerHTML = `
        <div class="mnt-server-card">
          <p><b>Cause:</b> <span class="mnt-badge mnt-warn">${esc(c.cause || "unknown")}</span> &nbsp; <b>Culprit:</b> ${esc(c.culprit || "—")}</p>
          <p style="margin:8px 0">${esc(c.summary || "")}</p>
          <pre class="diag-pre">${esc(JSON.stringify(c.evidence || {}, null, 2))}</pre>
        </div>`;
    });
  };

  /* ═══════════════════════════════════════════════════════════════
     4. DIAGNOSTICS PAGE (5 SUB-TABS)
  ═══════════════════════════════════════════════════════════════ */
  let activeDiagSubtab = "mesh";

  window.loadDiagnosticsPage = function (sub) {
    if (sub) activeDiagSubtab = sub;
    document.querySelectorAll("#diag-subtabs .diag-subtab").forEach((b) => {
      b.classList.toggle("active", b.dataset.diag === activeDiagSubtab);
    });
    const container = $("diag-content");
    if (!container) return;
    if (activeDiagSubtab === "mesh") renderDiagMesh(container);
    else if (activeDiagSubtab === "crashes") renderDiagCrashes(container);
    else if (activeDiagSubtab === "logs-gpu") renderDiagLogsGpu(container);
    else if (activeDiagSubtab === "users") renderDiagUsers(container);
    else if (activeDiagSubtab === "audit") renderDiagAudit(container);
    else if (activeDiagSubtab === "archives") renderDiagArchives(container);
  };

  function getDiagServers() {
    const raw = window.currentServersData || [];
    return window.hasActivePreset("diagnostics") ? window.filterByActivePreset(raw, "diagnostics") : raw;
  }

  function serverSelectOptions() {
    return getDiagServers().map((s) => `<option value="${esc(s.name)}">${esc(s.name)} (${esc(s.ip)})</option>`).join("");
  }

  function renderDiagMesh(c) {
    c.innerHTML = `
      <div class="chart-card">
        <h4><i class="fas fa-project-diagram"></i> Agent-to-Agent Network Mesh Speed Test</h4>
        <p class="dim" style="font-size:12px;margin-bottom:12px">Select a source agent to ping every other configured server directly from that host (measures latency, jitter, packet loss, and hop count).</p>
        <div class="analytics-controls">
          <select id="mesh-src-server">${serverSelectOptions()}</select>
          <button class="btn-primary" onclick="runMeshPingTest()"><i class="fas fa-play"></i> Run Ping Mesh</button>
        </div>
        <div id="mesh-results"></div>
      </div>`;
  }

  window.runMeshPingTest = function () {
    const srv = $("mesh-src-server")?.value;
    const box = $("mesh-results");
    if (!srv || !box) return;
    box.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Running ping mesh from ${esc(srv)}…</div>`;
    fetch(`${API_BASE}/server_monitor/api/network_speed_test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv }),
    }).then((r) => r.json()).then((d) => {
      if (!d.success) {
        box.innerHTML = `<div class="analysis-error">${esc(d.error || "Mesh test failed")}</div>`;
        return;
      }
      const rows = d.results || [];
      box.innerHTML = rows.length
        ? `<div class="proc-table-wrap"><table class="proc-table">
            <thead><tr><th>Target</th><th>IP</th><th>Status</th><th>Latency</th><th>Jitter</th><th>Packet Loss</th><th>Hops</th></tr></thead>
            <tbody>${rows.map((r) => `<tr>
              <td><b>${esc(r.name)}</b></td>
              <td class="mono dim">${esc(r.ip)}</td>
              <td><span class="mnt-badge ${r.reachable ? "mnt-ok" : "mnt-crit"}">${r.reachable ? "Reachable" : "Unreachable"}</span></td>
              <td class="mono">${r.latency_ms != null ? r.latency_ms + " ms" : "—"}</td>
              <td class="mono">${r.jitter_ms != null ? r.jitter_ms + " ms" : "—"}</td>
              <td class="mono">${r.packet_loss_pct != null ? r.packet_loss_pct + "%" : "—"}</td>
              <td class="mono">${r.hops ?? "—"}</td>
            </tr>`).join("")}</tbody></table></div>`
        : `<div class="sess-empty">No other servers to ping.</div>`;
    });
  };

  function renderDiagCrashes(c) {
    c.innerHTML = `
      <div class="chart-card">
        <div class="page-header-row" style="margin-bottom:12px">
          <h4><i class="fas fa-bomb"></i> Crash &amp; Reboot History (30d)</h4>
          <div class="page-actions-row">
            <select id="crash-scan-server">${serverSelectOptions()}</select>
            <button class="btn-primary btn-sm" onclick="runLiveCrashScanPage()"><i class="fas fa-search"></i> Live Crash Scan</button>
          </div>
        </div>
        <div id="crashes-table-wrap"><div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading crashes…</div></div>
      </div>`;
    fetch(`${API_BASE}/server_monitor/api/crashes?days=30`)
      .then((r) => r.json())
      .then((d) => {
        const box = $("crashes-table-wrap");
        if (!box) return;
        let list = d.crashes || [];
        if (window.hasActivePreset("diagnostics")) {
          const allowed = new Set(getDiagServers().map((s) => s.name));
          list = list.filter((cr) => allowed.has(cr.server_name));
        }
        box.innerHTML = list.length
          ? `<div class="proc-table-wrap"><table class="proc-table">
              <thead><tr><th>Server</th><th>Type</th><th>Cause</th><th>Culprit</th><th>Status</th><th>Downtime</th><th>Down At</th><th></th></tr></thead>
              <tbody>${list.map((cr) => `<tr>
                <td><b>${esc(cr.server_name)}</b></td>
                <td>${esc(cr.crash_type)}</td>
                <td><span class="mnt-badge mnt-warn">${esc(cr.cause)}</span></td>
                <td class="mono">${esc(cr.culprit || "—")}</td>
                <td>${esc(cr.status)}</td>
                <td class="mono">${cr.downtime_seconds != null ? cr.downtime_seconds + "s" : "ongoing"}</td>
                <td class="mono dim">${esc(String(cr.went_down_at || "").replace("T", " ").slice(0, 19))}</td>
                <td><button class="btn-secondary btn-xs" onclick="inspectCrashDetail(${cr.id})">Details</button></td>
              </tr>`).join("")}</tbody></table></div>`
          : `<div class="sess-empty">No outages or unexpected reboots recorded in the last 30 days.</div>`;
      });
  }

  window.inspectCrashDetail = function (id) {
    fetch(`${API_BASE}/server_monitor/api/crashes?id=${id}`)
      .then((r) => r.json())
      .then((d) => {
        const cr = d.crash || {};
        showDiagModal(`Crash #${id} — ${cr.server_name}`, `
          <p><b>Cause:</b> ${esc(cr.cause)} | <b>Culprit:</b> ${esc(cr.culprit || "—")}</p>
          <p style="margin:6px 0">${esc(cr.summary || "")}</p>
          <h4 style="margin:12px 0 6px">Evidence</h4>
          <pre class="diag-pre">${esc(JSON.stringify(cr.evidence || {}, null, 2))}</pre>
          <h4 style="margin:12px 0 6px">Pre-Crash Services &amp; Processes</h4>
          <pre class="diag-pre">${esc(JSON.stringify({ services: cr.pre_crash_services, processes: cr.pre_crash_processes }, null, 2))}</pre>
        `);
      });
  };

  window.runLiveCrashScanPage = function () {
    const srv = $("crash-scan-server")?.value;
    if (!srv) return;
    showDiagModal(`Live Crash Analysis — ${srv}`, `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Scanning previous boot logs on ${esc(srv)}…</div>`);
    fetch(`${API_BASE}/server_monitor/api/server_crash_analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv, live: true }),
    }).then((r) => r.json()).then((d) => {
      if (!d.success) showDiagModal("Crash Analysis Error", `<div class="analysis-error">${esc(d.error || "Failed")}</div>`);
      else showDiagModal(`Live Crash Analysis — ${srv}`, `<pre class="diag-pre">${esc(JSON.stringify(d.crash, null, 2))}</pre>`);
    });
  };

  function renderDiagLogsGpu(c) {
    c.innerHTML = `
      <div class="chart-card" style="margin-bottom:16px">
        <div class="page-header-row" style="margin-bottom:10px">
          <h4 style="margin:0"><i class="fas fa-tv"></i> GPU Servers Fleet Overview &amp; Utilization Chart</h4>
          <button type="button" class="btn-secondary btn-xs" onclick="loadDiagGpuOverview()"><i class="fas fa-sync"></i> Refresh</button>
        </div>
        <div id="diag-gpu-fleet-wrap"><div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading GPU fleet…</div></div>
      </div>
      <div class="chart-card" style="margin-bottom:16px">
        <h4><i class="fas fa-thermometer-half"></i> Server Temperatures (IPMI &amp; Sensors)</h4>
        <div id="diag-temps-wrap"><div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading…</div></div>
      </div>
      <div class="chart-card">
        <h4><i class="fas fa-terminal"></i> Advanced Log Explorer (journalctl &amp; dmesg) &amp; GPU</h4>
        ${buildLogExplorerHTML("page", null)}
      </div>`;
    updateCmdPreview("page");
    loadDiagGpuOverview();

    fetch(`${API_BASE}/server_monitor/api/server/temperatures`)
      .then((r) => r.json())
      .then((d) => {
        const box = $("diag-temps-wrap");
        if (!box) return;
        let rows = d.temperatures || [];
        if (window.hasActivePreset("diagnostics")) {
          const allowed = new Set(getDiagServers().map((s) => s.name));
          rows = rows.filter((t) => allowed.has(t.name));
        }
        box.innerHTML = rows.length
          ? `<div class="proc-table-wrap"><table class="proc-table">
              <thead><tr><th>Server</th><th>IP</th><th>Status</th><th>Inlet Temp</th><th>Sensors</th></tr></thead>
              <tbody>${rows.map((t) => `<tr>
                <td><b>${esc(t.name)}</b></td>
                <td class="mono dim">${esc(t.ip)}</td>
                <td>${esc(t.status)}</td>
                <td>${t.inlet_temp_c != null ? `<b>${t.inlet_temp_c}°C</b>` : "—"}</td>
                <td class="dim">${(t.sensor_temps || []).slice(0, 4).map((x) => `${esc(x.label)}: ${x.current}°C`).join(", ") || "—"}</td>
              </tr>`).join("")}</tbody></table></div>`
          : `<div class="sess-empty">No servers available.</div>`;
      });
  }

  window.loadDiagGpuOverview = function () {
    const box = $("diag-gpu-fleet-wrap");
    if (!box) return;
    fetch(`${API_BASE}/server_monitor/api/gpu/overview`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        let srvList = d.gpu_servers || [];
        if (window.hasActivePreset("diagnostics")) {
          const allowed = new Set(getDiagServers().map((s) => s.name));
          srvList = srvList.filter((s) => allowed.has(s.name));
        }
        if (!srvList.length) {
          box.innerHTML = `<div class="sess-empty"><i class="fas fa-microchip" style="margin-right:6px"></i>No NVIDIA GPU servers reporting telemetry yet.</div>`;
          return;
        }
        const totalGpus = srvList.reduce((acc, s) => acc + (s.gpu_count || 0), 0);
        const totalVram = srvList.reduce((acc, s) => acc + (s.total_vram_mb || 0), 0);
        const usedVram = srvList.reduce((acc, s) => acc + (s.used_vram_mb || 0), 0);
        const avgUtil = (srvList.reduce((acc, s) => acc + (s.avg_util || 0), 0) / srvList.length).toFixed(1);

        box.innerHTML = `
          <div class="mounts-kpi-grid" style="margin-bottom:12px">
            <div class="mnt-kpi ok"><span class="mnt-kpi-val">${srvList.length}</span><span class="mnt-kpi-lbl">GPU Servers</span></div>
            <div class="mnt-kpi ok"><span class="mnt-kpi-val">${totalGpus}</span><span class="mnt-kpi-lbl">Total GPUs</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${avgUtil}%</span><span class="mnt-kpi-lbl">Fleet GPU Util</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${Math.round(usedVram / 1024)} / ${Math.round(totalVram / 1024)} GB</span><span class="mnt-kpi-lbl">Fleet VRAM</span></div>
          </div>
          <div id="diag-gpu-fleet-chart" style="height:240px;margin-bottom:12px"></div>
          <div class="proc-table-wrap">
            <table class="proc-table">
              <thead><tr><th>GPU Server</th><th>IP</th><th>Status</th><th>GPU Count</th><th>Model(s)</th><th>Avg Util</th><th>VRAM Used/Total</th><th>Peak Temp</th><th>Action</th></tr></thead>
              <tbody>
                ${srvList.map((gs) => {
                  const models = Array.from(new Set((gs.gpus || []).map((g) => g.name))).join(", ");
                  const vp = gs.total_vram_mb ? ((gs.used_vram_mb / gs.total_vram_mb) * 100).toFixed(1) : "0.0";
                  return `<tr>
                    <td><b>${esc(gs.name)}</b></td>
                    <td class="mono dim">${esc(gs.ip)}</td>
                    <td><span class="mnt-badge ${gs.status === "online" ? "mnt-ok" : "mnt-crit"}">${esc(gs.status)}</span></td>
                    <td><span class="mnt-badge mnt-ok">${gs.gpu_count} GPU${gs.gpu_count === 1 ? "" : "s"}</span></td>
                    <td class="dim">${esc(models || "NVIDIA GPU")}</td>
                    <td>${_miniProgBar(Number(gs.avg_util || 0), 75, 90)}</td>
                    <td class="mono">${gs.used_vram_mb} / ${gs.total_vram_mb} MB (${vp}%)</td>
                    <td class="mono">${gs.max_temp}°C</td>
                    <td><button type="button" class="btn-secondary btn-xs" onclick="selectGpuServerAndRun('page','${esc(gs.name)}')"><i class="fas fa-play"></i> Live nvidia-smi</button></td>
                  </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>`;

        if (typeof Highcharts !== "undefined" && document.getElementById("diag-gpu-fleet-chart")) {
          Highcharts.chart("diag-gpu-fleet-chart", {
            chart: { type: "column", backgroundColor: "transparent", height: 235, animation: false },
            credits: { enabled: false },
            exporting: { enabled: false },
            title: { text: "GPU Servers: GPU Count, Utilization %, VRAM % & Temp", style: { fontSize: "12px", fontWeight: "700", color: "var(--text-primary,#e2e8f0)" } },
            xAxis: {
              categories: srvList.map((s) => `${s.name} (${s.gpu_count}x)`),
              lineColor: "var(--border,#334155)",
              labels: { style: { fontSize: "11px", color: "var(--text-secondary,#94a3b8)" } },
            },
            yAxis: {
              min: 0,
              title: { text: null },
              gridLineColor: "var(--border,#1e293b)",
              labels: { style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" } },
            },
            tooltip: { shared: true, backgroundColor: "#0f172a", borderColor: "#334155", style: { color: "#e2e8f0", fontSize: "12px" } },
            legend: { itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px" } },
            plotOptions: { column: { borderWidth: 0, borderRadius: 4 } },
            series: [
              { name: "GPU Count", color: "#10b981", data: srvList.map((s) => s.gpu_count || 0) },
              { name: "Avg Util (%)", color: "#667eea", data: srvList.map((s) => Number(s.avg_util || 0)) },
              { name: "VRAM Used (%)", color: "#06b6d4", data: srvList.map((s) => s.total_vram_mb ? Number(((s.used_vram_mb / s.total_vram_mb) * 100).toFixed(1)) : 0) },
              { name: "Peak Temp (°C)", color: "#f59e0b", data: srvList.map((s) => Number(s.max_temp || 0)) },
            ],
          });
        }
      })
      .catch(() => {
        box.innerHTML = `<div class="analysis-error">Failed to load GPU overview</div>`;
      });
  };

  let _lastUserSummary = [];
  let _lastLiveUserProcs = [];

  function renderUserSummaryList() {
    const box = $("user-tracking-wrap");
    if (!box) return;
    const q = ($("user-track-search")?.value || "").trim().toLowerCase();
    const activeOnly = Boolean($("user-track-active-only")?.checked);

    const rows = _lastUserSummary.filter((u) => {
      if (activeOnly && u.active_servers === 0) return false;
      if (!q) return true;
      const srvHay = (u.servers || []).map((s) => `${s.server_name} ${s.server_ip} ${(s.processes || []).map((p) => p.cmd).join(" ")}`).join(" ");
      return `${u.username} ${(u.client_ips || []).join(" ")} ${srvHay}`.toLowerCase().includes(q);
    });

    if (!rows.length) {
      box.innerHTML = `<div class="sess-empty">${_lastUserSummary.length ? "No SSH users match the current filter." : "No external SSH user sessions tracked yet."}</div>`;
      return;
    }

    box.innerHTML = rows.map((u) => `
      <div class="ssh-user-card">
        <div class="ssh-user-card-head">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span class="user-badge"><i class="fas fa-user"></i> ${esc(u.username)}</span>
            <span class="dim" style="font-size:12px">logged in from <code class="mono">${esc((u.client_ips || []).join(", ") || "—")}</code></span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="mnt-badge ${u.active_servers ? "mnt-ok" : "mnt-muted"}">${u.active_servers} Active / ${u.total_servers} Server${u.total_servers === 1 ? "" : "s"}</span>
            <span class="mnt-badge mnt-muted">${u.total_processes} Running Proc</span>
            <span class="mnt-badge mnt-muted">${u.total_time_hours} hrs</span>
          </div>
        </div>
        <div class="ssh-user-servers-list">
          ${(u.servers || []).map((s) => {
            const kickIps = (s.client_ips || []).map((ip) => `<a href="#" onclick="kickByIp('${esc(s.server_name)}','${esc(ip)}');return false" class="ssh-kick-link" title="Kick ${esc(ip)} from ${esc(s.server_name)}"><i class="fas fa-times"></i> Kick ${esc(ip)}</a>`).join(" ");
            const procs = s.processes || [];
            const lastTxt = s.last_seen ? new Date(s.last_seen).toLocaleString() : "—";
            return `
              <div class="ssh-srv-subcard ${s.is_active ? "active" : ""}">
                <div class="ssh-srv-subhead">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="mnt-dot ${s.is_active ? "dot-ok" : "dot-muted"}"></span>
                    <span>User <b>${esc(u.username)}</b> took SSH on <b>${esc(s.server_name)}</b></span>
                    <span class="mono dim" style="font-size:11px">(${esc(s.server_ip || "—")})</span>
                    <span class="mnt-badge ${s.is_active ? "mnt-ok" : "mnt-muted"}">${s.is_active ? "Active" : "Past"} · ${s.session_count}x · ${s.time_spent_hours}h</span>
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span class="dim" style="font-size:10.5px">From ${esc((s.client_ips || []).join(", "))} · Last: ${esc(lastTxt)}</span>
                    ${kickIps}
                  </div>
                </div>
                ${procs.length ? `
                  <div class="proc-table-wrap" style="margin-top:8px">
                    <table class="proc-table ssh-mini-proc-table">
                      <thead><tr><th>PID</th><th>Process</th><th>CPU</th><th>MEM</th><th>Command</th><th>Inspect</th></tr></thead>
                      <tbody>
                        ${procs.slice(0, 12).map((p) => `<tr class="ssh-proc-click-row" onclick="inspectUserProcess('${esc(s.server_name)}','${esc(p.pid)}','${esc(p.cmd || p.name)}')" title="Click to view working directory (cwd), environment variables & open files">
                          <td class="mono">${esc(p.pid)}</td>
                          <td><b>${esc(p.name)}</b></td>
                          <td class="mono">${Number(p.cpu || 0).toFixed(1)}%</td>
                          <td class="mono">${Number(p.mem || 0).toFixed(1)}%</td>
                          <td class="cmd-cell mono dim">${esc(String(p.cmd || "").slice(0, 95))}</td>
                          <td><button type="button" class="btn-secondary btn-xs"><i class="fas fa-folder-open"></i> Folder &amp; Env</button></td>
                        </tr>`).join("")}
                      </tbody>
                    </table>
                  </div>` : `<div class="dim" style="font-size:11px;margin-top:6px">No running processes reported for <b>${esc(u.username)}</b> on ${esc(s.server_name)} (click <i>Inspect Live Processes</i> below for live TTY jobs).</div>`}
              </div>`;
          }).join("")}
        </div>
      </div>`).join("");
  }

  window.inspectUserProcess = function (serverName, pid, fallbackCmd) {
    showDiagModal(
      `<i class="fas fa-terminal"></i> Process Details — ${esc(serverName)} · PID ${esc(pid)}`,
      `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Fetching working directory, environment variables &amp; open files from ${esc(serverName)}…</div>`,
      true,
    );
    fetch(`${API_BASE}/server_monitor/api/process_detail`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: serverName, pid }),
    })
      .then((r) => r.json())
      .then((d) => {
        const body = document.getElementById("diag-modal-body");
        if (!body) return;
        if (!d.success) {
          body.innerHTML = `<div class="analysis-error">${esc(d.error || "Could not load process details")}</div>${fallbackCmd ? `<pre class="diag-pre" style="margin-top:10px">${esc(fallbackCmd)}</pre>` : ""}`;
          return;
        }
        const envSum = d.environment_summary || {};
        const envVars = d.environ || [];
        const openFiles = d.open_files || [];
        body.innerHTML = `
          <div class="mounts-kpi-grid" style="margin-bottom:14px">
            <div class="mnt-kpi ok"><span class="mnt-kpi-val">${esc(d.name || "—")}</span><span class="mnt-kpi-lbl">Process (PID ${esc(d.pid)})</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${esc(d.user || "—")}</span><span class="mnt-kpi-lbl">Owner (PPID ${esc(d.ppid || "—")})</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${d.rss_mb != null ? d.rss_mb + " MB" : "—"}</span><span class="mnt-kpi-lbl">RSS Memory (${esc(d.threads || "?")} threads)</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${esc(d.elapsed || "—")}</span><span class="mnt-kpi-lbl">Elapsed (${esc(d.state || "")})</span></div>
          </div>

          <div class="proc-detail-box">
            <div class="proc-detail-row"><span class="proc-detail-lbl"><i class="fas fa-folder-open"></i> Working Folder (CWD):</span> <code class="mono proc-detail-val">${esc(d.cwd || "—")}</code></div>
            <div class="proc-detail-row"><span class="proc-detail-lbl"><i class="fas fa-cogs"></i> Executable:</span> <code class="mono proc-detail-val">${esc(d.exe || "—")}</code></div>
            <div class="proc-detail-row"><span class="proc-detail-lbl"><i class="fas fa-terminal"></i> Full Command:</span> <code class="mono proc-detail-val">${esc(d.cmdline || fallbackCmd || "—")}</code></div>
            ${envSum.virtual_env ? `<div class="proc-detail-row"><span class="proc-detail-lbl"><i class="fab fa-python"></i> Virtual / Conda Env:</span> <code class="mono proc-detail-val" style="color:var(--success)">${esc(envSum.virtual_env)}</code></div>` : ""}
            ${envSum.cuda_visible_devices ? `<div class="proc-detail-row"><span class="proc-detail-lbl"><i class="fas fa-tv"></i> CUDA Devices:</span> <code class="mono proc-detail-val">${esc(envSum.cuda_visible_devices)}</code></div>` : ""}
            ${envSum.pythonpath ? `<div class="proc-detail-row"><span class="proc-detail-lbl"><i class="fas fa-code"></i> PYTHONPATH:</span> <code class="mono proc-detail-val">${esc(envSum.pythonpath)}</code></div>` : ""}
          </div>

          <div style="margin-top:14px">
            <div class="page-header-row" style="margin-bottom:8px">
              <h4 style="margin:0"><i class="fas fa-sliders-h"></i> Environment Variables (${envVars.length})</h4>
              <input type="text" placeholder="Filter env key/value…" oninput="filterProcEnvTable(this.value)" style="padding:4px 10px;border-radius:7px;border:1px solid var(--border);background:var(--input-bg);color:var(--text-primary);font-size:12px" />
            </div>
            <div class="proc-table-wrap" style="max-height:240px;overflow:auto">
              <table class="proc-table" id="proc-detail-env-table">
                <thead><tr><th>Variable</th><th>Value</th></tr></thead>
                <tbody>
                  ${envVars.length ? envVars.map((e) => `<tr><td class="mono"><b>${esc(e.key)}</b></td><td class="cmd-cell mono dim">${esc(e.value)}</td></tr>`).join("") : `<tr><td colspan="2" class="dim">No readable environment variables</td></tr>`}
                </tbody>
              </table>
            </div>
          </div>

          ${openFiles.length ? `
          <div style="margin-top:14px">
            <h4 style="margin-bottom:8px"><i class="fas fa-file-alt"></i> Open Files / Sockets (${openFiles.length})</h4>
            <div class="proc-table-wrap" style="max-height:190px;overflow:auto">
              <table class="proc-table">
                <thead><tr><th>FD</th><th>Target</th></tr></thead>
                <tbody>${openFiles.map((f) => `<tr><td class="mono">${esc(f.fd)}</td><td class="cmd-cell mono dim">${esc(f.target)}</td></tr>`).join("")}</tbody>
              </table>
            </div>
          </div>` : ""}`;
      })
      .catch((e) => {
        const body = document.getElementById("diag-modal-body");
        if (body) body.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      });
  };

  window.filterProcEnvTable = function (q) {
    const t = String(q || "").trim().toLowerCase();
    document.querySelectorAll("#proc-detail-env-table tbody tr").forEach((tr) => {
      tr.style.display = !t || tr.textContent.toLowerCase().includes(t) ? "" : "none";
    });
  };

  function renderUserLiveProcsTable() {
    const out = $("user-proc-output");
    if (!out) return;
    const uFilter = ($("user-proc-filter-user")?.value || "").trim().toLowerCase();
    const procs = _lastLiveUserProcs.filter((p) => !uFilter || String(p.user || "").toLowerCase() === uFilter);
    out.innerHTML = procs.length
      ? `<div class="proc-table-wrap"><table class="proc-table">
          <thead><tr><th>User</th><th>Server</th><th>Server IP</th><th>Client IP</th><th>TTY</th><th>PID</th><th>Folder (CWD)</th><th>CPU%</th><th>MEM%</th><th>Command</th></tr></thead>
          <tbody>${procs.map((p) => `<tr class="ssh-proc-click-row" onclick="inspectUserProcess('${esc(p.server_name || "")}','${esc(p.pid)}','${esc(p.cmd)}')" title="Click to inspect full folder & environment variables">
            <td><span class="user-badge">${esc(p.user)}</span></td>
            <td><b>${esc(p.server_name || "—")}</b></td>
            <td class="mono dim">${esc(p.server_ip || "—")}</td>
            <td class="mono">${esc(p.ip || "—")}</td>
            <td class="mono">${esc(p.tty || "—")}</td>
            <td class="mono dim">${esc(p.pid)}</td>
            <td class="cmd-cell mono dim">${esc(p.cwd || "Click to inspect")}</td>
            <td class="mono">${esc(p.cpu ?? "—")}</td>
            <td class="mono">${esc(p.mem ?? "—")}</td>
            <td class="cmd-cell mono dim">${esc(p.cmd)}</td>
          </tr>`).join("")}</tbody></table></div>`
      : `<div class="sess-empty">No active SSH user processes found matching current selection.</div>`;
  }

  window.filterUserTracking = renderUserSummaryList;
  window.filterLiveUserProcs = renderUserLiveProcsTable;

  function renderDiagUsers(c) {
    c.innerHTML = `
      <div class="chart-card" style="margin-bottom:16px">
        <div class="page-header-row" style="margin-bottom:10px;gap:10px;flex-wrap:wrap">
          <h4 style="margin:0"><i class="fas fa-user-shield"></i> User-Wise SSH Tracking (Users → Servers → Running Processes)</h4>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <input type="text" id="user-track-search" placeholder="Filter user, server, IP, cmd…" oninput="filterUserTracking()" style="padding:5px 10px;border-radius:8px;border:1px solid var(--border);background:var(--input-bg);color:var(--text-primary);font-size:12px" />
            <label style="font-size:11px;display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="user-track-active-only" onchange="filterUserTracking()" /> Active only</label>
            <button type="button" class="btn-secondary btn-xs" onclick="loadDiagnosticsPage('users')"><i class="fas fa-sync"></i> Refresh</button>
          </div>
        </div>
        <div id="user-tracking-wrap"><div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading user-wise tracking…</div></div>
      </div>
      <div class="chart-card">
        <h4><i class="fas fa-tasks"></i> Live Active SSH TTY Processes (Cross-Server)</h4>
        <div class="analytics-controls">
          <select id="user-proc-server">
            <option value="ALL" selected>All Online Servers</option>
            ${serverSelectOptions()}
          </select>
          <select id="user-proc-filter-user" onchange="filterLiveUserProcs()">
            <option value="">All Users</option>
          </select>
          <button class="btn-primary btn-sm" onclick="fetchUserServices()"><i class="fas fa-search"></i> Inspect Live Processes</button>
        </div>
        <div id="user-proc-output"></div>
      </div>`;
    fetch(`${API_BASE}/server_monitor/api/user_tracking`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        let summary = d.user_summary || [];
        if (window.hasActivePreset("diagnostics")) {
          const allowed = new Set(getDiagServers().map((s) => s.name));
          summary = summary
            .map((u) => {
              const srvs = (u.servers || []).filter((s) => allowed.has(s.server_name));
              return {
                ...u,
                servers: srvs,
                total_servers: srvs.length,
                active_servers: srvs.filter((x) => x.is_active).length,
                total_processes: srvs.reduce((a, x) => a + (x.processes || []).length, 0),
              };
            })
            .filter((u) => u.servers.length > 0);
        }
        _lastUserSummary = summary;
        renderUserSummaryList();
      });
    fetchUserServices();
  }

  window.kickByIp = function (srv, ip) {
    if (!confirm(`Terminate all SSH sessions from ${ip} on ${srv}?`)) return;
    fetch(`${API_BASE}/server_monitor/api/kick_ssh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv, ip }),
    }).then((r) => r.json()).then((d) => {
      showToast(d.success ? `Kicked ${ip} from ${srv}` : (d.error || "Kick failed"), d.success ? "success" : "error");
    });
  };

  window.fetchUserServices = function () {
    const srv = $("user-proc-server")?.value || "ALL";
    const out = $("user-proc-output");
    if (!out) return;
    out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Collecting active SSH user processes (${esc(srv)})…</div>`;
    fetch(`${API_BASE}/server_monitor/api/user_services`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: srv }),
    }).then((r) => r.json()).then((d) => {
      _lastLiveUserProcs = d.processes || [];
      const uSel = $("user-proc-filter-user");
      if (uSel) {
        const cur = uSel.value;
        const users = Array.from(new Set(_lastLiveUserProcs.map((p) => p.user).filter(Boolean))).sort();
        uSel.innerHTML = `<option value="">All Users (${users.length})</option>` +
          users.map((u) => `<option value="${esc(u)}" ${u === cur ? "selected" : ""}>${esc(u)}</option>`).join("");
      }
      renderUserLiveProcsTable();
    }).catch((e) => {
      out.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
    });
  };

  function renderDiagAudit(c) {
    c.innerHTML = `
      <div class="chart-card">
        <div class="page-header-row" style="margin-bottom:12px">
          <h4><i class="fas fa-clipboard-list"></i> Central Operation &amp; Security Audit Logs</h4>
          <button class="btn-secondary btn-xs" onclick="loadDiagnosticsPage('audit')"><i class="fas fa-sync"></i> Refresh</button>
        </div>
        <div id="audit-logs-wrap"><div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading audit logs…</div></div>
      </div>`;
    fetch(`${API_BASE}/server_monitor/api/audit_logs?limit=150`)
      .then((r) => r.json())
      .then((d) => {
        const box = $("audit-logs-wrap");
        if (!box) return;
        const rows = d.logs || [];
        box.innerHTML = rows.length
          ? `<div class="proc-table-wrap"><table class="proc-table">
              <thead><tr><th>Time</th><th>Server</th><th>Action</th><th>Target</th><th>Status</th><th>Details</th></tr></thead>
              <tbody>${rows.map((l) => `<tr>
                <td class="mono dim">${esc(String(l.timestamp || "").replace("T", " ").slice(0, 19))}</td>
                <td><b>${esc(l.server_name)}</b></td>
                <td>${esc(l.action)}</td>
                <td class="mono">${esc(l.target || "—")}</td>
                <td><span class="mnt-badge ${l.status === "SUCCESS" || l.status === "SCHEDULED" ? "mnt-ok" : l.status === "DENIED" || l.status === "FAILED" ? "mnt-crit" : "mnt-warn"}">${esc(l.status)}</span></td>
                <td class="cmd-cell dim" title="${esc(l.details)}">${esc(l.details)}</td>
              </tr>`).join("")}</tbody></table></div>`
          : `<div class="sess-empty">No operations logged yet.</div>`;
      });
  }

  function renderDiagArchives(c) {
    c.innerHTML = `
      <div class="chart-card" style="margin-bottom:16px">
        <div class="page-header-row" style="margin-bottom:10px">
          <h4 style="margin:0"><i class="fas fa-database"></i> Archive &amp; Database Health</h4>
          <div class="page-actions-row">
            <label style="font-size:12px;color:var(--text-secondary)">Keep live metrics (days):</label>
            <input type="number" id="arch-keep-days" value="3" min="1" max="90" style="width:68px" />
            <button type="button" class="btn-primary btn-sm" id="btn-run-archive" onclick="runArchiveNow()"><i class="fas fa-archive"></i> Run Archival Now</button>
            <button type="button" class="btn-warning btn-sm" id="btn-compact-db" onclick="compactDatabaseNow()"><i class="fas fa-compress-arrows-alt"></i> Compact DB (VACUUM)</button>
          </div>
        </div>
        <div id="arch-summary-wrap"><div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Scanning…</div></div>
        <div id="arch-op-result" style="margin-top:10px"></div>
      </div>
      <div class="chart-card">
        <h4><i class="fas fa-file-csv"></i> Export CSV / ZIP Archive</h4>
        <div class="analytics-controls">
          <select id="arch-server"><option value="">All Servers (ZIP)</option>${serverSelectOptions()}</select>
          <select id="arch-table">
            <option value="server_metrics">server_metrics</option>
            <option value="alerts">alerts</option>
            <option value="process_snapshots">process_snapshots</option>
          </select>
          <input type="number" id="arch-days" value="7" min="1" style="width:90px" title="Days" />
          <button class="btn-primary btn-sm" onclick="downloadArchiveExport()"><i class="fas fa-download"></i> Download Export</button>
        </div>
      </div>`;
    window._refreshArchiveSummary();
  }

  window._refreshArchiveSummary = function () {
    fetch(`${API_BASE}/server_monitor/api/archive/summary`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const box = $("arch-summary-wrap");
        if (!box) return;
        const dbSz = fmtBytes(d.db_size_bytes || 0);
        const walSz = fmtBytes(d.wal_size_bytes || 0);
        const freeSz = fmtBytes(d.freelist_bytes || 0);
        const binSz = fmtBytes(d.archive_size_bytes || 0);
        const bd = d.live_breakdown || {};
        box.innerHTML = `
          <div class="mounts-kpi-grid">
            <div class="mnt-kpi ${d.db_size_bytes > 2 * 1024 ** 3 ? "crit" : "ok"}"><span class="mnt-kpi-val">${dbSz}</span><span class="mnt-kpi-lbl">monitor.db Size</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${walSz}</span><span class="mnt-kpi-lbl">WAL Size</span></div>
            <div class="mnt-kpi ${d.freelist_bytes > 200 * 1024 ** 2 ? "warn" : ""}"><span class="mnt-kpi-val">${freeSz}</span><span class="mnt-kpi-lbl">Reclaimable Free Pages</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${binSz}</span><span class="mnt-kpi-lbl">${d.total_files ?? 0} Archive .bin</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${(d.live_records ?? 0).toLocaleString()}</span><span class="mnt-kpi-lbl">Live DB Rows (${(bd.server_metrics ?? 0).toLocaleString()} metrics)</span></div>
            <div class="mnt-kpi"><span class="mnt-kpi-val">${(d.archive_records ?? 0).toLocaleString()}</span><span class="mnt-kpi-lbl">Archived Rows (${d.days_covered ?? 0}d)</span></div>
          </div>
          ${d.data_dir ? `<div class="dim" style="font-size:11px;margin-top:8px"><i class="fas fa-hdd"></i> Persistent Data Root: <code>${esc(d.data_dir)}</code> · DB: <code>${esc(d.db_path || "")}</code></div>` : ""}`;
      })
      .catch(() => {});
  };

  window.runArchiveNow = function () {
    const btn = $("btn-run-archive");
    const out = $("arch-op-result");
    const days = parseInt($("arch-keep-days")?.value || "3", 10) || 3;
    if (btn) btn.disabled = true;
    if (out) out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Archiving metrics older than ${days}d, compacting payloads &amp; checkpointing WAL…</div>`;
    fetch(`${API_BASE}/server_monitor/api/archive/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ metric_days: days }),
    })
      .then((r) => r.json().catch(() => ({ success: false, error: `HTTP ${r.status}` })))
      .then((d) => {
        if (!d.success) {
          if (out) out.innerHTML = `<div class="analysis-error">${esc(d.error || "Archival failed")}</div>`;
          return;
        }
        const a = d.archived || {};
        if (out) {
          const note = a.already_running
            ? "Background archival is already running; live stats refreshed."
            : `Archived ${a.server_metrics || 0} metrics, ${a.alerts || 0} alerts, ${a.process_snapshots || 0} snapshots · Pruned ${a.command_results_pruned || 0} cmd logs · Compacted ${a.live_rows_compacted || 0} live payloads.`;
          out.innerHTML = `<div class="mnt-badge mnt-ok" style="padding:8px 12px"><i class="fas fa-check-circle"></i> ${esc(note)}</div>`;
        }
        window._refreshArchiveSummary();
      })
      .catch((e) => {
        if (out) out.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      })
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  };

  window.compactDatabaseNow = function () {
    if (!confirm("Run SQLite VACUUM to reclaim unused space on monitor.db back to the OS? Writes pause briefly while database pages are rebuilt.")) return;
    const btn = $("btn-compact-db");
    const out = $("arch-op-result");
    if (btn) btn.disabled = true;
    if (out) out.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Compacting monitor.db (VACUUM)… please wait</div>`;
    fetch(`${API_BASE}/server_monitor/api/archive/compact`, { method: "POST" })
      .then((r) => r.json())
      .then((d) => {
        if (!d.success) {
          if (out) out.innerHTML = `<div class="analysis-error">${esc(d.error || "Compaction failed")}</div>`;
          return;
        }
        if (out) {
          out.innerHTML = `<div class="mnt-badge mnt-ok" style="padding:8px 12px"><i class="fas fa-check-circle"></i> Database compacted: ${fmtBytes(d.before_bytes || 0)} → ${fmtBytes(d.after_bytes || 0)} (reclaimed ${fmtBytes(d.freed_bytes || 0)})</div>`;
        }
        window._refreshArchiveSummary();
      })
      .catch((e) => {
        if (out) out.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`;
      })
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  };

  window.downloadArchiveExport = function () {
    const srv = $("arch-server")?.value || "";
    const tbl = $("arch-table")?.value || "server_metrics";
    const days = $("arch-days")?.value || "7";
    const qs = new URLSearchParams({ table: tbl, days });
    if (srv) qs.set("server", srv);
    else qs.set("format", "zip");
    window.open(`${API_BASE}/server_monitor/api/archive/export/csv?${qs.toString()}`, "_blank");
  };

  /* ═══════════════════════════════════════════════════════════════
     5. ANALYTICS EXTRAS (Quadrant + I/O Leaders + Health Chart + Alert Chart)
  ═══════════════════════════════════════════════════════════════ */
  function _renderAnalyticsFleetCharts(servers) {
    const quadEl = $("analytics-fleet-quadrant");
    const ioEl = $("analytics-io-top-chart");
    let list = Array.isArray(servers) ? servers.slice() : [];
    if (window.hasActivePreset && window.hasActivePreset("analytics") && window.filterByActivePreset) {
      list = window.filterByActivePreset(list, "analytics");
    }
    const online = list.filter((s) => s.status === "online");

    if (quadEl && typeof Highcharts !== "undefined") {
      if (!online.length) {
        quadEl.innerHTML = `<div class="sess-empty">No online servers to plot.</div>`;
      } else {
        const normalPts = [];
        const warnPts = [];
        const critPts = [];
        online.forEach((s) => {
          const cpu = typeof s.cpu === "number" ? Math.round(s.cpu * 10) / 10 : 0;
          const mem = typeof s.memory?.percent === "number" ? Math.round(s.memory.percent * 10) / 10 : 0;
          const l1 = s.load_average?.load_1min;
          const pt = {
            x: cpu,
            y: mem,
            name: s.name || s.ip || s.agent_id,
            ip: s.ip || "",
            agentId: s.agent_id,
            load1: typeof l1 === "number" ? l1.toFixed(2) : "—",
            rootPct: typeof s.root_disk_percent === "number" ? s.root_disk_percent.toFixed(1) : "—",
          };
          if (cpu >= 90 || mem >= 90) critPts.push(pt);
          else if (cpu >= 75 || mem >= 75) warnPts.push(pt);
          else normalPts.push(pt);
        });
        Highcharts.chart("analytics-fleet-quadrant", {
          chart: { type: "scatter", backgroundColor: "transparent", height: 260, animation: false, style: { fontFamily: "inherit" }, zoomType: "xy" },
          title: { text: null },
          credits: { enabled: false },
          xAxis: {
            min: 0, max: 100, title: { text: "CPU %", style: { color: "#94a3b8", fontSize: "11px" } },
            gridLineColor: "var(--border,#1e293b)",
            labels: { format: "{value}%", style: { color: "#94a3b8", fontSize: "10px" } },
            plotLines: [{ value: 75, color: "rgba(245,158,11,0.45)", dashStyle: "Dash", width: 1 }, { value: 90, color: "rgba(239,68,68,0.5)", dashStyle: "Dash", width: 1 }],
          },
          yAxis: {
            min: 0, max: 100, title: { text: "Memory %", style: { color: "#94a3b8", fontSize: "11px" } },
            gridLineColor: "var(--border,#1e293b)",
            labels: { format: "{value}%", style: { color: "#94a3b8", fontSize: "10px" } },
            plotLines: [{ value: 75, color: "rgba(245,158,11,0.45)", dashStyle: "Dash", width: 1 }, { value: 90, color: "rgba(239,68,68,0.5)", dashStyle: "Dash", width: 1 }],
          },
          legend: { enabled: true, align: "right", verticalAlign: "top", itemStyle: { color: "#94a3b8", fontSize: "11px" } },
          tooltip: {
            useHTML: true, backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
            formatter: function () {
              const p = this.point;
              return `<b>${esc(p.name)}</b> <span style="color:#94a3b8">(${esc(p.ip)})</span><br/>CPU: <b>${p.x}%</b> · Mem: <b>${p.y}%</b><br/>Root Disk: <b>${p.rootPct}%</b> · Load: <b>${p.load1}</b>`;
            },
          },
          plotOptions: {
            scatter: {
              marker: { radius: 6, symbol: "circle", lineWidth: 1, lineColor: "#0f172a" },
              cursor: "pointer",
              point: {
                events: {
                  click: function () {
                    if (this.agentId && typeof window.openModal === "function") {
                      window.openModal(this.agentId, "overview");
                    }
                  },
                },
              },
            },
          },
          series: [
            { name: "Healthy", color: "#10b981", data: normalPts },
            { name: "Warning (>=75%)", color: "#f59e0b", data: warnPts },
            { name: "Critical (>=90%)", color: "#ef4444", data: critPts },
          ],
        });
      }
    }

    if (ioEl && typeof Highcharts !== "undefined") {
      const ioRows = online
        .map((s) => {
          const add = s.additional_params || {};
          const net = add.net_io || {};
          const disk = add.disk_io || {};
          const netMbs = ((net.rx_rate_bytes_sec || 0) + (net.tx_rate_bytes_sec || 0)) / 1048576;
          const diskMbs = (((disk.read_rate_sectors_sec || 0) + (disk.write_rate_sectors_sec || 0)) * 512) / 1048576;
          return {
            name: s.name || s.ip,
            net: Math.round(netMbs * 100) / 100,
            disk: Math.round(diskMbs * 100) / 100,
            total: netMbs + diskMbs,
          };
        })
        .sort((a, b) => b.total - a.total)
        .slice(0, 10);

      if (!ioRows.length) {
        ioEl.innerHTML = `<div class="sess-empty">No live I/O telemetry reported yet.</div>`;
      } else {
        Highcharts.chart("analytics-io-top-chart", {
          chart: { type: "bar", backgroundColor: "transparent", height: 260, animation: false, style: { fontFamily: "inherit" } },
          title: { text: null },
          credits: { enabled: false },
          xAxis: {
            categories: ioRows.map((r) => r.name),
            lineColor: "var(--border,#334155)",
            labels: { style: { color: "#cbd5e1", fontSize: "10.5px" } },
          },
          yAxis: {
            min: 0,
            title: { text: "MB / sec", style: { color: "#94a3b8", fontSize: "11px" } },
            gridLineColor: "var(--border,#1e293b)",
            labels: { style: { color: "#94a3b8", fontSize: "10px" } },
          },
          legend: { enabled: true, align: "right", verticalAlign: "top", itemStyle: { color: "#94a3b8", fontSize: "11px" } },
          tooltip: {
            shared: true,
            backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
            valueSuffix: " MB/s",
          },
          plotOptions: { bar: { borderWidth: 0, borderRadius: 3 } },
          series: [
            { name: "Network (RX+TX)", color: "#06b6d4", data: ioRows.map((r) => r.net) },
            { name: "Disk (Read+Write)", color: "#a78bfa", data: ioRows.map((r) => r.disk) },
          ],
        });
      }
    }

    _lastAnalyticsServers = list;
    _renderAnalyticsGpuSection(online);
    _renderAnalyticsInfraSection(online);
  }

  /* ───────── GPU Cluster Analytics + NFS Latency / Storage Headroom ───────── */
  let _lastAnalyticsServers = [];
  let _analyticsInfraMode = "nfs";
  let _roomTempData = null;
  let _roomTempHours = 0; // 0 = Full History (Archive + Live DB)
  let _selectedRoomFilter = "ALL";
  const ROOM_COLORS = ["#667eea", "#10b981", "#f59e0b", "#06b6d4", "#ec4899", "#a78bfa"];
  if (!window.openServerModal) {
    window.openServerModal = function (agentId, tab) {
      if (typeof window.openModal === "function") window.openModal(agentId, tab || "overview");
    };
  }

  function _renderAnalyticsGpuSection(onlineServers) {
    const chEl = $("analytics-gpu-cluster-chart");
    const tblEl = $("analytics-gpu-summary");
    const badgeEl = $("analytics-gpu-badge");
    if (!chEl && !tblEl) return;

    const gpuNodes = [];
    let totalGpus = 0;
    let totalVramMb = 0;
    let usedVramMb = 0;
    const allUtils = [];

    (onlineServers || []).forEach((s) => {
      const gpuObj = s.gpu || (s.latest_metrics && s.latest_metrics.gpu);
      const gpus = Array.isArray(gpuObj) ? gpuObj : (gpuObj && Array.isArray(gpuObj.gpus) ? gpuObj.gpus : []);
      if (!gpus.length) return;
      const procs = (gpuObj && Array.isArray(gpuObj.processes) ? gpuObj.processes : []);
      const utils = gpus.map((g) => Number(g.utilization_gpu ?? g.utilization ?? 0));
      const vTot = gpus.reduce((a, g) => a + Number(g.memory_total || 0), 0);
      const vUsd = gpus.reduce((a, g) => a + Number(g.memory_used || 0), 0);
      const temps = gpus.map((g) => Number(g.temperature || 0)).filter((v) => v > 0);
      const pwr = gpus.reduce((a, g) => a + Number(g.power_draw_w || 0), 0);
      const avgU = utils.length ? Math.round((utils.reduce((a, b) => a + b, 0) / utils.length) * 10) / 10 : 0;
      const vPct = vTot > 0 ? Math.round((vUsd / vTot) * 1000) / 10 : 0;
      const maxT = temps.length ? Math.round(Math.max(...temps) * 10) / 10 : 0;
      const procNames = [...new Set(procs.map((p) => String(p.process_name || "").split("/").pop()).filter(Boolean))];
      totalGpus += gpus.length;
      totalVramMb += vTot;
      usedVramMb += vUsd;
      allUtils.push(...utils);
      gpuNodes.push({
        agent_id: s.agent_id,
        name: s.name || s.ip,
        ip: s.ip || "",
        room: s.room_number || "",
        rack: s.rack_number || "",
        count: gpus.length,
        model: String(gpus[0].name || "GPU").replace(/NVIDIA\s+/i, ""),
        avgUtil: avgU,
        vramPct: vPct,
        vramUsedGb: Math.round((vUsd / 1024) * 10) / 10,
        vramTotalGb: Math.round((vTot / 1024) * 10) / 10,
        maxTemp: maxT,
        powerW: Math.round(pwr),
        procNames,
      });
    });

    if (badgeEl) {
      const totTb = totalVramMb >= 1048576 ? `${(totalVramMb / 1048576).toFixed(2)} TB` : `${Math.round(totalVramMb / 1024)} GB`;
      const usdGb = `${Math.round(usedVramMb / 1024)} GB`;
      badgeEl.textContent = gpuNodes.length ? `${gpuNodes.length} Nodes · ${totalGpus} GPUs · ${usdGb}/${totTb} VRAM` : "No GPUs detected";
    }

    if (!gpuNodes.length) {
      if (chEl) chEl.innerHTML = `<div class="sess-empty">No online GPU servers reported.</div>`;
      if (tblEl) tblEl.innerHTML = "";
      return;
    }

    if (chEl && typeof Highcharts !== "undefined") {
      Highcharts.chart("analytics-gpu-cluster-chart", {
        chart: { type: "column", backgroundColor: "transparent", height: 225, animation: false, style: { fontFamily: "inherit" } },
        title: { text: null },
        credits: { enabled: false },
        xAxis: {
          categories: gpuNodes.map((n) => n.name),
          lineColor: "var(--border,#334155)",
          labels: { style: { color: "#cbd5e1", fontSize: "11px", fontWeight: "600" } },
        },
        yAxis: {
          min: 0, max: 100, title: { text: null },
          gridLineColor: "var(--border,#1e293b)",
          labels: { style: { color: "#94a3b8", fontSize: "10px" } },
        },
        legend: { enabled: true, align: "right", verticalAlign: "top", itemStyle: { color: "#94a3b8", fontSize: "11px" } },
        tooltip: {
          shared: true, backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
        },
        plotOptions: {
          column: {
            borderWidth: 0, borderRadius: 3, cursor: "pointer",
            point: {
              events: {
                click: function () {
                  const row = gpuNodes[this.index];
                  if (row?.agent_id && typeof window.openModal === "function") window.openModal(row.agent_id, "overview");
                },
              },
            },
          },
        },
        series: [
          { name: "GPU Util (%)", color: "#a78bfa", data: gpuNodes.map((n) => n.avgUtil), tooltip: { valueSuffix: "%" } },
          { name: "VRAM Used (%)", color: "#06b6d4", data: gpuNodes.map((n) => n.vramPct), tooltip: { valueSuffix: "%" } },
          { name: "Peak Temp (°C)", color: "#ef4444", data: gpuNodes.map((n) => n.maxTemp), tooltip: { valueSuffix: "°C" } },
        ],
      });
    }

    if (tblEl) {
      tblEl.innerHTML = `<div class="proc-table-wrap"><table class="proc-table">
        <thead><tr><th>Host / Model</th><th>GPUs</th><th>VRAM</th><th>Temp</th><th>Power</th><th>Active Procs</th></tr></thead>
        <tbody>${gpuNodes.map((n) => `
          <tr style="cursor:pointer" onclick="if(window.openModal) openModal('${esc(n.agent_id)}','overview')">
            <td><b>${esc(n.name)}</b><br><small class="dim">${esc(n.model)}</small></td>
            <td class="mono">${n.count}x (${n.avgUtil}%)</td>
            <td class="mono">${n.vramUsedGb}/${n.vramTotalGb} GB (${n.vramPct}%)</td>
            <td class="mono" style="color:${n.maxTemp >= 78 ? "#ef4444" : n.maxTemp >= 65 ? "#f59e0b" : "#10b981"}"><b>${n.maxTemp || "—"}°C</b></td>
            <td class="mono">${n.powerW} W</td>
            <td class="dim" style="max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(n.procNames.join(", "))}">${esc(n.procNames.join(", ") || "Idle")}</td>
          </tr>`).join("")}
        </tbody></table></div>`;
    }
  }

  function _renderAnalyticsInfraSection(onlineServers) {
    const chEl = $("analytics-nfs-latency-chart");
    const listEl = $("analytics-nfs-storage-list");
    const titleEl = $("analytics-infra-title");
    if (!chEl && !listEl) return;

    document.querySelectorAll("#analytics-infra-mode-pills .an-mini-pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.infraMode === _analyticsInfraMode);
    });

    if (_analyticsInfraMode === "storage") {
      if (titleEl) titleEl.textContent = "Root Storage Utilization (%)";
      const rows = (onlineServers || [])
        .map((s) => {
          const pct = Number(s.root_disk_percent || 0);
          const rootVol = Array.isArray(s.storage) ? s.storage.find((x) => x.mountpoint === "/") : null;
          return {
            agent_id: s.agent_id,
            name: s.name || s.ip,
            room: s.room_number || "—",
            rack: s.rack_number || "",
            pct: Math.round(pct * 10) / 10,
            usedGb: rootVol && rootVol.used ? Math.round((rootVol.used / 1073741824) * 10) / 10 : null,
            totalGb: rootVol && rootVol.total ? Math.round((rootVol.total / 1073741824) * 10) / 10 : null,
          };
        })
        .sort((a, b) => b.pct - a.pct);

      const top = rows.slice(0, 10);
      if (chEl && typeof Highcharts !== "undefined") {
        if (!top.length) {
          chEl.innerHTML = `<div class="sess-empty">No storage data.</div>`;
        } else {
          Highcharts.chart("analytics-nfs-latency-chart", {
            chart: { type: "bar", backgroundColor: "transparent", height: 225, animation: false, style: { fontFamily: "inherit" } },
            title: { text: null },
            credits: { enabled: false },
            legend: { enabled: false },
            xAxis: { categories: top.map((r) => r.name), lineColor: "var(--border,#334155)", labels: { style: { color: "#cbd5e1", fontSize: "10.5px" } } },
            yAxis: { min: 0, max: 100, title: { text: null }, gridLineColor: "var(--border,#1e293b)", labels: { format: "{value}%", style: { color: "#94a3b8", fontSize: "10px" } } },
            tooltip: { backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" }, valueSuffix: "%" },
            plotOptions: {
              bar: {
                borderWidth: 0, borderRadius: 3, cursor: "pointer",
                point: {
                  events: {
                    click: function () {
                      const r = top[this.index];
                      if (r?.agent_id && typeof window.openModal === "function") window.openModal(r.agent_id, "storage");
                    },
                  },
                },
              },
            },
            series: [{
              name: "Root / %",
              data: top.map((r) => ({ y: r.pct, color: r.pct >= 90 ? "#ef4444" : r.pct >= 75 ? "#f59e0b" : "#10b981" })),
            }],
          });
        }
      }
      if (listEl) {
        listEl.innerHTML = rows.length
          ? `<div class="proc-table-wrap"><table class="proc-table">
              <thead><tr><th>Server</th><th>Location</th><th>Root / %</th><th>Used / Total</th></tr></thead>
              <tbody>${rows.slice(0, 12).map((r) => `
                <tr style="cursor:pointer" onclick="if(window.openModal) openModal('${esc(r.agent_id)}','storage')">
                  <td><b>${esc(r.name)}</b></td>
                  <td class="dim">Rm ${esc(r.room)}${r.rack ? ` · ${esc(r.rack)}` : ""}</td>
                  <td><span class="mnt-badge ${r.pct >= 90 ? "mnt-crit" : r.pct >= 75 ? "mnt-warn" : "mnt-ok"}">${r.pct}%</span></td>
                  <td class="mono dim">${r.usedGb != null && r.totalGb != null ? `${r.usedGb} / ${r.totalGb} GB` : "—"}</td>
                </tr>`).join("")}
              </tbody></table></div>`
          : "";
      }
      return;
    }

    if (titleEl) titleEl.textContent = "NFS Mount Latency (ms)";
    const nfsRows = (onlineServers || [])
      .map((s) => {
        const lat = s.additional_params?.max_nfs_latency_ms;
        const ms = s.mounts_summary || {};
        return {
          agent_id: s.agent_id,
          name: s.name || s.ip,
          room: s.room_number || "—",
          rack: s.rack_number || "",
          latency: typeof lat === "number" ? Math.round(lat * 100) / 100 : null,
          totalMounts: ms.total || 0,
          badMounts: (ms.stale || 0) + (ms.unmounted || 0) + (ms.warning || 0),
        };
      })
      .filter((r) => r.latency != null || r.totalMounts > 0)
      .sort((a, b) => (b.badMounts - a.badMounts) || ((b.latency ?? -1) - (a.latency ?? -1)));

    const latChartRows = nfsRows.filter((r) => r.latency != null).slice(0, 10);
    if (chEl && typeof Highcharts !== "undefined") {
      if (!latChartRows.length) {
        chEl.innerHTML = `<div class="sess-empty">No NFS latency probes reported by online hosts.</div>`;
      } else {
        Highcharts.chart("analytics-nfs-latency-chart", {
          chart: { type: "bar", backgroundColor: "transparent", height: 225, animation: false, style: { fontFamily: "inherit" } },
          title: { text: null },
          credits: { enabled: false },
          legend: { enabled: false },
          xAxis: { categories: latChartRows.map((r) => r.name), lineColor: "var(--border,#334155)", labels: { style: { color: "#cbd5e1", fontSize: "10.5px" } } },
          yAxis: { min: 0, title: { text: "Latency (ms)", style: { color: "#94a3b8", fontSize: "11px" } }, gridLineColor: "var(--border,#1e293b)", labels: { style: { color: "#94a3b8", fontSize: "10px" } } },
          tooltip: { backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" }, valueSuffix: " ms" },
          plotOptions: {
            bar: {
              borderWidth: 0, borderRadius: 3, cursor: "pointer",
              point: {
                events: {
                  click: function () {
                    const r = latChartRows[this.index];
                    if (r?.agent_id && typeof window.openModal === "function") window.openModal(r.agent_id, "mounts");
                  },
                },
              },
            },
          },
          series: [{
            name: "Max NFS Latency",
            data: latChartRows.map((r) => ({ y: r.latency, color: r.latency >= 100 || r.badMounts > 0 ? "#ef4444" : r.latency >= 20 ? "#f59e0b" : "#10b981" })),
          }],
        });
      }
    }
    if (listEl) {
      listEl.innerHTML = nfsRows.length
        ? `<div class="proc-table-wrap"><table class="proc-table">
            <thead><tr><th>Server</th><th>Location</th><th>NFS Latency</th><th>Mounts</th></tr></thead>
            <tbody>${nfsRows.slice(0, 12).map((r) => `
              <tr style="cursor:pointer" onclick="if(window.openModal) openModal('${esc(r.agent_id)}','mounts')">
                <td><b>${esc(r.name)}</b></td>
                <td class="dim">Rm ${esc(r.room)}${r.rack ? ` · ${esc(r.rack)}` : ""}</td>
                <td class="mono" style="color:${(r.latency || 0) >= 100 ? "#ef4444" : (r.latency || 0) >= 20 ? "#f59e0b" : "#10b981"}"><b>${r.latency != null ? `${r.latency} ms` : "—"}</b></td>
                <td>${r.badMounts ? `<span class="mnt-badge mnt-crit">${r.badMounts} issue / ${r.totalMounts}</span>` : `<span class="mnt-badge mnt-ok">${r.totalMounts} OK</span>`}</td>
              </tr>`).join("")}
            </tbody></table></div>`
        : "";
    }
  }

  window.setAnalyticsInfraMode = function (mode) {
    _analyticsInfraMode = mode === "storage" ? "storage" : "nfs";
    const online = (_lastAnalyticsServers || []).filter((s) => s.status === "online");
    _renderAnalyticsInfraSection(online);
  };

  /* ───────── Room-Wise Temperature Analytics ───────── */
  function _renderRoomThermalKpis(rooms) {
    const strip = $("analytics-room-kpi-strip");
    if (!strip) return;
    if (!rooms || !rooms.length) {
      strip.innerHTML = "";
      return;
    }
    strip.innerHTML = rooms.map((rm) => {
      const cls = rm.status === "CRITICAL" ? "critical" : rm.status === "WARM" ? "warm" : "";
      const pillCls = rm.status === "CRITICAL" ? "mnt-crit" : rm.status === "WARM" ? "mnt-warn" : "mnt-ok";
      const hot = rm.hottest_server;
      const inletTxt = rm.avg_inlet_c != null ? `${rm.avg_inlet_c}°C` : "—";
      const gpuTxt = rm.total_gpu_power_w > 0 ? `${Math.round(rm.total_gpu_power_w)}W GPU` : `${rm.rack_count} Rack${rm.rack_count === 1 ? "" : "s"}`;
      return `
        <div class="an-room-kpi-card ${cls}">
          <div class="an-room-kpi-top">
            <span class="an-room-title" style="cursor:pointer" onclick="setAnalyticsRoomFilter('${esc(rm.room)}')">
              <i class="fas fa-door-open" style="color:#38bdf8"></i>
              Room ${esc(rm.room)}
              <small class="dim" style="font-weight:500">(${rm.online_count}/${rm.server_count} online)</small>
            </span>
            <span class="mnt-badge ${pillCls}">${esc(rm.status)}</span>
          </div>
          <div class="an-room-metrics">
            <div class="an-room-metric">
              <span>Avg Sensor</span>
              <b style="color:#38bdf8">${rm.avg_sensor_c != null ? `${rm.avg_sensor_c}°C` : "—"}</b>
            </div>
            <div class="an-room-metric">
              <span>Peak Hotspot</span>
              <b style="color:${(rm.max_sensor_c || 0) >= 85 ? "#ef4444" : (rm.max_sensor_c || 0) >= 75 ? "#f59e0b" : "#10b981"}">${rm.max_sensor_c != null ? `${rm.max_sensor_c}°C` : "—"}</b>
            </div>
            <div class="an-room-metric">
              <span>IPMI Inlet</span>
              <b style="color:#a78bfa">${inletTxt}</b>
            </div>
          </div>
          <div class="an-room-foot">
            <span>${esc(gpuTxt)}${rm.hot_servers + rm.critical_servers > 0 ? ` · <b style="color:#f59e0b">${rm.hot_servers + rm.critical_servers} warm/hot</b>` : ""}</span>
            ${hot ? `<a href="javascript:void(0)" onclick="if(window.openModal) openModal('${esc(hot.agent_id)}','overview')" style="color:#f59e0b;text-decoration:none;font-weight:600" title="Hottest sensor: ${esc(hot.hottest_sensor || "")}">Hottest: ${esc(hot.name)} (${hot.peak_temp_c}°C)</a>` : ""}
          </div>
        </div>`;
    }).join("");
  }

  function _renderRoomHistoryMeta() {
    const metaEl = $("analytics-room-history-meta");
    if (!metaEl || !_roomTempData) return;
    const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const fmtD = (iso) => {
      if (!iso) return "";
      const d = new Date(new Date(iso).getTime() + 5.5 * 3600 * 1000);
      if (isNaN(d.getTime())) return "";
      return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
    };
    const eStr = fmtD(_roomTempData.earliest_date);
    const lStr = fmtD(_roomTempData.latest_date);
    const spanTxt = eStr && lStr ? `${eStr} – ${lStr} (${_roomTempData.days_covered || 0}d)` : "Latest window";
    const srcs = (_roomTempData.sources || []).map((s) => (s === "archive" ? "Archive" : "Live DB")).join(" + ") || "Live DB";
    const bSec = Number(_roomTempData.bucket_sec || 300);
    const bLbl = bSec >= 3600 ? `${Math.round(bSec / 3600)}h avg` : `${Math.round(bSec / 60)}m avg`;
    const pSum = _roomTempData.period_summary_by_room || {};
    const roomPills = Object.entries(pSum).map(([rm, st]) =>
      `<span class="an-type-pill"><b>Rm ${esc(rm)}</b>: Avg ${st.avg_sensor_c != null ? `${st.avg_sensor_c}°C` : "—"} · Peak ${st.max_peak_c != null ? `${st.max_peak_c}°C` : "—"}</span>`
    ).join("");
    metaEl.innerHTML = `
      <span><i class="fas fa-history" style="color:#38bdf8"></i> <b>${esc(spanTxt)}</b> · Sources: <b>${esc(srcs)}</b> (${esc(bLbl)}) · <i>Drag on chart to zoom</i></span>
      <span style="display:inline-flex;gap:6px;flex-wrap:wrap">${roomPills}</span>`;
  }

  window.renderRoomTempTrendOnly = function () {
    const chEl = $("analytics-room-temp-chart");
    if (!chEl) return;
    if (!_roomTempData || typeof Highcharts === "undefined") {
      if (!_roomTempData) chEl.innerHTML = `<div class="sess-empty">Waiting for room thermal telemetry…</div>`;
      return;
    }
    _renderRoomHistoryMeta();
    const metric = $("analytics-room-temp-metric")?.value || "avg_sensor_c";
    const hours = Number(_roomTempData.hours || 0);
    const fullHistory = Boolean(_roomTempData.full_history) || hours === 0 || hours > 24;
    const tsMap = _roomTempData.time_series_by_room || {};
    const metricLabels = {
      avg_sensor_c: "Avg Hardware Sensor (°C)",
      peak_temp_c: "Peak Hotspot (°C)",
      band: "Avg & Peak/Min Range (°C)",
      avg_inlet_c: "IPMI Inlet Air (°C)",
      avg_gpu_c: "Avg GPU Core (°C)",
    };

    const bMs = Math.max(300000, Number(_roomTempData.bucket_sec || 300) * 1000);
    const gapLimitMs = Math.max(bMs * 4, 2 * 3600 * 1000);
    const buildSeriesPts = (pts, key) => {
      const out = [];
      let prevTs = null;
      (pts || []).forEach((p) => {
        const val = p[key];
        if (val == null) return;
        if (prevTs !== null && (p.ts - prevTs) > gapLimitMs) {
          out.push([prevTs + bMs, null]);
        }
        out.push([p.ts, val]);
        prevTs = p.ts;
      });
      return out;
    };

    const series = [];
    Object.entries(tsMap).forEach(([room, pts], idx) => {
      const col = ROOM_COLORS[idx % ROOM_COLORS.length];
      if (metric === "band") {
        const avgData = buildSeriesPts(pts, "avg_sensor_c");
        const pkData = buildSeriesPts(pts, "peak_temp_c");
        const minData = buildSeriesPts(pts, "min_temp_c");
        if (avgData.length) {
          series.push({ type: "areaspline", name: `Room ${room} Avg`, color: col, data: avgData, lineWidth: 2.4, fillOpacity: 0.14, marker: { enabled: false }, connectNulls: false });
        }
        if (pkData.length) {
          series.push({ type: "spline", name: `Room ${room} Peak`, color: col, data: pkData, lineWidth: 1.5, dashStyle: "ShortDash", marker: { enabled: false }, connectNulls: false });
        }
        if (minData.length) {
          series.push({ type: "spline", name: `Room ${room} Min`, color: col, data: minData, lineWidth: 1.2, dashStyle: "Dot", opacity: 0.75, marker: { enabled: false }, connectNulls: false });
        }
      } else {
        const data = buildSeriesPts(pts, metric);
        if (data.length) {
          series.push({
            name: `Room ${room}`,
            color: col,
            data,
            lineWidth: 2.2,
            marker: { enabled: data.length <= 40, radius: 2 },
            connectNulls: false,
          });
        }
      }
    });

    if (!series.length) {
      chEl.innerHTML = `<div class="sess-empty">No ${esc(metricLabels[metric] || metric)} telemetry recorded in this window.</div>`;
      return;
    }

    const IST_MS = 5.5 * 3600 * 1000;
    const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const pad = (n) => String(n).padStart(2, "0");
    const fmtTick = (ms) => {
      const d = new Date(ms + IST_MS);
      return !fullHistory
        ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
        : `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    };
    const isInlet = metric === "avg_inlet_c";
    Highcharts.chart("analytics-room-temp-chart", {
      time: { timezoneOffset: -330 },
      chart: {
        type: "areaspline",
        backgroundColor: "transparent",
        height: 305,
        zoomType: "x",
        resetZoomButton: {
          theme: { fill: "#1e293b", stroke: "#475569", style: { color: "#e2e8f0", fontSize: "11px" }, r: 6 },
        },
        animation: false,
        style: { fontFamily: "inherit" },
      },
      title: { text: null },
      credits: { enabled: false },
      xAxis: {
        type: "datetime",
        lineColor: "var(--border,#334155)",
        tickPixelInterval: 105,
        labels: { style: { color: "#94a3b8", fontSize: "10px" }, rotation: fullHistory ? -25 : 0, formatter: function () { return fmtTick(this.value); } },
      },
      yAxis: {
        title: { text: "°C", style: { color: "#94a3b8", fontSize: "11px" } },
        gridLineColor: "var(--border,#1e293b)",
        labels: { format: "{value}°C", style: { color: "#94a3b8", fontSize: "10px" } },
        plotLines: isInlet
          ? [{ value: 28, color: "rgba(245,158,11,0.45)", dashStyle: "Dash", width: 1 }, { value: 35, color: "rgba(239,68,68,0.55)", dashStyle: "Dash", width: 1 }]
          : [{ value: 75, color: "rgba(245,158,11,0.45)", dashStyle: "Dash", width: 1 }, { value: 85, color: "rgba(239,68,68,0.55)", dashStyle: "Dash", width: 1 }],
      },
      legend: { enabled: true, align: "right", verticalAlign: "top", itemStyle: { color: "#cbd5e1", fontSize: "11px" } },
      tooltip: {
        shared: true,
        backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
        xDateFormat: "%d %b %Y, %H:%M IST",
        valueSuffix: "°C",
      },
      plotOptions: { areaspline: { fillOpacity: 0.12 } },
      series,
    });
  };

  function _renderRoomRackDistribution() {
    const pillsEl = $("analytics-room-filter-pills");
    const chEl = $("analytics-room-rack-chart");
    const tblEl = $("analytics-room-thermal-table");
    const rooms = (_roomTempData && _roomTempData.rooms) || [];

    if (pillsEl) {
      pillsEl.innerHTML = [
        `<button type="button" class="an-mini-pill ${_selectedRoomFilter === "ALL" ? "active" : ""}" onclick="setAnalyticsRoomFilter('ALL')">All Rooms</button>`,
        ...rooms.map((rm) => `<button type="button" class="an-mini-pill ${_selectedRoomFilter === rm.room ? "active" : ""}" onclick="setAnalyticsRoomFilter('${esc(rm.room)}')">Rm ${esc(rm.room)}</button>`),
      ].join("");
    }

    const activeRooms = _selectedRoomFilter === "ALL" ? rooms : rooms.filter((r) => r.room === _selectedRoomFilter);
    const rackRows = [];
    const serverRows = [];
    activeRooms.forEach((rm) => {
      (rm.racks || []).forEach((rk) => {
        rackRows.push({
          label: _selectedRoomFilter === "ALL" ? `${rm.room} · ${rk.rack}` : rk.rack,
          avg: rk.avg_sensor_c,
          peak: rk.max_peak_c,
          inlet: rk.avg_inlet_c,
          gpu: rk.max_gpu_c,
          hottestId: rk.servers && rk.servers[0] ? rk.servers[0].agent_id : null,
        });
      });
      (rm.servers || []).forEach((sv) => {
        if (sv.status === "online") serverRows.push(sv);
      });
    });

    if (chEl && typeof Highcharts !== "undefined") {
      if (!rackRows.length) {
        chEl.innerHTML = `<div class="sess-empty">No room/rack thermal telemetry yet.</div>`;
      } else {
        const series = [
          { name: "Avg Sensor (°C)", color: "#38bdf8", data: rackRows.map((r) => r.avg) },
          { name: "Peak Hotspot (°C)", color: "#ef4444", data: rackRows.map((r) => r.peak) },
        ];
        if (rackRows.some((r) => r.inlet != null)) {
          series.push({ name: "IPMI Inlet (°C)", color: "#a78bfa", data: rackRows.map((r) => r.inlet) });
        }
        if (rackRows.some((r) => r.gpu != null)) {
          series.push({ name: "Max GPU (°C)", color: "#f59e0b", data: rackRows.map((r) => r.gpu) });
        }
        Highcharts.chart("analytics-room-rack-chart", {
          chart: { type: "column", backgroundColor: "transparent", height: 215, animation: false, style: { fontFamily: "inherit" } },
          title: { text: null },
          credits: { enabled: false },
          xAxis: {
            categories: rackRows.map((r) => r.label),
            lineColor: "var(--border,#334155)",
            labels: { style: { color: "#cbd5e1", fontSize: "10.5px" }, rotation: rackRows.length > 5 ? -20 : 0 },
          },
          yAxis: {
            min: 0, title: { text: null },
            gridLineColor: "var(--border,#1e293b)",
            labels: { format: "{value}°C", style: { color: "#94a3b8", fontSize: "10px" } },
          },
          legend: { enabled: true, align: "right", verticalAlign: "top", itemStyle: { color: "#94a3b8", fontSize: "10.5px" } },
          tooltip: {
            shared: true, backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
            valueSuffix: "°C",
          },
          plotOptions: {
            column: {
              borderWidth: 0, borderRadius: 3, cursor: "pointer",
              point: {
                events: {
                  click: function () {
                    const rk = rackRows[this.index];
                    if (rk?.hottestId && typeof window.openModal === "function") window.openModal(rk.hottestId, "overview");
                  },
                },
              },
            },
          },
          series,
        });
      }
    }

    if (tblEl) {
      serverRows.sort((a, b) => (b.peak_temp_c || 0) - (a.peak_temp_c || 0));
      tblEl.innerHTML = serverRows.length
        ? `<div class="proc-table-wrap"><table class="proc-table">
            <thead><tr><th>Server</th><th>Room / Rack</th><th>Inlet</th><th>Avg</th><th>Peak</th><th>GPU</th></tr></thead>
            <tbody>${serverRows.map((sv) => {
              const pCol = (sv.peak_temp_c || 0) >= 85 ? "#ef4444" : (sv.peak_temp_c || 0) >= 75 ? "#f59e0b" : "#10b981";
              return `<tr style="cursor:pointer" onclick="if(window.openModal) openModal('${esc(sv.agent_id)}','overview')">
                <td><b>${esc(sv.name)}</b></td>
                <td class="dim">Rm ${esc(sv.room)} · ${esc(sv.rack_full)}</td>
                <td class="mono">${sv.inlet_temp_c != null ? `${sv.inlet_temp_c}°C` : "—"}</td>
                <td class="mono">${sv.sensor_avg_c != null ? `${sv.sensor_avg_c}°C` : "—"}</td>
                <td class="mono" style="color:${pCol}" title="${esc(sv.hottest_sensor || "")}"><b>${sv.peak_temp_c != null ? `${sv.peak_temp_c}°C` : "—"}</b></td>
                <td class="mono">${sv.gpu_temp_c != null ? `${sv.gpu_temp_c}°C` : "—"}</td>
              </tr>`;
            }).join("")}</tbody></table></div>`
        : `<div class="sess-empty">No online thermal readings in selection.</div>`;
    }
  }

  window.setAnalyticsRoomFilter = function (room) {
    _selectedRoomFilter = room || "ALL";
    _renderRoomRackDistribution();
  };

  window.setRoomTempWindow = function (h) {
    _roomTempHours = Number(h);
    document.querySelectorAll("#analytics-room-window-pills .an-mini-pill").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.roomHours) === _roomTempHours);
    });
    window.loadRoomThermalAnalytics();
  };

  window.exportRoomTempCSV = function () {
    const tsMap = (_roomTempData && _roomTempData.time_series_by_room) || {};
    const IST_MS = 5.5 * 3600 * 1000;
    const lines = ["Room,Timestamp (IST),Avg Sensor (C),Min Temp (C),Peak Temp (C),IPMI Inlet (C),GPU Core (C)"];
    let cnt = 0;
    Object.entries(tsMap).forEach(([room, pts]) => {
      (pts || []).forEach((p) => {
        const d = new Date(Number(p.ts) + IST_MS);
        const tsStr = isNaN(d.getTime()) ? String(p.ts) : d.toISOString().replace("T", " ").slice(0, 16) + " IST";
        lines.push([room, tsStr, p.avg_sensor_c ?? "", p.min_temp_c ?? "", p.peak_temp_c ?? "", p.avg_inlet_c ?? "", p.avg_gpu_c ?? ""].join(","));
        cnt++;
      });
    });
    if (!cnt) {
      if (typeof window.showToast === "function") window.showToast("No room temperature history to export yet.", "warning");
      return;
    }
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `room_temperature_history_${_roomTempHours === 0 ? "full" : _roomTempHours + "h"}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (typeof window.showToast === "function") window.showToast(`Exported ${cnt} room temperature points to CSV`, "success");
  };

  window.loadRoomThermalAnalytics = function () {
    const hours = _roomTempHours;
    document.querySelectorAll("#analytics-room-window-pills .an-mini-pill").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.roomHours) === hours);
    });
    const chEl = $("analytics-room-temp-chart");
    if (chEl && !_roomTempData) {
      chEl.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading full room thermal history (Archive + Live DB)…</div>`;
    }
    const qs = new URLSearchParams({ hours: String(hours) });
    if (window.hasActivePreset && window.hasActivePreset("analytics") && window.filterByActivePreset && Array.isArray(window.currentServersData)) {
      const subset = window.filterByActivePreset(window.currentServersData, "analytics");
      subset.forEach((s) => {
        if (s.agent_id) qs.append("agent_ids", s.agent_id);
      });
    }
    fetch(`${API_BASE}/server_monitor/api/analytics/room_temperatures?${qs.toString()}`)
      .then((r) => r.json())
      .then((d) => {
        if (!d || !d.success) return;
        _roomTempData = d;
        _renderRoomThermalKpis(d.rooms || []);
        window.renderRoomTempTrendOnly();
        _renderRoomRackDistribution();
      })
      .catch(() => {});
  };

  window.loadAnalyticsExtras = function () {
    const hsEl = $("analytics-health-scores");
    const hcEl = $("analytics-health-chart");
    const trEl = $("analytics-alert-trends");
    const acEl = $("analytics-alerts-chart");

    // 0. Room-Wise Thermal Analytics (KPI Strip + Room Trend + Rack Breakdown)
    if (typeof window.loadRoomThermalAnalytics === "function") {
      window.loadRoomThermalAnalytics();
    }

    // 1. Live Fleet Quadrant + I/O Leaders (instant from cached status or quick fetch)
    if (Array.isArray(window.currentServersData) && window.currentServersData.length) {
      _renderAnalyticsFleetCharts(window.currentServersData);
    } else {
      fetch(`${API_BASE}/server_monitor/api/status`)
        .then((r) => r.json())
        .then((d) => _renderAnalyticsFleetCharts(d.servers || []))
        .catch(() => {});
    }

    // 2. Server Health Scores (7d Bar Chart + Detailed Table)
    if (hsEl || hcEl) {
      fetch(`${API_BASE}/server_monitor/api/server_health_score?days=7`)
        .then((r) => r.json())
        .then((d) => {
          let list = d.health_scores || [];
          if (window.hasActivePreset("analytics")) {
            list = window.filterByActivePreset(list, "analytics");
          }
          if (hcEl && typeof Highcharts !== "undefined") {
            const topList = list.slice().sort((a, b) => a.health_score - b.health_score).slice(0, 14);
            if (!topList.length) {
              hcEl.innerHTML = `<div class="sess-empty">No server health history yet.</div>`;
            } else {
              Highcharts.chart("analytics-health-chart", {
                chart: { type: "bar", backgroundColor: "transparent", height: Math.max(220, topList.length * 22 + 40), animation: false, style: { fontFamily: "inherit" } },
                title: { text: null },
                credits: { enabled: false },
                legend: { enabled: false },
                xAxis: {
                  categories: topList.map((h) => h.server),
                  lineColor: "var(--border,#334155)",
                  labels: { style: { color: "#cbd5e1", fontSize: "10.5px" } },
                },
                yAxis: {
                  min: 0, max: 100, title: { text: null },
                  gridLineColor: "var(--border,#1e293b)",
                  labels: { style: { color: "#94a3b8", fontSize: "10px" } },
                },
                tooltip: {
                  useHTML: true, backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
                  formatter: function () {
                    const row = topList[this.point.index];
                    return `<b>${esc(row.server)}</b> · Score <b>${row.health_score}</b>/100<br/>Uptime: <b>${row.uptime_percent}%</b> · Avg CPU: <b>${row.avg_cpu}%</b> · Avg Mem: <b>${row.avg_memory}%</b><br/>Crit/Warn (7d): <b>${row.critical_alerts}</b> / <b>${row.warning_alerts}</b>`;
                  },
                },
                plotOptions: {
                  bar: {
                    borderWidth: 0, borderRadius: 3, cursor: "pointer",
                    point: {
                      events: {
                        click: function () {
                          const row = topList[this.index];
                          if (row?.agent_id && typeof window.openModal === "function") {
                            window.openModal(row.agent_id, "overview");
                          }
                        },
                      },
                    },
                  },
                },
                series: [{
                  name: "Health Score",
                  data: topList.map((h) => ({
                    y: h.health_score,
                    color: h.health_score >= 85 ? "#10b981" : h.health_score >= 60 ? "#f59e0b" : "#ef4444",
                  })),
                }],
              });
            }
          }
          if (hsEl) {
            hsEl.innerHTML = list.length
              ? `<div class="proc-table-wrap"><table class="proc-table">
                  <thead><tr><th>Server</th><th>Score</th><th>Uptime</th><th>Avg CPU</th><th>Avg Mem</th><th>Crit / Warn</th></tr></thead>
                  <tbody>${list.map((h) => {
                    const cls = h.health_score >= 85 ? "mnt-ok" : h.health_score >= 60 ? "mnt-warn" : "mnt-crit";
                    return `<tr>
                      <td><b>${esc(h.server)}</b></td>
                      <td><span class="mnt-badge ${cls}">${h.health_score}</span></td>
                      <td>${h.uptime_percent}%</td>
                      <td>${h.avg_cpu}%</td>
                      <td>${h.avg_memory}%</td>
                      <td>${h.critical_alerts} / ${h.warning_alerts}</td>
                    </tr>`;
                  }).join("")}</tbody></table></div>`
              : `<div class="sess-empty">No server history yet.</div>`;
          }
        })
        .catch(() => {});
    }

    // 3. Alert Trends (30d Stacked Column + Type Pills + Table)
    if (trEl || acEl) {
      fetch(`${API_BASE}/server_monitor/api/alert_trends?days=30`)
        .then((r) => r.json())
        .then((d) => {
          const trends = d.trends || [];
          const recent = trends.slice(-21);
          if (acEl && typeof Highcharts !== "undefined") {
            if (!recent.length) {
              acEl.innerHTML = `<div class="sess-empty">No alert history in the last 30 days.</div>`;
            } else {
              Highcharts.chart("analytics-alerts-chart", {
                chart: { type: "column", backgroundColor: "transparent", height: 240, animation: false, style: { fontFamily: "inherit" } },
                title: { text: null },
                credits: { enabled: false },
                xAxis: {
                  categories: recent.map((t) => t.date.slice(5)),
                  lineColor: "var(--border,#334155)",
                  labels: { style: { color: "#94a3b8", fontSize: "10px" }, rotation: recent.length > 10 ? -35 : 0 },
                },
                yAxis: {
                  min: 0, title: { text: null }, allowDecimals: false,
                  gridLineColor: "var(--border,#1e293b)",
                  labels: { style: { color: "#94a3b8", fontSize: "10px" } },
                },
                legend: { enabled: true, align: "right", verticalAlign: "top", itemStyle: { color: "#94a3b8", fontSize: "11px" } },
                tooltip: {
                  shared: true, backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#f8fafc", fontSize: "12px" },
                },
                plotOptions: { column: { stacking: "normal", borderWidth: 0, borderRadius: 2 } },
                series: [
                  { name: "Critical", color: "#ef4444", data: recent.map((t) => t.critical || 0) },
                  { name: "Warning",  color: "#f59e0b", data: recent.map((t) => t.warning || 0) },
                ],
              });
            }
          }
          if (trEl) {
            const typeTotals = {};
            trends.forEach((t) => {
              Object.entries(t.by_type || {}).forEach(([k, v]) => {
                typeTotals[k] = (typeTotals[k] || 0) + v;
              });
            });
            const pillHtml = Object.keys(typeTotals).length
              ? `<div class="an-type-pills">${Object.entries(typeTotals)
                  .sort((a, b) => b[1] - a[1])
                  .map(([k, v]) => `<span class="an-type-pill"><b>${esc(k)}</b>: ${v.toLocaleString()}</span>`)
                  .join("")}</div>`
              : "";
            trEl.innerHTML = trends.length
              ? `${pillHtml}<div class="proc-table-wrap"><table class="proc-table">
                  <thead><tr><th>Date</th><th>Total</th><th>Critical</th><th>Warning</th><th>Types</th></tr></thead>
                  <tbody>${trends.slice(-14).reverse().map((t) => `<tr>
                    <td class="mono">${esc(t.date)}</td>
                    <td><b>${t.total}</b></td>
                    <td style="color:var(--danger)">${t.critical}</td>
                    <td style="color:var(--warning)">${t.warning}</td>
                    <td class="dim">${Object.entries(t.by_type || {}).map(([k, v]) => `${k}:${v}`).join(", ")}</td>
                  </tr>`).join("")}</tbody></table></div>`
              : `<div class="sess-empty">No historical alerts recorded yet.</div>`;
          }
        })
        .catch(() => {});
    }
  };

  /* ═══════════════════════════════════════════════════════════════
     6. POWER CONTROL (Single & Multi-Server Reboot / Shutdown)
  ═══════════════════════════════════════════════════════════════ */
  window.openPowerControlModal = function (preselectedIds, defaultAction) {
    const m = $("power-modal");
    if (!m) return;
    if (defaultAction && $("pwr-action")) $("pwr-action").value = defaultAction;
    if ($("pwr-admin-pass")) $("pwr-admin-pass").value = "";
    if ($("pwr-result-box")) $("pwr-result-box").innerHTML = "";
    m.style.display = "flex";

    fetch(`${API_BASE}/server_monitor/api/power/config`)
      .then((r) => r.json())
      .then((d) => {
        if ($("pwr-admin-id") && !$("pwr-admin-id").value) {
          $("pwr-admin-id").value = d.admin_id || "admin";
        }
      })
      .catch(() => {});

    const box = $("pwr-servers-picker");
    if (box) {
      const selSet = new Set((preselectedIds || []).map(String));
      const srvs = window.currentServersData || [];
      box.innerHTML = srvs.length
        ? srvs
            .map(
              (s) => `<label class="preset-srv-chip">
                <input type="checkbox" class="pwr-srv-cb" value="${esc(s.agent_id)}" data-online="${s.status === "online" ? "1" : "0"}" ${selSet.has(String(s.agent_id)) ? "checked" : ""} />
                <span><b>${esc(s.name)}</b> <small class="dim">${esc(s.ip || "")} · ${esc(s.status)}</small></span>
              </label>`,
            )
            .join("")
        : `<div class="dim" style="font-size:12px">No servers available.</div>`;
    }
  };

  window.closePowerControlModal = function () {
    const m = $("power-modal");
    if (m) m.style.display = "none";
  };

  window.powerSelectServers = function (mode) {
    document.querySelectorAll("#pwr-servers-picker .pwr-srv-cb").forEach((cb) => {
      if (mode === "all") cb.checked = true;
      else if (mode === "none") cb.checked = false;
      else if (mode === "online") cb.checked = cb.dataset.online === "1";
    });
  };

  window.executePowerAction = function () {
    const action = $("pwr-action")?.value || "reboot";
    const admin_id = ($("pwr-admin-id")?.value || "").trim();
    const admin_password = $("pwr-admin-pass")?.value || "";
    const agent_ids = [...document.querySelectorAll("#pwr-servers-picker .pwr-srv-cb:checked")].map((c) => c.value);
    const resBox = $("pwr-result-box");

    if (!agent_ids.length) {
      showToast("Select at least one server", "error");
      return;
    }
    if (!admin_id || !admin_password) {
      showToast("Admin ID and Password are required", "error");
      return;
    }
    if (!confirm(`Confirm ${action.toUpperCase()} on ${agent_ids.length} selected server(s)?`)) return;

    const btn = $("pwr-exec-btn");
    if (btn) btn.disabled = true;
    fetch(`${API_BASE}/server_monitor/api/power/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ admin_id, admin_password, action, agent_ids }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if ($("pwr-admin-pass")) $("pwr-admin-pass").value = "";
        if (!ok || !d.success) {
          if (resBox) resBox.innerHTML = `<div class="analysis-error"><i class="fas fa-lock"></i> ${esc(d.error || "Denied")}</div>`;
          showToast(d.error || "Power action denied", "error");
          return;
        }
        const rows = d.results || [];
        if (resBox) {
          resBox.innerHTML = `<div class="proc-table-wrap"><table class="proc-table">
            <thead><tr><th>Server</th><th>Status</th></tr></thead>
            <tbody>${rows.map((r) => `<tr><td><b>${esc(r.name)}</b></td><td><span class="mnt-badge ${r.status === "SCHEDULED" ? "mnt-ok" : "mnt-warn"}">${esc(r.status)}</span></td></tr>`).join("")}</tbody>
          </table></div>`;
        }
        showToast(`${action.toUpperCase()} scheduled on ${rows.filter((x) => x.status === "SCHEDULED").length} server(s)`, "success");
      })
      .catch((e) => showToast(e.message, "error"))
      .finally(() => {
        if (btn) btn.disabled = false;
      });
  };

  window.updatePowerCredentials = function () {
    const current_admin_id = ($("pw-cur-id")?.value || "").trim();
    const current_password = $("pw-cur-pass")?.value || "";
    const new_admin_id = ($("pw-new-id")?.value || "").trim();
    const new_password = $("pw-new-pass")?.value || "";
    fetch(`${API_BASE}/server_monitor/api/power/credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_admin_id, current_password, new_admin_id, new_password }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d.success) {
          showToast(d.error || "Failed updating credentials", "error");
          return;
        }
        $("pw-cur-pass").value = "";
        $("pw-new-pass").value = "";
        showToast("Power control credentials updated", "success");
      })
      .catch((e) => showToast(e.message, "error"));
  };

  /* ═══════════════════════════════════════════════════════════════
     7. FLEET OVERVIEW PAGE (Pie & Line Charts + Clickable KPIs)
  ═══════════════════════════════════════════════════════════════ */
  let _ovFilter = "all"; // "all" | "Healthy" | "Warning" | "CritOff" | "disk_sort"
  let _ovCritSubFilter = "all"; // "all" | "Critical" | "Offline"
  let _ovLastAlerts = [];
  let _ovLastHistory = [];
  let _ovLastSlowFetchAt = 0;
  let _ovLastSlowKey = "";
  let _ovLastFleetSeries = null;
  let _ovPieLocSig = "";
  let _ovHexRenderSig = "";

  function _getScopedOverviewServers() {
    const raw = window.currentServersData || [];
    return window.hasActivePreset("dashboard") ? window.filterByActivePreset(raw, "dashboard") : raw;
  }

  function _getServerMounts(s) {
    const raw = (s && s.latest_metrics && s.latest_metrics.mounts_analysis && s.latest_metrics.mounts_analysis.mounts) || (s && s.network_mounts) || [];
    const exp = s && s.latest_metrics && s.latest_metrics.mounts_analysis && s.latest_metrics.mounts_analysis.expected_mounts;
    if (!Array.isArray(exp)) {
      return raw.filter((mt) => mt && mt.in_fstab !== false && mt.status !== "UNTRACKED_TEMP");
    }
    const fstabSet = new Set(exp.map((e) => (e && e.mount_point ? String(e.mount_point).replace(/\/+$/, "") || "/" : "")));
    return raw.filter((mt) => {
      if (!mt || mt.in_fstab === false || mt.status === "UNTRACKED_TEMP") return false;
      const mp = String(mt.mount_point || "").replace(/\/+$/, "") || "/";
      return fstabSet.has(mp);
    });
  }

  function _serverHealthBucket(s) {
    if (s.status === "pending") return "Pending";
    if (s.status !== "online") return "Offline";
    const cpu = Number(s.cpu || 0);
    const mem = Number((s.memory && (s.memory.percent ?? s.memory.usage_percent)) || 0);
    const dsk = Number(s.root_disk_percent || 0);
    const ms = s.mounts_summary || {};
    const inlet = s.additional_params?.inlet_temp_c ?? s.latest_metrics?.additional_params?.inlet_temp_c;
    const appAlerts = Array.isArray(s.app_service_alerts) ? s.app_service_alerts : [];
    // Storage criticality checks ONLY root '/' disk space (mount point fullness never alerts)
    if (
      cpu >= 90 ||
      mem >= 90 ||
      dsk >= 90 ||
      (ms.stale || 0) > 0 ||
      (ms.unmounted || 0) > 0 ||
      appAlerts.some((a) => a.severity === "critical") ||
      (typeof inlet === "number" && inlet >= 35)
    ) {
      return "Critical";
    }
    if (
      cpu >= 75 ||
      mem >= 75 ||
      dsk >= 80 ||
      (ms.warning || 0) > 0 ||
      appAlerts.length > 0 ||
      (typeof inlet === "number" && inlet >= 28)
    ) {
      return "Warning";
    }
    return "Healthy";
  }

  function _explainServerIssues(s) {
    const bucket = _serverHealthBucket(s);
    const issues = [];
    const aid = s.agent_id || "";
    const hostIp = s.ip || s.name || "";

    if (bucket === "Offline") {
      issues.push({
        key: "offline",
        severity: "offline",
        title: "Server / Agent Offline",
        detail: s.last_error
          ? `${s.last_error}${s.last_seen ? ` · Last seen ${s.last_seen}` : ""}`
          : `No telemetry heartbeat received${s.last_seen ? ` since ${s.last_seen}` : ""}`,
        steps: [
          "Verify host network & power state via ICMP ping or BMC/IPMI console.",
          "SSH into the host and check the monitoring agent daemon (`systemctl status server-monitor-agent`).",
          "Check if the host suffered a kernel panic, OOM hang, or unexpected reboot.",
        ],
        cmd: `ping -c 3 ${hostIp} && ssh root@${hostIp} 'systemctl status server-monitor-agent --no-pager -l'`,
        actions: [
          { label: "Crash History", icon: "fa-bolt", cls: "btn-secondary btn-xs", fn: `openModal('${esc(aid)}','crash')` },
          { label: "Manage Agents", icon: "fa-robot", cls: "btn-secondary btn-xs", fn: `openAgentsPanel()` },
          { label: "Power Reset", icon: "fa-power-off", cls: "btn-danger btn-xs", fn: `if(typeof openPowerControlModal==='function')openPowerControlModal(['${esc(aid)}'],'reboot')` },
        ],
      });
      return { bucket, issues };
    }

    if (bucket === "Pending") {
      issues.push({
        key: "pending",
        severity: "warning",
        title: "Agent Pending Registration",
        detail: "Agent has not posted telemetry yet.",
        steps: ["Open Manage Agents to verify agent token and run installer command on host."],
        cmd: "systemctl restart server-monitor-agent",
        actions: [{ label: "Manage Agents", icon: "fa-robot", cls: "btn-primary btn-xs", fn: `openAgentsPanel()` }],
      });
      return { bucket, issues };
    }

    // 1. Mount failures & capacity
    const mts = _getServerMounts(s);
    mts.forEach((mt) => {
      const st = mt.status || "";
      const mp = mt.mount_point || "?";
      const src = mt.active_device || mt.expected_device || "";
      if (st === "STALE" || st === "UNMOUNTED") {
        issues.push({
          key: `mount:${mp}`,
          severity: "critical",
          title: `Mount ${mp} is ${st}`,
          detail: `${src ? `${src} · ` : ""}${mt.status_reason || "Mount unavailable in /proc/mounts"}`,
          steps: [
            "Verify remote NAS/NFS/SMB export host reachability and export permissions.",
            "Trigger 1-click Auto-Mount (5 retries with safe /tmp bind backup if directory is non-empty), or run Mount Diagnostics.",
            "If stale NFS file handle persists, lazy-unmount (`umount -fl`) and remount; reboot host if kernel D-state lock persists.",
          ],
          cmd: `sudo umount -fl ${mp} 2>/dev/null; sudo mount ${mp}`,
          actions: [
            { label: "Auto-Mount (5x)", icon: "fa-redo", cls: "btn-warning btn-xs", fn: `mountsAutoMountPrompt('${esc(aid)}','${esc(mp)}')` },
            { label: "Diagnose Mount", icon: "fa-stethoscope", cls: "btn-secondary btn-xs", fn: `mountsDiagnoseHost('${esc(aid)}','${esc(mp)}','${esc(mt.expected_device || "")}')` },
          ],
        });
      } else if (st === "DEGRADED_RO") {
        issues.push({
          key: `mount:${mp}:ro`,
          severity: "warning",
          title: `Mount ${mp} is Read-Only (DEGRADED_RO)`,
          detail: `${src ? `${src} · ` : ""}${mt.status_reason || "Expected RW but mounted RO"}`,
          steps: [
            "Check NAS/NFS server disk errors and `dmesg | tail -n 30` on host for I/O errors.",
            "Attempt Read-Write remount once backing storage is healthy.",
          ],
          cmd: `sudo mount -o remount,rw ${mp}`,
          actions: [
            { label: "Diagnose Mount", icon: "fa-stethoscope", cls: "btn-secondary btn-xs", fn: `mountsDiagnoseHost('${esc(aid)}','${esc(mp)}','${esc(mt.expected_device || "")}')` },
          ],
        });
      }
    });

    // 2. CPU pressure
    const cpu = Number(s.cpu || 0);
    if (cpu >= 75) {
      const topCpu = ((s.latest_metrics || {}).top_cpu_processes || []).slice(0, 3);
      const topTxt = topCpu.length
        ? " · Top: " + topCpu.map((p) => `${p.name || p.comm || "proc"} (${Number(p.cpu_percent ?? p.cpu ?? 0).toFixed(1)}%)`).join(", ")
        : "";
      const la = s.load_average ? ` · Load avg: ${s.load_average.load_1min ?? "—"}` : "";
      issues.push({
        key: "cpu",
        severity: cpu >= 90 ? "critical" : "warning",
        title: `CPU Utilization ${cpu >= 90 ? "CRITICAL" : "High"} (${cpu.toFixed(1)}%)`,
        detail: `Sustained CPU saturation${la}${topTxt}`,
        steps: [
          "Inspect top CPU consumers in the Live Processes tab.",
          "Check for runaway compute jobs, tight retry loops, or blocked I/O wait.",
        ],
        cmd: "ps aux --sort=-%cpu | head -n 15",
        actions: [{ label: "Live Processes", icon: "fa-tasks", cls: "btn-primary btn-xs", fn: `openModal('${esc(aid)}','processes')` }],
      });
    }

    // 3. Memory pressure
    const mem = Number((s.memory && (s.memory.percent ?? s.memory.usage_percent)) || 0);
    if (mem >= 75) {
      const topMem = ((s.latest_metrics || {}).top_mem_processes || []).slice(0, 3);
      const topTxt = topMem.length
        ? " · Top: " + topMem.map((p) => `${p.name || p.comm || "proc"} (${Number(p.memory_percent ?? p.mem ?? 0).toFixed(1)}%)`).join(", ")
        : "";
      issues.push({
        key: "memory",
        severity: mem >= 90 ? "critical" : "warning",
        title: `Memory Usage ${mem >= 90 ? "CRITICAL" : "High"} (${mem.toFixed(1)}%)`,
        detail: `High RAM pressure risks OOM-killer termination${topTxt}`,
        steps: [
          "Open Live Processes sorted by Memory to identify memory-leaking or oversized services.",
          "Restart bloated services or increase swap/memory limits before kernel OOM triggers.",
        ],
        cmd: "free -h && ps aux --sort=-%mem | head -n 15",
        actions: [
          { label: "Live Processes", icon: "fa-memory", cls: "btn-primary btn-xs", fn: `openModal('${esc(aid)}','processes')` },
          { label: "Services", icon: "fa-cogs", cls: "btn-secondary btn-xs", fn: `openModal('${esc(aid)}','services')` },
        ],
      });
    }

    // 4. Root disk space
    const dsk = Number(s.root_disk_percent || 0);
    if (dsk >= 80) {
      issues.push({
        key: "root_disk",
        severity: dsk >= 90 ? "critical" : "warning",
        title: `Root Partition / ${dsk >= 90 ? "CRITICAL" : "High"} (${dsk.toFixed(1)}%)`,
        detail: "Low root filesystem free space can stall systemd services, logs, and agent writes.",
        steps: [
          "Run Storage Tree Analyser on / to pinpoint large log/cache/container directories.",
          "Trim systemd journal (`journalctl --vacuum-size=500M`) and prune unused Docker/cache files.",
        ],
        cmd: "df -h / && sudo journalctl --vacuum-size=500M && du -sh /var/log/* | sort -rh | head -n 10",
        actions: [{ label: "Analyse Storage", icon: "fa-database", cls: "btn-primary btn-xs", fn: `openModal('${esc(aid)}','storage')` }],
      });
    }

    // 5. Thermal alert
    const inlet = s.additional_params?.inlet_temp_c ?? s.latest_metrics?.additional_params?.inlet_temp_c;
    if (typeof inlet === "number" && inlet >= 28) {
      issues.push({
        key: "temp",
        severity: inlet >= 35 ? "critical" : "warning",
        title: `Inlet Temperature ${inlet >= 35 ? "CRITICAL" : "Elevated"} (${inlet}°C)`,
        detail: "High intake air temperature accelerates thermal throttling and hardware degradation.",
        steps: [
          "Verify rack containment cooling / CRAC airflow in the server room.",
          "Check chassis fan health and BMC hardware sensor readings.",
        ],
        cmd: "ipmitool sensor list | grep -iE 'temp|fan'",
        actions: [{ label: "Overview Telemetry", icon: "fa-thermometer-half", cls: "btn-secondary btn-xs", fn: `openModal('${esc(aid)}','overview')` }],
      });
    }

    // 6. Dedicated RIDAM / GeoEntity Service Alerts
    const appAlerts = Array.isArray(s.app_service_alerts) ? s.app_service_alerts : [];
    const _jsq = (v) => String(v || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    appAlerts.forEach((aa, idx) => {
      const appTitle = aa.ui_type || (aa.app === "ridam" ? "RIDAM" : "GeoEntity");
      const svcLabel = aa.label || aa.unit || appTitle;
      const statusVerb =
        aa.alert_type === "service_crash_loop"
          ? "Crash-Looping"
          : aa.alert_type === "port_down"
            ? "Listening Port Down"
            : aa.alert_type === "service_stopped"
              ? "Stopped / Missing"
              : "FAILED";
      const portsList = Array.isArray(aa.ports) && aa.ports.length ? aa.ports.join(", ") : "";
      const steps = [
        aa.unit
          ? `Inspect systemd unit state and traceback logs: journalctl -u ${aa.unit} -n 100 --no-pager`
          : `Inspect running ${appTitle} processes and recent logs on the host.`,
        "Verify dependent storage mounts (/mnt/*, /mounts/*) and database connections are healthy before restarting.",
        portsList
          ? `Restart ${svcLabel} and confirm port(s) ${portsList} return to LISTEN state.`
          : `Restart ${svcLabel} and verify it remains active/running.`,
      ];
      if (aa.dismissible) {
        steps.push("If this instance was intentionally retired/decommissioned, click Dismiss Retired to clear it from the running baseline.");
      }
      const actions = [];
      if (aa.can_restart && aa.unit) {
        actions.push({
          label: "Restart Service",
          icon: "fa-redo",
          cls: "btn-primary btn-xs",
          fn: `controlServiceRow('${esc(_jsq(aid))}','${esc(_jsq(aa.unit))}','restart')`,
        });
        actions.push({
          label: "View Logs",
          icon: "fa-file-alt",
          cls: "btn-secondary btn-xs",
          fn: `openServiceLogs('${esc(_jsq(aa.unit))}')`,
        });
      }
      actions.push({
        label: "Services Tab",
        icon: "fa-layer-group",
        cls: "btn-secondary btn-xs",
        fn: `openModal('${esc(_jsq(aid))}','services')`,
      });
      if (aa.dismissible && aa.baseline_key) {
        actions.push({
          label: "Dismiss Retired",
          icon: "fa-check",
          cls: "btn-secondary btn-xs",
          fn: `dismissAppServiceAlert('${esc(_jsq(aid))}','${esc(_jsq(aa.baseline_key))}','${esc(_jsq(svcLabel))}')`,
        });
      }
      issues.push({
        key: `app_svc_${idx}_${aa.app || "app"}`,
        severity: aa.severity === "warning" ? "warning" : "critical",
        title: `${appTitle}: ${svcLabel} — ${statusVerb}`,
        detail: aa.message || `${appTitle} service issue detected.`,
        steps,
        cmd: aa.unit
          ? `sudo systemctl status ${aa.unit} --no-pager && sudo journalctl -u ${aa.unit} -n 60 --no-pager && sudo systemctl restart ${aa.unit}`
          : `ps aux | grep -iE '${aa.app === "ridam" ? "ridam|rds_server" : "geoentity"}'`,
        actions,
      });
    });

    return { bucket, issues };
  }

  window._countServerIssues = function (s) {
    if (!s) return 0;
    return _explainServerIssues(s).issues.length;
  };

  window.renderServerAlertsTab = function (s, el) {
    if (!s || !el) return;
    const diag = _explainServerIssues(s);
    const aid = esc(s.agent_id);
    const heroCls = diag.bucket === "Offline" || diag.bucket === "Critical" ? "" : diag.bucket === "Warning" ? "warn" : "healthy";
    const badgeCls = diag.bucket === "Healthy" ? "mnt-ok" : diag.bucket === "Warning" ? "mnt-warn" : diag.bucket === "Pending" ? "mnt-muted" : "mnt-crit";
    const mem = s.memory && (s.memory.percent ?? s.memory.usage_percent);

    const issuesHtml = diag.issues.length
      ? diag.issues.map((iss) => `
        <div class="ov-issue-remedy">
          <div class="ov-issue-remedy-head">
            <span>
              <i class="fas ${iss.severity === "warning" ? "fa-exclamation-triangle" : iss.severity === "offline" ? "fa-power-off" : "fa-radiation"}" style="color:${iss.severity === "warning" ? "#f59e0b" : "#ef4444"};margin-right:6px"></i>
              ${esc(iss.title)}
            </span>
            <span class="alert-sev-pill ${iss.severity === "warning" ? "warning" : "critical"}">${esc(iss.severity.toUpperCase())}</span>
          </div>
          <div style="font-size:12.5px;color:var(--text-secondary)">${esc(iss.detail)}</div>
          <div style="margin-top:8px;font-size:11.5px;font-weight:700;color:var(--text-primary);text-transform:uppercase;letter-spacing:.4px">How to Solve</div>
          <ol class="ov-issue-steps">
            ${iss.steps.map((st) => `<li>${esc(st)}</li>`).join("")}
          </ol>
          ${iss.cmd ? `<code class="ov-issue-cmd">${esc(iss.cmd)}</code>` : ""}
          <div class="ov-issue-actions">
            ${(iss.actions || []).map((a) => `<button type="button" class="${a.cls}" onclick="${a.fn}"><i class="fas ${a.icon}"></i> ${esc(a.label)}</button>`).join("")}
          </div>
        </div>`).join("")
      : `<div class="ov-issue-remedy" style="border-color:rgba(16,185,129,0.32)">
           <i class="fas fa-check-circle" style="color:var(--success);margin-right:6px"></i>
           <b>All clear — no active warnings, critical alerts, or offline issues on ${esc(s.name)}.</b>
         </div>`;

    el.innerHTML = `
      <div class="ov-issue-hero ${heroCls}">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong style="font-size:15px">${esc(s.name)} — Active Warnings &amp; Alerts</strong>
            <span class="mnt-badge ${badgeCls}">${esc(diag.bucket)}</span>
            ${s.ip ? `<span class="mono dim" style="font-size:12px">${esc(s.ip)}</span>` : ""}
          </div>
          <div class="ov-crit-meta" style="margin-top:5px">
            <span>Active Issues: <b>${diag.issues.length}</b></span>
            <span>CPU: <b>${typeof s.cpu === "number" ? s.cpu.toFixed(1) + "%" : "—"}</b></span>
            <span>RAM: <b>${typeof mem === "number" ? mem.toFixed(1) + "%" : "—"}</b></span>
            <span>Root Disk /: <b>${typeof s.root_disk_percent === "number" ? s.root_disk_percent.toFixed(1) + "%" : "—"}</b></span>
          </div>
        </div>
        <button type="button" class="btn-secondary btn-xs" onclick="openServerIssuePage('${aid}')">
          <i class="fas fa-expand-alt"></i> Pop-out Diagnosis
        </button>
      </div>
      ${issuesHtml}
      <div class="ov-issue-remedy" style="margin-top:14px">
        <div class="ov-issue-remedy-head">
          <span><i class="fas fa-history" style="color:#38bdf8;margin-right:6px"></i>Recent Alert History (Last 7 Days)</span>
        </div>
        <div id="srv-modal-alert-hist"><div class="dim" style="font-size:12px"><i class="fas fa-spinner fa-spin"></i> Loading recent alerts for ${esc(s.name)}…</div></div>
      </div>`;

    fetch(`${API_BASE}/server_monitor/api/alert_history?days=7&server=${encodeURIComponent(s.name)}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((hd) => {
        const box = document.getElementById("srv-modal-alert-hist");
        if (!box) return;
        const rows = (hd && hd.alerts) || [];
        if (!rows.length) {
          box.innerHTML = `<div class="dim" style="font-size:12px">No alert events recorded for ${esc(s.name)} in the last 7 days.</div>`;
          return;
        }
        box.innerHTML = `<div class="proc-table-wrap"><table class="proc-table">
          <thead><tr><th>Time</th><th>Type</th><th>Severity</th><th>Message</th></tr></thead>
          <tbody>${rows.slice(0, 20).map((a) => `<tr>
            <td class="mono dim">${esc(String(a.timestamp || "").replace("T", " ").slice(0, 19))}</td>
            <td><span class="alert-type-badge ${esc(a.type || a.alert_type || "")}">${esc(a.type || a.alert_type || "")}</span></td>
            <td><span class="alert-sev-pill ${(a.severity || "").toLowerCase() === "critical" ? "critical" : "warning"}">${esc(a.severity || "warning")}</span></td>
            <td>${esc(a.message || "")}</td>
          </tr>`).join("")}</tbody>
        </table></div>`;
      })
      .catch(() => {
        const box = document.getElementById("srv-modal-alert-hist");
        if (box) box.innerHTML = `<div class="dim" style="font-size:12px">Unable to load alert history.</div>`;
      });
  };

  window.setOverviewCritSubFilter = function (sub) {
    _ovCritSubFilter = sub || "all";
    renderOverviewSpotlight();
  };

  window.openServerIssuePage = function (agentId) {
    const srv = (window.currentServersData || []).find((x) => x.agent_id === agentId);
    if (!srv) return;
    const diag = _explainServerIssues(srv);
    const aid = esc(srv.agent_id);
    const heroCls = diag.bucket === "Offline" || diag.bucket === "Critical" ? "" : diag.bucket === "Warning" ? "warn" : "healthy";
    const badgeCls = diag.bucket === "Healthy" ? "mnt-ok" : diag.bucket === "Warning" ? "mnt-warn" : diag.bucket === "Pending" ? "mnt-muted" : "mnt-crit";
    const mem = srv.memory && (srv.memory.percent ?? srv.memory.usage_percent);

    const issuesHtml = diag.issues.length
      ? diag.issues.map((iss) => `
        <div class="ov-issue-remedy">
          <div class="ov-issue-remedy-head">
            <span>
              <i class="fas ${iss.severity === "warning" ? "fa-exclamation-triangle" : iss.severity === "offline" ? "fa-power-off" : "fa-radiation"}" style="color:${iss.severity === "warning" ? "#f59e0b" : "#ef4444"};margin-right:6px"></i>
              ${esc(iss.title)}
            </span>
            <span class="alert-sev-pill ${iss.severity === "warning" ? "warning" : "critical"}">${esc(iss.severity.toUpperCase())}</span>
          </div>
          <div style="font-size:12.5px;color:var(--text-secondary)">${esc(iss.detail)}</div>
          <div style="margin-top:8px;font-size:11.5px;font-weight:700;color:var(--text-primary);text-transform:uppercase;letter-spacing:.4px">How to Solve</div>
          <ol class="ov-issue-steps">
            ${iss.steps.map((st) => `<li>${esc(st)}</li>`).join("")}
          </ol>
          ${iss.cmd ? `<code class="ov-issue-cmd">${esc(iss.cmd)}</code>` : ""}
          <div class="ov-issue-actions">
            ${(iss.actions || []).map((a) => `<button type="button" class="${a.cls}" onclick="document.getElementById('diag-output-modal').style.display='none';${a.fn}"><i class="fas ${a.icon}"></i> ${esc(a.label)}</button>`).join("")}
          </div>
        </div>`).join("")
      : `<div class="ov-issue-remedy"><i class="fas fa-check-circle" style="color:var(--success);margin-right:6px"></i><b>No active critical or warning conditions detected on ${esc(srv.name)}.</b></div>`;

    const html = `
      <div class="ov-issue-hero ${heroCls}">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <strong style="font-size:15px">${esc(srv.name)}</strong>
            <span class="mnt-badge ${badgeCls}">${esc(diag.bucket)}</span>
            ${srv.ip ? `<span class="mono dim" style="font-size:12px">${esc(srv.ip)}</span>` : ""}
          </div>
          <div class="ov-crit-meta" style="margin-top:5px">
            <span>Room: <b>${esc(srv.room_number || "—")}</b></span>
            <span>Rack: <b>${esc(srv.rack_number || "—")}</b></span>
            <span>CPU: <b>${typeof srv.cpu === "number" ? srv.cpu.toFixed(1) + "%" : "—"}</b></span>
            <span>RAM: <b>${typeof mem === "number" ? mem.toFixed(1) + "%" : "—"}</b></span>
            <span>Disk /: <b>${typeof srv.root_disk_percent === "number" ? srv.root_disk_percent.toFixed(1) + "%" : "—"}</b></span>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn-primary btn-xs" onclick="document.getElementById('diag-output-modal').style.display='none';openModal('${aid}','overview')">
            <i class="fas fa-external-link-alt"></i> Open Full Server Modal
          </button>
        </div>
      </div>
      ${issuesHtml}`;

    showDiagModal(`Critical Diagnosis & Remediation — ${srv.name}`, html);
  };

  function renderOverviewSpotlight() {
    const box = $("ov-filtered-spotlight");
    if (!box) return;
    if (_ovFilter !== "CritOff" && _ovFilter !== "Warning" && _ovFilter !== "Healthy") {
      box.style.display = "none";
      box.innerHTML = "";
      return;
    }

    const servers = _getScopedOverviewServers();
    let critCount = 0, offCount = 0;
    const matched = [];
    servers.forEach((s) => {
      const b = _serverHealthBucket(s);
      if (b === "Critical") critCount += 1;
      if (b === "Offline") offCount += 1;
      if (_ovFilter === "CritOff" && (b === "Critical" || b === "Offline")) matched.push(s);
      else if (_ovFilter === "Warning" && b === "Warning") matched.push(s);
      else if (_ovFilter === "Healthy" && b === "Healthy") matched.push(s);
    });

    const filtered = (_ovFilter === "CritOff" && _ovCritSubFilter !== "all")
      ? matched.filter((s) => _serverHealthBucket(s) === _ovCritSubFilter)
      : matched;

    box.style.display = "block";
    box.className = `ov-filtered-spotlight ${_ovFilter === "Warning" ? "is-warning" : _ovFilter === "Healthy" ? "is-healthy" : ""}`;

    const titleMap = {
      CritOff: `<i class="fas fa-exclamation-triangle" style="color:#f87171"></i> Critical &amp; Offline Servers (${matched.length})`,
      Warning: `<i class="fas fa-exclamation-circle" style="color:#f59e0b"></i> Warning Servers (${matched.length})`,
      Healthy: `<i class="fas fa-check-circle" style="color:#10b981"></i> Healthy Servers (${matched.length})`,
    };

    const subTabs = _ovFilter === "CritOff"
      ? `<div class="ov-crit-subtabs">
           <button type="button" class="ov-crit-subtab ${_ovCritSubFilter === "all" ? "active" : ""}" onclick="setOverviewCritSubFilter('all')">All (${matched.length})</button>
           <button type="button" class="ov-crit-subtab ${_ovCritSubFilter === "Critical" ? "active" : ""}" onclick="setOverviewCritSubFilter('Critical')">Critical Only (${critCount})</button>
           <button type="button" class="ov-crit-subtab ${_ovCritSubFilter === "Offline" ? "active" : ""}" onclick="setOverviewCritSubFilter('Offline')">Offline Only (${offCount})</button>
         </div>`
      : "";

    const cardsHtml = filtered.length
      ? `<div class="ov-crit-grid">
          ${filtered.map((s) => {
            const { bucket, issues } = _explainServerIssues(s);
            const sevCls = bucket === "Offline" ? "sev-offline" : bucket === "Critical" ? "sev-critical" : bucket === "Warning" ? "sev-warning" : "sev-healthy";
            const badgeCls = bucket === "Healthy" ? "mnt-ok" : bucket === "Warning" ? "mnt-warn" : "mnt-crit";
            const mem = s.memory && (s.memory.percent ?? s.memory.usage_percent);
            const ms = s.mounts_summary || {};
            const reasonsHtml = issues.length
              ? issues.slice(0, 4).map((iss) => `
                  <div class="ov-crit-reason-chip ${iss.severity === "warning" ? "warn" : iss.severity === "offline" ? "off" : ""}">
                    <b>${esc(iss.title)}:</b> ${esc(iss.detail)}
                  </div>`).join("")
              : `<div class="ov-crit-reason-chip" style="background:rgba(16,185,129,0.1);border-color:rgba(16,185,129,0.25);color:#a7f3d0">All resources within healthy thresholds</div>`;
            return `
              <div class="ov-crit-server-card ${sevCls}" onclick="openServerIssuePage('${esc(s.agent_id)}')">
                <div class="ov-crit-card-top">
                  <div>
                    <div style="font-weight:700;font-size:14px">${esc(s.name)}</div>
                    <div class="ov-crit-meta">
                      <span>${esc(s.ip || "—")}</span>
                      ${s.room_number ? `<span>Room ${esc(s.room_number)}${s.rack_number ? ` · Rack ${esc(s.rack_number)}` : ""}</span>` : ""}
                    </div>
                  </div>
                  <span class="mnt-badge ${badgeCls}">${esc(bucket)}</span>
                </div>
                <div class="ov-crit-reasons">${reasonsHtml}</div>
                <div class="ov-crit-card-foot">
                  <span class="dim">CPU ${typeof s.cpu === "number" ? s.cpu.toFixed(0) + "%" : "—"} · RAM ${typeof mem === "number" ? mem.toFixed(0) + "%" : "—"} · Mounts ${ms.healthy || 0}/${ms.total || 0}</span>
                  <span>View Root Cause &amp; Fix <i class="fas fa-arrow-right"></i></span>
                </div>
              </div>`;
          }).join("")}
        </div>`
      : `<div class="sess-empty">No servers match this severity filter.</div>`;

    box.innerHTML = `
      <div class="ov-spotlight-head">
        <div class="ov-spotlight-title">${titleMap[_ovFilter]}</div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          ${subTabs}
          <button type="button" class="btn-secondary btn-xs" onclick="setOverviewFilter('all')"><i class="fas fa-times"></i> Show Full Overview</button>
        </div>
      </div>
      ${cardsHtml}`;
  }

  function _renderPieChart(containerId, titleText, seriesData, onPointClick, opts) {
    const el = $(containerId);
    if (!el || typeof Highcharts === "undefined") return;
    const o = opts || {};
    const compact = !!o.compact;
    Highcharts.chart(containerId, {
      chart: {
        type: "pie",
        backgroundColor: "transparent",
        height: o.height || (compact ? 185 : 245),
        margin: compact ? [6, 6, 6, 6] : undefined,
        animation: false,
      },
      exporting: { enabled: !compact },
      title: o.centerHtml
        ? {
            text: o.centerHtml,
            useHTML: true,
            align: "center",
            verticalAlign: "middle",
            y: 4,
            style: { textAlign: "center", pointerEvents: "none" },
          }
        : { text: null },
      credits: { enabled: false },
      tooltip: {
        backgroundColor: "#1e293b",
        borderColor: "#334155",
        style: { color: "#e2e8f0", fontSize: "12px" },
        pointFormat: "<b>{point.y}</b> ({point.percentage:.1f}%)",
      },
      plotOptions: {
        pie: {
          innerSize: o.innerSize || (compact ? "68%" : "58%"),
          allowPointSelect: true,
          cursor: "pointer",
          borderWidth: 2,
          borderColor: "rgba(15, 23, 42, 0.6)",
          dataLabels: compact
            ? { enabled: false }
            : {
                enabled: true,
                format: "{point.name}: {point.y}",
                style: { color: "var(--text-secondary,#94a3b8)", textOutline: "none", fontSize: "11px", fontWeight: "600" },
              },
          point: {
            events: {
              click: function () {
                if (typeof onPointClick === "function") onPointClick(this.name);
              },
            },
          },
        },
      },
      series: [{ name: titleText, colorByPoint: true, data: seriesData }],
    });
  }

  function _renderLineChart(containerId, seriesList, ySuffix) {
    const el = $(containerId);
    if (!el || typeof Highcharts === "undefined") return;
    Highcharts.chart(containerId, {
      time: { timezoneOffset: -330 },
      chart: { type: "areaspline", backgroundColor: "transparent", height: 260, animation: false },
      title: { text: null },
      credits: { enabled: false },
      xAxis: {
        type: "datetime",
        lineColor: "var(--border,#334155)",
        tickColor: "var(--border,#334155)",
        labels: { style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" } },
      },
      yAxis: {
        min: 0,
        max: 100,
        title: { text: null },
        gridLineColor: "var(--border,#1e293b)",
        labels: { format: `{value}${ySuffix || "%"}`, style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" } },
      },
      legend: {
        enabled: true,
        itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px", fontWeight: "600" },
      },
      tooltip: {
        shared: true,
        backgroundColor: "#1e293b",
        borderColor: "#334155",
        style: { color: "#e2e8f0", fontSize: "12px" },
        valueSuffix: ySuffix || "%",
      },
      plotOptions: {
        areaspline: { fillOpacity: 0.14, lineWidth: 2.2, marker: { enabled: false } },
      },
      series: seriesList,
    });
  }

  window.setOverviewFilter = function (filterKey) {
    _ovFilter = _ovFilter === filterKey && filterKey !== "all" ? "all" : filterKey;
    if (_ovFilter !== "CritOff") _ovCritSubFilter = "all";
    renderOverviewKpisAndTable();
    const target = _ovFilter === "disk_sort" ? $("ov-fleet-table") : ($("ov-filtered-spotlight")?.style.display !== "none" ? $("ov-filtered-spotlight") : $("ov-fleet-table"));
    if (target && _ovFilter !== "all") target.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  window.goOverviewPage = function (page) {
    if (typeof window.showPage === "function") {
      window.showPage(page);
      if (page === "mounts") window.loadMountsPortal();
      if (page === "services" && typeof window.loadServiceStacksPage === "function") window.loadServiceStacksPage();
      if (page === "analytics" && typeof window.loadAnalytics === "function") {
        window.loadAnalytics();
        window.loadAnalyticsExtras();
      }
      if (page === "diagnostics") window.loadDiagnosticsPage();
    }
  };

  function _miniProgBar(val, warnAt, critAt) {
    if (typeof val !== "number") return `<span class="dim">—</span>`;
    const cls = val >= critAt ? "critical" : val >= warnAt ? "warning" : "normal";
    return `<div class="ov-mini-prog">
      <div class="ov-mini-track"><div class="ov-mini-fill ${cls}" style="width:${Math.min(100, Math.max(0, val))}%"></div></div>
      <span class="mono ${cls}">${val.toFixed(1)}%</span>
    </div>`;
  }

  function renderOverviewKpisAndTable() {
    const kpiEl = $("ov-kpis");
    const tblEl = $("ov-fleet-table");
    const servers = _getScopedOverviewServers();
    if (!kpiEl || !servers.length) return;

    const counts = { Healthy: 0, Warning: 0, Critical: 0, Offline: 0, Pending: 0 };
    let totalMounts = 0, healthyMounts = 0;
    const cpus = [], mems = [], dsks = [];
    servers.forEach((s) => {
      const b = _serverHealthBucket(s);
      counts[b] = (counts[b] || 0) + 1;
      const ms = s.mounts_summary || {};
      totalMounts += ms.total || 0;
      healthyMounts += ms.healthy || 0;
      if (s.status === "online") {
        if (typeof s.cpu === "number") cpus.push(s.cpu);
        const mp = s.memory && (s.memory.percent ?? s.memory.usage_percent);
        if (typeof mp === "number") mems.push(mp);
        if (typeof s.root_disk_percent === "number") dsks.push(s.root_disk_percent);
      }
    });
    const avg = (arr) => (arr.length ? (arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1) + "%" : "—");
    const critOff = counts.Critical + counts.Offline;

    kpiEl.innerHTML = `
      <button type="button" class="ov-kpi-card ${_ovFilter === "all" ? "ov-kpi-active" : ""}" onclick="setOverviewFilter('all')">
        <div class="ov-kpi-icon accent"><i class="fas fa-server"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${servers.length}</span><span class="ov-kpi-lbl">Total Servers</span></div>
      </button>
      <button type="button" class="ov-kpi-card ok ${_ovFilter === "Healthy" ? "ov-kpi-active" : ""}" onclick="setOverviewFilter('Healthy')">
        <div class="ov-kpi-icon ok"><i class="fas fa-check-circle"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${counts.Healthy}</span><span class="ov-kpi-lbl">Healthy</span></div>
      </button>
      <button type="button" class="ov-kpi-card warn ${_ovFilter === "Warning" ? "ov-kpi-active" : ""}" onclick="setOverviewFilter('Warning')">
        <div class="ov-kpi-icon warn"><i class="fas fa-exclamation-triangle"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${counts.Warning}</span><span class="ov-kpi-lbl">Warning</span></div>
      </button>
      <button type="button" class="ov-kpi-card crit ${_ovFilter === "CritOff" ? "ov-kpi-active" : ""}" onclick="setOverviewFilter('CritOff')">
        <div class="ov-kpi-icon crit"><i class="fas fa-power-off"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${critOff}</span><span class="ov-kpi-lbl">Critical / Offline</span></div>
      </button>
      <button type="button" class="ov-kpi-card ${totalMounts && healthyMounts < totalMounts ? "warn" : "ok"}" onclick="goOverviewPage('mounts')" title="Open Mounts Portal">
        <div class="ov-kpi-icon ${totalMounts && healthyMounts < totalMounts ? "warn" : "ok"}"><i class="fas fa-hdd"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${healthyMounts}/${totalMounts}</span><span class="ov-kpi-lbl">Healthy Mounts ↗</span></div>
      </button>
      <button type="button" class="ov-kpi-card" onclick="goOverviewPage('analytics')" title="Open Analytics Charts">
        <div class="ov-kpi-icon info"><i class="fas fa-microchip"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${avg(cpus)}</span><span class="ov-kpi-lbl">Avg CPU ↗</span></div>
      </button>
      <button type="button" class="ov-kpi-card" onclick="goOverviewPage('analytics')" title="Open Analytics Charts">
        <div class="ov-kpi-icon purple"><i class="fas fa-memory"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${avg(mems)}</span><span class="ov-kpi-lbl">Avg Memory ↗</span></div>
      </button>
      <button type="button" class="ov-kpi-card ${_ovFilter === "disk_sort" ? "ov-kpi-active" : ""}" onclick="setOverviewFilter('disk_sort')" title="Sort Fleet Table by Disk Usage">
        <div class="ov-kpi-icon ok"><i class="fas fa-database"></i></div>
        <div class="ov-kpi-body"><span class="ov-kpi-val">${avg(dsks)}</span><span class="ov-kpi-lbl">Avg Disk</span></div>
      </button>
    `;

    renderOverviewSpotlight();

    if (tblEl) {
      let rows = servers.slice();
      if (_ovFilter === "Healthy") rows = rows.filter((s) => _serverHealthBucket(s) === "Healthy");
      else if (_ovFilter === "Warning") rows = rows.filter((s) => _serverHealthBucket(s) === "Warning");
      else if (_ovFilter === "CritOff") rows = rows.filter((s) => ["Critical", "Offline"].includes(_serverHealthBucket(s)));
      else if (_ovFilter === "disk_sort") rows.sort((a, b) => (b.root_disk_percent || 0) - (a.root_disk_percent || 0));

      tblEl.innerHTML = `
        <div class="ov-filter-pills">
          <button type="button" class="log-sev-pill ${_ovFilter === "all" ? "active" : ""}" onclick="setOverviewFilter('all')">All (${servers.length})</button>
          <button type="button" class="log-sev-pill ${_ovFilter === "Healthy" ? "active" : ""}" onclick="setOverviewFilter('Healthy')">Healthy (${counts.Healthy})</button>
          <button type="button" class="log-sev-pill ${_ovFilter === "Warning" ? "active" : ""}" onclick="setOverviewFilter('Warning')">Warning (${counts.Warning})</button>
          <button type="button" class="log-sev-pill ${_ovFilter === "CritOff" ? "active" : ""}" onclick="setOverviewFilter('CritOff')">Critical / Offline (${critOff})</button>
          <button type="button" class="log-sev-pill ${_ovFilter === "disk_sort" ? "active" : ""}" onclick="setOverviewFilter('disk_sort')">Sort by Disk ↓</button>
        </div>
        ${
          rows.length
            ? `<div class="proc-table-wrap">
                <table class="proc-table">
                  <thead>
                    <tr>
                      <th>Server ID</th><th>Name</th><th>Room</th><th>Rack</th><th>IP</th><th>Serial</th>
                      <th>Health</th><th>CPU</th><th>Memory</th><th>Disk</th><th>Mounts</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${rows
                      .map((s) => {
                        const b = _serverHealthBucket(s);
                        const cls = b === "Healthy" ? "mnt-ok" : b === "Warning" ? "mnt-warn" : b === "Pending" ? "mnt-muted" : "mnt-crit";
                        const mem = s.memory && (s.memory.percent ?? s.memory.usage_percent);
                        const ms = s.mounts_summary || {};
                        const idTxt = s.asset_id || (s.agent_id ? s.agent_id.slice(0, 8) : "—");
                        const rowAction = (b === "Critical" || b === "Offline" || (_ovFilter === "Warning" && b === "Warning"))
                          ? `openServerIssuePage('${esc(s.agent_id)}')`
                          : `openModal('${esc(s.agent_id)}','overview')`;
                        return `<tr style="cursor:pointer" onclick="${rowAction}">
                          <td class="mono">${esc(idTxt)}</td>
                          <td><b>${esc(s.name)}</b></td>
                          <td>${esc(s.room_number || "—")}</td>
                          <td>${esc(s.rack_number || "—")}</td>
                          <td class="mono dim">${esc(s.ip || "—")}</td>
                          <td class="mono dim">${esc(s.serial_number || "—")}</td>
                          <td><span class="mnt-badge ${cls}">${esc(b)}</span></td>
                          <td>${_miniProgBar(s.cpu, 75, 90)}</td>
                          <td>${_miniProgBar(mem, 75, 90)}</td>
                          <td>${_miniProgBar(s.root_disk_percent, 80, 95)}</td>
                          <td>${ms.total ? `<span class="mnt-badge ${ms.healthy === ms.total ? "mnt-ok" : "mnt-warn"}">${ms.healthy}/${ms.total}</span>` : "—"}</td>
                        </tr>`;
                      })
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<div class="sess-empty">No servers match the selected filter.</div>`
        }`;
    }
  }

  function _renderAvailBarChart(containerId, counts, totalMounts, healthyMounts) {
    const el = $(containerId);
    if (!el || typeof Highcharts === "undefined") return;
    const unhealthyMounts = Math.max(0, totalMounts - healthyMounts);
    const critOff = (counts.Critical || 0) + (counts.Offline || 0);
    Highcharts.chart(containerId, {
      chart: { type: "column", backgroundColor: "transparent", height: 185, margin: [12, 8, 28, 28], animation: false },
      exporting: { enabled: false },
      credits: { enabled: false },
      title: { text: null },
      legend: { enabled: false },
      xAxis: {
        categories: ["Online", "Warn/Off", "Mounts"],
        lineColor: "var(--border,#334155)",
        tickLength: 0,
        labels: { style: { fontSize: "10px", fontWeight: "600", color: "var(--text-secondary,#94a3b8)" } },
      },
      yAxis: {
        min: 0,
        allowDecimals: false,
        title: { text: null },
        gridLineColor: "var(--border,#1e293b)",
        labels: { style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" } },
      },
      tooltip: {
        backgroundColor: "#1e293b",
        borderColor: "#334155",
        style: { color: "#e2e8f0", fontSize: "12px" },
      },
      plotOptions: {
        column: {
          borderWidth: 0,
          borderRadius: 5,
          pointPadding: 0.12,
          groupPadding: 0.14,
          dataLabels: {
            enabled: true,
            style: { color: "var(--text-primary,#f8fafc)", textOutline: "none", fontSize: "11px", fontWeight: "700" },
          },
        },
      },
      series: [
        {
          name: "Count",
          colorByPoint: true,
          data: [
            { y: counts.Healthy || 0, color: "#10b981" },
            { y: (counts.Warning || 0) + critOff, color: critOff > 0 ? "#ef4444" : "#f59e0b" },
            { y: unhealthyMounts > 0 ? unhealthyMounts : healthyMounts, color: unhealthyMounts > 0 ? "#f59e0b" : "#06b6d4" },
          ],
        },
      ],
    });
  }

  function _sevColorClass(pct, warnAt, critAt) {
    if (pct >= critAt) return "crit";
    if (pct >= warnAt) return "warn";
    return "ok";
  }

  function _renderNocWidgets(servers, counts, alertsList, historyList) {
    const allowedNames = new Set(servers.map((s) => s.name));
    const filteredAlerts = (alertsList || []).filter((a) => allowedNames.has(a.server) && a.type !== "Service");
    const filteredHist = (historyList || []).filter((a) => allowedNames.has(a.server) && a.type !== "Service");

    // 1. HeatMap donut + clickable per-server heat tiles
    const heatEl = $("ov-noc-heattiles");
    _renderPieChart(
      "ov-pie-health",
      "Servers",
      [
        { name: "Healthy", y: counts.Healthy, color: "#10b981" },
        { name: "Warning", y: counts.Warning, color: "#f59e0b" },
        { name: "Critical", y: counts.Critical, color: "#ef4444" },
        { name: "Offline", y: counts.Offline, color: "#991b1b" },
        { name: "Pending", y: counts.Pending, color: "#64748b" },
      ].filter((d) => d.y > 0),
      (sliceName) => {
        if (sliceName === "Healthy") setOverviewFilter("Healthy");
        else if (sliceName === "Warning") setOverviewFilter("Warning");
        else if (sliceName === "Critical" || sliceName === "Offline") setOverviewFilter("CritOff");
      },
      {
        compact: true,
        height: 180,
        innerSize: "68%",
        centerHtml: `<div class="ov-donut-center"><span class="ov-donut-num">${servers.length}</span><span class="ov-donut-lbl">Servers</span></div>`,
      },
    );

    if (heatEl) {
      heatEl.innerHTML = servers
        .map((s) => {
          const b = _serverHealthBucket(s);
          const cls = b === "Healthy" ? "ok" : b === "Warning" ? "warn" : b === "Pending" ? "muted" : "crit";
          const cpuTxt = typeof s.cpu === "number" ? `${s.cpu.toFixed(0)}%` : b;
          const locTxt = [s.room_number ? `Rm ${s.room_number}` : "", s.rack_number ? `Rk ${s.rack_number}` : ""].filter(Boolean).join(" · ");
          return `<button type="button" class="ov-heat-tile ${cls}" onclick="openModal('${esc(s.agent_id)}','overview')" title="${esc(s.name)}${locTxt ? " (" + esc(locTxt) + ")" : ""} — ${esc(b)} (CPU ${esc(cpuTxt)})">
            <span class="ov-heat-dot"></span>
            <span class="ov-heat-name">${esc(s.name)}</span>
            <span class="ov-heat-val">${esc(cpuTxt)}</span>
          </button>`;
        })
        .join("");
    }

    // 2. Availability Summary (numbers + column bar chart)
    const availEl = $("ov-noc-avail-nums");
    let totalMounts = 0, healthyMounts = 0, badMounts = 0;
    let onlineCount = 0, issueCount = 0;
    servers.forEach((s) => {
      if (s.status === "online") onlineCount++;
      const b = _serverHealthBucket(s);
      if (b === "Warning" || b === "Critical" || b === "Offline") issueCount++;
      const ms = s.mounts_summary || {};
      totalMounts += ms.total || 0;
      healthyMounts += ms.healthy || 0;
      badMounts += (ms.stale || 0) + (ms.unmounted || 0) + (ms.warning || 0);
    });
    if (availEl) {
      availEl.innerHTML = `
        <button type="button" class="ov-avail-stat" onclick="setOverviewFilter('Healthy')">
          <span class="ov-avail-num ok">${onlineCount}</span>
          <span class="ov-avail-sub">Online Hosts</span>
        </button>
        <button type="button" class="ov-avail-stat" onclick="goOverviewPage('mounts')">
          <span class="ov-avail-num info">${healthyMounts}/${totalMounts}</span>
          <span class="ov-avail-sub">Healthy Mounts</span>
        </button>
        <button type="button" class="ov-avail-stat" onclick="setOverviewFilter('CritOff')">
          <span class="ov-avail-num ${issueCount + badMounts > 0 ? "crit" : "ok"}">${issueCount + badMounts}</span>
          <span class="ov-avail-sub">Active Issues</span>
        </button>
      `;
    }
    _renderAvailBarChart("ov-bar-avail", counts, totalMounts, healthyMounts);

    // Compute deduplicated Room Inlet Temperature (once per room from whichever server(s) in that room report inlet_temp_c)
    function _computeRoomTemps(srvList) {
      const rm = {};
      srvList.forEach((s) => {
        const key = s.room_number ? `Room ${s.room_number}` : (s.group || "default");
        if (!rm[key]) rm[key] = { room: key, temps: [], sources: [] };
        const t = s.additional_params?.inlet_temp_c ?? s.latest_metrics?.additional_params?.inlet_temp_c;
        if (typeof t === "number" && Number.isFinite(t)) {
          rm[key].temps.push(t);
          rm[key].sources.push(s.name);
        }
      });
      const res = {};
      Object.values(rm).forEach((entry) => {
        if (entry.temps.length) {
          const avg = entry.temps.reduce((a, b) => a + b, 0) / entry.temps.length;
          res[entry.room] = { temp: Number(avg.toFixed(1)), count: entry.temps.length, sources: entry.sources };
        } else {
          res[entry.room] = null;
        }
      });
      return res;
    }

    const roomTempMap = _computeRoomTemps(servers);
    const roomTempBar = $("ov-room-temps");
    if (roomTempBar) {
      const roomEntries = Object.entries(roomTempMap).filter(([, info]) => info !== null);
      roomTempBar.innerHTML = roomEntries.length
        ? `<span class="ov-rt-label"><i class="fas fa-thermometer-half"></i> Room Inlet Temperatures:</span>` +
          roomEntries.map(([room, info]) => {
            const cls = info.temp >= 35 ? "crit" : info.temp >= 28 ? "warn" : "ok";
            const srcTip = `Measured via ${info.sources.join(", ")}`;
            return `<button type="button" class="ov-rt-pill ${cls}" onclick="inspectOverviewRoom('${esc(room)}')" title="${esc(srcTip)}">
              <b>${esc(room)}:</b> ${info.temp}°C <span class="dim" style="font-size:10px">(${info.count > 1 ? `avg of ${info.count}` : esc(info.sources[0])})</span>
            </button>`;
          }).join("")
        : "";
    }

    window.inspectOverviewRoom = function (roomKey) {
      const allSrv = _getScopedOverviewServers();
      const matched = allSrv.filter((s) => (s.room_number ? `Room ${s.room_number}` : (s.group || "default")) === roomKey);
      const tInfo = _computeRoomTemps(matched)[roomKey];
      const allowedNames = new Set(matched.map((s) => s.name));
      const roomAlerts = filteredAlerts.filter((a) => allowedNames.has(a.server));
      let healthy = 0, warn = 0, crit = 0, off = 0;
      matched.forEach((s) => {
        const b = _serverHealthBucket(s);
        if (b === "Healthy") healthy++;
        else if (b === "Warning") warn++;
        else if (b === "Critical") crit++;
        else off++;
      });

      const tempStr = tInfo ? `${tInfo.temp}°C (from ${tInfo.sources.join(", ")})` : "No inlet temp sensor in this room";
      showDiagModal(
        `<i class="fas fa-building"></i> ${esc(roomKey)} — ${matched.length} Device${matched.length === 1 ? "" : "s"}`,
        `
          <div class="mounts-kpi-grid" style="margin-bottom:14px">
            <div class="mnt-kpi"><span class="mnt-kpi-val">${matched.length}</span><span class="mnt-kpi-lbl">Devices in Room</span></div>
            <div class="mnt-kpi ok"><span class="mnt-kpi-val">${healthy}</span><span class="mnt-kpi-lbl">Healthy</span></div>
            <div class="mnt-kpi warn"><span class="mnt-kpi-val">${warn}</span><span class="mnt-kpi-lbl">Warning</span></div>
            <div class="mnt-kpi crit"><span class="mnt-kpi-val">${crit + off}</span><span class="mnt-kpi-lbl">Critical / Offline</span></div>
            <div class="mnt-kpi ${roomAlerts.length ? "crit" : "ok"}"><span class="mnt-kpi-val">${roomAlerts.length}</span><span class="mnt-kpi-lbl">Active Alarms</span></div>
            <div class="mnt-kpi ${tInfo && tInfo.temp >= 35 ? "crit" : tInfo && tInfo.temp >= 28 ? "warn" : ""}"><span class="mnt-kpi-val">${tInfo ? tInfo.temp + "°C" : "—"}</span><span class="mnt-kpi-lbl">Room Inlet Temp</span></div>
          </div>
          <div class="dim" style="font-size:11.5px;margin-bottom:10px"><i class="fas fa-thermometer-half"></i> Temperature source: ${esc(tempStr)}</div>
          <div class="proc-table-wrap" style="margin-bottom:14px">
            <table class="proc-table">
              <thead><tr><th>Server</th><th>IP</th><th>Rack</th><th>Status</th><th>CPU</th><th>Memory</th><th>Disk</th><th>Inlet Temp</th></tr></thead>
              <tbody>
                ${matched.map((s) => {
                  const b = _serverHealthBucket(s);
                  const cls = b === "Healthy" ? "mnt-ok" : b === "Warning" ? "mnt-warn" : b === "Pending" ? "mnt-muted" : "mnt-crit";
                  const mem = s.memory && (s.memory.percent ?? s.memory.usage_percent);
                  const it = s.additional_params?.inlet_temp_c ?? s.latest_metrics?.additional_params?.inlet_temp_c;
                  return `<tr style="cursor:pointer" onclick="const dm=document.getElementById('diag-output-modal');if(dm){dm.style.display='none';dm.classList.remove('show');}openModal('${esc(s.agent_id)}','overview')">
                    <td><b>${esc(s.name)}</b></td>
                    <td class="mono dim">${esc(s.ip || "—")}</td>
                    <td>${esc(s.rack_number || "—")}</td>
                    <td><span class="mnt-badge ${cls}">${esc(b)}</span></td>
                    <td>${_miniProgBar(s.cpu, 75, 90)}</td>
                    <td>${_miniProgBar(mem, 75, 90)}</td>
                    <td>${_miniProgBar(s.root_disk_percent, 80, 95)}</td>
                    <td class="mono">${it != null ? it + "°C" : "—"}</td>
                  </tr>`;
                }).join("")}
              </tbody>
            </table>
          </div>
          ${roomAlerts.length ? `
            <h4 style="margin-bottom:8px"><i class="fas fa-bell"></i> Active Alarms in ${esc(roomKey)} (${roomAlerts.length})</h4>
            <div class="proc-table-wrap">
              <table class="proc-table">
                <thead><tr><th>Server</th><th>Type</th><th>Severity</th><th>Message</th></tr></thead>
                <tbody>${roomAlerts.slice(0, 40).map((a) => `<tr><td><b>${esc(a.server)}</b></td><td><span class="alert-type-badge ${esc(a.type)}">${esc(a.type)}</span></td><td>${esc(a.severity || "")}</td><td class="dim">${esc(a.message)}</td></tr>`).join("")}</tbody>
              </table>
            </div>` : `<div class="sess-empty">No active alarms in ${esc(roomKey)}.</div>`}
        `,
        true,
      );
    };

    // 3. Infrastructure Snapshot (grouped by Room / Group — deduplicated Room Temp + Room Drilldown)
    const snapEl = $("ov-noc-snapshot");
    if (snapEl) {
      const groupsMap = {};
      const alertsByServer = {};
      filteredAlerts.forEach((a) => {
        alertsByServer[a.server] = (alertsByServer[a.server] || 0) + 1;
      });
      servers.forEach((s) => {
        const key = s.room_number ? `Room ${s.room_number}` : (s.group || "default");
        if (!groupsMap[key]) groupsMap[key] = { name: key, servers: 0, problematic: 0, alarms: 0, crit: 0, warn: 0, firstAgent: s.agent_id };
        const g = groupsMap[key];
        g.servers++;
        const b = _serverHealthBucket(s);
        if (b === "Critical" || b === "Offline") { g.problematic++; g.crit++; }
        else if (b === "Warning") { g.problematic++; g.warn++; }
        g.alarms += alertsByServer[s.name] || 0;
      });
      const rows = Object.values(groupsMap).sort((a, b) => (b.problematic - a.problematic) || (b.servers - a.servers));
      snapEl.innerHTML = `
        <table class="ov-snap-table">
          <thead><tr><th>Room / Group</th><th>Temp</th><th>Alarms</th><th>Devices</th><th>Problematic</th></tr></thead>
          <tbody>
            ${rows
              .map((g) => {
                const icon = g.crit > 0 ? `<span class="ov-st-dot crit"><i class="fas fa-times"></i></span>` : g.warn > 0 ? `<span class="ov-st-dot warn"><i class="fas fa-exclamation"></i></span>` : `<span class="ov-st-dot ok"><i class="fas fa-check"></i></span>`;
                const rt = roomTempMap[g.name];
                const rtHtml = rt ? `<span class="mono ${rt.temp >= 35 ? "critical" : rt.temp >= 28 ? "warning" : ""}">${rt.temp}°C</span>` : `<span class="dim">—</span>`;
                return `<tr onclick="inspectOverviewRoom('${esc(g.name)}')" title="Click to view all ${g.servers} device(s) & alarms in ${esc(g.name)}">
                  <td><div class="ov-snap-name">${icon}<span>${esc(g.name)}</span></div></td>
                  <td>${rtHtml}</td>
                  <td class="mono">${g.alarms}</td>
                  <td class="mono">${g.servers}</td>
                  <td class="mono ${g.problematic > 0 ? "critical" : ""}">${g.problematic}</td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>`;
    }

    // 4. Volumes with Most Disk Usage (deduplicated + pseudo-fs excluded)
    const volEl = $("ov-noc-volumes");
    if (volEl) {
      const vols = _collectUniqueVolumes(servers, true);
      vols.sort((a, b) => b.pct - a.pct);
      const topVols = vols.slice(0, 8);
      volEl.innerHTML = topVols.length
        ? `<div class="ov-rank-head"><span>Device Name</span><span>Volume</span><span>Utilization (%)</span></div>` +
          topVols
            .map((v) => {
              const cls = _sevColorClass(v.pct, 75, 90);
              const hostLabel = v.sharedCount > 1 ? `${v.server} (+${v.sharedCount - 1})` : v.server;
              const titleTip = `${v.device || v.vol} on ${v.hosts.join(", ")}`;
              return `<button type="button" class="ov-rank-row" onclick="openModal('${esc(v.agentId)}','storage')" title="${esc(titleTip)}">
                <span class="ov-rk-name">${esc(hostLabel)}</span>
                <span class="ov-rk-sub mono">${esc(v.vol)}</span>
                <div class="ov-rk-bar-wrap">
                  <div class="ov-rk-track"><div class="ov-rk-fill ${cls}" style="width:${Math.min(100, Math.max(0, v.pct))}%"></div></div>
                  <span class="ov-rk-val mono ${cls}">${v.pct.toFixed(0)}%</span>
                </div>
              </button>`;
            })
            .join("")
        : `<div class="sess-empty">No online disk telemetry yet.</div>`;
    }

    // 5. Recent Alarms donut + feed
    const byType = {};
    filteredAlerts.forEach((a) => {
      byType[a.type] = (byType[a.type] || 0) + 1;
    });
    const typeColors = { Offline: "#ef4444", CPU: "#f59e0b", Memory: "#8b5cf6", Storage: "#ec4899", Mount: "#06b6d4", Temperature: "#e11d48" };
    const piePts = Object.entries(byType).map(([k, v]) => ({ name: k, y: v, color: typeColors[k] || "#667eea" }));
    if (!piePts.length) {
      piePts.push({ name: "All Clear", y: Math.max(1, servers.length), color: "#10b981" });
    }
    const alarmCount = filteredAlerts.length;
    const badgeEl = $("ov-alarms-badge");
    if (badgeEl) badgeEl.textContent = alarmCount ? `${alarmCount} active` : "0 active";
    _renderPieChart(
      "ov-pie-alerts",
      "Alarms",
      piePts,
      (sliceName) => {
        if (sliceName === "Mount") goOverviewPage("mounts");
        else if (sliceName !== "All Clear") goOverviewPage("alerts");
      },
      {
        compact: true,
        height: 170,
        innerSize: "70%",
        centerHtml: `<div class="ov-donut-center"><span class="ov-donut-num ${alarmCount > 0 ? "crit" : "ok"}">${alarmCount}</span><span class="ov-donut-lbl">Alarm${alarmCount === 1 ? "" : "s"}</span></div>`,
      },
    );

    const alarmFeedEl = $("ov-noc-alarms");
    if (alarmFeedEl) {
      const serverByName = {};
      servers.forEach((s) => { serverByName[s.name] = s; });
      const feedItems = [];
      filteredAlerts.forEach((a) => feedItems.push({ ...a, tsLabel: "Active now" }));
      if (feedItems.length < 10) {
        filteredHist.slice(0, 12).forEach((h) => {
          feedItems.push({ ...h, tsLabel: h.timestamp ? new Date(h.timestamp).toLocaleString() : "Recent" });
        });
      }
      alarmFeedEl.innerHTML = feedItems.length
        ? feedItems
            .slice(0, 12)
            .map((a) => {
              const sev = (a.severity || "warning").toLowerCase();
              const cls = sev === "critical" ? "crit" : sev === "warning" ? "warn" : "info";
              const srv = serverByName[a.server];
              const clickAttr = srv ? `onclick="openModal('${esc(srv.agent_id)}','overview')"` : `onclick="goOverviewPage('alerts')"`;
              return `<button type="button" class="ov-alarm-item ${cls}" ${clickAttr}>
                <div class="ov-alarm-msg">${esc(a.message || a.type)}</div>
                <div class="ov-alarm-meta"><span>${esc(a.server)}</span><span class="mono">${esc(a.tsLabel || "")}</span></div>
              </button>`;
            })
            .join("")
        : `<div class="ov-alarm-clear"><i class="fas fa-shield-alt"></i><span>No active or recent alarms</span></div>`;
    }

    // 6. Devices by Memory Utilization
    const memEl = $("ov-noc-mem-rank");
    if (memEl) {
      const memRows = servers
        .filter((s) => s.status === "online" && s.memory && typeof (s.memory.percent ?? s.memory.usage_percent) === "number")
        .map((s) => {
          const pct = s.memory.percent ?? s.memory.usage_percent;
          const used = s.memory.used ? fmtBytes(s.memory.used) : "—";
          return { agentId: s.agent_id, server: s.name, pct, used };
        })
        .sort((a, b) => b.pct - a.pct)
        .slice(0, 8);
      memEl.innerHTML = memRows.length
        ? `<div class="ov-rank-head"><span>Device Name</span><span>Used</span><span>Avg (%)</span></div>` +
          memRows
            .map((m) => {
              const cls = _sevColorClass(m.pct, 75, 90);
              return `<button type="button" class="ov-rank-row" onclick="openModal('${esc(m.agentId)}','overview')">
                <span class="ov-rk-name">${esc(m.server)}</span>
                <span class="ov-rk-sub mono">${esc(m.used)}</span>
                <div class="ov-rk-bar-wrap">
                  <div class="ov-rk-track"><div class="ov-rk-fill ${cls}" style="width:${Math.min(100, Math.max(0, m.pct))}%"></div></div>
                  <span class="ov-rk-val mono ${cls}">${m.pct.toFixed(1)}%</span>
                </div>
              </button>`;
            })
            .join("")
        : `<div class="sess-empty">No online memory data yet.</div>`;
    }

    // 7. Interfaces & Mount Health (NIC traffic / errors + mount latency)
    const netEl = $("ov-noc-net-rank");
    if (netEl) {
      const netItems = [];
      servers.forEach((s) => {
        if (s.status !== "online") return;
        const nics = Array.isArray(s.network_stats) ? s.network_stats : [];
        nics.forEach((nic) => {
          const iface = nic.name || nic.interface || "eth0";
          if (iface === "lo") return;
          const errs = (nic.errin || 0) + (nic.errout || 0) + (nic.dropin || 0) + (nic.dropout || 0);
          const rx = fmtBytes(nic.bytes_recv || 0);
          const tx = fmtBytes(nic.bytes_sent || 0);
          netItems.push({
            agentId: s.agent_id,
            tab: "network",
            title: `${iface} (${nic.ip || s.ip || ""})`,
            server: s.name,
            meta: `Errors: ${errs} | RX: ${rx} · TX: ${tx}`,
            score: errs * 1e9 + (nic.bytes_recv || 0) + (nic.bytes_sent || 0),
            crit: errs > 0,
          });
        });
        const mnts = Array.isArray(s.network_mounts) ? s.network_mounts : [];
        mnts.forEach((m) => {
          if (m.status && m.status !== "healthy") {
            netItems.push({
              agentId: s.agent_id,
              tab: "mounts",
              title: `Mount ${m.mountpoint || m.source || ""}`,
              server: s.name,
              meta: `Status: ${m.status}${m.latency_ms ? ` · ${m.latency_ms} ms` : ""}`,
              score: 1e15,
              crit: true,
            });
          }
        });
      });
      netItems.sort((a, b) => b.score - a.score);
      netEl.innerHTML = netItems.length
        ? netItems
            .slice(0, 7)
            .map((it) => `<button type="button" class="ov-net-item ${it.crit ? "crit" : ""}" onclick="openModal('${esc(it.agentId)}','${esc(it.tab)}')">
              <div class="ov-net-iface">${esc(it.title)}</div>
              <div class="ov-net-srv">${esc(it.server)}</div>
              <div class="ov-net-meta mono">${esc(it.meta)}</div>
            </button>`)
            .join("")
        : `<div class="sess-empty">No network interface stats reported yet.</div>`;
    }

    // 8. Devices by CPU Utilization
    const cpuEl = $("ov-noc-cpu-rank");
    if (cpuEl) {
      const cpuRows = servers
        .filter((s) => s.status === "online" && typeof s.cpu === "number")
        .map((s) => {
          const l1 = s.load_average && typeof s.load_average.load_1min === "number" ? s.load_average.load_1min.toFixed(2) : "—";
          return { agentId: s.agent_id, server: s.name, pct: s.cpu, load1: l1 };
        })
        .sort((a, b) => b.pct - a.pct)
        .slice(0, 8);
      cpuEl.innerHTML = cpuRows.length
        ? `<div class="ov-rank-head"><span>Device Name</span><span>Load 1m</span><span>Avg (%)</span></div>` +
          cpuRows
            .map((c) => {
              const cls = _sevColorClass(c.pct, 75, 90);
              return `<button type="button" class="ov-rank-row" onclick="openModal('${esc(c.agentId)}','overview')">
                <span class="ov-rk-name">${esc(c.server)}</span>
                <span class="ov-rk-sub mono">${esc(c.load1)}</span>
                <div class="ov-rk-bar-wrap">
                  <div class="ov-rk-track"><div class="ov-rk-fill ${cls}" style="width:${Math.min(100, Math.max(0, c.pct))}%"></div></div>
                  <span class="ov-rk-val mono ${cls}">${c.pct.toFixed(1)}%</span>
                </div>
              </button>`;
            })
            .join("")
        : `<div class="sess-empty">No online CPU telemetry yet.</div>`;
    }
  }

  let _ovShowAllHex = false;

  window.toggleOverviewHexShowAll = function () {
    _ovShowAllHex = !_ovShowAllHex;
    renderOverviewHexGrid();
  };

  let _ovHexServerMap = {};
  let _ovHexTooltipWired = false;

  function _ensureHexTooltipEl() {
    let tip = document.getElementById("ov-hex-tooltip");
    if (!tip) {
      tip = document.createElement("div");
      tip.id = "ov-hex-tooltip";
      tip.className = "ov-hex-tooltip";
      document.body.appendChild(tip);
    }
    if (!_ovHexTooltipWired) {
      _ovHexTooltipWired = true;
      document.addEventListener("scroll", () => hideOverviewHexTooltip(), true);
    }
    return tip;
  }

  window.showOverviewHexTooltip = function (el, agentId) {
    const s = _ovHexServerMap[agentId];
    if (!s || !el) return;
    const tip = _ensureHexTooltipEl();

    const online = s.status === "online";
    const bucket = _serverHealthBucket(s);
    const badgeCls = !online ? (s.status === "pending" ? "muted" : "off") : (bucket === "Healthy" ? "ok" : bucket === "Warning" ? "warn" : "crit");
    const badgeLabel = !online ? (s.status || "offline") : bucket;

    const cpu = online && typeof s.cpu === "number" ? s.cpu : null;
    const mem = online && s.memory && typeof (s.memory.percent ?? s.memory.usage_percent) === "number" ? (s.memory.percent ?? s.memory.usage_percent) : null;
    const disk = online && typeof s.root_disk_percent === "number" ? s.root_disk_percent : null;

    const barRow = (lbl, val, warnAt, critAt) => {
      const cls = val === null ? "off" : val >= critAt ? "crit" : val >= warnAt ? "warn" : "ok";
      const pct = val === null ? 0 : Math.min(100, Math.max(0, val));
      const txt = val === null ? "—" : `${val.toFixed(1)}%`;
      return `
        <div class="ov-hex-tt-row">
          <span class="ov-hex-tt-lbl">${lbl}</span>
          <div class="ov-hex-tt-track"><div class="ov-hex-tt-fill ${cls}" style="width:${pct}%"></div></div>
          <span class="ov-hex-tt-val mono">${txt}</span>
        </div>`;
    };

    const metaParts = [];
    if (s.room_number) metaParts.push(`<span><i class="fas fa-building"></i> Room ${esc(s.room_number)}</span>`);
    if (s.group) metaParts.push(`<span><i class="fas fa-layer-group"></i> ${esc(s.group)}</span>`);
    if (online && s.uptime_human) metaParts.push(`<span><i class="fas fa-clock"></i> ${esc(s.uptime_human)}</span>`);
    if (online && typeof s.inlet_temp_c === "number") metaParts.push(`<span><i class="fas fa-thermometer-half"></i> ${s.inlet_temp_c}°C</span>`);

    let mountText = "Mounts: —";
    if (Array.isArray(s.mounts) && s.mounts.length) {
      const okM = s.mounts.filter((m) => String(m.status || "").toUpperCase() === "HEALTHY").length;
      mountText = `Mounts: ${okM}/${s.mounts.length} OK`;
    }

    tip.innerHTML = `
      <div class="ov-hex-tt-head">
        <div>
          <div class="ov-hex-tt-name"><span class="ov-leg-dot ${badgeCls}"></span>${esc(s.name)}</div>
          <div class="ov-hex-tt-ip mono">${esc(s.ip || "—")}</div>
        </div>
        <span class="ov-hex-tt-badge ${badgeCls}">${esc(badgeLabel)}</span>
      </div>
      ${metaParts.length ? `<div class="ov-hex-tt-meta">${metaParts.join("")}</div>` : ""}
      <div class="ov-hex-tt-metrics">
        ${barRow("CPU", cpu, 75, 90)}
        ${barRow("RAM", mem, 75, 90)}
        ${barRow("Disk", disk, 80, 95)}
      </div>
      <div class="ov-hex-tt-foot">
        <span>${esc(mountText)}</span>
        <span>Click to inspect →</span>
      </div>`;

    tip.classList.add("show");
    const rect = el.getBoundingClientRect();
    const tw = 268;
    const th = tip.offsetHeight || 175;
    let left = rect.left + rect.width / 2 - tw / 2;
    left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
    let top = rect.top - th - 10;
    if (top < 10) top = Math.min(window.innerHeight - th - 10, rect.bottom + 10);
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };

  window.hideOverviewHexTooltip = function () {
    const tip = document.getElementById("ov-hex-tooltip");
    if (tip) tip.classList.remove("show");
  };

  window.renderOverviewHexGrid = function () {
    const grid = $("ov-hex-grid");
    const leg = $("ov-hex-legend");
    if (!grid) return;
    hideOverviewHexTooltip();
    const servers = _getScopedOverviewServers();
    _ovHexServerMap = {};
    servers.forEach((s) => {
      if (s && s.agent_id) _ovHexServerMap[s.agent_id] = s;
    });
    const q = ($("ov-hex-search")?.value || "").trim().toLowerCase();
    const groupBy = $("ov-hex-groupby")?.value || "none";
    const colorBy = $("ov-hex-colorby")?.value || "status";

    const filtered = q
      ? servers.filter((s) => `${s.name} ${s.ip || ""} ${s.group || ""} ${s.room_number || ""}`.toLowerCase().includes(q))
      : servers;

    if (leg) {
      if (colorBy === "status") {
        leg.innerHTML = `<span><i class="ov-leg-dot ok"></i>Healthy</span><span><i class="ov-leg-dot warn"></i>Warning</span><span><i class="ov-leg-dot crit"></i>Critical</span><span><i class="ov-leg-dot off"></i>Offline</span>`;
      } else {
        leg.innerHTML = `<span><i class="ov-leg-dot ok"></i>&lt; 75%</span><span><i class="ov-leg-dot warn"></i>75–89%</span><span><i class="ov-leg-dot crit"></i>≥ 90%</span><span><i class="ov-leg-dot off"></i>Offline</span>`;
      }
    }

    if (!filtered.length) {
      _ovHexRenderSig = "";
      grid.innerHTML = `<div class="sess-empty">No matching nodes.</div>`;
      return;
    }

    const tileColor = (s) => {
      if (s.status !== "online") return s.status === "pending" ? "muted" : "off";
      if (colorBy === "cpu") return _sevColorClass(Number(s.cpu || 0), 75, 90);
      if (colorBy === "memory") return _sevColorClass(Number((s.memory && (s.memory.percent ?? s.memory.usage_percent)) || 0), 75, 90);
      if (colorBy === "disk") return _sevColorClass(Number(s.root_disk_percent || 0), 80, 95);
      const b = _serverHealthBucket(s);
      return b === "Healthy" ? "ok" : b === "Warning" ? "warn" : b === "Pending" ? "muted" : "crit";
    };

    const hexSig = `${q}|${groupBy}|${colorBy}|${_ovShowAllHex}|${filtered.map((s) => `${s.agent_id}:${tileColor(s)}`).join(",")}`;
    if (hexSig === _ovHexRenderSig && grid.firstElementChild) {
      return;
    }
    _ovHexRenderSig = hexSig;

    const renderTiles = (list) => {
      const cap = _ovShowAllHex ? list.length : 84;
      const slice = list.slice(0, cap);
      return slice.map((s) => {
        const cls = tileColor(s);
        const aid = esc(s.agent_id);
        const hasWarn = _serverHealthBucket(s) !== "Healthy" || cls === "warn" || cls === "crit" || cls === "off";
        const targetTab = hasWarn ? "alerts" : "overview";
        return `<button type="button" class="ov-hex-cell ${cls}" onclick="hideOverviewHexTooltip();openModal('${aid}','${targetTab}')" onmouseenter="showOverviewHexTooltip(this,'${aid}')" onfocus="showOverviewHexTooltip(this,'${aid}')" onmouseleave="hideOverviewHexTooltip()" onblur="hideOverviewHexTooltip()">
          <span class="ov-hex-short">${esc((s.ip || s.name || "").split(".").slice(-1)[0] || s.name.slice(0, 4))}</span>
        </button>`;
      }).join("");
    };

    if (groupBy === "none") {
      const extra = filtered.length > 84
        ? `<div style="width:100%;text-align:center;margin-top:8px"><button type="button" class="btn-secondary btn-xs" onclick="toggleOverviewHexShowAll()">${_ovShowAllHex ? "Show less ▲" : `Show all (${filtered.length}) ▼`}</button></div>`
        : "";
      grid.innerHTML = `<div class="ov-hex-wrap">${renderTiles(filtered)}</div>${extra}`;
    } else {
      const groups = {};
      filtered.forEach((s) => {
        const k = groupBy === "room" ? (s.room_number ? `Room ${s.room_number}` : "Unassigned Room") : (s.group || "default");
        (groups[k] = groups[k] || []).push(s);
      });
      grid.innerHTML = Object.entries(groups).map(([k, list]) => `
        <div class="ov-hex-group-block">
          <div class="ov-hex-group-lbl">${esc(k)} <span>(${list.length})</span></div>
          <div class="ov-hex-wrap">${renderTiles(list)}</div>
        </div>`).join("");
    }
  };

  function _renderNetdataPanels(servers, counts, alertsList, historyList) {
    // 1. Unified status & active alerts progress strip
    const strip = $("ov-status-strip");
    if (strip) {
      const totalN = Math.max(1, servers.length);
      const okPct = ((counts.Healthy || 0) / totalN) * 100;
      const warnPct = ((counts.Warning || 0) / totalN) * 100;
      const critPct = ((counts.Critical || 0) / totalN) * 100;
      const offPct = (((counts.Offline || 0) + (counts.Pending || 0)) / totalN) * 100;

      const critAlerts = (alertsList || []).filter((a) => (a.severity || "").toLowerCase() === "critical" || a.type === "Offline").length;
      const warnAlerts = Math.max(0, (alertsList || []).length - critAlerts);
      const totAlerts = critAlerts + warnAlerts;
      const critAPct = totAlerts ? (critAlerts / totAlerts) * 100 : 0;
      const warnAPct = totAlerts ? (warnAlerts / totAlerts) * 100 : 0;

      strip.innerHTML = `
        <div class="ov-strip-card">
          <div class="ov-strip-top"><span>Total Nodes <b>${servers.length}</b></span><span class="dim" style="font-size:11px">● Live ${counts.Healthy} &nbsp; ● Warn ${counts.Warning} &nbsp; ● Crit ${counts.Critical} &nbsp; ● Offline ${(counts.Offline || 0) + (counts.Pending || 0)}</span></div>
          <div class="ov-strip-bar">
            <span class="seg ok" style="width:${okPct}%"></span>
            <span class="seg warn" style="width:${warnPct}%"></span>
            <span class="seg crit" style="width:${critPct}%"></span>
            <span class="seg off" style="width:${offPct}%"></span>
          </div>
        </div>
        <div class="ov-strip-card">
          <div class="ov-strip-top"><span>Active Alerts <b>${totAlerts}</b></span><span class="dim" style="font-size:11px">● Critical ${critAlerts} &nbsp; ● Warning ${warnAlerts}</span></div>
          <div class="ov-strip-bar">
            ${totAlerts ? `<span class="seg crit" style="width:${critAPct}%"></span><span class="seg warn" style="width:${warnAPct}%"></span>` : `<span class="seg ok" style="width:100%"></span>`}
          </div>
        </div>`;
    }

    renderOverviewHexGrid();

    // 2. Nodes with Most Alerts (horizontal stacked bar + table) & Top Alerts / Recent Activity
    const srvByName = {};
    servers.forEach((s) => { srvByName[s.name] = s; });
    const nodeCounts = {};
    const combined = [...(alertsList || []), ...(historyList || [])];
    combined.forEach((a) => {
      if (!a.server || (Object.keys(srvByName).length && !srvByName[a.server])) return;
      if (!nodeCounts[a.server]) nodeCounts[a.server] = { server: a.server, ip: srvByName[a.server]?.ip || "", agentId: srvByName[a.server]?.agent_id || "", warn: 0, crit: 0, total: 0 };
      const sev = (a.severity || "").toLowerCase() === "critical" || a.type === "Offline" ? "crit" : "warn";
      nodeCounts[a.server][sev]++;
      nodeCounts[a.server].total++;
    });
    const topNodes = Object.values(nodeCounts).sort((a, b) => b.total - a.total || b.crit - a.crit).slice(0, 6);

    if (typeof Highcharts !== "undefined" && document.getElementById("ov-bar-top-alert-nodes")) {
      if (topNodes.length) {
        Highcharts.chart("ov-bar-top-alert-nodes", {
          chart: { type: "bar", backgroundColor: "transparent", height: 205, animation: false },
          credits: { enabled: false },
          exporting: { enabled: false },
          title: { text: null },
          xAxis: { categories: topNodes.map((n) => n.ip || n.server), labels: { style: { fontSize: "10px", color: "var(--text-secondary,#94a3b8)" } } },
          yAxis: { min: 0, allowDecimals: false, title: { text: null }, gridLineColor: "var(--border,#1e293b)", labels: { style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" } } },
          legend: { itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px" } },
          plotOptions: { series: { stacking: "normal", borderWidth: 0 } },
          tooltip: { shared: true, backgroundColor: "#0f172a", borderColor: "#334155", style: { color: "#e2e8f0", fontSize: "12px" } },
          series: [
            { name: "Warning", color: "#f59e0b", data: topNodes.map((n) => n.warn) },
            { name: "Critical", color: "#ef4444", data: topNodes.map((n) => n.crit) },
          ],
        });
      } else {
        $("ov-bar-top-alert-nodes").innerHTML = `<div class="sess-empty">No recent alerts across nodes.</div>`;
      }
    }

    const nodeTbl = $("ov-top-alert-nodes-table");
    if (nodeTbl) {
      nodeTbl.innerHTML = topNodes.length
        ? `<div class="proc-table-wrap"><table class="proc-table"><thead><tr><th>Node / IP</th><th>Warning</th><th>Critical</th><th>Total</th></tr></thead><tbody>${topNodes.map((n) => `<tr style="cursor:pointer" onclick="${n.agentId ? `openModal('${esc(n.agentId)}','overview')` : `goOverviewPage('alerts')`}"><td><b>${esc(n.server)}</b> <span class="mono dim">${esc(n.ip)}</span></td><td class="mono">${n.warn}</td><td class="mono">${n.crit}</td><td class="mono"><b>${n.total}</b></td></tr>`).join("")}</tbody></table></div>`
        : "";
    }

    const topPanel = $("ov-top-alerts-panel");
    if (topPanel) {
      const grouped = {};
      combined.forEach((a) => {
        if (!a.server) return;
        const k = `${a.type}::${a.server}`;
        if (!grouped[k]) grouped[k] = { type: a.type, server: a.server, ip: srvByName[a.server]?.ip || "", msg: a.message, count: 0, sev: (a.severity || "warning").toLowerCase() };
        grouped[k].count++;
        if ((a.severity || "").toLowerCase() === "critical") grouped[k].sev = "critical";
      });
      const topList = Object.values(grouped).sort((a, b) => b.count - a.count).slice(0, 8);
      topPanel.innerHTML = topList.length
        ? `<div class="proc-table-wrap"><table class="proc-table"><thead><tr><th>Alert</th><th>Host (IP)</th><th>Severity</th><th>Count</th></tr></thead><tbody>${topList.map((t) => `<tr><td><span class="alert-type-badge ${esc(t.type)}">${esc(t.type)}</span> <span class="dim">${esc(t.msg || "")}</span></td><td><b>${esc(t.server)}</b> <span class="mono dim">${esc(t.ip)}</span></td><td><span class="alert-sev-pill ${t.sev === "critical" ? "critical" : "warning"}">${esc(t.sev)}</span></td><td class="mono"><b>${t.count}</b></td></tr>`).join("")}</tbody></table></div>`
        : `<div class="sess-empty"><i class="fas fa-check-circle" style="color:var(--success);margin-right:6px"></i>All nodes healthy — no alert activity.</div>`;
    }
  }

  const OV_SNAPSHOT_KEY = "sm_ov_snapshot_v1";
  (function _hydrateOvSnapshot() {
    try {
      const raw = localStorage.getItem(OV_SNAPSHOT_KEY);
      if (!raw) return;
      const snap = JSON.parse(raw);
      if (!snap || Date.now() - (snap.ts || 0) > 24 * 3600 * 1000) return;
      if (Array.isArray(snap.alerts)) _ovLastAlerts = snap.alerts;
      if (Array.isArray(snap.history)) _ovLastHistory = snap.history;
      if (snap.fleet) _ovLastFleetSeries = snap.fleet;
    } catch (_e) {}
  })();

  function _saveOvSnapshot() {
    try {
      localStorage.setItem(OV_SNAPSHOT_KEY, JSON.stringify({
        ts: Date.now(),
        alerts: _ovLastAlerts,
        history: (_ovLastHistory || []).slice(0, 150),
        fleet: _ovLastFleetSeries,
      }));
    } catch (_e) {}
  }

  window.loadFleetOverview = function (force) {
    const ovPage = $("overview-page");
    if (!force && ovPage && !ovPage.classList.contains("active")) return;

    const banner = $("ov-verdict-banner");
    const kpiEl = $("ov-kpis");
    const tblEl = $("ov-fleet-table");
    if (!banner || !kpiEl) return;

    const servers = _getScopedOverviewServers();
    if (!servers.length) {
      if (window._smInitialFetchPending) {
        banner.className = "ov-verdict-banner healthy";
        banner.innerHTML = `<div class="sm-skel-wave" aria-label="Loading fleet telemetry"><span></span><span></span><span></span><span></span><span></span></div>
          <div style="flex:1;display:flex;gap:10px;align-items:center"><div class="sm-skel-line" style="width:240px;height:14px"></div><span class="sm-sync-pill"><span class="sm-sync-pulse"></span> Live sync</span></div>`;
        kpiEl.innerHTML = `<div class="sm-skel-kpi"></div><div class="sm-skel-kpi"></div><div class="sm-skel-kpi"></div><div class="sm-skel-kpi"></div>`;
        return;
      }
      banner.className = "ov-verdict-banner warning";
      banner.innerHTML = `<i class="fas fa-info-circle"></i> <div style="flex:1"><strong>No servers in current view</strong><div style="font-size:12px;opacity:.85">Add an agent in Manage Agents or clear your active preset to see fleet charts.</div></div>`;
      kpiEl.innerHTML = "";
      if (tblEl) tblEl.innerHTML = `<div class="sess-empty">No servers to display.</div>`;
      renderOverviewSpotlight();
      return;
    }

    const counts = { Healthy: 0, Warning: 0, Critical: 0, Offline: 0, Pending: 0 };
    const roomCounts = {};
    let badMounts = 0;

    servers.forEach((s) => {
      const b = _serverHealthBucket(s);
      counts[b] = (counts[b] || 0) + 1;
      const locKey = s.room_number ? `Room ${s.room_number}` : (s.group || "default");
      roomCounts[locKey] = (roomCounts[locKey] || 0) + 1;
      const ms = s.mounts_summary || {};
      badMounts += (ms.stale || 0) + (ms.unmounted || 0) + (ms.warning || 0);
    });

    const issueServers = counts.Warning + counts.Critical + counts.Offline;
    const syncBadge = window._smLiveSyncing
      ? `<span class="sm-sync-pill" title="Refreshing from server"><span class="sm-sync-pulse"></span> Updating</span>`
      : "";
    const verdictActions = `
      <div class="page-actions-row" style="margin-left:auto">
        ${syncBadge}
        ${(counts.Critical + counts.Offline) > 0 ? `<button type="button" class="btn-danger btn-xs" onclick="setOverviewFilter('CritOff')"><i class="fas fa-exclamation-triangle"></i> View ${counts.Critical + counts.Offline} Critical / Offline</button>` : ""}
        <button type="button" class="btn-secondary btn-xs" onclick="goOverviewPage('dashboard')"><i class="fas fa-server"></i> Server Cards</button>
        <button type="button" class="btn-secondary btn-xs" onclick="goOverviewPage('mounts')"><i class="fas fa-hdd"></i> Mounts Portal</button>
      </div>`;

    if (issueServers === 0 && counts.Healthy > 0) {
      banner.className = "ov-verdict-banner healthy";
      banner.innerHTML = `<i class="fas fa-check-circle"></i> <div style="flex:1"><strong>All ${counts.Healthy} Server${counts.Healthy === 1 ? "" : "s"} Healthy — No Issues Detected</strong><div style="font-size:12px;opacity:.85">CPU, memory, root disks, and mounts are all within normal thresholds.</div></div>${verdictActions}`;
    } else if (counts.Critical > 0 || counts.Offline > 0) {
      banner.className = "ov-verdict-banner critical";
      banner.innerHTML = `<i class="fas fa-exclamation-triangle"></i> <div style="flex:1"><strong>Attention Required: ${issueServers} Server${issueServers === 1 ? "" : "s"} Need Review</strong><div style="font-size:12px;opacity:.9">${counts.Offline} offline · ${counts.Critical} critical · ${counts.Warning} warning · ${badMounts} unhealthy mount(s)</div></div>${verdictActions}`;
    } else {
      banner.className = "ov-verdict-banner warning";
      banner.innerHTML = `<i class="fas fa-exclamation-circle"></i> <div style="flex:1"><strong>${counts.Warning} Server${counts.Warning === 1 ? "" : "s"} With Warnings</strong><div style="font-size:12px;opacity:.9">${counts.Healthy} healthy · ${counts.Warning} warning · ${counts.Pending} pending</div></div>${verdictActions}`;
    }

    renderOverviewKpisAndTable();

    // If cached series/alerts exist on onload, draw immediately before slow network fetch completes
    if (_ovLastFleetSeries && !$("ov-line-fleet")?.children.length) {
      _renderOverviewLineCharts(_ovLastFleetSeries);
    }
    if ((_ovLastAlerts.length || _ovLastHistory.length) && !$("ov-pie-alerts")?.children.length) {
      _renderNocWidgets(servers, counts, _ovLastAlerts, _ovLastHistory);
      _renderNetdataPanels(servers, counts, _ovLastAlerts, _ovLastHistory);
    }

    // Render NOC widgets & Netdata panels ONCE per cycle using shared alerts + cached/throttled history
    const hours = parseInt($("ov-hours")?.value || "24", 10);
    const idKey = servers.map((s) => s.agent_id).filter(Boolean).sort().join(",");
    const slowKey = `${hours}|${idKey}`;
    const nowMs = Date.now();
    const needSlowFetch = force || slowKey !== _ovLastSlowKey || (nowMs - _ovLastSlowFetchAt) >= 45000;

    const alertsPromise = typeof window.getSharedAlerts === "function"
      ? window.getSharedAlerts(!!force)
      : fetch(`${API_BASE}/server_monitor/api/alerts`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({ alerts: [] }));

    if (needSlowFetch) {
      _ovLastSlowFetchAt = nowMs;
      _ovLastSlowKey = slowKey;
      const qs = new URLSearchParams({ hours: String(hours) });
      servers.forEach((s) => {
        if (s.agent_id) qs.append("agent_ids", s.agent_id);
      });
      Promise.all([
        alertsPromise,
        fetch(`${API_BASE}/server_monitor/api/alert_history?days=7`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({ alerts: [] })),
        fetch(`${API_BASE}/server_monitor/api/fleet/overview?${qs.toString()}`, { cache: "no-store" }).then((r) => r.json()).catch(() => null),
      ]).then(([ad, hd, ov]) => {
        _ovLastAlerts = (ad && ad.alerts) || [];
        _ovLastHistory = (hd && hd.alerts) || [];
        _renderNocWidgets(servers, counts, _ovLastAlerts, _ovLastHistory);
        _renderNetdataPanels(servers, counts, _ovLastAlerts, _ovLastHistory);
        if (ov) {
          _ovLastFleetSeries = ov;
          _renderOverviewLineCharts(ov);
        }
        _saveOvSnapshot();
      });
    } else {
      alertsPromise.then((ad) => {
        _ovLastAlerts = (ad && ad.alerts) || _ovLastAlerts;
        _renderNocWidgets(servers, counts, _ovLastAlerts, _ovLastHistory);
        _renderNetdataPanels(servers, counts, _ovLastAlerts, _ovLastHistory);
        if (_ovLastFleetSeries && !$("ov-line-fleet")?.children.length) {
          _renderOverviewLineCharts(_ovLastFleetSeries);
        }
        _saveOvSnapshot();
      });
    }

    // Locations / Rooms Pie (rebuild only when counts change)
    const locSig = JSON.stringify(roomCounts);
    if (force || locSig !== _ovPieLocSig) {
      _ovPieLocSig = locSig;
      const locColors = ["#667eea", "#06b6d4", "#10b981", "#f59e0b", "#a78bfa", "#f97316", "#ec4899"];
      _renderPieChart(
        "ov-pie-locations",
        "Location",
        Object.entries(roomCounts).map(([k, v], i) => ({ name: k, y: v, color: locColors[i % locColors.length] })),
      );
    }
  };

  function _renderOverviewLineCharts(ov) {
    if (!ov) return;
    const fs = ov.fleet_series || [];
    _renderLineChart("ov-line-fleet", [
      { name: "Avg CPU %", color: "#667eea", data: fs.map((p) => [p.ts, p.cpu]).filter((x) => x[1] != null) },
      { name: "Avg Memory %", color: "#06b6d4", data: fs.map((p) => [p.ts, p.memory]).filter((x) => x[1] != null) },
      { name: "Avg Storage %", color: "#10b981", data: fs.map((p) => [p.ts, p.storage]).filter((x) => x[1] != null) },
    ]);

    const per = ov.per_server_series || {};
    const srvColors = ["#667eea", "#10b981", "#f59e0b", "#06b6d4", "#ef4444", "#a78bfa", "#f97316", "#84cc16"];
    const srvSeries = Object.entries(per).map(([name, pts], idx) => ({
      name,
      color: srvColors[idx % srvColors.length],
      data: pts.map((p) => [p.ts, p.cpu]).filter((x) => x[1] != null),
    }));
    _renderLineChart("ov-line-servers", srvSeries);
  }

  /* ═══════════════════════════════════════════════════════════════
     8. INIT & EVENTS
  ═══════════════════════════════════════════════════════════════ */
  document.addEventListener("DOMContentLoaded", () => {
    loadPresets(true);

    document.querySelectorAll('.nav-item[data-page="overview"]').forEach((el) => {
      el.addEventListener("click", () => loadFleetOverview());
    });
    document.querySelectorAll('.nav-item[data-page="custom-view"]').forEach((el) => {
      el.addEventListener("click", () => loadCustomView());
    });

    document.querySelectorAll('.nav-item[data-page="mounts"]').forEach((el) => {
      el.addEventListener("click", () => loadMountsPortal());
    });
    document.querySelectorAll('.nav-item[data-page="diagnostics"]').forEach((el) => {
      el.addEventListener("click", () => loadDiagnosticsPage());
    });
    document.querySelectorAll('.nav-item[data-page="analytics"]').forEach((el) => {
      el.addEventListener("click", () => loadAnalyticsExtras());
    });
    document.querySelectorAll("#diag-subtabs .diag-subtab").forEach((btn) => {
      btn.addEventListener("click", () => loadDiagnosticsPage(btn.dataset.diag));
    });
    const dm = $("diag-output-modal");
    dm?.addEventListener("click", (e) => {
      if (e.target === dm) dm.style.display = "none";
    });
    const pm = $("presets-modal");
    pm?.addEventListener("click", (e) => {
      if (e.target === pm) closePresetsModal();
    });
    const pwrM = $("power-modal");
    pwrM?.addEventListener("click", (e) => {
      if (e.target === pwrM) closePowerControlModal();
    });
    const apiM = $("api-explorer-modal");
    apiM?.addEventListener("click", (e) => {
      if (e.target === apiM) closeApiExplorerModal();
    });
    $("api-req-method")?.addEventListener("change", () => {
      const wrap = $("api-req-body-wrap");
      const m = ($("api-req-method")?.value || "GET").toUpperCase();
      if (wrap) wrap.style.display = m === "POST" || m === "PUT" ? "block" : "none";
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && $("api-explorer-modal")?.style.display === "flex") {
        closeApiExplorerModal();
      }
    });
  });

  /* ═══════════════════════════════════════════════════════════════
     9. VOLUME DEDUPLICATION & CUSTOM MULTI-SERVER COMPARISON VIEW
  ═══════════════════════════════════════════════════════════════ */
  const PSEUDO_FSTYPES = new Set([
    "efivarfs", "tmpfs", "devtmpfs", "squashfs", "overlay", "proc", "sysfs",
    "devpts", "cgroup", "cgroup2", "pstore", "securityfs", "debugfs", "tracefs",
    "hugetlbfs", "mqueue", "fusectl", "configfs", "autofs", "nsfs", "binfmt_misc",
    "rpc_pipefs", "ramfs", "bpf", "selinuxfs",
  ]);
  const NET_FSTYPES = new Set(["nfs", "nfs4", "cifs", "smb3", "smbfs", "fuse.sshfs", "glusterfs", "ceph"]);

  function _isPseudoMount(p) {
    const fs = String(p.fstype || "").toLowerCase();
    const mp = String(p.mountpoint || "").toLowerCase();
    const dev = String(p.device || "").toLowerCase();
    if (PSEUDO_FSTYPES.has(fs) || PSEUDO_FSTYPES.has(dev)) return true;
    if (mp.startsWith("/sys") || mp.startsWith("/proc") || mp.startsWith("/dev") || mp.startsWith("/run/") || mp.startsWith("/snap/")) return true;
    if (typeof p.total === "number" && p.total > 0 && p.total < 50 * 1024 * 1024 && mp !== "/boot") return true;
    return false;
  }

  function _collectUniqueVolumes(servers, dedupeSharedAcrossHosts) {
    const vols = [];
    const perHostSeen = new Set();
    const sharedBySource = new Map();

    servers.forEach((s) => {
      if (s.status !== "online") return;
      const stList = Array.isArray(s.storage) && s.storage.length ? s.storage : null;
      const parts = stList || (typeof s.root_disk_percent === "number" ? [{ mountpoint: "/", device: "root", fstype: "ext4", percent: s.root_disk_percent }] : []);

      parts.forEach((p) => {
        if (typeof p.percent !== "number" || _isPseudoMount(p)) return;
        const mp = p.mountpoint || p.device || "/";
        const dev = p.device || mp;
        const fs = String(p.fstype || "").toLowerCase();

        const hostMpKey = `${s.agent_id}|mp|${mp}`;
        const hostDevKey = `${s.agent_id}|dev|${dev}`;
        if (perHostSeen.has(hostMpKey) || (dev !== "none" && perHostSeen.has(hostDevKey))) return;
        perHostSeen.add(hostMpKey);
        if (dev !== "none") perHostSeen.add(hostDevKey);

        const isNetSource = NET_FSTYPES.has(fs) || dev.startsWith("//") || /^[^/:\s]+:\//.test(dev);
        const isLoopbackNet = /^(\/\/(127\.0\.0\.1|localhost)\/|localhost:|127\.0\.0\.1:)/i.test(dev);

        if (dedupeSharedAcrossHosts && isNetSource && !isLoopbackNet) {
          const normSrc = dev.toLowerCase().replace(/\/+$/, "");
          if (sharedBySource.has(normSrc)) {
            const existing = sharedBySource.get(normSrc);
            if (!existing.hosts.includes(s.name)) {
              existing.hosts.push(s.name);
              existing.sharedCount = existing.hosts.length;
            }
            return;
          }
          const entry = {
            agentId: s.agent_id,
            server: s.name,
            hosts: [s.name],
            sharedCount: 1,
            vol: mp,
            device: dev,
            fstype: p.fstype || "",
            total: p.total,
            used: p.used,
            free: p.free,
            pct: p.percent,
            isNet: true,
          };
          sharedBySource.set(normSrc, entry);
          vols.push(entry);
          return;
        }

        vols.push({
          agentId: s.agent_id,
          server: s.name,
          hosts: [s.name],
          sharedCount: 1,
          vol: mp,
          device: dev,
          fstype: p.fstype || "",
          total: p.total,
          used: p.used,
          free: p.free,
          pct: p.percent,
          isNet: isNetSource,
        });
      });
    });
    return vols;
  }

  const CV_ENTITIES = [
    { id: "ram", label: "RAM / Memory", icon: "fa-memory" },
    { id: "cpu", label: "CPU & Load", icon: "fa-microchip" },
    { id: "storage", label: "Storage / Disks", icon: "fa-hdd" },
    { id: "mounts", label: "Mounts Health", icon: "fa-folder-open" },
    { id: "services", label: "Services", icon: "fa-cogs" },
    { id: "processes", label: "Top Processes", icon: "fa-th-list" },
    { id: "network", label: "Network / NICs", icon: "fa-network-wired" },
    { id: "hardware", label: "Hardware & Location", icon: "fa-server" },
  ];
  const CV_CHARTS = [
    { id: "line", label: "Line Chart", icon: "fa-chart-line" },
    { id: "column", label: "Column Chart", icon: "fa-chart-bar" },
    { id: "bar", label: "Horizontal Bar", icon: "fa-align-left" },
    { id: "pie", label: "Pie / Donut Chart", icon: "fa-chart-pie" },
    { id: "table", label: "Side-by-Side Table", icon: "fa-table" },
  ];
  const CV_STORAGE_KEY = "cv_saved_views_v3";
  let _cvWidgetSeq = 1;
  const _cvState = {
    selectedHosts: new Set(),
    selectedEntities: new Set(),
    selectedCharts: new Set(),
    builderLocked: false,
    canvasCols: "2",
    widgets: [], // [{ id, title, customTitle, colSpan, viewMode, items: [{ hostIds, entities, filter }] }]
    servicesCustomOnly: true,
    dragSrcIdx: null,
    procCache: {},
    fleetSeries: null,
  };

  function _cvReadSavedViews() {
    try {
      const raw = localStorage.getItem(CV_STORAGE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function _cvWriteSavedViews(list) {
    try {
      localStorage.setItem(CV_STORAGE_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  function _renderCvSavedBar() {
    const bar = $("cv-saved-bar");
    if (!bar) return;
    const saved = _cvReadSavedViews();
    if (!saved.length) {
      bar.innerHTML = `<span class="dim" style="font-size:11px"><i class="fas fa-info-circle"></i> Build widgets with <b>Apply</b>, drag one card onto another to <b>Merge</b>, then click <b>Save View</b> to keep your custom layout.</span>`;
      return;
    }
    bar.innerHTML =
      `<span class="cv-saved-lbl"><i class="fas fa-bookmark"></i> Saved Layouts:</span>` +
      saved
        .map(
          (v, idx) => `<div class="cv-saved-chip">
            <button type="button" class="cv-saved-load" onclick="applySavedCustomView(${idx})">${esc(v.name)} <span class="dim">(${(v.widgets || []).length} widgets)</span></button>
            <button type="button" class="cv-saved-del" onclick="deleteSavedCustomView(${idx})" title="Remove">&times;</button>
          </div>`,
        )
        .join("");
  }

  function _cvSyncBuilderLock() {
    const wrap = $("cv-builder-wrap");
    if (wrap) {
      wrap.classList.toggle("cv-locked", _cvState.builderLocked);
      wrap.querySelectorAll(".cv-ctrl, #cv-hosts-picker button, #cv-entities-picker button, #cv-charts-picker button").forEach((el) => {
        el.disabled = _cvState.builderLocked;
      });
    }
    const applyBtn = $("cv-apply-btn");
    const newBtn = $("cv-new-btn");
    const unlockBtn = $("cv-unlock-edit-btn");
    const st = $("cv-builder-status");
    if (applyBtn) {
      applyBtn.disabled = _cvState.builderLocked;
      applyBtn.style.display = _cvState.builderLocked ? "none" : "inline-flex";
    }
    if (newBtn) newBtn.style.display = _cvState.builderLocked ? "inline-flex" : "none";
    if (unlockBtn) unlockBtn.style.display = _cvState.builderLocked ? "inline-flex" : "none";
    if (st) {
      st.innerHTML = _cvState.builderLocked
        ? `<i class="fas fa-lock" style="color:var(--success)"></i> <b>Applied &amp; Locked</b> — Click <b>+ Add Another Widget</b> to configure a new card, or drag cards below to reorder &amp; merge.`
        : `<i class="fas fa-sliders-h"></i> Choose Hosts, Entities, and Chart/Table view above, then click <b>Apply</b>.`;
    }
  }

  function _cvAutoTitle(items, viewMode) {
    const hostNames = [];
    const entLabels = [];
    const allServers = window.currentServersData || [];
    const srvById = {};
    allServers.forEach((s) => { srvById[s.agent_id] = s.name; });
    items.forEach((it) => {
      (it.hostIds || []).forEach((id) => {
        const n = srvById[id] || id;
        if (!hostNames.includes(n)) hostNames.push(n);
      });
      (it.entities || []).forEach((eid) => {
        const meta = CV_ENTITIES.find((x) => x.id === eid);
        const lbl = meta ? meta.label : eid;
        if (!entLabels.includes(lbl)) entLabels.push(lbl);
      });
    });
    const hStr = hostNames.length <= 2 ? hostNames.join(", ") : `${hostNames.length} Hosts`;
    const eStr = entLabels.length <= 2 ? entLabels.join(" + ") : `${entLabels.length} Entities`;
    const vMeta = CV_CHARTS.find((c) => c.id === viewMode);
    const mergedTag = items.length > 1 ? ` · Merged (${items.length})` : "";
    return `${eStr} — ${hStr}${vMeta ? ` (${vMeta.label})` : ""}${mergedTag}`;
  }

  window.cvApplyWidget = function () {
    const hosts = Array.from(_cvState.selectedHosts);
    const entities = Array.from(_cvState.selectedEntities);
    const charts = Array.from(_cvState.selectedCharts);
    if (!hosts.length || !entities.length || !charts.length) {
      if (typeof window.showToast === "function") {
        window.showToast("Please select at least 1 Host, 1 Entity, and 1 Chart / Table view before clicking Apply.", "warning");
      }
      return;
    }
    const filterTxt = ($("cv-entity-filter")?.value || "").trim();
    const customTitle = ($("cv-widget-title")?.value || "").trim();

    charts.forEach((chType) => {
      const item = { hostIds: hosts.slice(), entities: entities.slice(), filter: filterTxt };
      _cvState.widgets.push({
        id: `cvw_${_cvWidgetSeq++}`,
        title: customTitle || _cvAutoTitle([item], chType),
        customTitle: Boolean(customTitle),
        colSpan: chType === "table" ? 2 : 1,
        viewMode: chType,
        items: [item],
      });
    });

    _cvState.builderLocked = true;
    _cvSyncBuilderLock();
    window.loadCustomView();
    if (typeof window.showToast === "function") window.showToast(`Added ${charts.length} widget(s) to Custom View`, "success");
  };

  window.cvUnlockForAnother = function () {
    _cvState.builderLocked = false;
    _cvState.selectedHosts.clear();
    _cvState.selectedEntities.clear();
    _cvState.selectedCharts.clear();
    if ($("cv-entity-filter")) $("cv-entity-filter").value = "";
    if ($("cv-widget-title")) $("cv-widget-title").value = "";
    if ($("cv-host-search")) $("cv-host-search").value = "";
    window.renderCustomViewPickers();
    _cvSyncBuilderLock();
  };

  window.cvUnlockKeepSelections = function () {
    _cvState.builderLocked = false;
    _cvSyncBuilderLock();
  };

  window.cvSetCanvasCols = function (cols) {
    _cvState.canvasCols = String(cols || "2");
    const grid = $("cv-canvas");
    if (grid) {
      grid.className = `cv-canvas-grid cols-${_cvState.canvasCols}`;
    }
  };

  window.cvClearCanvas = function () {
    _cvState.widgets = [];
    _cvState.builderLocked = false;
    _cvSyncBuilderLock();
    window.renderCustomViewResults();
  };

  window.cvMergeWidgets = function (srcIdx, dstIdx) {
    if (srcIdx === dstIdx || srcIdx < 0 || dstIdx < 0) return;
    if (srcIdx >= _cvState.widgets.length || dstIdx >= _cvState.widgets.length) return;
    const src = _cvState.widgets[srcIdx];
    const dst = _cvState.widgets[dstIdx];
    if (!src || !dst) return;

    dst.items = [...dst.items, ...src.items];
    if (src.viewMode === "table" || dst.viewMode === "table") {
      dst.viewMode = "table";
      dst.colSpan = 2;
    } else if (src.viewMode !== dst.viewMode) {
      dst.colSpan = Math.max(dst.colSpan || 1, 2);
    }
    if (!dst.customTitle) dst.title = _cvAutoTitle(dst.items, dst.viewMode);
    _cvState.widgets.splice(srcIdx, 1);
    window.loadCustomView();
    if (typeof window.showToast === "function") window.showToast("Widgets merged! Side-by-side comparison updated.", "success");
  };

  window.cvUnmergeWidget = function (idx) {
    const w = _cvState.widgets[idx];
    if (!w || !w.items || w.items.length < 2) return;
    const splitCards = w.items.map((it) => ({
      id: `cvw_${_cvWidgetSeq++}`,
      title: _cvAutoTitle([it], w.viewMode),
      customTitle: false,
      colSpan: w.viewMode === "table" ? 2 : 1,
      viewMode: w.viewMode,
      items: [it],
    }));
    _cvState.widgets.splice(idx, 1, ...splitCards);
    window.loadCustomView();
  };

  window.cvMoveWidget = function (idx, delta) {
    const target = idx + delta;
    if (target < 0 || target >= _cvState.widgets.length) return;
    const tmp = _cvState.widgets[idx];
    _cvState.widgets[idx] = _cvState.widgets[target];
    _cvState.widgets[target] = tmp;
    window.renderCustomViewResults();
  };

  window.cvReorderWidget = function (srcIdx, insertAt) {
    if (srcIdx < 0 || srcIdx >= _cvState.widgets.length) return;
    const [moved] = _cvState.widgets.splice(srcIdx, 1);
    const dest = insertAt > srcIdx ? insertAt - 1 : insertAt;
    _cvState.widgets.splice(Math.max(0, Math.min(_cvState.widgets.length, dest)), 0, moved);
    window.renderCustomViewResults();
  };

  window.cvRemoveWidget = function (idx) {
    _cvState.widgets.splice(idx, 1);
    window.renderCustomViewResults();
  };

  window.cvToggleWidgetSpan = function (idx) {
    const w = _cvState.widgets[idx];
    if (!w) return;
    w.colSpan = w.colSpan >= 2 ? 1 : 2;
    window.renderCustomViewResults();
  };

  window.cvChangeWidgetViewMode = function (idx, newMode) {
    const w = _cvState.widgets[idx];
    if (!w) return;
    w.viewMode = newMode;
    if (newMode === "table") w.colSpan = 2;
    if (!w.customTitle) w.title = _cvAutoTitle(w.items, newMode);
    window.loadCustomView();
  };

  window.cvRenameWidget = function (idx) {
    const w = _cvState.widgets[idx];
    if (!w) return;
    const next = prompt("Widget Title:", w.title);
    if (next !== null && next.trim()) {
      w.title = next.trim();
      w.customTitle = true;
      window.renderCustomViewResults();
    }
  };

  // Drag & Drop handlers on Canvas cards & drop slots
  window.cvDragStart = function (idx, ev) {
    _cvState.dragSrcIdx = idx;
    if (ev && ev.dataTransfer) {
      ev.dataTransfer.effectAllowed = "move";
      ev.dataTransfer.setData("text/plain", String(idx));
    }
    ev?.currentTarget?.classList?.add("cv-dragging");
  };

  window.cvDragOverCard = function (idx, ev) {
    if (_cvState.dragSrcIdx === null || _cvState.dragSrcIdx === idx) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    ev.currentTarget.classList.add("cv-drop-merge");
  };

  window.cvDragLeaveCard = function (ev) {
    ev.currentTarget.classList.remove("cv-drop-merge");
  };

  window.cvDropOnCard = function (dstIdx, ev) {
    ev.preventDefault();
    ev.currentTarget.classList.remove("cv-drop-merge");
    const srcIdx = _cvState.dragSrcIdx;
    _cvState.dragSrcIdx = null;
    if (srcIdx !== null && srcIdx !== dstIdx) {
      window.cvMergeWidgets(srcIdx, dstIdx);
    }
  };

  window.cvDragOverSlot = function (ev) {
    if (_cvState.dragSrcIdx === null) return;
    ev.preventDefault();
    ev.currentTarget.classList.add("cv-slot-active");
  };

  window.cvDragLeaveSlot = function (ev) {
    ev.currentTarget.classList.remove("cv-slot-active");
  };

  window.cvDropOnSlot = function (slotIdx, ev) {
    ev.preventDefault();
    ev.currentTarget.classList.remove("cv-slot-active");
    const srcIdx = _cvState.dragSrcIdx;
    _cvState.dragSrcIdx = null;
    if (srcIdx !== null) window.cvReorderWidget(srcIdx, slotIdx);
  };

  window.cvDragEnd = function () {
    _cvState.dragSrcIdx = null;
    document.querySelectorAll(".cv-dragging,.cv-drop-merge,.cv-slot-active").forEach((el) => {
      el.classList.remove("cv-dragging", "cv-drop-merge", "cv-slot-active");
    });
  };

  window.saveCurrentCustomView = function () {
    if (!_cvState.widgets.length) {
      if (typeof window.showToast === "function") window.showToast("Add at least 1 widget to the canvas before saving.", "warning");
      return;
    }
    const name = prompt("Name for this Custom View layout:", `Custom Screen (${_cvState.widgets.length} widgets)`);
    if (!name || !name.trim()) return;
    const saved = _cvReadSavedViews();
    saved.unshift({
      name: name.trim(),
      canvasCols: _cvState.canvasCols,
      widgets: JSON.parse(JSON.stringify(_cvState.widgets)),
      created: Date.now(),
    });
    _cvWriteSavedViews(saved.slice(0, 12));
    _renderCvSavedBar();
    if (typeof window.showToast === "function") window.showToast("Saved Custom View layout", "success");
  };

  window.applySavedCustomView = function (idx) {
    const v = _cvReadSavedViews()[idx];
    if (!v) return;
    _cvState.canvasCols = v.canvasCols || "2";
    if ($("cv-canvas-cols")) $("cv-canvas-cols").value = _cvState.canvasCols;
    _cvState.widgets = JSON.parse(JSON.stringify(v.widgets || []));
    window.cvSetCanvasCols(_cvState.canvasCols);
    window.loadCustomView();
  };

  window.deleteSavedCustomView = function (idx) {
    const saved = _cvReadSavedViews();
    saved.splice(idx, 1);
    _cvWriteSavedViews(saved);
    _renderCvSavedBar();
  };

  window.cvSelectHosts = function (mode) {
    if (_cvState.builderLocked) return;
    const servers = window.currentServersData || [];
    _cvState.selectedHosts.clear();
    if (mode === "all") servers.forEach((s) => _cvState.selectedHosts.add(s.agent_id));
    else if (mode === "online") servers.filter((s) => s.status === "online").forEach((s) => _cvState.selectedHosts.add(s.agent_id));
    window.renderCustomViewPickers();
  };

  window.cvSelectEntities = function (mode) {
    if (_cvState.builderLocked) return;
    _cvState.selectedEntities.clear();
    if (mode === "all") CV_ENTITIES.forEach((e) => _cvState.selectedEntities.add(e.id));
    window.renderCustomViewPickers();
  };

  window.cvSelectCharts = function (mode) {
    if (_cvState.builderLocked) return;
    _cvState.selectedCharts.clear();
    if (mode === "all") CV_CHARTS.forEach((c) => _cvState.selectedCharts.add(c.id));
    window.renderCustomViewPickers();
  };

  window.cvToggleHost = function (agentId) {
    if (_cvState.builderLocked) return;
    if (_cvState.selectedHosts.has(agentId)) _cvState.selectedHosts.delete(agentId);
    else _cvState.selectedHosts.add(agentId);
    window.renderCustomViewPickers();
  };

  window.cvToggleEntity = function (entityId) {
    if (_cvState.builderLocked) return;
    if (_cvState.selectedEntities.has(entityId)) _cvState.selectedEntities.delete(entityId);
    else _cvState.selectedEntities.add(entityId);
    window.renderCustomViewPickers();
  };

  window.cvToggleChart = function (chartId) {
    if (_cvState.builderLocked) return;
    if (_cvState.selectedCharts.has(chartId)) _cvState.selectedCharts.delete(chartId);
    else _cvState.selectedCharts.add(chartId);
    window.renderCustomViewPickers();
  };

  window.cvSetServicesCustomOnly = function (flag) {
    _cvState.servicesCustomOnly = !!flag;
    window.renderCustomViewResults();
  };

  window.renderCustomViewPickers = function () {
    const servers = window.currentServersData || [];

    const grpSel = $("cv-group-filter");
    if (grpSel) {
      const cur = grpSel.value || "all";
      const groups = Array.from(new Set(servers.map((s) => (s.room_number ? `Room ${s.room_number}` : s.group || "default")))).sort();
      grpSel.innerHTML = `<option value="all">All Groups / Rooms</option>` + groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("");
      grpSel.value = groups.includes(cur) || cur === "all" ? cur : "all";
    }

    const q = ($("cv-host-search")?.value || "").trim().toLowerCase();
    const grpFilter = $("cv-group-filter")?.value || "all";
    const picker = $("cv-hosts-picker");
    if (picker) {
      const visible = servers.filter((s) => {
        const loc = s.room_number ? `Room ${s.room_number}` : s.group || "default";
        if (grpFilter !== "all" && loc !== grpFilter) return false;
        if (!q) return true;
        return `${s.name} ${s.ip || ""} ${s.room_number || ""} ${s.rack_number || ""} ${s.asset_id || ""} ${s.group || ""}`.toLowerCase().includes(q);
      });
      picker.innerHTML = visible.length
        ? visible
            .map((s) => {
              const sel = _cvState.selectedHosts.has(s.agent_id);
              const b = _serverHealthBucket(s);
              const cls = b === "Healthy" ? "ok" : b === "Warning" ? "warn" : b === "Pending" ? "muted" : "crit";
              const sub = [s.room_number ? `Rm ${s.room_number}` : "", s.rack_number ? `Rk ${s.rack_number}` : "", s.ip || ""].filter(Boolean).join(" · ");
              return `<button type="button" class="cv-host-chip ${sel ? "active" : ""}" onclick="cvToggleHost('${esc(s.agent_id)}')">
                <span class="ov-heat-dot ${cls}"></span>
                <span class="cv-chip-main"><b>${esc(s.name)}</b><small>${esc(sub || s.group || "")}</small></span>
                ${sel ? '<i class="fas fa-check cv-chip-chk"></i>' : ""}
              </button>`;
            })
            .join("")
        : `<div class="sess-empty">No hosts match filter.</div>`;
    }

    const entPicker = $("cv-entities-picker");
    if (entPicker) {
      entPicker.innerHTML = CV_ENTITIES.map((e) => {
        const sel = _cvState.selectedEntities.has(e.id);
        return `<button type="button" class="cv-entity-chip ${sel ? "active" : ""}" onclick="cvToggleEntity('${e.id}')">
          <i class="fas ${e.icon}"></i>
          <span>${esc(e.label)}</span>
        </button>`;
      }).join("");
    }

    const chPicker = $("cv-charts-picker");
    if (chPicker) {
      chPicker.innerHTML = CV_CHARTS.map((c) => {
        const sel = _cvState.selectedCharts.has(c.id);
        return `<button type="button" class="cv-entity-chip ${sel ? "active" : ""}" onclick="cvToggleChart('${c.id}')">
          <i class="fas ${c.icon}"></i>
          <span>${esc(c.label)}</span>
        </button>`;
      }).join("");
    }

    if ($("cv-host-count")) $("cv-host-count").textContent = `${_cvState.selectedHosts.size}/${servers.length}`;
    if ($("cv-entity-count")) $("cv-entity-count").textContent = `${_cvState.selectedEntities.size}/${CV_ENTITIES.length}`;
    if ($("cv-chart-count")) $("cv-chart-count").textContent = `${_cvState.selectedCharts.size}/${CV_CHARTS.length}`;
    _cvSyncBuilderLock();
  };

  function _cvIsCustomSvc(svc) {
    if (typeof window.isCustomServiceUnit === "function") return window.isCustomServiceUnit(svc);
    return !!svc.is_custom;
  }

  function _cvCollectWidgetScope(widget) {
    const allServers = window.currentServersData || [];
    const srvMap = {};
    allServers.forEach((s) => { srvMap[s.agent_id] = s; });

    const hostOrder = [];
    const entSet = new Set();
    const pairs = []; // exact item scopes
    const filters = [];

    (widget.items || []).forEach((it) => {
      const hs = (it.hostIds || []).map((id) => srvMap[id]).filter(Boolean);
      hs.forEach((s) => {
        if (!hostOrder.some((x) => x.agent_id === s.agent_id)) hostOrder.push(s);
      });
      (it.entities || []).forEach((e) => entSet.add(e));
      if (it.filter) filters.push(it.filter.toLowerCase());
      pairs.push({ servers: hs, entities: new Set(it.entities || []), filter: (it.filter || "").toLowerCase() });
    });

    return { servers: hostOrder, entities: entSet, pairs, filter: filters.join(" ") };
  }

  function _cvRenderWidgetChart(domId, widget) {
    const el = $(domId);
    if (!el || typeof Highcharts === "undefined") return;
    const scope = _cvCollectWidgetScope(widget);
    const { servers, entities, pairs } = scope;
    if (!servers.length) {
      el.innerHTML = `<div class="sess-empty">Selected host(s) not currently loaded.</div>`;
      return;
    }
    const palette = ["#667eea", "#06b6d4", "#10b981", "#f59e0b", "#ef4444", "#a78bfa", "#f97316", "#ec4899"];
    const mode = widget.viewMode || "column";

    if (mode === "line") {
      const seriesBySrv = _cvState.fleetSeries || {};
      const seriesList = [];
      const seenLine = new Set();
      let cIdx = 0;
      pairs.forEach((p) => {
        p.servers.forEach((s) => {
          p.entities.forEach((eid) => {
            const metricKey = eid === "ram" ? "memory" : eid === "storage" ? "storage" : eid === "cpu" ? "cpu" : null;
            if (!metricKey) return;
            const skey = `${s.name}|${metricKey}`;
            if (seenLine.has(skey)) return;
            seenLine.add(skey);
            const pts = seriesBySrv[s.name] || [];
            seriesList.push({
              name: `${s.name} · ${metricKey.toUpperCase()} %`,
              color: palette[cIdx++ % palette.length],
              data: pts.map((pt) => [pt.ts, pt[metricKey]]).filter((x) => x[1] != null),
            });
          });
        });
      });
      if (!seriesList.length) {
        el.innerHTML = `<div class="sess-empty">Line Chart supports time-series metrics (CPU, RAM, Storage). Switch view to Bar/Pie/Side-by-Side Table for other entities.</div>`;
        return;
      }
      _renderLineChart(domId, seriesList, "%");
      return;
    }

    if (mode === "pie") {
      const piePts = [];
      let pIdx = 0;
      if (entities.has("ram")) {
        if (servers.length === 1 && entities.size === 1) {
          const m = servers[0].memory || {};
          const usedGb = Number(((m.used || 0) / 1073741824).toFixed(2));
          const freeGb = Number(((m.available || m.free || Math.max(0, (m.total || 0) - (m.used || 0))) / 1073741824).toFixed(2));
          piePts.push({ name: `${servers[0].name} RAM Used (GB)`, y: usedGb, color: "#06b6d4" });
          piePts.push({ name: `${servers[0].name} RAM Free (GB)`, y: freeGb, color: "#10b981" });
        } else {
          servers.forEach((s) => {
            const pct = s.memory ? Number((s.memory.percent ?? s.memory.usage_percent) || 0) : 0;
            piePts.push({ name: `${s.name} RAM %`, y: Number(pct.toFixed(1)), color: palette[pIdx++ % palette.length] });
          });
        }
      }
      if (entities.has("cpu")) {
        servers.forEach((s) => {
          piePts.push({ name: `${s.name} CPU %`, y: Number((s.cpu || 0).toFixed(1)), color: palette[pIdx++ % palette.length] });
        });
      }
      if (entities.has("storage")) {
        const vols = _collectUniqueVolumes(servers, false).filter((v) => !scope.filter || `${v.server} ${v.vol}`.toLowerCase().includes(scope.filter));
        vols.slice(0, 8).forEach((v) => {
          piePts.push({ name: `${v.server}:${v.vol}`, y: Number(v.pct.toFixed(1)), color: palette[pIdx++ % palette.length] });
        });
      }
      if (entities.has("mounts")) {
        let h = 0, w = 0, cr = 0;
        servers.forEach((s) => { const ms = s.mounts_summary || {}; h += ms.healthy || 0; w += ms.warning || 0; cr += (ms.stale || 0) + (ms.unmounted || 0); });
        if (h) piePts.push({ name: "Healthy Mounts", y: h, color: "#10b981" });
        if (w) piePts.push({ name: "Warning Mounts", y: w, color: "#f59e0b" });
        if (cr) piePts.push({ name: "Critical Mounts", y: cr, color: "#ef4444" });
      }
      if (entities.has("services")) {
        let cust = 0, act = 0, fail = 0;
        servers.forEach((s) => {
          ((_cvState.procCache[s.agent_id]?.services) || []).forEach((x) => {
            if (_cvIsCustomSvc(x)) cust++;
            if (x.active === "failed") fail++;
            else if (x.active === "active") act++;
          });
        });
        if (cust) piePts.push({ name: "Custom Services", y: cust, color: "#667eea" });
        if (act) piePts.push({ name: "Active Services", y: act, color: "#10b981" });
        if (fail) piePts.push({ name: "Failed Services", y: fail, color: "#ef4444" });
      }
      if (entities.has("network")) {
        servers.forEach((s) => {
          const tot = (s.network_stats || []).filter((n) => n.name !== "lo").reduce((a, n) => a + (n.bytes_recv || 0) + (n.bytes_sent || 0), 0);
          piePts.push({ name: `${s.name} Net (GB)`, y: Number((tot / 1073741824).toFixed(2)), color: palette[pIdx++ % palette.length] });
        });
      }
      if (!piePts.length) {
        el.innerHTML = `<div class="sess-empty">No numeric pie values for selected entities.</div>`;
        return;
      }
      _renderPieChart(domId, widget.title || "Custom Pie", piePts, null, { height: 260 });
      return;
    }

    // "column" or "bar" — combines ALL merged entities/hosts on one chart!
    const hcType = mode === "bar" ? "bar" : "column";
    const cats = servers.map((s) => s.name);
    const series = [];
    if (entities.has("cpu")) {
      series.push({ name: "CPU %", color: "#667eea", data: servers.map((s) => Number((s.cpu || 0).toFixed(1))) });
    }
    if (entities.has("ram")) {
      series.push({ name: "RAM %", color: "#06b6d4", data: servers.map((s) => Number(((s.memory && (s.memory.percent ?? s.memory.usage_percent)) || 0).toFixed(1))) });
    }
    if (entities.has("storage")) {
      series.push({ name: "Root Disk %", color: "#10b981", data: servers.map((s) => Number((s.root_disk_percent || 0).toFixed(1))) });
    }
    if (entities.has("mounts")) {
      series.push({ name: "Healthy Mounts", color: "#22c55e", data: servers.map((s) => (s.mounts_summary && s.mounts_summary.healthy) || 0) });
      series.push({ name: "Bad Mounts", color: "#ef4444", data: servers.map((s) => { const m = s.mounts_summary || {}; return (m.stale || 0) + (m.unmounted || 0) + (m.warning || 0); }) });
    }
    if (entities.has("services")) {
      series.push({ name: "Custom Svcs", color: "#a78bfa", data: servers.map((s) => ((_cvState.procCache[s.agent_id]?.services) || []).filter(_cvIsCustomSvc).length) });
      series.push({ name: "Failed Svcs", color: "#ef4444", data: servers.map((s) => ((_cvState.procCache[s.agent_id]?.services) || []).filter((x) => x.active === "failed").length) });
    }
    if (entities.has("network")) {
      series.push({ name: "Net RX (GB)", color: "#38bdf8", data: servers.map((s) => Number(((s.network_stats || []).filter((n) => n.name !== "lo").reduce((a, n) => a + (n.bytes_recv || 0), 0) / 1073741824).toFixed(2))) });
      series.push({ name: "Net TX (GB)", color: "#f59e0b", data: servers.map((s) => Number(((s.network_stats || []).filter((n) => n.name !== "lo").reduce((a, n) => a + (n.bytes_sent || 0), 0) / 1073741824).toFixed(2))) });
    }
    if (!series.length) {
      el.innerHTML = `<div class="sess-empty">Switch to Side-by-Side Table to inspect tabular entities (Processes / Hardware).</div>`;
      return;
    }

    Highcharts.chart(domId, {
      chart: { type: hcType, backgroundColor: "transparent", height: 260, animation: false },
      title: { text: null },
      credits: { enabled: false },
      xAxis: {
        categories: cats,
        lineColor: "var(--border,#334155)",
        labels: { style: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px", fontWeight: "600" } },
      },
      yAxis: {
        min: 0,
        title: { text: null },
        gridLineColor: "var(--border,#1e293b)",
        labels: { style: { color: "var(--text-muted,#94a3b8)", fontSize: "10px" } },
      },
      legend: { itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px" } },
      tooltip: { shared: true, backgroundColor: "#1e293b", borderColor: "#334155", style: { color: "#e2e8f0" } },
      plotOptions: { series: { borderWidth: 0, borderRadius: 4 } },
      series,
    });
  }

  function _cvRenderSideBySideTableHTML(widget) {
    const scope = _cvCollectWidgetScope(widget);
    const { servers, entities, filter } = scope;
    if (!servers.length) return `<div class="sess-empty">No selected hosts loaded.</div>`;

    const matrixRows = [];
    const addRow = (group, label, cellFn) => {
      matrixRows.push(`<tr>
        <td class="cv-m-group">${esc(group)}</td>
        <td class="cv-m-label"><b>${esc(label)}</b></td>
        ${servers.map((s) => `<td>${cellFn(s)}</td>`).join("")}
      </tr>`);
    };

    if (entities.has("cpu")) {
      addRow("CPU", "CPU Usage %", (s) => _miniProgBar(typeof s.cpu === "number" ? s.cpu : null, 75, 90));
      addRow("CPU", "Load Avg (1m / 5m / 15m)", (s) => {
        const l = s.load_average || {};
        return typeof l.load_1min === "number" ? `<span class="mono">${l.load_1min.toFixed(2)} / ${(l.load_5min || 0).toFixed(2)} / ${(l.load_15min || 0).toFixed(2)}</span>` : "—";
      });
      addRow("CPU", "Uptime", (s) => `<span class="mono dim">${esc(s.uptime || "—")}</span>`);
    }

    if (entities.has("ram")) {
      addRow("RAM", "Memory Usage %", (s) => {
        const p = s.memory && (s.memory.percent ?? s.memory.usage_percent);
        return _miniProgBar(typeof p === "number" ? p : null, 75, 90);
      });
      addRow("RAM", "Used / Total", (s) => {
        const m = s.memory || {};
        return m.total ? `<span class="mono">${fmtBytes(m.used || 0)} / ${fmtBytes(m.total)}</span>` : "—";
      });
      addRow("RAM", "Available", (s) => {
        const m = s.memory || {};
        const av = m.available ?? m.free;
        return av != null ? `<span class="mono">${fmtBytes(av)}</span>` : "—";
      });
      addRow("RAM", "Swap %", (s) => (s.memory && typeof s.memory.swap_percent === "number" ? `<span class="mono">${s.memory.swap_percent.toFixed(1)}%</span>` : "—"));
    }

    if (entities.has("storage")) {
      addRow("Storage", "Root Disk / %", (s) => _miniProgBar(typeof s.root_disk_percent === "number" ? s.root_disk_percent : null, 80, 95));
      const mpSet = new Set();
      const byHostMp = {};
      servers.forEach((s) => {
        byHostMp[s.agent_id] = {};
        const vols = _collectUniqueVolumes([s], false).filter((v) => !filter || `${v.vol} ${v.device}`.toLowerCase().includes(filter));
        vols.forEach((v) => {
          mpSet.add(v.vol);
          byHostMp[s.agent_id][v.vol] = v;
        });
      });
      Array.from(mpSet).slice(0, 12).forEach((mp) => {
        addRow("Storage", `Vol ${mp}`, (s) => {
          const v = byHostMp[s.agent_id][mp];
          if (!v) return `<span class="dim">—</span>`;
          return `<div style="cursor:pointer" onclick="openModal('${esc(s.agent_id)}','storage')">${_miniProgBar(v.pct, 75, 90)}<div class="dim mono" style="font-size:10px">${v.used ? fmtBytes(v.used) : ""} / ${v.total ? fmtBytes(v.total) : ""}</div></div>`;
        });
      });
    }

    if (entities.has("mounts")) {
      addRow("Mounts", "Mounts Health (OK/Total)", (s) => {
        const ms = s.mounts_summary || {};
        return ms.total ? `<span class="mnt-badge ${ms.healthy === ms.total ? "mnt-ok" : "mnt-warn"}">${ms.healthy}/${ms.total}</span>` : "—";
      });
      const mntSet = new Set();
      const byHostMnt = {};
      servers.forEach((s) => {
        byHostMnt[s.agent_id] = {};
        (s.network_mounts || []).forEach((m) => {
          const k = m.mountpoint || m.source || "";
          if (!k) return;
          if (filter && !`${k} ${m.source || ""} ${m.status || ""}`.toLowerCase().includes(filter)) return;
          mntSet.add(k);
          byHostMnt[s.agent_id][k] = m;
        });
      });
      Array.from(mntSet).slice(0, 10).forEach((mp) => {
        addRow("Mounts", `Mount ${mp}`, (s) => {
          const m = byHostMnt[s.agent_id][mp];
          if (!m) return `<span class="dim">—</span>`;
          const cls = m.status === "healthy" ? "mnt-ok" : m.status === "warning" ? "mnt-warn" : "mnt-crit";
          return `<span class="mnt-badge ${cls}" style="cursor:pointer" onclick="openModal('${esc(s.agent_id)}','mounts')">${esc(m.status)}${typeof m.latency_ms === "number" ? ` (${m.latency_ms.toFixed(0)}ms)` : ""}</span>`;
        });
      });
    }

    let svcToggleHtml = "";
    if (entities.has("services")) {
      svcToggleHtml = `<div style="display:flex;gap:6px;margin-bottom:8px;align-items:center">
        <span class="dim" style="font-size:11px">Services Mode:</span>
        <button type="button" class="log-sev-pill ${_cvState.servicesCustomOnly ? "active" : ""}" onclick="cvSetServicesCustomOnly(true)">Custom Services Only</button>
        <button type="button" class="log-sev-pill ${!_cvState.servicesCustomOnly ? "active" : ""}" onclick="cvSetServicesCustomOnly(false)">All (Custom Top)</button>
      </div>`;
      const unitMap = new Map();
      servers.forEach((s) => {
        const snap = _cvState.procCache[s.agent_id];
        const svcs = snap && Array.isArray(snap.services) ? snap.services : (s.failed_services || []);
        svcs.forEach((svc) => {
          const uname = svc.name || "";
          if (!uname) return;
          const isCust = _cvIsCustomSvc(svc);
          if (!filter && _cvState.servicesCustomOnly && !isCust) return;
          if (filter && !`${uname} ${svc.description || ""}`.toLowerCase().includes(filter)) return;
          if (!unitMap.has(uname)) unitMap.set(uname, { name: uname, isCust, byHost: {} });
          const u = unitMap.get(uname);
          if (isCust) u.isCust = true;
          u.byHost[s.agent_id] = svc;
        });
      });
      Array.from(unitMap.values())
        .sort((a, b) => (a.isCust === b.isCust ? 0 : a.isCust ? -1 : 1) || a.name.localeCompare(b.name))
        .slice(0, 25)
        .forEach((u) => {
          addRow(u.isCust ? "Custom Svc" : "Service", u.name, (s) => {
            const c = u.byHost[s.agent_id];
            if (!c) return `<span class="dim">—</span>`;
            const st = c.active || c.status || "unknown";
            const cls = st === "active" ? "mnt-ok" : st === "failed" ? "mnt-crit" : "mnt-muted";
            return `<span class="mnt-badge ${cls}" style="cursor:pointer" onclick="openModal('${esc(s.agent_id)}','services')">${esc(st)}</span>`;
          });
        });
    }

    if (entities.has("processes")) {
      addRow("Processes", "Top 3 CPU Processes", (s) => {
        const procs = (_cvState.procCache[s.agent_id]?.top_cpu_processes || []).slice(0, 3);
        if (!procs.length) return `<span class="dim">—</span>`;
        return procs.map((p) => `<div class="mono" style="font-size:11px"><b>${esc(p.name)}</b> (${(p.cpu || 0).toFixed(1)}%)</div>`).join("");
      });
    }

    if (entities.has("network")) {
      addRow("Network", "RX / TX / Errors (Non-LO)", (s) => {
        const nics = (s.network_stats || []).filter((n) => n.name && n.name !== "lo");
        if (!nics.length) return `<span class="dim">—</span>`;
        return nics.slice(0, 3).map((n) => {
          const errs = (n.errin || 0) + (n.errout || 0);
          return `<div class="mono" style="font-size:11px"><b>${esc(n.name)}</b>: ↓${fmtBytes(n.bytes_recv || 0)} ↑${fmtBytes(n.bytes_sent || 0)}${errs ? ` <span class="critical">(${errs} err)</span>` : ""}</div>`;
        }).join("");
      });
    }

    if (entities.has("hardware")) {
      addRow("Location", "Room / Rack / Asset ID", (s) => `<span class="mono">${esc([s.room_number || "—", s.rack_number || "—", s.asset_id || "—"].join(" / "))}</span>`);
      addRow("Hardware", "IP / Serial Number", (s) => `<span class="mono">${esc(s.ip || "—")} · ${esc(s.serial_number || "—")}</span>`);
      addRow("Hardware", "Max Sensor Temp", (s) => {
        const ts = (s.additional_params?.sensor_temps || []).map((t) => t.current).filter((v) => typeof v === "number");
        return ts.length ? `<span class="mono">${Math.max(...ts).toFixed(1)}°C</span>` : "—";
      });
    }

    return `${svcToggleHtml}<div class="proc-table-wrap"><table class="proc-table cv-sbs-table">
      <thead><tr><th>Entity</th><th>Metric / Item</th>${servers.map((s) => `<th style="cursor:pointer" onclick="openModal('${esc(s.agent_id)}','overview')"><i class="fas fa-server"></i> ${esc(s.name)} <small class="dim">(${esc(s.ip || "")})</small></th>`).join("")}</tr></thead>
      <tbody>${matrixRows.join("")}</tbody>
    </table></div>`;
  }

  window.renderCustomViewResults = function () {
    const canvas = $("cv-canvas");
    const hint = $("cv-canvas-hint");
    const cntLbl = $("cv-widget-count-lbl");
    if (!canvas) return;

    window.cvSetCanvasCols(_cvState.canvasCols);

    if (!_cvState.widgets.length) {
      if (hint) hint.style.display = "none";
      canvas.innerHTML = `<div class="chart-card cv-empty-canvas" style="grid-column:1 / -1">
        <i class="fas fa-layer-group" style="font-size:26px;color:var(--accent-light);margin-bottom:8px"></i>
        <div><b>Your Custom View Canvas is Empty</b></div>
        <div class="dim" style="font-size:12px;margin-top:4px">Select Hosts + Entities + Chart/Table Type above and click <b>Apply &amp; Add to Screen</b>. Then click <b>+ Add Another Widget</b> or drag widgets onto each other to merge!</div>
      </div>`;
      return;
    }

    if (hint) hint.style.display = "flex";
    if (cntLbl) cntLbl.textContent = `${_cvState.widgets.length} widget(s) on canvas`;

    const parts = [];
    _cvState.widgets.forEach((w, idx) => {
      const spanClass = w.colSpan >= 2 ? "cv-span-2" : "";
      const isMerged = (w.items || []).length > 1;
      parts.push(`
        <div class="chart-card cv-widget-card ${spanClass} ${isMerged ? "cv-merged-card" : ""}"
             draggable="true"
             data-widx="${idx}"
             ondragstart="cvDragStart(${idx}, event)"
             ondragover="cvDragOverCard(${idx}, event)"
             ondragleave="cvDragLeaveCard(event)"
             ondrop="cvDropOnCard(${idx}, event)"
             ondragend="cvDragEnd(event)">
          <div class="cv-reorder-tab"
               ondragover="event.stopPropagation();cvDragOverSlot(event)"
               ondragleave="event.stopPropagation();cvDragLeaveSlot(event)"
               ondrop="event.stopPropagation();cvDropOnSlot(${idx}, event)"
               title="Drop here to place widget before this card">
            <i class="fas fa-arrow-circle-down"></i> Place Here
          </div>
          <div class="cv-merge-overlay"><i class="fas fa-object-group"></i> Drop here to MERGE into "${esc(w.title)}"</div>
          <div class="cv-widget-head">
            <span class="cv-drag-handle" title="Drag onto another widget to merge, or onto 'Place Here' strip to reorder"><i class="fas fa-grip-vertical"></i></span>
            <h4 class="cv-widget-title" onclick="cvRenameWidget(${idx})" title="Click to rename">${esc(w.title)}</h4>
            ${isMerged ? `<span class="mnt-badge mnt-ok">Merged (${w.items.length})</span>` : ""}
            <div class="cv-widget-controls" onmousedown="event.stopPropagation()">
              <select class="cv-mode-sel" onchange="cvChangeWidgetViewMode(${idx}, this.value)" title="Switch visualization">
                ${CV_CHARTS.map((c) => `<option value="${c.id}" ${w.viewMode === c.id ? "selected" : ""}>${esc(c.label)}</option>`).join("")}
              </select>
              ${isMerged ? `<button type="button" class="btn-secondary btn-xs" onclick="cvUnmergeWidget(${idx})" title="Split merged widgets back apart"><i class="fas fa-object-ungroup"></i></button>` : ""}
              <button type="button" class="btn-secondary btn-xs" onclick="cvMoveWidget(${idx}, -1)" title="Move Left / Up" ${idx === 0 ? "disabled" : ""}><i class="fas fa-chevron-left"></i></button>
              <button type="button" class="btn-secondary btn-xs" onclick="cvMoveWidget(${idx}, 1)" title="Move Right / Down" ${idx === _cvState.widgets.length - 1 ? "disabled" : ""}><i class="fas fa-chevron-right"></i></button>
              <button type="button" class="btn-secondary btn-xs" onclick="cvToggleWidgetSpan(${idx})" title="Toggle Normal / Full Width"><i class="fas fa-${w.colSpan >= 2 ? "compress-alt" : "expand-alt"}"></i></button>
              <button type="button" class="btn-danger btn-xs" onclick="cvRemoveWidget(${idx})" title="Remove widget">&times;</button>
            </div>
          </div>
          <div class="cv-widget-body">
            ${w.viewMode === "table" ? _cvRenderSideBySideTableHTML(w) : `<div id="cv-wchart-${w.id}" style="height:260px"></div>`}
          </div>
        </div>`);
    });

    canvas.innerHTML = parts.join("");

    _cvState.widgets.forEach((w) => {
      if (w.viewMode !== "table") {
        _cvRenderWidgetChart(`cv-wchart-${w.id}`, w);
      }
    });
  };

  window.loadCustomView = function () {
    if (!$("custom-view-page")) return;
    _renderCvSavedBar();
    window.renderCustomViewPickers();
    window.renderCustomViewResults();

    const allServers = window.currentServersData || [];
    const neededHostIds = new Set();
    let needsTrend = false;
    let needsProc = false;
    _cvState.widgets.forEach((w) => {
      if (w.viewMode === "line") needsTrend = true;
      (w.items || []).forEach((it) => {
        (it.hostIds || []).forEach((id) => neededHostIds.add(id));
        if ((it.entities || []).some((e) => e === "services" || e === "processes")) needsProc = true;
      });
    });

    const targetServers = allServers.filter((s) => neededHostIds.has(s.agent_id));
    if (targetServers.length && needsTrend) {
      const hours = parseInt($("cv-hours")?.value || "24", 10);
      const qs = new URLSearchParams({ hours: String(hours) });
      targetServers.forEach((s) => qs.append("agent_ids", s.agent_id));
      fetch(`${API_BASE}/server_monitor/api/fleet/overview?${qs.toString()}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((ov) => {
          _cvState.fleetSeries = ov.per_server_series || {};
          window.renderCustomViewResults();
        })
        .catch(() => {});
    }

    if (targetServers.length && needsProc) {
      const needFetch = targetServers.filter((s) => !_cvState.procCache[s.agent_id]);
      if (needFetch.length) {
        Promise.all(
          needFetch.map((s) =>
            fetch(`${API_BASE}/server_monitor/api/server/processes?server=${encodeURIComponent(s.name)}`, { cache: "no-store" })
              .then((r) => r.json())
              .then((d) => {
                _cvState.procCache[s.agent_id] = d;
              })
              .catch(() => {}),
          ),
        ).then(() => window.renderCustomViewResults());
      }
    }
  };

  /* ═══════════════════════════════════════════════════════════════
     10. API EXPLORER & INTERACTIVE TEST CASES
  ═══════════════════════════════════════════════════════════════ */
  let _apiEndpoints = [];
  let _apiSelectedIdx = 0;
  let _apiActiveExpect = null;
  let _apiMethodFilter = "ALL";
  let _apiLastRawResponse = "";
  let _apiReqHistory = [];

  function _apiSampleContext() {
    const list = window.currentServersData || [];
    const chosenId = $("api-exp-host")?.value || "";
    const chosen = chosenId ? list.find((s) => s.agent_id === chosenId) : null;
    const online = chosen || list.find((s) => s.status === "online") || list[0];
    const other = list.find((s) => s && online && s.agent_id !== online.agent_id) || online;
    return {
      serverName: online ? online.name : "V1C1",
      agentId: online ? online.agent_id : "",
      secondName: other ? other.name : "V1C2",
    };
  }

  function _apiPopulateHostSelect() {
    const sel = $("api-exp-host");
    if (!sel) return;
    const list = window.currentServersData || [];
    const cur = sel.value;
    if (!list.length) {
      sel.innerHTML = `<option value="">Auto Host</option>`;
      return;
    }
    sel.innerHTML = list
      .map((s) => `<option value="${esc(s.agent_id)}" ${s.agent_id === cur ? "selected" : ""}>${esc(s.name)} (${esc(s.ip || s.status || "")})</option>`)
      .join("");
    if (!sel.value) {
      const def = list.find((s) => s.status === "online") || list[0];
      if (def) sel.value = def.agent_id;
    }
  }

  function _apiHighlightJson(str) {
    const safe = String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return safe.replace(
      /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
      (m) => {
        let cls = "api-jn";
        if (/^"/.test(m)) cls = /:$/.test(m) ? "api-jk" : "api-js";
        else if (/true|false/.test(m)) cls = "api-jb";
        else if (/null/.test(m)) cls = "api-jnull";
        return `<span class="${cls}">${m}</span>`;
      },
    );
  }

  function _apiBuildTestCases(ep) {
    const ctx = _apiSampleContext();
    const path = (ep.url || "").split("?")[0];
    const encName = encodeURIComponent(ctx.serverName);
    const encSecond = encodeURIComponent(ctx.secondName);

    const presetsMap = {
      "/server_monitor/api/status": [
        { name: "All visible servers + telemetry", method: "GET", url: "/server_monitor/api/status", safe: true, expectStatus: 200, expectKeys: ["servers"] },
        { name: "Include offline/all summary", method: "GET", url: "/server_monitor/api/status", safe: true, expectStatus: 200, expectKeys: ["servers"] },
      ],
      "/server_monitor/api/fleet/overview": [
        { name: "Last 24h fleet & per-server series", method: "GET", url: "/server_monitor/api/fleet/overview?hours=24", safe: true, expectStatus: 200, expectKeys: ["fleet_series", "per_server_series"] },
        { name: "Last 7d (168h) overview", method: "GET", url: "/server_monitor/api/fleet/overview?hours=168", safe: true, expectStatus: 200, expectKeys: ["fleet_series"] },
      ],
      "/server_monitor/api/agents": [
        { name: "List registered agents", method: "GET", url: "/server_monitor/api/agents", safe: true, expectStatus: 200, expectKeys: ["agents"] },
        { name: "Include hidden agents", method: "GET", url: "/server_monitor/api/agents?include_hidden=1", safe: true, expectStatus: 200, expectKeys: ["agents"] },
      ],
      "/server_monitor/api/agents/<agent_id>/update": [
        {
          name: "Update metadata (dry template)",
          method: "POST",
          url: `/server_monitor/api/agents/${ctx.agentId || "<agent_id>"}/update`,
          body: { room_number: "DC-1", rack_number: "R04", asset_id: "SRV-101" },
          safe: false,
          expectStatus: 200,
          expectKeys: ["success"],
        },
      ],
      "/server_monitor/api/alerts": [
        { name: "Active threshold alerts", method: "GET", url: "/server_monitor/api/alerts", safe: true, expectStatus: 200, expectKeys: ["alerts", "total_servers"] },
      ],
      "/server_monitor/api/server_metrics_history": [
        { name: `24h history (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/server_metrics_history?server=${encName}&days=1`, safe: true, expectStatus: 200, expectKeys: ["metrics"] },
        { name: `7d history (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/server_metrics_history?server=${encName}&days=7`, safe: true, expectStatus: 200, expectKeys: ["metrics"] },
      ],
      "/server_monitor/api/server_comparison": [
        { name: `Compare ${ctx.serverName} vs ${ctx.secondName}`, method: "GET", url: `/server_monitor/api/server_comparison?servers=${encName}&servers=${encSecond}&days=1`, safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/server_health_score": [
        { name: "Fleet 7-day health scores", method: "GET", url: "/server_monitor/api/server_health_score?days=7", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/alert_history": [
        { name: "Last 7 days alert history", method: "GET", url: "/server_monitor/api/alert_history?days=7", safe: true, expectStatus: 200, expectKeys: ["alerts", "summary"] },
      ],
      "/server_monitor/api/alert_trends": [
        { name: "30-day alert trend", method: "GET", url: "/server_monitor/api/alert_trends?days=30", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/server/temperatures": [
        { name: "Current hardware & disk sensors", method: "GET", url: "/server_monitor/api/server/temperatures", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/analytics/room_temperatures": [
        { name: "Full History (Archive + Live)", method: "GET", url: "/server_monitor/api/analytics/room_temperatures?hours=0", safe: true, expectStatus: 200, expectKeys: ["rooms", "time_series_by_room"] },
        { name: "24h room & rack thermal analytics", method: "GET", url: "/server_monitor/api/analytics/room_temperatures?hours=24", safe: true, expectStatus: 200, expectKeys: ["rooms", "time_series_by_room"] },
      ],
      "/server_monitor/api/server/temperature_history": [
        { name: "7d IPMI inlet temperature log", method: "GET", url: "/server_monitor/api/server/temperature_history?days=7", safe: true, expectStatus: 200, expectKeys: ["history"] },
      ],
      "/server_monitor/api/gpu/overview": [
        { name: "Fleet GPU inventory & VRAM", method: "GET", url: "/server_monitor/api/gpu/overview", safe: true, expectStatus: 200, expectKeys: ["gpu_servers", "total_gpus"] },
      ],
      "/server_monitor/api/servers/list": [
        { name: "Compact registered servers", method: "GET", url: "/server_monitor/api/servers/list", safe: true, expectStatus: 200, expectKeys: ["servers"] },
      ],
      "/server_monitor/api/agents/<agent_id>/latest": [
        { name: `Latest metrics (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/agents/${encodeURIComponent(ctx.agentId || "unknown")}/latest`, safe: Boolean(ctx.agentId), expectStatus: 200, expectKeys: ["metrics"] },
      ],
      "/server_monitor/api/agents/<agent_id>/history": [
        { name: `24h history (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/agents/${encodeURIComponent(ctx.agentId || "unknown")}/history?hours=24`, safe: Boolean(ctx.agentId), expectStatus: 200, expectKeys: ["history"] },
        { name: `Full history (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/agents/${encodeURIComponent(ctx.agentId || "unknown")}/history?hours=0`, safe: Boolean(ctx.agentId), expectStatus: 200, expectKeys: ["history"] },
      ],
      "/server_monitor/api/servers/<agent_id>/service-stacks": [
        { name: `Service stacks (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/servers/${encodeURIComponent(ctx.agentId || "unknown")}/service-stacks`, safe: Boolean(ctx.agentId), expectStatus: 200, expectKeys: ["stacks"] },
      ],
      "/server_monitor/api/live_mounts": [
        { name: "Live mount points summary", method: "GET", url: "/server_monitor/api/live_mounts", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/mount/automount-schedule": [
        { name: "Read daily auto-mount schedule", method: "GET", url: "/server_monitor/api/mount/automount-schedule", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/time": [
        { name: "Server UTC clock", method: "GET", url: "/server_monitor/api/time", safe: true, expectStatus: 200, expectKeys: ["timestamp"] },
      ],
      "/server_monitor/api/server/processes": [
        { name: `Processes & services (${ctx.serverName})`, method: "GET", url: `/server_monitor/api/server/processes?server=${encName}`, safe: true, expectStatus: 200, expectKeys: ["services", "top_cpu_processes"] },
      ],
      "/server_monitor/api/mounts/state": [
        { name: "Global mounts KPIs & state", method: "GET", url: "/server_monitor/api/mounts/state", safe: true, expectStatus: 200, expectKeys: ["analytics", "servers"] },
      ],
      "/server_monitor/api/service-stacks": [
        { name: "Fleet service-wise & server-wise stacks", method: "GET", url: "/server_monitor/api/service-stacks", safe: true, expectStatus: 200, expectKeys: ["summary", "services_index", "servers"] },
      ],
      "/server_monitor/api/crashes": [
        { name: "Outages & crash events", method: "GET", url: "/server_monitor/api/crashes", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/user_tracking": [
        { name: "SSH user tracking summary", method: "GET", url: "/server_monitor/api/user_tracking", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/presets": ep.method === "GET"
        ? [{ name: "List my personal presets", method: "GET", url: "/server_monitor/api/presets", safe: true, expectStatus: 200, expectKeys: ["presets"] }]
        : [
            {
              name: "Validation check (empty name -> 400)",
              method: "POST",
              url: "/server_monitor/api/presets",
              body: { name: "", server_ids: [] },
              safe: true,
              expectStatus: 400,
              expectKeys: ["error"],
            },
            {
              name: "Create sample preset (writes DB)",
              method: "POST",
              url: "/server_monitor/api/presets",
              body: { name: "API Test Preset", server_ids: ctx.agentId ? [ctx.agentId] : [], sections: ["dashboard", "mounts"], landing_page: "overview", is_default: false },
              safe: false,
              expectStatus: 201,
              expectKeys: ["success", "preset"],
            },
          ],
      "/server_monitor/api/power/config": [
        { name: "Check configured admin ID", method: "GET", url: "/server_monitor/api/power/config", safe: true, expectStatus: 200, expectKeys: ["admin_id"] },
      ],
      "/server_monitor/api/power/execute": [
        {
          name: "Auth guard test (invalid pass -> 403)",
          method: "POST",
          url: "/server_monitor/api/power/execute",
          body: { agent_ids: ctx.agentId ? [ctx.agentId] : ["missing"], action: "reboot", admin_id: "invalid", admin_password: "wrong" },
          safe: true,
          expectStatus: 403,
          expectKeys: ["error"],
        },
        {
          name: "Reboot template (DO NOT run in prod unless intended)",
          method: "POST",
          url: "/server_monitor/api/power/execute",
          body: { agent_ids: ctx.agentId ? [ctx.agentId] : [], action: "reboot", admin_id: "admin", admin_password: "" },
          safe: false,
          expectStatus: 200,
        },
      ],
      "/server_monitor/api/audit_logs": [
        { name: "Latest 50 audit logs", method: "GET", url: "/server_monitor/api/audit_logs?limit=50", safe: true, expectStatus: 200, expectKeys: ["logs"] },
      ],
      "/server_monitor/api/archive/summary": [
        { name: "Archive & live DB summary", method: "GET", url: "/server_monitor/api/archive/summary", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/archive/view": [
        { name: "Last 7 days archived records", method: "GET", url: "/server_monitor/api/archive/view?days=7", safe: true, expectStatus: 200 },
      ],
      "/server_monitor/api/server_logs": [
        {
          name: `journalctl errors on ${ctx.serverName}`,
          method: "POST",
          url: "/server_monitor/api/server_logs",
          body: { server: ctx.serverName, source: "journalctl", priority: "err", lines: 50 },
          safe: true,
          expectStatus: 200,
        },
        {
          name: `dmesg kernel warnings on ${ctx.serverName}`,
          method: "POST",
          url: "/server_monitor/api/server_logs",
          body: { server: ctx.serverName, source: "dmesg", level: "err,warn", lines: 50 },
          safe: true,
          expectStatus: 200,
        },
      ],
    };

    if (presetsMap[path]) return presetsMap[path];
    const cleanUrl = (ep.url || "")
      .replace(/<name>/g, encName)
      .replace(/<name1>/g, encName)
      .replace(/<name2>/g, encSecond)
      .replace(/<agent_id>/g, encodeURIComponent(ctx.agentId || "unknown"));
    let bodyVal = ep.sample_body
      ? JSON.parse(
          JSON.stringify(ep.sample_body)
            .replace(/<agent_id>/g, ctx.agentId || "")
            .replace(/<name1>/g, ctx.serverName)
            .replace(/<name2>/g, ctx.secondName)
            .replace(/<name>/g, ctx.serverName),
        )
      : (ep.method === "POST" ? { server: ctx.serverName, agent_id: ctx.agentId } : undefined);
    const isSafe = typeof ep.safe === "boolean" ? ep.safe : ep.method === "GET";
    return [
      {
        name: `Default ${ep.method} test`,
        method: ep.method || "GET",
        url: cleanUrl,
        body: bodyVal,
        safe: isSafe && !cleanUrl.includes("<cmd_id>") && !cleanUrl.includes("export/csv"),
        expectStatus: 200,
      },
    ];
  }

  window.openApiExplorerModal = function () {
    const m = $("api-explorer-modal");
    if (!m) return;
    m.style.display = "flex";
    _apiPopulateHostSelect();
    const listEl = $("api-exp-list");
    if (listEl && !_apiEndpoints.length) {
      listEl.innerHTML = `<div class="sess-empty"><i class="fas fa-spinner fa-spin"></i> Loading API catalog…</div>`;
    }
    fetch(`${API_BASE}/server_monitor/api/endpoints_info?format=json`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        _apiEndpoints = d.endpoints || [];
        window.apiFilterEndpoints();
        if (_apiEndpoints.length) window.apiSelectEndpoint(Math.min(_apiSelectedIdx, _apiEndpoints.length - 1));
      })
      .catch((e) => {
        if (listEl) listEl.innerHTML = `<div class="sess-empty">Failed loading API catalog: ${esc(e.message)}</div>`;
      });
  };

  window.apiOnHostChange = function () {
    if (_apiEndpoints.length) window.apiSelectEndpoint(_apiSelectedIdx);
  };

  window.apiSetMethodFilter = function (method, btnEl) {
    _apiMethodFilter = method || "ALL";
    document.querySelectorAll("#api-exp-mfilters .api-mf").forEach((b) => b.classList.remove("active"));
    if (btnEl) btnEl.classList.add("active");
    window.apiFilterEndpoints();
  };

  window.apiToggleBodyEditor = function () {
    const m = ($("api-req-method")?.value || "GET").toUpperCase();
    const wrap = $("api-req-body-wrap");
    if (wrap) wrap.style.display = m === "POST" || m === "PUT" ? "block" : "none";
  };

  window.apiFormatBodyJson = function () {
    const ta = $("api-req-body");
    if (!ta) return;
    try {
      ta.value = JSON.stringify(JSON.parse(ta.value || "{}"), null, 2);
      if (typeof window.showToast === "function") window.showToast("Request JSON formatted", "success");
    } catch (e) {
      if (typeof window.showToast === "function") window.showToast(`Invalid JSON: ${e.message}`, "error");
    }
  };

  window.apiCopyUrl = function () {
    const u = ($("api-req-url")?.value || "").trim();
    if (!u) return;
    const full = `${location.origin}${u.startsWith("/") ? u : "/" + u}`;
    navigator.clipboard?.writeText(full);
    if (typeof window.showToast === "function") window.showToast("Full URL copied", "success");
  };

  window.apiCopyCurl = function () {
    const m = ($("api-req-method")?.value || "GET").toUpperCase();
    const u = ($("api-req-url")?.value || "").trim();
    const b = ($("api-req-body")?.value || "").trim();
    const full = `${location.origin}${u.startsWith("/") ? u : "/" + u}`;
    const cmd = (m === "POST" || m === "PUT") && b
      ? `curl -X ${m} -H 'Content-Type: application/json' -d '${b.replace(/'/g, "'\\''")}' '${full}'`
      : `curl -X ${m} '${full}'`;
    navigator.clipboard?.writeText(cmd);
    if (typeof window.showToast === "function") window.showToast("cURL command copied", "success");
  };

  window.apiCopyResponse = function () {
    const raw = _apiLastRawResponse || $("api-res-output")?.textContent || "";
    if (!raw) return;
    navigator.clipboard?.writeText(raw);
    if (typeof window.showToast === "function") window.showToast("Response copied", "success");
  };

  window.closeApiExplorerModal = function () {
    const m = $("api-explorer-modal");
    if (m) m.style.display = "none";
  };

  window.apiFilterEndpoints = function () {
    const listEl = $("api-exp-list");
    if (!listEl) return;
    const q = ($("api-exp-search")?.value || "").trim().toLowerCase();
    const groups = {};
    let visibleCnt = 0;
    _apiEndpoints.forEach((ep, idx) => {
      if (_apiMethodFilter !== "ALL" && ep.method !== _apiMethodFilter) return;
      const hay = `${ep.category} ${ep.method} ${ep.url} ${ep.description}`.toLowerCase();
      if (q && !hay.includes(q)) return;
      visibleCnt++;
      const cat = ep.category || "General";
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push({ ep, idx });
    });

    const cntEl = $("api-exp-count");
    if (cntEl) cntEl.textContent = `${visibleCnt}/${_apiEndpoints.length}`;

    const cats = Object.keys(groups);
    if (!cats.length) {
      listEl.innerHTML = `<div class="sess-empty">No endpoints match filter.</div>`;
      return;
    }
    listEl.innerHTML = cats
      .map(
        (cat) => `<div class="api-cat-group">
          <div class="api-cat-title"><span>${esc(cat)}</span><small>${groups[cat].length}</small></div>
          ${groups[cat]
            .map(
              ({ ep, idx }) => `<button type="button" class="api-ep-item ${idx === _apiSelectedIdx ? "active" : ""}" onclick="apiSelectEndpoint(${idx})">
                <span class="api-m-badge ${esc(ep.method)}">${esc(ep.method)}</span>
                <span class="api-ep-url mono">${esc(ep.url.replace(/^\/server_monitor/, ""))}</span>
                <span class="api-safe-dot ${ep.safe !== false ? "ok" : "mut"}" title="${ep.safe !== false ? "Safe read/probe" : "Mutating action"}"></span>
              </button>`,
            )
            .join("")}
        </div>`,
      )
      .join("");
  };

  window.apiSelectEndpoint = function (idx) {
    _apiSelectedIdx = idx;
    const ep = _apiEndpoints[idx];
    if (!ep) return;
    window.apiFilterEndpoints();
    const tcs = _apiBuildTestCases(ep);
    const tcBox = $("api-tc-pills");
    if (tcBox) {
      tcBox.innerHTML = tcs
        .map(
          (tc, i) => `<button type="button" class="log-sev-pill ${i === 0 ? "active" : ""}" onclick="apiLoadTestCase(${idx},${i},this)">
            <i class="fas ${tc.safe ? "fa-check-circle" : "fa-bolt"}"></i> ${esc(tc.name)}
          </button>`,
        )
        .join("");
    }
    if (tcs[0]) window.apiLoadTestCase(idx, 0);
  };

  window.apiLoadTestCase = function (epIdx, tcIdx, btnEl) {
    const ep = _apiEndpoints[epIdx];
    if (!ep) return;
    const tcs = _apiBuildTestCases(ep);
    const tc = tcs[tcIdx];
    if (!tc) return;
    if (btnEl) {
      document.querySelectorAll("#api-tc-pills .log-sev-pill").forEach((b) => b.classList.remove("active"));
      btnEl.classList.add("active");
    }
    _apiActiveExpect = tc;
    if ($("api-req-method")) $("api-req-method").value = tc.method || ep.method || "GET";
    if ($("api-req-url")) $("api-req-url").value = tc.url || ep.url || "/";
    const m = ($("api-req-method")?.value || "GET").toUpperCase();
    const wrap = $("api-req-body-wrap");
    if (wrap) wrap.style.display = m === "POST" || m === "PUT" ? "block" : "none";
    if ($("api-req-body")) $("api-req-body").value = tc.body ? JSON.stringify(tc.body, null, 2) : "";
    const expEl = $("api-tc-expect");
    if (expEl) {
      const keysTxt = tc.expectKeys ? ` · Required keys: <code>${tc.expectKeys.join(", ")}</code>` : "";
      const warnTxt = tc.safe === false ? ` · <span style="color:var(--warning)">Modifies state / executes action</span>` : ` · <span style="color:var(--success)">Safe test</span>`;
      expEl.innerHTML = `<span>${esc(ep.description || "")}</span><div style="margin-top:4px;font-size:11px">Expected HTTP <b>${tc.expectStatus || 200}</b>${keysTxt}${warnTxt}</div>`;
    }
  };

  function _evaluateApiExpectation(tc, status, parsedJson) {
    if (!tc) return { passed: status >= 200 && status < 300, msg: `HTTP ${status}` };
    const wantStatus = tc.expectStatus || 200;
    if (status !== wantStatus) return { passed: false, msg: `Expected HTTP ${wantStatus}, got ${status}` };
    if (Array.isArray(tc.expectKeys) && parsedJson && typeof parsedJson === "object") {
      const missing = tc.expectKeys.filter((k) => !(k in parsedJson));
      if (missing.length) return { passed: false, msg: `Missing keys: ${missing.join(", ")}` };
    }
    return { passed: true, msg: `ASSERT PASS (HTTP ${status})` };
  }

  window.apiRunCurrentTest = async function () {
    const method = ($("api-req-method")?.value || "GET").toUpperCase();
    const urlPath = ($("api-req-url")?.value || "").trim();
    const outEl = $("api-res-output");
    const metaEl = $("api-res-meta");
    const btn = $("api-send-btn");
    if (!urlPath) return;

    const opts = { method, cache: "no-store", headers: _presetHeaders() };
    if (method === "POST" || method === "PUT") {
      const rawBody = ($("api-req-body")?.value || "").trim();
      if (rawBody) {
        try {
          JSON.parse(rawBody);
        } catch (err) {
          if (outEl) outEl.textContent = `Invalid JSON body: ${err.message}`;
          return;
        }
        opts.headers["Content-Type"] = "application/json";
        opts.body = rawBody;
      }
    }

    if (btn) btn.disabled = true;
    if (metaEl) metaEl.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Running…`;
    const t0 = performance.now();
    try {
      const resp = await fetch(`${API_BASE}${urlPath.startsWith("/") ? urlPath : "/" + urlPath}`, opts);
      const ms = Math.round(performance.now() - t0);
      const txt = await resp.text();
      let parsed = null;
      let pretty = txt;
      try {
        parsed = JSON.parse(txt);
        pretty = JSON.stringify(parsed, null, 2);
      } catch (_) {}
      const check = _evaluateApiExpectation(_apiActiveExpect, resp.status, parsed);
      const kb = (txt.length / 1024).toFixed(1);
      if (metaEl) {
        metaEl.innerHTML = `<span class="mnt-badge ${check.passed ? "mnt-ok" : "mnt-crit"}">${esc(check.msg)}</span> <span class="mono dim">${ms} ms · ${kb} KB</span>`;
      }
      _apiLastRawResponse = pretty;
      if (outEl) {
        if (parsed !== null) {
          outEl.innerHTML = _apiHighlightJson(pretty.slice(0, 75000));
        } else {
          outEl.textContent = pretty.slice(0, 75000);
        }
      }
      _apiReqHistory = [{ m: method, u: urlPath, status: resp.status, ms }, ..._apiReqHistory.filter((x) => x.u !== urlPath || x.m !== method)].slice(0, 6);
      const histEl = $("api-req-history");
      if (histEl) {
        histEl.innerHTML = _apiReqHistory
          .map((h, i) => `<button type="button" class="api-hist-chip" onclick="apiReplayHistory(${i})">${esc(h.m)} ${esc(h.u.replace(/^\/server_monitor/, ""))} · ${h.status} (${h.ms}ms)</button>`)
          .join("");
      }
    } catch (e) {
      if (metaEl) metaEl.innerHTML = `<span class="mnt-badge mnt-crit">ERROR</span>`;
      _apiLastRawResponse = String(e.message || e);
      if (outEl) outEl.textContent = _apiLastRawResponse;
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window.apiReplayHistory = function (idx) {
    const item = _apiReqHistory[idx];
    if (!item) return;
    if ($("api-req-method")) $("api-req-method").value = item.m;
    if ($("api-req-url")) $("api-req-url").value = item.u;
    window.apiToggleBodyEditor();
  };

  window.apiRunAllSafeTests = async function () {
    const outEl = $("api-res-output");
    const metaEl = $("api-res-meta");
    const btn = $("api-run-suite-btn");
    if (!_apiEndpoints.length) return;
    if (btn) btn.disabled = true;
    if (metaEl) metaEl.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Running safe suite…`;

    const safeCases = [];
    _apiEndpoints.forEach((ep) => {
      _apiBuildTestCases(ep).forEach((tc) => {
        if (tc.safe && !tc.url.includes("/server_monitor/api/server_logs")) {
          safeCases.push(tc);
        }
      });
    });

    const lines = [];
    let passedCount = 0;
    const tStart = performance.now();
    for (const tc of safeCases) {
      const opts = { method: tc.method, cache: "no-store", headers: _presetHeaders() };
      if (tc.body && (tc.method === "POST" || tc.method === "PUT")) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(tc.body);
      }
      const t0 = performance.now();
      try {
        const resp = await fetch(`${API_BASE}${tc.url}`, opts);
        const ms = Math.round(performance.now() - t0);
        let parsed = null;
        try {
          parsed = await resp.json();
        } catch (_) {}
        const res = _evaluateApiExpectation(tc, resp.status, parsed);
        if (res.passed) passedCount++;
        lines.push(`${res.passed ? "[PASS]" : "[FAIL]"} ${tc.method.padEnd(4)} ${tc.url} — ${tc.name} (${res.msg}, ${ms}ms)`);
      } catch (e) {
        lines.push(`[FAIL] ${tc.method.padEnd(4)} ${tc.url} — ${tc.name} (${e.message})`);
      }
    }
    const totalMs = Math.round(performance.now() - tStart);
    if (metaEl) {
      const allOk = passedCount === safeCases.length;
      metaEl.innerHTML = `<span class="mnt-badge ${allOk ? "mnt-ok" : "mnt-warn"}">${passedCount}/${safeCases.length} PASSED</span> <span class="mono dim">${totalMs} ms</span>`;
    }
    if (outEl) {
      outEl.textContent = `Safe API Smoke Suite Results (${passedCount}/${safeCases.length} passed in ${totalMs} ms)\n` + "─".repeat(64) + "\n" + lines.join("\n");
    }
    if (btn) btn.disabled = false;
  };

  /* ═══════════════════════════════════════════════════════════════
     12. DATACENTER ROOM & RACK ELEVATION TOPOLOGY VISUALIZATION
  ═══════════════════════════════════════════════════════════════ */
  let _rtSelectedRoom = "ALL";
  let _rtViewMode = "3d";
  let _rt3dInitialized = false;

  function _isGpuNode(s) {
    return (
      String(s.group || "").toLowerCase().includes("gpu") ||
      (Array.isArray(s.gpu) && s.gpu.length > 0) ||
      /^V\d+G\d+/i.test(String(s.name || "").trim())
    );
  }

  function _serverUSize(s) {
    return _isGpuNode(s) ? 4 : 2;
  }

  function _parseRackSlot(rackRaw) {
    const raw = String(rackRaw || "").trim();
    if (!raw) return { rack: "Unassigned Rack", uNum: null, uLabel: "—" };
    const m = raw.match(/^(.*?)\s*\[\s*U\s*(\d+)\s*\]\s*$/i);
    if (m) {
      const rack = (m[1] || "Rack").trim();
      const uNum = parseInt(m[2], 10);
      return { rack, uNum, uLabel: `U${uNum}` };
    }
    const m2 = raw.match(/\bU(\d+)\b/i);
    if (m2) {
      const uNum = parseInt(m2[1], 10);
      const rack = raw.replace(/\bU\d+\b/i, "").replace(/[\[\]]/g, "").trim() || "Rack";
      return { rack, uNum, uLabel: `U${uNum}` };
    }
    return { rack: raw, uNum: null, uLabel: "—" };
  }

  function _natSortCmp(a, b) {
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  }

  function _serverPeakTemp(s) {
    const add = s.additional_params || {};
    if (typeof add.inlet_temp_c === "number") return add.inlet_temp_c;
    const temps = Array.isArray(add.sensor_temps)
      ? add.sensor_temps.map((t) => t?.current).filter((v) => typeof v === "number" && v > 0 && v < 150)
      : [];
    return temps.length ? Math.max(...temps) : null;
  }

  function _bladeVisualState(s, colorMode) {
    const bucket = _serverHealthBucket(s);
    const online = s.status === "online";
    const cpu = typeof s.cpu === "number" ? s.cpu : 0;
    const mem = typeof s.memory?.percent === "number" ? s.memory.percent : 0;
    const temp = _serverPeakTemp(s);

    let stCls = "st-ok";
    let barPct = cpu;
    let barColor = "#10b981";
    let primaryMetric = online ? `CPU ${cpu.toFixed(0)}% · RAM ${mem.toFixed(0)}%` : "Offline";

    if (colorMode === "cpu") {
      if (!online) { stCls = "st-off"; barPct = 0; barColor = "#64748b"; }
      else if (cpu >= 90) { stCls = "st-crit"; barPct = cpu; barColor = "#ef4444"; }
      else if (cpu >= 70) { stCls = "st-warn"; barPct = cpu; barColor = "#f59e0b"; }
      else { stCls = "st-ok"; barPct = cpu; barColor = "#667eea"; }
      primaryMetric = online ? `CPU ${cpu.toFixed(1)}% · Load ${typeof s.load_average?.load_1min === "number" ? s.load_average.load_1min.toFixed(1) : "—"}` : "Offline";
    } else if (colorMode === "memory") {
      if (!online) { stCls = "st-off"; barPct = 0; barColor = "#64748b"; }
      else if (mem >= 90) { stCls = "st-crit"; barPct = mem; barColor = "#ef4444"; }
      else if (mem >= 75) { stCls = "st-warn"; barPct = mem; barColor = "#f59e0b"; }
      else { stCls = "st-ok"; barPct = mem; barColor = "#06b6d4"; }
      primaryMetric = online ? `RAM ${mem.toFixed(1)}% · Disk ${typeof s.root_disk_percent === "number" ? s.root_disk_percent.toFixed(0) + "%" : "—"}` : "Offline";
    } else if (colorMode === "temp") {
      if (!online) { stCls = "st-off"; barPct = 0; barColor = "#64748b"; }
      else if (temp === null) { stCls = "st-ok"; barPct = 15; barColor = "#64748b"; }
      else if (temp >= 80) { stCls = "st-crit"; barPct = Math.min(100, temp); barColor = "#ef4444"; }
      else if (temp >= 68) { stCls = "st-warn"; barPct = Math.min(100, temp); barColor = "#f59e0b"; }
      else { stCls = "st-ok"; barPct = Math.min(100, temp); barColor = "#10b981"; }
      primaryMetric = online ? `Peak Temp ${temp !== null ? temp.toFixed(1) + "°C" : "—"}` : "Offline";
    } else {
      if (bucket === "Offline") { stCls = "st-off"; barPct = 0; barColor = "#64748b"; }
      else if (bucket === "Critical") { stCls = "st-crit"; barPct = Math.max(cpu, mem); barColor = "#ef4444"; }
      else if (bucket === "Warning") { stCls = "st-warn"; barPct = Math.max(cpu, mem); barColor = "#f59e0b"; }
      else { stCls = "st-ok"; barPct = Math.max(cpu, mem); barColor = "#10b981"; }
    }
    return { bucket, stCls, barPct: Math.max(4, Math.min(100, barPct)), barColor, primaryMetric, temp };
  }

  window.rtSetViewMode = function (mode) {
    _rtViewMode = mode === "2d" ? "2d" : "3d";
    $("rt-btn-3d")?.classList.toggle("active", _rtViewMode === "3d");
    $("rt-btn-2d")?.classList.toggle("active", _rtViewMode === "2d");
    const fullWrap = $("rt-full-frame-wrap");
    if (fullWrap) fullWrap.style.display = _rtViewMode === "2d" ? "inline-flex" : "none";
    const f3d = $("rt-3d-floor");
    const f2d = $("rt-floor");
    if (f3d) f3d.style.display = _rtViewMode === "3d" ? "block" : "none";
    if (f2d) f2d.style.display = _rtViewMode === "2d" ? "flex" : "none";
    if (_rtViewMode !== "3d" && window.Rack3DTopology) {
      window.Rack3DTopology.pause();
    }
    window.renderRackTopology();
  };

  window.renderRackTopology = function (forceRefresh3d) {
    const tabsEl = $("rt-room-tabs");
    const kpiEl = $("rt-kpis");
    const floorEl = $("rt-floor");
    const floor3dEl = $("rt-3d-floor");
    if (!floorEl && !floor3dEl) return;

    const allServers = Array.isArray(window.currentServersData) ? window.currentServersData : [];
    const colorMode = $("rt-color-mode")?.value || "status";
    const fullFrame = Boolean($("rt-full-frame")?.checked);
    const searchQ = ($("rt-search")?.value || "").trim().toLowerCase();

    if (_rtViewMode === "3d" && floor3dEl && window.Rack3DTopology) {
      floor3dEl.style.display = "block";
      if (floorEl) floorEl.style.display = "none";
      const opts3d = {
        selectedRoom: _rtSelectedRoom,
        colorMode,
        searchQ,
        healthBucketFn: _serverHealthBucket,
        preserveCamera: _rt3dInitialized && !forceRefresh3d,
        forceRefresh: Boolean(forceRefresh3d),
      };
      window.Rack3DTopology.mount(floor3dEl, allServers, opts3d);
      _rt3dInitialized = true;
      window.Rack3DTopology.resize();
      if (!allServers.length) return;
    }

    if (!allServers.length) {
      if (floorEl) floorEl.innerHTML = `<div class="sess-empty">Waiting for live fleet telemetry…</div>`;
      return;
    }

    // Group by Room -> Rack -> U-slot
    const roomsMap = new Map();
    allServers.forEach((s) => {
      const roomKey = (s.room_number || "").trim() ? `Room ${(s.room_number || "").trim()}` : "Unassigned Room";
      if (!roomsMap.has(roomKey)) roomsMap.set(roomKey, []);
      roomsMap.get(roomKey).push(s);
    });
    const roomKeys = Array.from(roomsMap.keys()).sort(_natSortCmp);
    if (_rtSelectedRoom !== "ALL" && !roomsMap.has(_rtSelectedRoom)) _rtSelectedRoom = "ALL";

    if (tabsEl) {
      tabsEl.innerHTML = `<button type="button" class="rt-room-tab ${_rtSelectedRoom === "ALL" ? "active" : ""}" onclick="rtSelectRoom('ALL')">All Rooms (${allServers.length})</button>` +
        roomKeys.map((rk) => `<button type="button" class="rt-room-tab ${_rtSelectedRoom === rk ? "active" : ""}" onclick="rtSelectRoom('${esc(rk)}')">${esc(rk)} (${roomsMap.get(rk).length})</button>`).join("");
    }

    const visibleRooms = _rtSelectedRoom === "ALL" ? roomKeys : [_rtSelectedRoom];
    const scopedServers = visibleRooms.flatMap((rk) => roomsMap.get(rk) || []);

    let healthyCnt = 0, warnCnt = 0, critCnt = 0, offCnt = 0;
    const rackSet = new Set();
    let cpuSum = 0, cpuN = 0, tempMax = null;
    scopedServers.forEach((s) => {
      const b = _serverHealthBucket(s);
      if (b === "Healthy") healthyCnt++;
      else if (b === "Warning") warnCnt++;
      else if (b === "Critical") critCnt++;
      else offCnt++;
      const parsed = _parseRackSlot(s.rack_number);
      rackSet.add(`${s.room_number || ""}::${parsed.rack}`);
      if (s.status === "online" && typeof s.cpu === "number") { cpuSum += s.cpu; cpuN++; }
      const tp = _serverPeakTemp(s);
      if (tp !== null && (tempMax === null || tp > tempMax)) tempMax = tp;
    });

    if (kpiEl) {
      kpiEl.innerHTML = `
        <span class="rt-kpi-pill"><i class="fas fa-building" style="color:#38bdf8"></i> Rooms: <b>${visibleRooms.length}</b></span>
        <span class="rt-kpi-pill"><i class="fas fa-server" style="color:#818cf8"></i> Racks: <b>${rackSet.size}</b></span>
        <span class="rt-kpi-pill"><i class="fas fa-circle" style="color:#10b981;font-size:8px"></i> Healthy: <b>${healthyCnt}</b></span>
        <span class="rt-kpi-pill"><i class="fas fa-circle" style="color:#f59e0b;font-size:8px"></i> Warning: <b>${warnCnt}</b></span>
        <span class="rt-kpi-pill"><i class="fas fa-circle" style="color:#ef4444;font-size:8px"></i> Critical: <b>${critCnt}</b></span>
        ${offCnt ? `<span class="rt-kpi-pill"><i class="fas fa-power-off" style="color:#64748b"></i> Offline: <b>${offCnt}</b></span>` : ""}
        <span class="rt-kpi-pill"><i class="fas fa-microchip"></i> Avg CPU: <b>${cpuN ? (cpuSum / cpuN).toFixed(1) + "%" : "—"}</b></span>
        <span class="rt-kpi-pill"><i class="fas fa-thermometer-half" style="color:#f59e0b"></i> Peak Sensor: <b>${tempMax !== null ? tempMax.toFixed(1) + "°C" : "—"}</b></span>`;
    }

    if (_rtViewMode === "3d" && floor3dEl && window.Rack3DTopology) {
      return;
    }

    if (floor3dEl) floor3dEl.style.display = "none";
    if (floorEl) floorEl.style.display = "flex";

    const bladeHtml = (s, uNum) => {
      const vis = _bladeVisualState(s, colorMode);
      const isGpu = _isGpuNode(s);
      const uSize = _serverUSize(s);
      const uRange = uNum !== null ? `U${uNum}–U${uNum + uSize - 1}` : `${uSize}U`;
      const sizeCls = uSize === 4 ? "rt-blade-4u" : "rt-blade-2u";
      const searchStr = `${s.name || ""} ${s.ip || ""} ${s.group || ""} ${s.asset_id || ""} ${s.room_number || ""} ${s.rack_number || ""} ${uRange} ${uSize}U`.toLowerCase();
      const matched = searchQ && searchStr.includes(searchQ);
      const dimCls = searchQ ? (matched ? "highlighted" : "dimmed") : "";
      const targetTab = vis.bucket === "Healthy" ? "overview" : "alerts";
      const mntSummary = s.mounts_summary || {};
      const mntBad = (mntSummary.unmounted || 0) + (mntSummary.stale || 0) + (mntSummary.ro_error || 0);
      const load1 = typeof s.load_average?.load_1min === "number" ? s.load_average.load_1min.toFixed(1) : "—";
      const rootPct = typeof s.root_disk_percent === "number" ? `${s.root_disk_percent.toFixed(0)}%` : "—";
      const netIo = s.additional_params?.net_io;
      const netTxt = netIo ? `${(((netIo.rx_rate_bytes_sec || 0) + (netIo.tx_rate_bytes_sec || 0)) / 1048576).toFixed(1)} MB/s` : "";
      const gpuCnt = Array.isArray(s.gpu) && s.gpu.length ? `${s.gpu.length}x GPU` : (isGpu ? "GPU Node" : "");
      const tip = `${s.name} (${s.ip || "—"}) · ${vis.bucket} | ${uRange} (${uSize}U) | CPU: ${typeof s.cpu === "number" ? s.cpu.toFixed(1) + "%" : "—"}, RAM: ${typeof s.memory?.percent === "number" ? s.memory.percent.toFixed(1) + "%" : "—"}, Root Disk: ${rootPct}${mntBad ? ` | ${mntBad} unhealthy mount(s)` : ""}`;
      return `
        <div class="rt-blade ${sizeCls} ${vis.stCls} ${dimCls}" title="${esc(tip)}" onclick="openModal('${esc(s.agent_id)}','${targetTab}')">
          <div class="rt-blade-top">
            <div class="rt-blade-id">
              <span class="rt-led ${vis.stCls}"></span>
              <span class="rt-blade-name">${esc(s.name)}</span>
              <span class="rt-u-chip ${isGpu ? "gpu" : ""}">${uSize}U${uNum !== null ? ` · ${uRange}` : ""}</span>
            </div>
            <div class="rt-blade-badges">
              ${mntBad > 0 ? `<span class="rt-mini-tag" style="background:rgba(239,68,68,.2);color:#fca5a5" title="${mntBad} unhealthy fstab mount(s)"><i class="fas fa-hdd"></i> ${mntBad}</span>` : ""}
              ${isGpu ? `<span class="rt-mini-tag gpu">${esc(gpuCnt)}</span>` : (s.group && s.group !== "default" ? `<span class="rt-mini-tag">${esc(s.group)}</span>` : "")}
            </div>
          </div>
          ${uSize === 4 ? `
          <div class="rt-blade-4u-bays">
            <span><i class="fas fa-microchip"></i> Load <b>${load1}</b></span>
            <span><i class="fas fa-hdd"></i> Root <b>${rootPct}</b></span>
            ${netTxt ? `<span><i class="fas fa-network-wired"></i> <b>${netTxt}</b></span>` : ""}
            ${s.asset_id ? `<span class="dim">Asset ${esc(s.asset_id)}</span>` : ""}
          </div>` : ""}
          <div class="rt-blade-meta">
            <span class="mono">${esc(s.ip || "—")}</span>
            <span>${esc(vis.primaryMetric)}${vis.temp !== null && colorMode !== "temp" ? ` · ${vis.temp.toFixed(0)}°C` : ""}</span>
          </div>
          <div class="rt-blade-bar"><span style="width:${vis.barPct}%;background:${vis.barColor}"></span></div>
        </div>`;
    };

    const railStackHtml = (topU, bottomU) => {
      const items = [];
      for (let u = topU; u >= bottomU; u--) {
        items.push(`<span>U${u}</span>`);
      }
      return items.join("");
    };

    floorEl.innerHTML = visibleRooms.map((roomKey) => {
      const roomServers = roomsMap.get(roomKey) || [];
      const racksMap = new Map();
      roomServers.forEach((s) => {
        const parsed = _parseRackSlot(s.rack_number);
        if (!racksMap.has(parsed.rack)) racksMap.set(parsed.rack, []);
        racksMap.get(parsed.rack).push({ srv: s, uNum: parsed.uNum, uSize: _serverUSize(s) });
      });
      const rackKeys = Array.from(racksMap.keys()).sort(_natSortCmp);
      const rOnline = roomServers.filter((s) => s.status === "online").length;
      const rBad = roomServers.filter((s) => _serverHealthBucket(s) !== "Healthy").length;

      const racksHtml = rackKeys.map((rackKey) => {
        const items = racksMap.get(rackKey);
        const bySlot = new Map();
        const noSlot = [];
        const occupiedUs = new Set();
        let highestTopU = 0;

        items.forEach((it) => {
          if (it.uNum !== null) {
            if (!bySlot.has(it.uNum)) bySlot.set(it.uNum, []);
            bySlot.get(it.uNum).push(it);
            const topU = it.uNum + it.uSize - 1;
            highestTopU = Math.max(highestTopU, topU);
            for (let u = it.uNum; u <= topU; u++) occupiedUs.add(u);
          } else {
            noSlot.push(it.srv);
          }
        });

        const blocks = Array.from(bySlot.entries()).map(([baseU, list]) => {
          const span = Math.max(...list.map((x) => x.uSize));
          return { baseU, topU: baseU + span - 1, span, list };
        }).sort((a, b) => b.topU - a.topU || b.baseU - a.baseU);

        let rowsHtml = "";
        if (fullFrame && highestTopU > 0) {
          const topRackU = Math.max(32, highestTopU);
          let cursor = topRackU;
          blocks.forEach((blk) => {
            while (cursor > blk.topU) {
              rowsHtml += `<div class="rt-u-row rt-span-1"><div class="rt-u-rail"><span>U${cursor}</span></div><div class="rt-empty-u">Empty U${cursor}</div></div>`;
              cursor--;
            }
            rowsHtml += `<div class="rt-u-row rt-span-${blk.span}"><div class="rt-u-rail">${railStackHtml(blk.topU, blk.baseU)}</div><div class="rt-u-slots">${blk.list.map((it) => bladeHtml(it.srv, it.uNum)).join("")}</div></div>`;
            cursor = Math.min(cursor, blk.baseU - 1);
          });
          while (cursor >= 1) {
            rowsHtml += `<div class="rt-u-row rt-span-1"><div class="rt-u-rail"><span>U${cursor}</span></div><div class="rt-empty-u">Empty U${cursor}</div></div>`;
            cursor--;
          }
        } else {
          let prevBottomU = null;
          blocks.forEach((blk, idx) => {
            if (idx > 0 && prevBottomU - blk.topU > 1) {
              const gap = prevBottomU - blk.topU - 1;
              rowsHtml += `<div class="rt-gap-sep">⋮ ${gap} empty U-slot${gap > 1 ? "s" : ""}</div>`;
            }
            rowsHtml += `<div class="rt-u-row rt-span-${blk.span}"><div class="rt-u-rail">${railStackHtml(blk.topU, blk.baseU)}</div><div class="rt-u-slots">${blk.list.map((it) => bladeHtml(it.srv, it.uNum)).join("")}</div></div>`;
            prevBottomU = prevBottomU === null ? blk.baseU : Math.min(prevBottomU, blk.baseU);
          });
        }
        if (noSlot.length) {
          rowsHtml += `<div class="rt-u-row rt-span-2"><div class="rt-u-rail"><span>—</span></div><div class="rt-u-slots">${noSlot.map((s) => bladeHtml(s, null)).join("")}</div></div>`;
        }

        const rCpus = items.map((x) => x.srv.cpu).filter((v) => typeof v === "number");
        const rAvgCpu = rCpus.length ? `${(rCpus.reduce((a, b) => a + b, 0) / rCpus.length).toFixed(0)}% CPU` : "";
        const usedU = occupiedUs.size || items.reduce((a, b) => a + b.uSize, 0);
        return `
          <div class="rt-rack-cabinet">
            <div class="rt-rack-top">
              <div class="rt-rack-name"><i class="fas fa-hdd" style="color:#38bdf8"></i> ${esc(rackKey)}</div>
              <div class="rt-rack-stats">
                <span>${items.length} node${items.length > 1 ? "s" : ""}</span>
                <span>· <b>${usedU}U</b></span>
                ${rAvgCpu ? `<span>· ${rAvgCpu}</span>` : ""}
              </div>
            </div>
            <div class="rt-rack-body">${rowsHtml}</div>
          </div>`;
      }).join("");

      return `
        <div class="rt-room-section">
          <div class="rt-room-head">
            <div class="rt-room-title"><i class="fas fa-building" style="color:#38bdf8"></i> ${esc(roomKey)}</div>
            <div class="rt-room-meta">
              <span><b>${rackKeys.length}</b> Rack${rackKeys.length > 1 ? "s" : ""}</span>
              <span>· <b>${rOnline}/${roomServers.length}</b> Online</span>
              ${rBad ? `<span style="color:#f59e0b">· <b>${rBad}</b> Alert${rBad > 1 ? "s" : ""}</span>` : `<span style="color:#10b981">· All Healthy</span>`}
            </div>
          </div>
          <div class="rt-racks-grid">${racksHtml}</div>
        </div>`;
    }).join("");
  };

  window.rtSelectRoom = function (rk) {
    _rtSelectedRoom = rk || "ALL";
    window.renderRackTopology();
    if (_rtViewMode === "3d" && window.Rack3DTopology) {
      if (_rtSelectedRoom === "ALL") window.Rack3DTopology.goEntrance();
      else window.Rack3DTopology.flyToRoom(_rtSelectedRoom);
    }
  };

  window.refreshRackTopology = function () {
    if (_rtViewMode === "2d") {
      const floorEl = $("rt-floor");
      if (floorEl) floorEl.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Syncing rack telemetry…</div>`;
    }
    fetch(`${API_BASE}/server_monitor/api/status`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (Array.isArray(d.servers)) window.currentServersData = d.servers;
        window.renderRackTopology(true);
      })
      .catch(() => window.renderRackTopology(true));
  };

  window.openRackTopologyModal = function (roomOpt) {
    const m = $("rack-topology-modal");
    if (!m) return;
    if (roomOpt) _rtSelectedRoom = roomOpt;
    m.style.display = "flex";
    $("rt-btn-3d")?.classList.toggle("active", _rtViewMode === "3d");
    $("rt-btn-2d")?.classList.toggle("active", _rtViewMode === "2d");
    const fullWrap = $("rt-full-frame-wrap");
    if (fullWrap) fullWrap.style.display = _rtViewMode === "2d" ? "inline-flex" : "none";
    if (Array.isArray(window.currentServersData) && window.currentServersData.length) {
      window.renderRackTopology();
    } else {
      window.refreshRackTopology();
    }
  };

  window.closeRackTopologyModal = function () {
    const m = $("rack-topology-modal");
    if (m) m.style.display = "none";
    if (window.Rack3DTopology) window.Rack3DTopology.pause();
  };

  document.addEventListener("DOMContentLoaded", () => {
    const rtModal = $("rack-topology-modal");
    rtModal?.addEventListener("click", (e) => {
      if (e.target === rtModal) window.closeRackTopologyModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && $("rack-topology-modal")?.style.display === "flex") {
        // Only close rack modal if server detail modal isn't open on top
        const srvModal = $("server-modal");
        if (!srvModal || (!srvModal.classList.contains("show") && srvModal.style.display !== "block" && srvModal.style.display !== "flex")) {
          window.closeRackTopologyModal();
        }
      }
    });
  });
})();
