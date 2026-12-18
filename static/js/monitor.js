/**
 * monitor.js — Server Monitor dashboard (agent-based backend)
 *
 * Rebuilt from the old monitor.js / enhance.js / alert-notifications.js so it
 * works with:
 *   • the Flask agent backend      (agent_routes.py:  /server_monitor/api/status, /server_monitor/api/alerts,
 *                                   /server_monitor/api/agents/<id>/history|storage-scan|…)
 *   • the new templates/index.html (4 pages + 7-tab server modal)
 *   • the new static/css/style.css (ov-card, mini-bar-row, sess-*, storage-card…)
 *
 * Provides the globals the other scripts rely on:
 *   API_BASE, showToast(), fetchServers()            ← agents.js / alerts.js
 *   closeModal(), filterServers(), closeFilteredView(), saveSettings()
 *                                                    ← inline handlers in index.html
 *
 * Analytics page + History-tab charts live in analytics.js
 * (window.loadAnalytics / window.renderModalHistory).
 *
 * Everything is wrapped in an IIFE so nothing else leaks into the global scope.
 */
"use strict";

(function () {
  /* ═══════════════════════════════════════════════════════════════
     0. CONFIG
     Flask serves the API at the site root.  If you ever mount the app
     behind a prefix (e.g. "/monitoring_server") change it here only.
  ═══════════════════════════════════════════════════════════════ */
  window.API_BASE = "";

  const SETTINGS_KEY = "monitorSettings";
  const THEME_KEY = "monitorTheme";
  const SNAPSHOT_KEY = "sm_snapshot_v1";
  const THEMES = ["dark", "light", "blue", "purple"];

  const DEFAULT_SETTINGS = {
    refreshInterval: 30, // seconds
    cpuWarning: 75,
    cpuCritical: 90,
    memWarning: 75,
    memCritical: 90,
    showOffline: true,
    compactView: false,
  };
  // Disk thresholds are fixed (same as the backend's _sto_status)
  const DISK_WARN = 75;
  const DISK_CRIT = 90;

  /* ═══════════════════════════════════════════════════════════════
     1. STATE
  ═══════════════════════════════════════════════════════════════ */
  let settings = { ...DEFAULT_SETTINGS };
  let serversData = []; // last /server_monitor/api/status → servers[]
  let alertsData = null; // last /server_monitor/api/alerts
  let alertsGroupMode = localStorage.getItem("monitorAlertsGroupBy") || "type"; // "type" | "host" | "flat"
  if (!["type", "host", "flat"].includes(alertsGroupMode)) alertsGroupMode = "type";
  let alertsSeverityFilter = "all"; // "all" | "critical" | "warning"
  let alertsSearchQuery = "";
  const collapsedAlertGroups = new Set();
  let pollTimer = null;
  let inflight = false;
  let firstLoadDone = false;

  let currentAgentId = null; // server shown in the modal
  let activeTab = "overview";
  let activeFilter = null; // null | "all" | "online" | "alerts"
  let historyHours = 24;
  let procSort = { key: "cpu", dir: -1 };

  let knownCritical = new Set(); // servers already in critical state
  let dismissedBannerKey = "";
  let lastAlarmAt = 0;
  let audioCtx = null;
  let bannerPrimed = false; // first poll must not beep

  /* ═══════════════════════════════════════════════════════════════
     2. SMALL HELPERS
  ═══════════════════════════════════════════════════════════════ */
  const $ = (id) => document.getElementById(id);

  function esc(v) {
    return String(v ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }

  function isNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function num(v, d = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  }

  /** run a render step; log instead of throwing so later steps still run */
  function safe(fn) {
    try {
      fn();
    } catch (err) {
      console.error(`${fn.name || "render"} failed:`, err);
    }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** normal / moderate / warning / critical — matches the CSS modifiers */
  function levelFor(p, warn, crit) {
    if (!isNum(p)) return "";
    if (p >= crit) return "critical";
    if (p >= warn) return "warning";
    if (p >= 50) return "moderate";
    return "normal";
  }
  const cpuLevel = (p) => levelFor(p, settings.cpuWarning, settings.cpuCritical);
  const memLevel = (p) => levelFor(p, settings.memWarning, settings.memCritical);
  const diskLevel = (p) => levelFor(p, DISK_WARN, DISK_CRIT);

  function fmtPct(v, d = 0) {
    return isNum(v) ? v.toFixed(d) + "%" : "—";
  }

  function fmtBytes(b, d = 1) {
    b = Number(b);
    if (!Number.isFinite(b)) return "—";
    if (b <= 0) return "0 B";
    const u = ["B", "KB", "MB", "GB", "TB", "PB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
    return (b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : d) + " " + u[i];
  }

  function compactNum(n) {
    n = Number(n);
    if (!Number.isFinite(n)) return "—";
    if (n >= 1e9) return (n / 1e9).toFixed(1) + "G";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return String(Math.round(n));
  }

  function fmtUptime(sec) {
    sec = Number(sec);
    if (!Number.isFinite(sec) || sec <= 0) return "—";
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d) return `${d}d ${h}h ${m}m`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
  }

  /* ── Time: server timestamps are UTC but SQLite drops the "Z" ── */
  function parseUTC(iso) {
    if (!iso) return null;
    const s = /[Zz]|[+\-]\d{2}:?\d{2}$/.test(iso) ? iso : iso + "Z";
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  const IST_DATETIME = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const IST_CLOCK = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  function fmtIST(iso) {
    const d = parseUTC(iso);
    return d ? IST_DATETIME.format(d).replace(",", "") + " IST" : "—";
  }

  function timeAgo(iso) {
    const d = parseUTC(iso);
    if (!d) return "never";
    const s = Math.max(0, Math.round((Date.now() - d.getTime()) / 1000));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  }

  /* ── fetch wrappers ── */
  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-store" });
    let body = null;
    try {
      body = await r.json();
    } catch (_) {
      /* non-JSON */
    }
    if (!r.ok) throw new Error((body && body.error) || `HTTP ${r.status}`);
    return body;
  }

  async function postJSON(url, payload) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
    });
    let body = null;
    try {
      body = await r.json();
    } catch (_) {
      /* non-JSON */
    }
    if (!r.ok) throw new Error((body && body.error) || `HTTP ${r.status}`);
    return body;
  }

  /* ═══════════════════════════════════════════════════════════════
     3. TOASTS  (agents.js calls showToast(message, type))
  ═══════════════════════════════════════════════════════════════ */
  function showToast(message, type = "info", duration = 4200) {
    let box = $("toast-container");
    if (!box) {
      box = document.createElement("div");
      box.id = "toast-container";
      box.className = "toast-container";
      document.body.appendChild(box);
    }
    const icons = {
      success: "fa-check-circle",
      error: "fa-times-circle",
      warning: "fa-exclamation-triangle",
      info: "fa-info-circle",
    };
    const kind = icons[type] ? type : "info";
    const t = document.createElement("div");
    t.className = `toast toast-${kind}`;
    t.innerHTML = `<i class="fas ${icons[kind]}"></i><span>${esc(message)}</span>`;
    box.appendChild(t);
    requestAnimationFrame(() => t.classList.add("show"));
    setTimeout(() => {
      t.classList.remove("show");
      setTimeout(() => t.remove(), 250);
    }, duration);
  }

  /* ═══════════════════════════════════════════════════════════════
     4. SETTINGS
  ═══════════════════════════════════════════════════════════════ */
  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
      settings = { ...DEFAULT_SETTINGS };
      Object.keys(DEFAULT_SETTINGS).forEach((k) => {
        if (saved[k] !== undefined && typeof saved[k] === typeof DEFAULT_SETTINGS[k]) {
          settings[k] = saved[k];
        }
      });
    } catch (_) {
      settings = { ...DEFAULT_SETTINGS };
    }
  }

  function applySettingsToForm() {
    const set = (id, v) => {
      const el = $(id);
      if (el) el.value = v;
    };
    const chk = (id, v) => {
      const el = $(id);
      if (el) el.checked = !!v;
    };
    set("refresh-interval", String(settings.refreshInterval));
    // value might not be one of the <option>s — add it so the select shows it
    const sel = $("refresh-interval");
    if (sel && sel.value !== String(settings.refreshInterval)) {
      const opt = document.createElement("option");
      opt.value = String(settings.refreshInterval);
      opt.textContent = `${settings.refreshInterval} seconds`;
      sel.appendChild(opt);
      sel.value = String(settings.refreshInterval);
    }
    set("cpu-warning", settings.cpuWarning);
    set("cpu-critical", settings.cpuCritical);
    set("mem-warning", settings.memWarning);
    set("mem-critical", settings.memCritical);
    chk("show-offline", settings.showOffline);
    chk("compact-view", settings.compactView);
    const tutEl = $("tutorial-enabled");
    if (tutEl) {
      let enabled = true;
      try {
        enabled = localStorage.getItem("monitorTutorialEnabled") !== "false";
      } catch (_) {}
      tutEl.checked = enabled;
    }
  }

  function applySettings() {
    document.body.classList.toggle("compact-view", !!settings.compactView);
  }

  function saveSettings() {
    const read = (id, fallback) => {
      const el = $(id);
      const n = el ? parseFloat(el.value) : NaN;
      return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : fallback;
    };
    const next = {
      refreshInterval: Math.max(
        3,
        parseInt(($("refresh-interval") || {}).value, 10) || DEFAULT_SETTINGS.refreshInterval,
      ),
      cpuWarning: read("cpu-warning", DEFAULT_SETTINGS.cpuWarning),
      cpuCritical: read("cpu-critical", DEFAULT_SETTINGS.cpuCritical),
      memWarning: read("mem-warning", DEFAULT_SETTINGS.memWarning),
      memCritical: read("mem-critical", DEFAULT_SETTINGS.memCritical),
      showOffline: $("show-offline") ? $("show-offline").checked : true,
      compactView: $("compact-view") ? $("compact-view").checked : false,
    };
    if (next.cpuWarning >= next.cpuCritical || next.memWarning >= next.memCritical) {
      showToast("Warning threshold must be lower than the critical threshold", "error");
      return;
    }
    settings = next;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      const tutEl = $("tutorial-enabled");
      if (tutEl) {
        localStorage.setItem("monitorTutorialEnabled", tutEl.checked ? "true" : "false");
      }
    } catch (_) {
      /* private mode — settings just won't persist */
    }
    applySettings();
    startPolling();
    renderDashboard();
    updateCriticalBanner(true);
    showToast("Settings saved", "success");
  }

  /* ═══════════════════════════════════════════════════════════════
     5. SHELL: navigation · sidebar · theme · clock
  ═══════════════════════════════════════════════════════════════ */
  function showPage(page) {
    document.querySelectorAll(".nav-item[data-page]").forEach((a) => {
      a.classList.toggle("active", a.dataset.page === page);
    });
    document.querySelectorAll(".page-content").forEach((p) => {
      p.classList.toggle("active", p.id === `${page}-page`);
    });
    if (page === "dashboard" && _dirtyPages.dashboard) {
      _dirtyPages.dashboard = false;
      safe(renderDashboard);
    }
    if (page === "alerts") {
      if (_dirtyPages.alerts && alertsData) {
        _dirtyPages.alerts = false;
        safe(renderAlertsPage);
      } else {
        loadAlerts();
      }
    }
    if (page === "settings") applySettingsToForm();
    if (page === "custom-view" && typeof window.loadCustomView === "function") window.loadCustomView();
    if (page === "services" && typeof window.loadServiceStacksPage === "function") window.loadServiceStacksPage();
    const sb = $("sidebar");
    if (sb) sb.classList.remove("show"); // close the mobile drawer
  }

  function initNavigation() {
    document.querySelectorAll(".nav-item[data-page]").forEach((a) => {
      a.addEventListener("click", (e) => {
        e.preventDefault();
        showPage(a.dataset.page);
      });
    });
  }

  function initSidebarToggle() {
    const btn = $("sidebarToggle");
    const sb = $("sidebar");
    if (btn && sb) btn.addEventListener("click", () => sb.classList.toggle("show"));
  }

  function applyTheme(theme) {
    if (!THEMES.includes(theme)) theme = "dark";
    THEMES.forEach((t) => document.body.classList.remove(`theme-${t}`));
    document.body.classList.add(`theme-${theme}`);
    document.querySelectorAll(".theme-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.theme === theme);
    });
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch (_) {
      /* ignore */
    }
  }

  function initThemeSwitcher() {
    let saved = "dark";
    try {
      saved = localStorage.getItem(THEME_KEY) || "dark";
    } catch (_) {
      /* ignore */
    }
    applyTheme(saved);
    document.querySelectorAll(".theme-btn").forEach((b) => {
      b.addEventListener("click", () => applyTheme(b.dataset.theme));
    });
  }

  function startClock() {
    const el = $("current-time");
    if (!el) return;
    const tick = () => {
      el.textContent = IST_CLOCK.format(new Date());
      el.title = "India Standard Time (IST)";
    };
    tick();
    setInterval(tick, 1000);
  }

  /* ═══════════════════════════════════════════════════════════════
     6. DATA ACCESSORS
  ═══════════════════════════════════════════════════════════════ */
  const metricsOf = (s) => (s && s.latest_metrics) || {};

  function memPct(s) {
    const m = s.memory;
    if (!m) return null;
    const v = isNum(m.percent) ? m.percent : m.usage_percent;
    return isNum(v) ? v : null;
  }

  function rootPercent(s) {
    if (isNum(s.root_disk_percent)) return s.root_disk_percent;
    const root = (s.storage || []).find((d) => d.mountpoint === "/");
    return root && isNum(root.percent) ? root.percent : null;
  }

  const findServer = (id) => serversData.find((s) => s.agent_id === id);
  const currentServer = () => (currentAgentId ? findServer(currentAgentId) : null);
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));

  /** card border state: "" | "warning-state" | "critical" | "offline" */
  function cardState(s) {
    if (s.status === "offline") return "offline";
    if (s.status !== "online") return "";
    const cpu = num(s.cpu),
      mem = num(memPct(s)),
      dsk = num(rootPercent(s));
    const appAlerts = Array.isArray(s.app_service_alerts) ? s.app_service_alerts : [];
    if (
      cpu >= settings.cpuCritical ||
      mem >= settings.memCritical ||
      dsk >= DISK_CRIT ||
      appAlerts.some((a) => a.severity === "critical")
    )
      return "critical";
    if (
      cpu >= settings.cpuWarning ||
      mem >= settings.memWarning ||
      dsk >= DISK_WARN ||
      appAlerts.length > 0
    )
      return "warning-state";
    return "";
  }

  /* ═══════════════════════════════════════════════════════════════
     7. DASHBOARD
  ═══════════════════════════════════════════════════════════════ */
  window._smLiveSyncing = false;
  window._smInitialFetchPending = true;

  function _saveSnapshot(list, alertsObj) {
    try {
      const compact = (list || []).map((s) => ({
        name: s.name,
        ip: s.ip,
        group: s.group,
        room_number: s.room_number,
        rack_number: s.rack_number,
        asset_id: s.asset_id,
        status: s.status,
        registered: s.registered,
        cpu: s.cpu,
        memory: s.memory,
        storage: s.storage,
        root_disk_percent: s.root_disk_percent,
        load_average: s.load_average,
        uptime: s.uptime,
        mounts_summary: s.mounts_summary,
        network_mounts: s.network_mounts,
        additional_params: s.additional_params,
        serial_number: s.serial_number,
        failed_services: s.failed_services,
        app_service_alerts: s.app_service_alerts || [],
        agent_id: s.agent_id,
        poll_interval: s.poll_interval,
        last_seen: s.last_seen,
        last_error: s.last_error,
      }));
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), servers: compact, alerts: alertsObj || null }));
    } catch (_e) {
      // Ignore quota errors cleanly
    }
  }

  function _hydrateSnapshotOnLoad() {
    try {
      const raw = localStorage.getItem(SNAPSHOT_KEY);
      if (!raw) return false;
      const snap = JSON.parse(raw);
      if (!snap || !Array.isArray(snap.servers) || !snap.servers.length) return false;
      if (Date.now() - (snap.ts || 0) > 24 * 3600 * 1000) return false;
      serversData = snap.servers;
      window.currentServersData = serversData;
      firstLoadDone = true;
      window._smLiveSyncing = true;
      if (snap.alerts) {
        alertsData = snap.alerts;
        const badge = $("alert-badge");
        if (badge) {
          const cnt = (snap.alerts.alerts || []).length;
          badge.textContent = cnt;
          badge.style.display = cnt ? "" : "none";
        }
        const tile = $("alert-servers");
        if (tile) tile.textContent = snap.alerts.alert_servers ?? 0;
      }
      safe(renderDashboard);
      safe(updateCriticalBanner);
      if (typeof window.loadFleetOverview === "function" && $("overview-page")?.classList.contains("active")) {
        safe(() => window.loadFleetOverview(true));
      }
      return true;
    } catch (_e) {
      return false;
    }
  }

  const _loaderBootAt = performance.now();
  let _loaderHideTimer = null;

  window.show3DLoader = function (caption) {
    const el = document.getElementById("sm-3d-loader");
    const cap = document.getElementById("sm-3d-caption");
    if (cap && caption) cap.textContent = caption;
    if (el) el.classList.remove("is-hidden");
  };

  window.hide3DLoader = function (immediate) {
    const el = document.getElementById("sm-3d-loader");
    if (!el || el.classList.contains("is-hidden")) return;
    const elapsed = performance.now() - _loaderBootAt;
    const waitMs = immediate ? 0 : Math.max(0, 520 - elapsed);
    if (_loaderHideTimer) clearTimeout(_loaderHideTimer);
    _loaderHideTimer = setTimeout(() => {
      el.classList.add("is-hidden");
    }, waitMs);
  };

  function fetchServers() {
    if (inflight) return Promise.resolve();
    inflight = true;
    return getJSON(`${API_BASE}/server_monitor/api/status`)
      .then((data) => {
        serversData = Array.isArray(data.servers) ? data.servers : [];
        window.currentServersData = serversData; // legacy global
        firstLoadDone = true;
        window._smInitialFetchPending = false;
        window._smLiveSyncing = false;
        _saveSnapshot(serversData, alertsData);
        safe(renderDashboard);
        safe(refreshModal);
        safe(updateCriticalBanner);
        if (typeof window.loadFleetOverview === "function" && $("overview-page")?.classList.contains("active")) {
          safe(window.loadFleetOverview);
        }
        return loadAlerts().then(() => _saveSnapshot(serversData, alertsData));
      })
      .catch((err) => {
        console.error("fetchServers:", err);
        window._smInitialFetchPending = false;
        window._smLiveSyncing = false;
        if (!firstLoadDone) {
          const c = $("servers-container");
          if (c) {
            c.innerHTML = `
              <div class="loading-state">
                <i class="fas fa-plug" style="font-size:34px;color:var(--danger)"></i>
                <p>Cannot reach the server — ${esc(err.message)}</p>
                <button class="btn-primary" data-action="retry"><i class="fas fa-sync"></i> Retry</button>
              </div>`;
          }
        }
      })
      .finally(() => {
        inflight = false;
        window.hide3DLoader();
      });
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      if (!document.hidden) fetchServers();
    }, Math.max(3, settings.refreshInterval) * 1000);
  }

  function updateStats(list) {
    const registered = list.filter((s) => s.status !== "pending");
    const online = list.filter((s) => s.status === "online");
    const avg = (vals) => {
      const v = vals.filter(isNum);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    set("total-servers", registered.length);
    set("online-servers", online.length);
    set("avg-cpu", fmtPct(avg(online.map((s) => s.cpu)), 1));
    set("avg-memory", fmtPct(avg(online.map(memPct)), 1));
    set("avg-storage", fmtPct(avg(online.map(rootPercent)), 1));
    // "Alerts" tile is owned by loadAlerts() (backend is the source of truth)
  }

  function serverCardHTML(s) {
    const m = metricsOf(s);
    const online = s.status === "online";
    const pending = s.status === "pending";
    const badge = online ? "online" : pending ? "pending" : "offline";
    const badgeText = online ? "Online" : pending ? "Pending" : "Offline";
    const state = cardState(s);
    const search = `${s.name || ""} ${s.ip || ""} ${s.group || ""} ${s.room_number || ""} ${s.rack_number || ""} ${s.asset_id || ""} ${s.agent_id || ""} ${s.serial_number || ""}`.toLowerCase();
    const locParts = [];
    if (s.asset_id) locParts.push(`ID: ${s.asset_id}`);
    else if (s.agent_id) locParts.push(`#${s.agent_id.slice(0, 6)}`);
    if (s.room_number) locParts.push(`Rm ${s.room_number}`);
    if (s.rack_number) locParts.push(`Rack ${s.rack_number}`);

    let body = "";
    if (online) {
      const cpu = s.cpu,
        mem = memPct(s),
        dsk = rootPercent(s);
      const stat = (label, v, lv) => `
        <div class="server-stat-item">
          <div class="server-stat-label">${label}</div>
          <div class="server-stat-value ${lv}">${isNum(v) ? Math.round(v) + "%" : "—"}</div>
        </div>`;
      const bars = [];
      const la = s.load_average && s.load_average.load_1min;
      if (isNum(la) && isNum(m.cpu_count) && m.cpu_count > 0) {
        const p = Math.min(100, (la / m.cpu_count) * 100);
        bars.push(miniBar("LOAD", p, cpuLevel(p), la.toFixed(2)));
      }
      if (m.swap && isNum(m.swap.percent) && m.swap.total > 0) {
        bars.push(miniBar("SWAP", m.swap.percent, memLevel(m.swap.percent), Math.round(m.swap.percent) + "%"));
      }
      const ms = s.mounts_summary || {};
      const appAlerts = Array.isArray(s.app_service_alerts) ? s.app_service_alerts : [];
      const hasAlerts =
        cpu >= settings.cpuWarning ||
        mem >= settings.memWarning ||
        dsk >= DISK_WARN ||
        (ms.stale || 0) > 0 ||
        (ms.unmounted || 0) > 0 ||
        (ms.warning || 0) > 0 ||
        appAlerts.length > 0;
      const alertBtn = hasAlerts
        ? `<button class="btn-storage-analysis" style="border-color:rgba(245,158,11,0.45);color:#fbbf24" data-action="server-alerts" title="Open Alerts tab to inspect active issues">
             <i class="fas fa-exclamation-triangle"></i> View Alerts
           </button>`
        : "";
      body = `
        <div class="server-stats">
          ${stat("CPU", cpu, cpuLevel(cpu))}
          ${stat("MEM", mem, memLevel(mem))}
          ${stat("DISK", dsk, diskLevel(dsk))}
        </div>
        ${bars.length ? `<div class="server-mini-bars">${bars.join("")}</div>` : ""}
        <div class="card-storage-btn" style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn-storage-analysis" data-action="analyse" title="Open the Disks tab and analyse usage">
            <i class="fas fa-hdd"></i> Analyse storage
          </button>
          ${alertBtn}
        </div>`;
    } else if (pending) {
      body = `<div class="server-offline-msg"><i class="fas fa-hourglass-half" style="color:var(--warning)"></i>
              <span>Waiting for the agent to connect…</span></div>`;
    } else {
      body = `<div class="server-offline-msg"><i class="fas fa-power-off"></i>
              <span>Offline — last seen ${esc(timeAgo(s.last_seen))}</span></div>
              <div class="card-storage-btn">
                <button class="btn-storage-analysis" style="border-color:rgba(239,68,68,0.45);color:#fca5a5" data-action="server-alerts" title="Open Alerts tab for offline diagnostics">
                  <i class="fas fa-exclamation-triangle"></i> Offline Cause
                </button>
              </div>`;
    }

    return `
      <div class="server-card ${state}" data-agent-id="${esc(s.agent_id)}" data-search="${esc(search)}">
        <div class="server-header">
          <h3 title="${esc(s.name)}">${esc(s.name)}</h3>
          <span class="status-badge ${badge}">${badgeText}</span>
        </div>
        ${body}
        <div class="card-footer">
          <span class="card-ip">${esc(s.ip || "—")}</span>
          <span class="card-interval"><i class="far fa-clock"></i> ${num(s.poll_interval, 30)}s</span>
        </div>
        ${locParts.length ? `<div class="card-location-bar"><i class="fas fa-map-marker-alt"></i> ${esc(locParts.join(" · "))}</div>` : ""}
      </div>`;
  }

  function miniBar(label, pct, level, valText) {
    return `
      <div class="mini-bar-row">
        <span class="mini-bar-label">${label}</span>
        <div class="mini-bar-track"><div class="mini-bar-fill ${level}" style="width:${Math.min(100, Math.max(0, pct))}%"></div></div>
        <span class="mini-bar-val">${esc(valText)}</span>
      </div>`;
  }

  function groupsHTML(list) {
    const groups = new Map();
    list.forEach((s) => {
      const g = s.group || "default";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(s);
    });
    const names = [...groups.keys()].sort((a, b) =>
      a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b),
    );
    return names
      .map((g) => {
        const items = groups.get(g).sort(byName);
        return `
        <div class="server-group">
          <div class="group-header">
            <i class="fas fa-layer-group group-icon"></i>
            <h3>${esc(g)}</h3>
            <span class="group-count">${items.length} server${items.length === 1 ? "" : "s"}</span>
          </div>
          <div class="servers-grid">${items.map(serverCardHTML).join("")}</div>
        </div>`;
      })
      .join("");
  }

  function emptyStateHTML() {
    return `
      <div class="empty-state">
        <i class="fas fa-server"></i>
        <h3>No servers yet</h3>
        <p>Add your first server and install the agent to start monitoring.</p>
        <button class="btn-primary" onclick="openAgentsPanel()"><i class="fas fa-robot"></i> Manage Agents</button>
      </div>`;
  }

  function presetServers() {
    if (typeof window.filterByActivePreset === "function") {
      return window.filterByActivePreset(serversData, "dashboard");
    }
    return serversData;
  }

  function visibleServers() {
    return presetServers().filter((s) => settings.showOffline || s.status !== "offline");
  }

  let _dirtyPages = { dashboard: false, alerts: false };

  function renderDashboard() {
    const scoped = presetServers();
    updateStats(scoped);
    if (!$("dashboard-page")?.classList.contains("active")) {
      _dirtyPages.dashboard = true;
      return;
    }
    _dirtyPages.dashboard = false;
    const c = $("servers-container");
    if (c) {
      if (!serversData.length) c.innerHTML = emptyStateHTML();
      else if (!scoped.length)
        c.innerHTML = `<div class="empty-state"><i class="fas fa-layer-group"></i>
          <h3>No servers in active preset</h3><p>Edit your preset or switch back to All Servers from the header.</p></div>`;
      else if (!visibleServers().length)
        c.innerHTML = `<div class="empty-state"><i class="fas fa-eye-slash"></i>
          <h3>All servers are offline</h3><p>Turn on “Show offline servers” in Settings to see them.</p></div>`;
      else c.innerHTML = groupsHTML(visibleServers());
    }
    if (activeFilter) renderFilteredView();
    applySearch();
  }

  /* ── filtered view (clickable stat tiles) ── */
  function alertServerNames() {
    const names = new Set();
    ((alertsData && alertsData.alerts) || []).forEach((a) => {
      if (Array.isArray(a.affected_servers) && a.affected_servers.length) {
        a.affected_servers.forEach((n) => names.add(n));
      } else if (a.server) {
        names.add(a.server);
      }
    });
    return names;
  }

  function filteredList() {
    const scoped = presetServers();
    if (activeFilter === "online") return scoped.filter((s) => s.status === "online");
    if (activeFilter === "alerts") {
      const names = alertServerNames();
      return scoped.filter((s) => names.has(s.name));
    }
    return scoped.slice();
  }

  function renderFilteredView() {
    const titles = {
      all: "All Servers",
      online: "Online Servers",
      alerts: "Servers with Alerts",
    };
    const title = $("filtered-title");
    if (title) title.textContent = titles[activeFilter] || "Servers";
    const box = $("filtered-servers-container");
    if (!box) return;
    const list = filteredList().sort(byName);
    box.innerHTML = list.length
      ? `<div class="servers-grid">${list.map(serverCardHTML).join("")}</div>`
      : `<div class="empty-state"><i class="fas fa-check-circle"></i><h3>Nothing to show</h3>
         <p>No servers match this filter right now.</p></div>`;
  }

  function filterServers(type) {
    activeFilter = type;
    const main = $("servers-container");
    const view = $("filtered-view");
    if (main) main.style.display = "none";
    if (view) view.style.display = "block";
    renderFilteredView();
    applySearch();
  }

  function closeFilteredView() {
    activeFilter = null;
    const main = $("servers-container");
    const view = $("filtered-view");
    if (view) view.style.display = "none";
    if (main) main.style.display = "";
  }

  /* ── search box ── */
  function applySearch() {
    const input = $("serverSearch");
    const q = input ? input.value.trim().toLowerCase() : "";
    document.querySelectorAll(".server-card").forEach((card) => {
      const hit = !q || (card.dataset.search || "").includes(q);
      card.style.display = hit ? "" : "none";
    });
    document.querySelectorAll(".server-group").forEach((g) => {
      const any = [...g.querySelectorAll(".server-card")].some((c) => c.style.display !== "none");
      g.style.display = any ? "" : "none";
    });
  }

  /* ═══════════════════════════════════════════════════════════════
     8. ALERTS  (page · sidebar badge · tile · critical banner)
  ═══════════════════════════════════════════════════════════════ */
  const _sharedAlertsState = { at: 0, data: null, inflight: null };
  window.getSharedAlerts = function (force = false) {
    const now = Date.now();
    if (!force && _sharedAlertsState.data && now - _sharedAlertsState.at < 10000) {
      return Promise.resolve(_sharedAlertsState.data);
    }
    if (!force && _sharedAlertsState.inflight) return _sharedAlertsState.inflight;
    _sharedAlertsState.inflight = getJSON(`${API_BASE}/server_monitor/api/alerts`)
      .then((data) => {
        _sharedAlertsState.data = data;
        _sharedAlertsState.at = Date.now();
        window.dispatchEvent(new CustomEvent("sm:alerts-updated", { detail: data }));
        return data;
      })
      .finally(() => {
        _sharedAlertsState.inflight = null;
      });
    return _sharedAlertsState.inflight;
  };

  function _alertMatchesPreset(a, allowedNames) {
    if (Array.isArray(a.affected_servers) && a.affected_servers.length) {
      return a.affected_servers.some((n) => allowedNames.has(n));
    }
    return allowedNames.has(a.server);
  }

  function loadAlerts(force = false) {
    return window.getSharedAlerts(force)
      .then((data) => {
        const scoped = presetServers();
        const allowedNames = new Set(scoped.map((s) => s.name));
        const hasPreset = typeof window.hasActivePreset === "function" && window.hasActivePreset("dashboard");
        const filteredAlerts = hasPreset ? (data.alerts || []).filter((a) => _alertMatchesPreset(a, allowedNames)) : (data.alerts || []);
        const alertServersCnt = hasPreset
          ? new Set(filteredAlerts.flatMap((a) => (Array.isArray(a.affected_servers) && a.affected_servers.length ? a.affected_servers.filter((n) => allowedNames.has(n)) : [a.server]))).size
          : (data.alert_servers ?? 0);

        alertsData = {
          alerts: filteredAlerts,
          total_servers: hasPreset ? scoped.length : data.total_servers,
          alert_servers: alertServersCnt,
        };
        const count = filteredAlerts.length;
        const badge = $("alert-badge");
        if (badge) {
          badge.textContent = count;
          badge.style.display = count ? "" : "none";
        }
        const tile = $("alert-servers");
        if (tile) tile.textContent = alertServersCnt;
        renderAlertsPage();
        if (activeFilter === "alerts" && $("dashboard-page")?.classList.contains("active")) {
          renderFilteredView();
          applySearch();
        }
      })
      .catch((err) => console.warn("loadAlerts:", err));
  }

  function alertLevel(a) {
    if (a.severity === "critical" || a.severity === "warning") return a.severity;
    if (a.type === "Offline") return "critical";
    const m = String(a.message || "").match(/(\d+(?:\.\d+)?)\s*%/);
    const v = m ? parseFloat(m[1]) : NaN;
    if (!Number.isFinite(v)) return "warning";
    if (a.type === "CPU") return v >= settings.cpuCritical ? "critical" : "warning";
    if (a.type === "Memory") return v >= settings.memCritical ? "critical" : "warning";
    if (a.type === "Storage") return v >= DISK_CRIT ? "critical" : "warning";
    return "warning";
  }

  const ALERT_TYPE_META = {
    Offline: { label: "Offline Servers", icon: "fa-power-off", priority: 0 },
    RIDAM: { label: "RIDAM Service Alerts", icon: "fa-layer-group", priority: 1 },
    GeoEntity: { label: "GeoEntity Service Alerts", icon: "fa-globe-asia", priority: 1 },
    Mount: { label: "Mount Alerts", icon: "fa-hdd", priority: 2 },
    Storage: { label: "Storage Alerts", icon: "fa-database", priority: 3 },
    CPU: { label: "CPU Alerts", icon: "fa-microchip", priority: 4 },
    Memory: { label: "Memory Alerts", icon: "fa-memory", priority: 5 },
    Temperature: { label: "Temperature Alerts", icon: "fa-thermometer-half", priority: 6 },
  };

  function syncAlertsToolbarState() {
    document.querySelectorAll("[data-alert-group]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.alertGroup === alertsGroupMode);
    });
    document.querySelectorAll("[data-alert-sev]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.alertSev === alertsSeverityFilter);
    });
    const collapseWrap = $("alerts-collapse-btns");
    if (collapseWrap) {
      collapseWrap.style.display = alertsGroupMode === "flat" ? "none" : "flex";
    }
  }

  function renderAlertItemCard(a, lv, { showHost = true, showTypeBadge = true } = {}) {
    const primaryHost = (Array.isArray(a.affected_servers) && a.affected_servers[0]) || a.server;
    const srv = serversData.find((x) => x.name === primaryHost);
    const ipText = srv && srv.ip && !(a.shared_count > 1) ? ` <span class="alert-host-ip">${esc(srv.ip)}</span>` : "";
    const sharedPill = a.shared_count > 1
      ? ` <span class="alert-shared-pill" title="${esc((a.affected_servers || []).join(", "))}"><i class="fas fa-network-wired"></i> Shared · ${a.shared_count} servers</span>`
      : "";
    const hostsSub = a.shared_count > 1 && Array.isArray(a.affected_servers)
      ? `<div style="font-size:11px;color:var(--text-muted);margin-top:3px">Affected hosts: ${esc(a.affected_servers.join(", "))}</div>`
      : "";
    const appActions = (a.type === "RIDAM" || a.type === "GeoEntity") && a.agent_id
      ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
          ${a.can_restart && a.unit ? `<button type="button" class="btn-primary btn-xs" data-app-restart="1" data-agent-id="${esc(a.agent_id)}" data-unit="${esc(a.unit)}"><i class="fas fa-redo"></i> Restart ${esc(a.unit)}</button>` : ""}
          ${a.dismissible && a.baseline_key ? `<button type="button" class="btn-secondary btn-xs" data-app-dismiss="1" data-agent-id="${esc(a.agent_id)}" data-baseline-key="${esc(a.baseline_key)}" data-label="${esc(a.unit || a.type)}"><i class="fas fa-check"></i> Dismiss Retired</button>` : ""}
        </div>`
      : "";
    return `
      <div class="alert-card ${lv}" data-alert-server="${esc(primaryHost)}" data-alert-type="${esc(a.type)}" style="cursor:pointer" title="Open server details">
        <i class="fas ${lv === "critical" ? "fa-exclamation-circle" : "fa-exclamation-triangle"} alert-icon ${lv}"></i>
        <div class="alert-body">
          ${showHost ? `<div class="alert-server">${esc(a.server)}${ipText}${sharedPill}</div>` : sharedPill}
          <div class="alert-message">${esc(a.message)}</div>
          ${hostsSub}
          ${appActions}
        </div>
        <span class="alert-sev-pill ${lv}">${lv}</span>
        ${showTypeBadge ? `<span class="alert-type-badge ${esc(a.type)}">${esc(a.type)}</span>` : ""}
      </div>`;
  }

  function renderAlertsPage() {
    syncAlertsToolbarState();
    const c = $("alerts-container");
    const pillsEl = $("alerts-summary-pills");
    if (!c) return;
    if (!$("alerts-page")?.classList.contains("active")) {
      _dirtyPages.alerts = true;
      return;
    }
    _dirtyPages.alerts = false;
    const rawAlerts = (alertsData && alertsData.alerts) || [];
    const totalCrit = rawAlerts.filter((a) => alertLevel(a) === "critical").length;
    const totalWarn = rawAlerts.length - totalCrit;
    const affectedHosts = new Set(rawAlerts.flatMap((a) => (Array.isArray(a.affected_servers) && a.affected_servers.length ? a.affected_servers : [a.server]))).size;

    if (pillsEl) {
      pillsEl.innerHTML = `
        <span class="alerts-pill total">${rawAlerts.length} Alert${rawAlerts.length === 1 ? "" : "s"}</span>
        ${totalCrit ? `<span class="alerts-pill critical">${totalCrit} Critical</span>` : ""}
        ${totalWarn ? `<span class="alerts-pill warning">${totalWarn} Warning</span>` : ""}
        <span class="alerts-pill hosts">${affectedHosts} Host${affectedHosts === 1 ? "" : "s"}</span>
      `;
    }

    if (!rawAlerts.length) {
      const n = (alertsData && alertsData.total_servers) || 0;
      c.innerHTML = `
        <div class="empty-state">
          <i class="fas fa-check-circle" style="color:var(--success)"></i>
          <h3>All systems healthy</h3>
          <p>No active alerts${n ? ` across ${n} server${n === 1 ? "" : "s"}` : ""}.</p>
        </div>`;
      return;
    }

    const q = alertsSearchQuery.trim().toLowerCase();
    const rank = { critical: 0, warning: 1 };
    const filtered = rawAlerts
      .map((a) => ({ a, lv: alertLevel(a) }))
      .filter(({ a, lv }) => {
        if (alertsSeverityFilter !== "all" && lv !== alertsSeverityFilter) return false;
        if (q) {
          const srv = serversData.find((x) => x.name === a.server);
          const hay = `${a.server} ${srv?.ip || ""} ${a.type} ${a.message}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    if (!filtered.length) {
      c.innerHTML = `
        <div class="empty-state">
          <i class="fas fa-filter" style="color:var(--text-muted)"></i>
          <h3>No matching alerts</h3>
          <p>Try clearing the severity or search filter.</p>
        </div>`;
      return;
    }

    if (alertsGroupMode === "flat") {
      const sorted = [...filtered].sort(
        (x, y) => rank[x.lv] - rank[y.lv] || String(x.a.server).localeCompare(String(y.a.server)),
      );
      c.innerHTML = sorted.map(({ a, lv }) => renderAlertItemCard(a, lv)).join("");
      return;
    }

    const byKey = new Map();
    for (const item of filtered) {
      const key = alertsGroupMode === "host" ? (item.a.server || "Unknown") : (item.a.type || "Other");
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(item);
    }

    const groups = Array.from(byKey.entries()).map(([key, items]) => {
      items.sort(
        (x, y) =>
          rank[x.lv] - rank[y.lv] ||
          (alertsGroupMode === "host"
            ? String(x.a.type).localeCompare(String(y.a.type))
            : String(x.a.server).localeCompare(String(y.a.server))),
      );
      const crit = items.filter((x) => x.lv === "critical").length;
      const warn = items.length - crit;
      return { key, items, crit, warn };
    });

    groups.sort((g1, g2) => {
      if (alertsGroupMode === "type") {
        const p1 = (ALERT_TYPE_META[g1.key] || {}).priority ?? 99;
        const p2 = (ALERT_TYPE_META[g2.key] || {}).priority ?? 99;
        if (g1.crit !== g2.crit) return g2.crit - g1.crit;
        if (p1 !== p2) return p1 - p2;
        return g2.items.length - g1.items.length || g1.key.localeCompare(g2.key);
      }
      if (g1.crit !== g2.crit) return g2.crit - g1.crit;
      if (g1.warn !== g2.warn) return g2.warn - g1.warn;
      return String(g1.key).localeCompare(String(g2.key));
    });

    c.innerHTML = groups
      .map((g) => {
        const groupId = `${alertsGroupMode}:${g.key}`;
        const isCollapsed = collapsedAlertGroups.has(groupId);
        let iconCls = "fa-exclamation-triangle";
        let titleHtml = esc(g.key);
        let subtitleHtml = "";
        let extraAction = "";

        if (alertsGroupMode === "type") {
          const meta = ALERT_TYPE_META[g.key] || { label: `${g.key} Alerts`, icon: "fa-bell" };
          iconCls = meta.icon;
          const hostCnt = new Set(g.items.map((x) => x.a.server)).size;
          titleHtml = `${esc(meta.label)}`;
          subtitleHtml = `<span class="alert-group-sub">${hostCnt} host${hostCnt === 1 ? "" : "s"} affected</span>`;
        } else {
          iconCls = "fa-server";
          const srv = serversData.find((x) => x.name === g.key);
          const metaParts = [];
          if (srv?.ip) metaParts.push(srv.ip);
          if (srv?.group && srv.group !== "default") metaParts.push(srv.group);
          subtitleHtml = metaParts.length
            ? `<span class="alert-group-sub">${esc(metaParts.join(" · "))}</span>`
            : "";
          if (srv) {
            extraAction = `<button type="button" class="alert-open-host-btn" data-open-host="${esc(g.key)}" title="Inspect server"><i class="fas fa-external-link-alt"></i> Inspect</button>`;
          }
        }

        const headerStateCls = g.crit > 0 ? "has-critical" : "has-warning";
        return `
          <div class="alert-group-card ${headerStateCls} ${isCollapsed ? "collapsed" : ""}" data-group-id="${esc(groupId)}">
            <button type="button" class="alert-group-header" data-toggle-group="${esc(groupId)}" aria-expanded="${!isCollapsed}">
              <i class="fas ${isCollapsed ? "fa-chevron-right" : "fa-chevron-down"} alert-group-chevron"></i>
              <span class="alert-group-icon ${alertsGroupMode === "type" ? esc(g.key) : "host"}">
                <i class="fas ${iconCls}"></i>
              </span>
              <div class="alert-group-title-wrap">
                <span class="alert-group-title">${titleHtml}</span>
                ${subtitleHtml}
              </div>
              <div class="alert-group-counts">
                ${g.crit ? `<span class="alert-count-chip critical">${g.crit} Critical</span>` : ""}
                ${g.warn ? `<span class="alert-count-chip warning">${g.warn} Warning</span>` : ""}
                <span class="alert-count-chip total">${g.items.length}</span>
                ${extraAction}
              </div>
            </button>
            <div class="alert-group-body">
              ${g.items
                .map(({ a, lv }) =>
                  renderAlertItemCard(a, lv, {
                    showHost: alertsGroupMode !== "host",
                    showTypeBadge: alertsGroupMode !== "type",
                  }),
                )
                .join("")}
            </div>
          </div>`;
      })
      .join("");
  }

  /* ── critical banner + optional beep ── */
  function criticalServers() {
    return serversData.filter((s) => s.status === "online" && cardState(s) === "critical");
  }

  function playAlarm() {
    const now = Date.now();
    if (now - lastAlarmAt < 30000) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      audioCtx = audioCtx || new Ctx();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      for (let i = 0; i < 3; i++) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "square";
        osc.frequency.value = 880;
        gain.gain.value = 0.05;
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        const t = audioCtx.currentTime + i * 0.28;
        osc.start(t);
        osc.stop(t + 0.16);
      }
      lastAlarmAt = now;
    } catch (_) {
      /* autoplay blocked — banner is still shown */
    }
  }

  function updateCriticalBanner(force) {
    const crit = criticalServers().map((s) => s.name).sort();
    const key = crit.join("|");
    let banner = $("critical-alert-banner");

    if (!crit.length) {
      if (banner) banner.classList.remove("active");
      knownCritical = new Set();
      dismissedBannerKey = "";
      bannerPrimed = true;
      return;
    }

    if (!banner) {
      banner = document.createElement("div");
      banner.id = "critical-alert-banner";
      banner.className = "critical-alert-banner";
      banner.innerHTML = `
        <div class="banner-content">
          <i class="fas fa-exclamation-triangle banner-icon pulse"></i>
          <div>
            <div class="banner-text" id="critical-banner-title"></div>
            <div class="banner-servers" id="critical-banner-servers"></div>
          </div>
        </div>
        <button class="banner-close" id="critical-banner-close" aria-label="Dismiss">&times;</button>`;
      document.body.appendChild(banner);
      $("critical-banner-close").addEventListener("click", () => {
        banner.classList.remove("active");
        dismissedBannerKey = [...knownCritical].sort().join("|");
      });
    }

    $("critical-banner-title").textContent =
      crit.length === 1 ? "1 server is in a critical state" : `${crit.length} servers are in a critical state`;
    $("critical-banner-servers").textContent = crit.join(" · ");

    const fresh = crit.filter((n) => !knownCritical.has(n));
    knownCritical = new Set(crit);

    if (key !== dismissedBannerKey || force) banner.classList.add("active");
    // beep only for servers that BECAME critical after the first poll
    if (fresh.length && bannerPrimed && !force) playAlarm();
    bannerPrimed = true;
  }

  /* ═══════════════════════════════════════════════════════════════
     9. SERVER MODAL
  ═══════════════════════════════════════════════════════════════ */
  const TAB_IDS = ["overview", "alerts", "storage", "mounts", "processes", "services", "network", "sessions", "diagnostics", "history"];

  function _updateModalAlertBadge(s) {
    const b = $("modal-tab-alert-badge");
    if (!b || !s) return;
    const cnt = typeof window._countServerIssues === "function" ? window._countServerIssues(s) : 0;
    b.textContent = cnt;
    b.style.display = cnt > 0 ? "" : "none";
  }

  function openModal(agentId, tab) {
    const s = findServer(agentId);
    if (!s) return;
    currentAgentId = s.agent_id;
    const nameEl = $("modal-server-name");
    if (nameEl) nameEl.textContent = s.name;
    _updateModalAlertBadge(s);
    buildSwitcher();
    const modal = $("server-modal");
    if (modal) modal.classList.add("show");
    document.body.style.overflow = "hidden";
    activateTab(tab && TAB_IDS.includes(tab) ? tab : "overview", true);
  }

  function closeModal() {
    const modal = $("server-modal");
    if (modal) modal.classList.remove("show");
    document.body.style.overflow = "";
    currentAgentId = null; // also cancels any running storage-scan polling
  }

  function clearTabs() {
    TAB_IDS.forEach((t) => {
      if (t === "history") return; // static markup (hc-cpu / hc-mem / hc-sto)
      const el = $(`${t}-tab`);
      if (el) el.innerHTML = "";
    });
  }

  function switchServer(agentId) {
    const s = findServer(agentId);
    if (!s) return;
    currentAgentId = s.agent_id;
    $("modal-server-name").textContent = s.name;
    _updateModalAlertBadge(s);
    clearTabs();
    buildSwitcher();
    renderTab(activeTab);
  }

  function buildSwitcher() {
    const box = $("modal-server-switcher");
    if (!box) return;
    const list = visibleServers().slice().sort(byName);
    const idx = list.findIndex((s) => s.agent_id === currentAgentId);
    if (list.length < 2) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML = `
      <div class="server-switcher">
        <button class="switcher-btn" data-switch="-1" title="Previous server"><i class="fas fa-chevron-left"></i></button>
        <select class="switcher-select" id="switcher-select">
          ${list
            .map(
              (s) =>
                `<option value="${esc(s.agent_id)}" ${s.agent_id === currentAgentId ? "selected" : ""}>${esc(s.name)}</option>`,
            )
            .join("")}
        </select>
        <span class="switcher-counter">${idx + 1} / ${list.length}</span>
        <button class="switcher-btn" data-switch="1" title="Next server"><i class="fas fa-chevron-right"></i></button>
      </div>`;
  }

  function stepServer(delta) {
    const list = visibleServers().slice().sort(byName);
    if (!list.length) return;
    const idx = list.findIndex((s) => s.agent_id === currentAgentId);
    const next = list[(idx + delta + list.length) % list.length];
    if (next) switchServer(next.agent_id);
  }

  function activateTab(tab, focusTab) {
    activeTab = tab;
    let activeEl = null;
    document.querySelectorAll("#server-modal .tab").forEach((t) => {
      const isAct = t.dataset.tab === tab;
      t.classList.toggle("active", isAct);
      t.setAttribute("aria-selected", isAct ? "true" : "false");
      t.setAttribute("tabindex", isAct ? "0" : "-1");
      if (isAct) activeEl = t;
    });
    TAB_IDS.forEach((t) => {
      const el = $(`${t}-tab`);
      if (el) el.classList.toggle("active", t === tab);
    });
    if (activeEl) {
      activeEl.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (focusTab) activeEl.focus({ preventScroll: true });
    }
    renderTab(tab);
  }

  /** live refresh while the modal is open */
  function refreshModal() {
    const modal = $("server-modal");
    if (!modal || !modal.classList.contains("show")) return;
    const s = currentServer();
    if (!s) return;
    $("modal-server-name").textContent = s.name;
    _updateModalAlertBadge(s);
    if (activeTab === "history") return; // charts don't need a 30s redraw
    if (activeTab === "storage") {
      // never wipe a scan panel that is loading or showing results
      const tab = $("storage-tab");
      if (tab && tab.querySelector(".storage-analysis-panel[style*='block']")) return;
    }
    renderTab(activeTab);
  }

  function renderTab(tab) {
    const s = currentServer();
    if (!s) return;
    const el = $(`${tab}-tab`);
    if (!el) return;

    if (tab === "history") return renderHistoryTab(s);
    if (tab === "alerts") {
      return typeof window.renderServerAlertsTab === "function"
        ? window.renderServerAlertsTab(s, el)
        : (el.innerHTML = `<div class="ov-no-data">features.js not loaded</div>`);
    }

    const m = metricsOf(s);
    if (!Object.keys(m).length) {
      el.innerHTML = noDataHTML(s);
      return;
    }
    switch (tab) {
      case "overview":
        return renderOverviewTab(s, el);
      case "storage":
        return renderStorageTab(s, el);
      case "mounts":
        return typeof window.renderServerMountsTab === "function"
          ? window.renderServerMountsTab(s, el)
          : (el.innerHTML = `<div class="ov-no-data">features.js not loaded</div>`);
      case "processes":
        return renderProcessesTab(s, el);
      case "services":
        return renderServicesTab(s, el);
      case "network":
        return renderNetworkTab(s, el);
      case "sessions":
        return renderSessionsTab(s, el);
      case "diagnostics":
        return typeof window.renderServerDiagnosticsTab === "function"
          ? window.renderServerDiagnosticsTab(s, el)
          : (el.innerHTML = `<div class="ov-no-data">features.js not loaded</div>`);
    }
  }

  function noDataHTML(s) {
    const msg =
      s.status === "pending"
        ? "Waiting for this agent to connect for the first time."
        : s.status === "offline"
          ? `No metrics were received. Last seen ${esc(timeAgo(s.last_seen))}.`
          : "No metrics received yet.";
    return `<div class="ov-no-data"><i class="fas fa-satellite-dish" style="font-size:28px;display:block;margin-bottom:10px"></i>${msg}</div>`;
  }

  function noticeHTML(s) {
    if (s.status === "online") return "";
    return `<div class="tab-notice"><i class="fas fa-exclamation-triangle"></i>
      Server is <b>${esc(s.status)}</b> — showing the last known data (${esc(fmtIST(s.last_seen))}).</div>`;
  }

  /* ═══════════════════════════════════════════════════════════════
     10. TAB: OVERVIEW
  ═══════════════════════════════════════════════════════════════ */
  function ovStat(val, lbl) {
    return `<div class="ov-stat"><div class="ov-stat-val">${val}</div><div class="ov-stat-lbl">${lbl}</div></div>`;
  }

  function infoRow(lbl, val, mono) {
    return `<div class="ov-info-row"><span class="ov-info-lbl">${lbl}</span>
            <span class="ov-info-val${mono ? " mono" : ""}">${val}</span></div>`;
  }

  function renderOverviewTab(s, el) {
    const m = metricsOf(s);
    const sys = m.system || {};
    const cpu = m.cpu;
    const mem = m.memory;
    const swap = m.swap;
    const la = m.load_avg || {};
    const freq = m.cpu_freq && m.cpu_freq.current;

    const cpuCard = isNum(cpu)
      ? `<div class="ov-big-num ${cpuLevel(cpu)}">${cpu.toFixed(1)}<span class="ov-unit">%</span></div>
         <div class="ov-bar-wrap"><div class="ov-bar ${cpuLevel(cpu)}" style="width:${Math.min(100, cpu)}%"></div></div>
         <div class="ov-stat-row" style="margin-top:14px">
           ${ovStat(isNum(m.cpu_count) ? m.cpu_count : "—", "Cores")}
           ${ovStat(isNum(la["1m"]) ? la["1m"].toFixed(2) : "—", "Load 1m")}
           ${ovStat(isNum(la["5m"]) ? la["5m"].toFixed(2) : "—", "Load 5m")}
           ${ovStat(isNum(la["15m"]) ? la["15m"].toFixed(2) : "—", "Load 15m")}
         </div>`
      : `<div class="ov-no-data">No CPU data</div>`;

    const memCard =
      mem && isNum(mem.percent)
        ? `<div class="ov-big-num ${memLevel(mem.percent)}">${mem.percent.toFixed(1)}<span class="ov-unit">%</span></div>
           <div class="ov-bar-wrap"><div class="ov-bar ${memLevel(mem.percent)}" style="width:${Math.min(100, mem.percent)}%"></div></div>
           <div class="ov-stat-row" style="margin-top:14px">
             ${ovStat(fmtBytes(mem.used), "Used")}
             ${ovStat(fmtBytes(mem.free), "Available")}
             ${ovStat(fmtBytes(mem.total), "Total")}
             ${ovStat(swap && swap.total > 0 ? fmtPct(swap.percent, 0) : "—", "Swap")}
           </div>
           ${
             swap && swap.total > 0
               ? `<div class="ov-swap-row"><i class="fas fa-exchange-alt"></i>
                  Swap ${fmtBytes(swap.used)} / ${fmtBytes(swap.total)}</div>`
               : ""
           }`
        : `<div class="ov-no-data">No memory data</div>`;

    const addP = m.additional_params || {};
    const hw = m.hardware || s.hardware || {};
    const gpuInfo = m.gpu && m.gpu.gpus ? `${m.gpu.gpus.length} NVIDIA GPU` : "—";
    const serialVal = s.serial_number || hw.serial_number || sys.serial_number || "—";
    const idDisplay = s.asset_id ? `${s.asset_id} (Agent: ${s.agent_id})` : (s.agent_id || "—");
    const info = [
      infoRow("Name", esc(s.name)),
      infoRow("Server ID", esc(idDisplay), true),
      infoRow("Room Number", esc(s.room_number || "—")),
      infoRow("Rack Number", esc(s.rack_number || "—")),
      infoRow("IP address", esc(s.ip || "—"), true),
      infoRow("Hostname", esc(sys.hostname || "—"), true),
      infoRow("Serial number", esc(serialVal), true),
      infoRow("Model", esc(hw.manufacturer && hw.product_name ? `${hw.manufacturer} ${hw.product_name}` : hw.product_name || "—")),
      infoRow("OS", esc(sys.platform || hw.os_pretty || "—")),
      infoRow("Group", esc(s.group || "default")),
      infoRow("Uptime", esc(fmtUptime(m.uptime_seconds))),
      infoRow("Processes", isNum(m.process_count) ? m.process_count : "—"),
      infoRow("CPU frequency", isNum(freq) ? (freq / 1000).toFixed(2) + " GHz" : "—"),
      infoRow("Root disk", fmtPct(rootPercent(s), 1)),
      infoRow("Inlet temp", addP.inlet_temp_c != null ? `${addP.inlet_temp_c} °C` : "—"),
      infoRow("GPU", esc(gpuInfo)),
      infoRow("Poll interval", `${num(s.poll_interval, 30)}s`),
      infoRow("Last seen", esc(fmtIST(s.last_seen))),
    ].join("");

    const hwRows = [
      infoRow("Serial Number", esc(serialVal), true),
      infoRow("Serial Source", esc(hw.serial_source || "—")),
      infoRow("System UUID", esc(hw.system_uuid || "—"), true),
      infoRow("Manufacturer", esc(hw.manufacturer || "—")),
      infoRow("Product / Model", esc(hw.product_name || "—")),
      infoRow("Board / Serial", esc(`${hw.board_name || "—"} (${hw.board_serial || "—"})`)),
      infoRow("BIOS", esc(`${hw.bios_vendor || "—"} ${hw.bios_version || ""} ${hw.bios_date ? "(" + hw.bios_date + ")" : ""}`)),
      infoRow("Chassis Asset Tag", esc(hw.asset_tag || "—"), true),
      infoRow("CPU Model", esc(hw.cpu_model || "—")),
      infoRow("Cores (Phys / Log)", esc(hw.physical_cores ? `${hw.physical_cores} / ${hw.logical_cores}` : "—")),
      infoRow("Kernel / Arch", esc(`${hw.kernel || sys.kernel || "—"} (${hw.architecture || sys.architecture || "—"})`), true),
      infoRow("Virtualization", esc(hw.virtualization || "—")),
      infoRow("Primary MAC", esc(hw.primary_mac || "—"), true),
      infoRow("Machine ID", esc(hw.machine_id || "—"), true),
      infoRow("Agent Version", esc(`${m.agent_version || "2.0"} (${String(s.agent_hash || m.agent_hash || "").slice(0, 10) || "—"})`), true),
    ].join("");

    const procs = (m.processes || []).slice(0, 5);
    const procCard = procs.length
      ? `<div class="proc-mini-list">
           <div class="proc-mini-header"><span>Process</span><span>User</span><span style="text-align:right">CPU</span><span style="text-align:right">MEM</span></div>
           ${procs
             .map(
               (p) => `
             <div class="proc-mini-row">
               <span class="proc-name" title="${esc(p.cmd || p.name)}">${esc(p.name)}</span>
               <span class="proc-user">${esc(p.user)}</span>
               <span class="proc-cpu ${cpuLevel(p.cpu)}">${num(p.cpu).toFixed(1)}%</span>
               <span class="proc-mem ${memLevel(p.mem)}">${num(p.mem).toFixed(1)}%</span>
             </div>`,
             )
             .join("")}
         </div>`
      : `<div class="ov-no-data">No process data</div>`;

    el.innerHTML = `
      ${noticeHTML(s)}
      <div class="overview-grid">
        <div class="ov-card"><div class="ov-card-title"><i class="fas fa-microchip"></i> CPU</div>${cpuCard}</div>
        <div class="ov-card"><div class="ov-card-title"><i class="fas fa-memory"></i> Memory</div>${memCard}</div>
        <div class="ov-card"><div class="ov-card-title"><i class="fas fa-info-circle"></i> System</div>
          <div class="ov-info-grid">${info}</div></div>
        <div class="ov-card">
          <div class="ov-card-title" style="justify-content:space-between">
            <span><i class="fas fa-th-list"></i> Top processes</span>
            <button class="btn-link" data-goto-tab="processes">View all →</button>
          </div>
          ${procCard}
        </div>
        <div class="ov-card" style="grid-column: 1 / -1">
          <div class="ov-card-title"><i class="fas fa-barcode"></i> Hardware, Serial &amp; BIOS Identity</div>
          <div class="ov-info-grid" style="grid-template-columns: repeat(auto-fit, minmax(260px, 1fr))">${hwRows}</div>
        </div>
        ${typeof window.renderModalOverviewStacksSummary === "function" ? window.renderModalOverviewStacksSummary(s) : ""}
      </div>`;
  }

  /* ═══════════════════════════════════════════════════════════════
     11. TAB: DISKS (+ storage analysis via the agent's du scan)
  ═══════════════════════════════════════════════════════════════ */
  function donutSVG(percent, level) {
    const r = 34;
    const c = 2 * Math.PI * r;
    const p = Math.max(0, Math.min(100, percent));
    const color =
      { critical: "var(--danger)", warning: "var(--warning)", moderate: "var(--info)", normal: "var(--success)" }[
        level
      ] || "var(--accent)";
    return `<svg width="88" height="88" viewBox="0 0 88 88" style="color:var(--text-primary);flex-shrink:0" role="img" aria-label="${Math.round(p)}% used">
      <circle cx="44" cy="44" r="${r}" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="9"/>
      <circle cx="44" cy="44" r="${r}" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round"
        stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - p / 100)).toFixed(2)}" transform="rotate(-90 44 44)"/>
      <text x="44" y="49" text-anchor="middle" font-size="15" font-weight="800" fill="currentColor">${Math.round(p)}%</text>
    </svg>`;
  }

  const NET_FS_SET = new Set([
    "nfs", "nfs4", "cifs", "smb", "smb3", "smbfs", "sshfs", "fuse.sshfs",
    "glusterfs", "ceph", "lustre", "afs", "ncpfs", "9p", "davfs", "fuse.davfs", "fuse.rclone",
  ]);
  const VIRTUAL_FS_SET = new Set(["tmpfs", "devtmpfs", "squashfs", "overlay", "autofs"]);

  function isNetworkDiskEntry(d, networkMountSet) {
    if (!d) return false;
    const fs = String(d.fstype || "").toLowerCase().trim();
    const dev = String(d.device || d.filesystem || "").trim();
    const mp = String(d.mountpoint || "").trim();
    if (NET_FS_SET.has(fs)) return true;
    if (dev.startsWith("//") || dev.startsWith("\\\\")) return true;
    if (dev.includes(":") && !dev.startsWith("/")) return true;
    if (networkMountSet && networkMountSet.has(mp)) return true;
    return false;
  }

  function renderStorageTab(s, el) {
    const m = metricsOf(s);
    const netMounts = ((m.mounts_analysis || {}).mounts || []).filter((mt) => mt && mt.mount_point);
    const netMountSet = new Set(netMounts.map((mt) => mt.mount_point));

    const allDisks = (m.storage || []).filter((d) => d && d.total > 0);
    const disks = allDisks
      .filter((d) => !VIRTUAL_FS_SET.has(String(d.fstype || "").toLowerCase()) && !isNetworkDiskEntry(d, netMountSet))
      .sort((a, b) => (a.mountpoint === "/" ? -1 : b.mountpoint === "/" ? 1 : b.percent - a.percent));

    const netNote = netMounts.length
      ? `<div class="tab-notice" style="color:var(--info);border-color:rgba(6,182,212,.25);background:rgba(6,182,212,.07)">
           <i class="fas fa-info-circle"></i>
           <span>Showing <b>${disks.length}</b> local disk${disks.length === 1 ? "" : "s"} only. <b>${netMounts.length}</b> network mount${netMounts.length === 1 ? "" : "s"} (NFS/CIFS/SSHFS) are in the Mounts tab.</span>
           <button class="btn-secondary btn-xs" style="margin-left:auto" data-goto-tab="mounts"><i class="fas fa-folder-open"></i> Open Mounts</button>
         </div>`
      : "";

    if (!disks.length) {
      el.innerHTML = `${noticeHTML(s)}${netNote}<div class="ov-no-data">No local disks reported by the agent.</div>`;
      return;
    }

    const badgeText = { critical: "Critical", warning: "Warning", moderate: "Moderate", normal: "Healthy" };
    el.innerHTML = `
      ${noticeHTML(s)}${netNote}
      <div class="storage-cards-grid">
        ${disks
          .map((d) => {
            const lv = diskLevel(d.percent);
            return `
          <div class="storage-card ${lv === "critical" || lv === "warning" ? lv : ""}">
            <div class="storage-card-header">
              <div class="storage-card-title">
                <h4>${esc(d.mountpoint)}</h4>
                <p>${esc(d.device || "—")} · ${esc(d.fstype || "—")}</p>
              </div>
              <span class="storage-status-badge ${lv}">${badgeText[lv] || "—"}</span>
            </div>
            <div class="storage-donut">
              ${donutSVG(num(d.percent), lv)}
              <div class="storage-donut-stats">
                <span>Used <b>${fmtBytes(d.used)}</b></span>
                <span>Free <b>${fmtBytes(d.free)}</b></span>
                <span>Total <b>${fmtBytes(d.total)}</b></span>
              </div>
            </div>
            <div class="storage-bar-track"><div class="storage-bar-fill ${lv}" style="width:${Math.min(100, num(d.percent))}%"></div></div>
            <button class="btn-analyse" data-action="scan" data-mount="${esc(d.mountpoint)}" data-used="${num(d.used)}">
              <i class="fas fa-search-plus"></i> Analyse usage
            </button>
            <div class="storage-analysis-panel" style="display:none"></div>
          </div>`;
          })
          .join("")}
      </div>`;
  }

  function scanLoadingHTML(text, progress) {
    return `
      <div class="analysis-loading">
        <i class="fas fa-spinner fa-spin" style="margin-top:2px"></i>
        <div style="flex:1">
          <div>${esc(text)}</div>
          <div class="analysis-progress-bar"><div class="analysis-progress-fill" style="width:${Math.round(progress)}%"></div></div>
        </div>
      </div>`;
  }

  async function startStorageScan(btn) {
    const card = btn.closest(".storage-card");
    const panel = card && card.querySelector(".storage-analysis-panel");
    const mount = btn.dataset.mount;
    const used = num(btn.dataset.used);
    const agentId = currentAgentId;
    if (!panel || !mount || !agentId) return;

    const alive = () => currentAgentId === agentId && document.body.contains(panel);
    const resetBtn = () => {
      btn.disabled = false;
      btn.innerHTML = '<i class="fas fa-redo"></i> Re-scan';
    };
    const resultURL = `${API_BASE}/server_monitor/api/agents/${encodeURIComponent(agentId)}/storage-result?mountpoint=${encodeURIComponent(mount)}`;

    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Scanning…';
    panel.style.display = "block";
    panel.innerHTML = scanLoadingHTML("Queuing scan…", 4);

    // The agent caches old results, so remember the previous timestamp and wait for a newer one
    let prevScannedAt = null;
    try {
      const r = await fetch(resultURL, { cache: "no-store" });
      const j = await r.json();
      if (j && j.scanned_at) prevScannedAt = j.scanned_at;
    } catch (_) {
      /* no previous result */
    }

    try {
      await postJSON(`${API_BASE}/server_monitor/api/agents/${encodeURIComponent(agentId)}/storage-scan`, { mountpoint: mount });
    } catch (err) {
      panel.innerHTML = `<div class="analysis-error"><i class="fas fa-exclamation-circle"></i> Could not queue the scan: ${esc(err.message)}</div>`;
      resetBtn();
      return;
    }

    const started = Date.now();
    const MAX_MS = 6 * 60 * 1000;
    while (Date.now() - started < MAX_MS) {
      await sleep(3000);
      if (!alive()) return; // modal closed / server switched / tab re-rendered
      const elapsed = Math.round((Date.now() - started) / 1000);
      let j = null;
      try {
        const r = await fetch(resultURL, { cache: "no-store" });
        j = await r.json();
      } catch (_) {
        /* transient — keep polling */
      }
      if (j && j.scanned_at && j.scanned_at !== prevScannedAt) {
        if (j.ok) {
          renderScanResult(panel, j, used);
        } else {
          panel.innerHTML = `<div class="analysis-error"><i class="fas fa-exclamation-circle"></i> ${esc(j.error || "Scan failed")}</div>`;
        }
        resetBtn();
        return;
      }
      const pct = Math.min(92, 6 + (elapsed / 150) * 86);
      panel.innerHTML = scanLoadingHTML(
        `Waiting for the agent to scan ${mount}… ${elapsed}s (the agent picks the request up on its next poll; large disks can take a few minutes)`,
        pct,
      );
    }
    panel.innerHTML = `<div class="analysis-error"><i class="fas fa-clock"></i> Timed out waiting for the agent. Check that it is running the latest agent.py, then try again.</div>`;
    resetBtn();
  }

  /* ─── WinDirStat-style Squarified Cushion Treemap ─── */
  const TREEMAP_CATEGORY_COLORS = [
    { key: "archives", label: "Archives (.tar/.gz/.zip/.xz)", color: "#dc2626", exts: new Set(["tar", "gz", "tgz", "zip", "bz2", "xz", "zst", "7z", "rar", "lz4"]) },
    { key: "logs", label: "Logs & Text (.log/.txt/.csv)", color: "#4f46e5", exts: new Set(["log", "out", "txt", "csv", "tsv", "md", "err"]) },
    { key: "code", label: "Code & Config (.py/.js/.json/.yml)", color: "#16a34a", exts: new Set(["py", "js", "ts", "jsx", "tsx", "sh", "go", "rs", "java", "c", "cpp", "h", "yaml", "yml", "json", "xml", "html", "css", "conf", "ini", "toml"]) },
    { key: "models", label: "Models, Images & Binaries (.pt/.bin/.iso)", color: "#ca8a04", exts: new Set(["pt", "pth", "safetensors", "onnx", "gguf", "ckpt", "bin", "so", "o", "a", "iso", "img", "qcow2", "vmdk", "whl", "deb", "rpm"]) },
    { key: "media", label: "Media & Imagery (.tif/.png/.mp4)", color: "#c026d3", exts: new Set(["tif", "tiff", "png", "jpg", "jpeg", "webp", "gif", "bmp", "mp4", "mkv", "avi", "mov", "wav", "mp3", "fits"]) },
    { key: "data", label: "Databases & Arrays (.db/.h5/.parquet/.nc)", color: "#0891b2", exts: new Set(["db", "sqlite", "sqlite3", "parquet", "h5", "hdf5", "nc", "npy", "npz", "arrow", "sql", "hdf", "mat", "pkl"]) },
    { key: "other", label: "Directories / Other Files", color: "#ea580c", exts: new Set() },
  ];
  const _EXT_COLOR_MAP = {};
  TREEMAP_CATEGORY_COLORS.forEach((cat) => cat.exts.forEach((e) => { _EXT_COLOR_MAP[e] = cat; }));
  const _FALLBACK_PALETTE = ["#4f46e5", "#dc2626", "#16a34a", "#ca8a04", "#c026d3", "#0891b2", "#ea580c", "#7c3aed", "#059669", "#db2777"];

  function _treemapCategoryFor(item) {
    const ext = String(item.ext || "").replace(/^\./, "").toLowerCase();
    if (ext && _EXT_COLOR_MAP[ext]) return _EXT_COLOR_MAP[ext];
    if (item.isDir) {
      let h = 0;
      const str = String(item.name || item.path || "");
      for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
      return { key: "dir", label: "Directory", color: _FALLBACK_PALETTE[h % _FALLBACK_PALETTE.length] };
    }
    return TREEMAP_CATEGORY_COLORS[TREEMAP_CATEGORY_COLORS.length - 1];
  }

  function _squarifyLayout(items, x, y, w, h) {
    const valid = items.filter((it) => num(it.value) > 0).sort((a, b) => num(b.value) - num(a.value));
    if (!valid.length || w <= 2 || h <= 2) return [];
    const total = valid.reduce((s, it) => s + num(it.value), 0);
    if (total <= 0) return [];
    const scaled = valid.map((it) => ({ ...it, area: (num(it.value) / total) * (w * h) }));
    const rects = [];

    const worstAspect = (row, side) => {
      if (!row.length || side <= 0) return Infinity;
      const sum = row.reduce((s, r) => s + r.area, 0);
      const maxA = Math.max(...row.map((r) => r.area));
      const minA = Math.min(...row.map((r) => r.area));
      const s2 = side * side;
      return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
    };

    const placeRow = (row, rx, ry, rw, rh) => {
      const sum = row.reduce((s, r) => s + r.area, 0);
      if (rw >= rh) {
        const colW = sum / Math.max(1, rh);
        let cy = ry;
        row.forEach((it) => {
          const ih = it.area / Math.max(0.1, colW);
          rects.push({ item: it, x: rx, y: cy, w: colW, h: ih });
          cy += ih;
        });
        return { x: rx + colW, y: ry, w: Math.max(0, rw - colW), h: rh };
      } else {
        const rowH = sum / Math.max(1, rw);
        let cx = rx;
        row.forEach((it) => {
          const iw = it.area / Math.max(0.1, rowH);
          rects.push({ item: it, x: cx, y: ry, w: iw, h: rowH });
          cx += iw;
        });
        return { x: rx, y: ry + rowH, w: rw, h: Math.max(0, rh - rowH) };
      }
    };

    let idx = 0;
    let curX = x, curY = y, curW = w, curH = h;
    let row = [];
    while (idx < scaled.length) {
      const next = scaled[idx];
      const side = Math.min(curW, curH);
      if (!row.length || worstAspect([...row, next], side) <= worstAspect(row, side)) {
        row.push(next);
        idx++;
      } else {
        const rem = placeRow(row, curX, curY, curW, curH);
        curX = rem.x; curY = rem.y; curW = rem.w; curH = rem.h;
        row = [];
      }
    }
    if (row.length) placeRow(row, curX, curY, curW, curH);
    return rects;
  }

  function _treemapItemsForState(panel) {
    const st = panel._scan;
    if (!st) return [];
    const mode = st.treemapMode || "mixed";
    const drill = st.drillPath || "";

    if (mode === "filetypes") {
      return (st.fileTypes || []).map((ft) => ({
        name: `.${ft.extension}`,
        path: `.${ft.extension} (${ft.count} files)`,
        ext: ft.extension,
        isDir: false,
        value: num(ft.size_bytes) > 0 ? num(ft.size_bytes) : Math.max(1, num(ft.count) * 1024),
        sizeHuman: ft.size_human || `${ft.count} files`,
        count: ft.count,
      }));
    }

    if (mode === "files") {
      return (st.topFiles || []).map((f) => {
        const base = f.path.split("/").pop() || f.path;
        const ext = base.includes(".") ? base.split(".").pop() : "";
        return {
          name: base,
          path: f.path,
          ext,
          isDir: false,
          value: num(f.size_bytes),
          sizeHuman: f.size || fmtBytes(f.size_bytes),
        };
      });
    }

    // "mixed" or "folders": show immediate children under drillPath, plus files in drillPath
    const cleanMount = String(st.mount || "/").replace(/\/+$/, "") || "/";
    const rootPrefix = drill || cleanMount;
    const normRoot = rootPrefix === "/" ? "/" : rootPrefix.replace(/\/+$/, "");

    const childDirs = st.entries.filter((e) => {
      const p = String(e.path || "").replace(/\/+$/, "");
      if (!p || p === normRoot || num(e.size_bytes) <= 0) return false;
      if (normRoot === "/") {
        return p.startsWith("/") && p.slice(1).indexOf("/") === -1;
      }
      if (!p.startsWith(normRoot + "/")) return false;
      const rest = p.slice(normRoot.length + 1);
      return rest.length > 0 && !rest.includes("/");
    });

    const items = childDirs.map((d) => ({
      name: d.path.split("/").pop() || d.path,
      path: d.path,
      isDir: true,
      canDrill: st.entries.some((sub) => sub.path.startsWith(d.path.replace(/\/+$/, "") + "/") && num(sub.size_bytes) > 0) ||
                st.topFiles.some((f) => f.path.startsWith(d.path.replace(/\/+$/, "") + "/")),
      value: num(d.size_bytes),
      sizeHuman: d.size_human || fmtBytes(d.size_bytes),
    }));

    // Also include large files residing under rootPrefix (direct or when drilled in)
    (st.topFiles || []).forEach((f) => {
      const p = String(f.path || "");
      const inScope = normRoot === "/" ? p.startsWith("/") : p.startsWith(normRoot + "/");
      if (!inScope) return;
      const coveredByChild = childDirs.some((d) => p.startsWith(d.path.replace(/\/+$/, "") + "/"));
      if (!coveredByChild || !childDirs.length) {
        const base = p.split("/").pop() || p;
        const ext = base.includes(".") ? base.split(".").pop() : "";
        items.push({
          name: base,
          path: p,
          ext,
          isDir: false,
          value: num(f.size_bytes),
          sizeHuman: f.size || fmtBytes(f.size_bytes),
        });
      }
    });

    if (!items.length && !drill) {
      return st.entries.filter((e) => num(e.size_bytes) > 0).slice(0, 40).map((d) => ({
        name: d.path.split("/").pop() || d.path,
        path: d.path,
        isDir: true,
        value: num(d.size_bytes),
        sizeHuman: d.size_human || fmtBytes(d.size_bytes),
      }));
    }
    return items;
  }

  function renderStorageTreemap(panel) {
    const st = panel._scan;
    const canvas = panel.querySelector(".tm-canvas");
    const crumb = panel.querySelector(".tm-breadcrumb");
    const tip = panel.querySelector(".tm-tooltip");
    if (!st || !canvas) return;

    const cleanMount = String(st.mount || "/").replace(/\/+$/, "") || "/";
    if (crumb) {
      const mode = st.treemapMode || "mixed";
      if (mode !== "mixed") {
        crumb.innerHTML = `<span class="dim">${mode === "filetypes" ? "Showing size distribution by file extension" : "Showing largest scanned files colored by extension"}</span>`;
      } else if (!st.drillPath || st.drillPath === cleanMount) {
        crumb.innerHTML = `<span class="tm-crumb active">${esc(cleanMount)}</span> <span class="dim" style="font-size:11px">(click a folder block to zoom in)</span>`;
      } else {
        const rel = st.drillPath.slice(cleanMount === "/" ? 0 : cleanMount.length).split("/").filter(Boolean);
        let acc = cleanMount === "/" ? "" : cleanMount;
        const parts = [`<button type="button" class="tm-crumb-btn" data-drill="">${esc(cleanMount)}</button>`];
        rel.forEach((seg, idx) => {
          acc = `${acc}/${seg}`;
          if (idx === rel.length - 1) parts.push(`<span class="tm-crumb active">${esc(seg)}</span>`);
          else parts.push(`<button type="button" class="tm-crumb-btn" data-drill="${esc(acc)}">${esc(seg)}</button>`);
        });
        crumb.innerHTML = parts.join(`<span class="dim">/</span>`) +
          `<button type="button" class="btn-secondary btn-xs" style="margin-left:auto" data-drill=""><i class="fas fa-undo"></i> Reset Zoom</button>`;
      }
    }

    const items = _treemapItemsForState(panel);
    const wrap = canvas.parentElement;
    const cssW = Math.max(320, wrap.clientWidth || 720);
    const cssH = 290;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#080d18";
    ctx.fillRect(0, 0, cssW, cssH);

    if (!items.length) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "13px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("No sized blocks available for this view.", cssW / 2, cssH / 2);
      panel._tmRects = [];
      return;
    }

    const totalAreaBytes = items.reduce((s, it) => s + num(it.value), 0);
    const rects = _squarifyLayout(items, 2, 2, cssW - 4, cssH - 4);
    panel._tmRects = rects;
    panel._tmTotal = totalAreaBytes;

    const drawRects = (hoverIdx) => {
      ctx.fillStyle = "#080d18";
      ctx.fillRect(0, 0, cssW, cssH);
      rects.forEach((r, idx) => {
        if (r.w < 1 || r.h < 1) return;
        const cat = _treemapCategoryFor(r.item);
        const cx = r.x + r.w * 0.42;
        const cy = r.y + r.h * 0.38;
        const rad = Math.max(r.w, r.h) * 0.72;
        const grad = ctx.createRadialGradient(cx, cy, 1, cx, cy, rad);
        grad.addColorStop(0, "#ffffff");
        grad.addColorStop(0.28, cat.color);
        grad.addColorStop(1, "#0b1120");
        ctx.fillStyle = grad;
        ctx.fillRect(r.x, r.y, r.w, r.h);

        ctx.strokeStyle = idx === hoverIdx ? "#ffffff" : "rgba(5, 8, 16, 0.85)";
        ctx.lineWidth = idx === hoverIdx ? 2 : 1;
        ctx.strokeRect(r.x + 0.5, r.y + 0.5, Math.max(0, r.w - 1), Math.max(0, r.h - 1));

        if (r.w >= 58 && r.h >= 24) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(r.x + 4, r.y + 3, r.w - 8, r.h - 6);
          ctx.clip();
          ctx.font = "700 11px sans-serif";
          ctx.fillStyle = "#ffffff";
          ctx.shadowColor = "rgba(0,0,0,0.9)";
          ctx.shadowBlur = 4;
          ctx.fillText(r.item.name, r.x + 6, r.y + 15);
          if (r.h >= 38) {
            ctx.font = "600 10px monospace";
            ctx.fillStyle = "rgba(255,255,255,0.9)";
            ctx.fillText(r.item.sizeHuman || fmtBytes(r.item.value), r.x + 6, r.y + 29);
          }
          ctx.restore();
        }
      });
    };

    drawRects(-1);

    canvas.onmousemove = (ev) => {
      const br = canvas.getBoundingClientRect();
      const mx = ev.clientX - br.left;
      const my = ev.clientY - br.top;
      const hitIdx = rects.findIndex((r) => mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h);
      drawRects(hitIdx);
      if (hitIdx >= 0 && tip) {
        const hit = rects[hitIdx].item;
        const pct = totalAreaBytes > 0 ? ((hit.value / totalAreaBytes) * 100).toFixed(1) : "0";
        const cat = _treemapCategoryFor(hit);
        canvas.style.cursor = hit.canDrill ? "pointer" : "default";
        tip.style.display = "block";
        tip.innerHTML = `<div style="display:flex;align-items:center;gap:6px"><span class="tm-swatch" style="background:${cat.color}"></span><b>${esc(hit.name)}</b></div>
          <div class="mono dim" style="font-size:10.5px;margin-top:2px;word-break:break-all">${esc(hit.path)}</div>
          <div style="margin-top:4px;font-size:11px"><b>${esc(hit.sizeHuman || fmtBytes(hit.value))}</b> · ${pct}% · ${esc(cat.label)}</div>
          ${hit.canDrill ? `<div style="font-size:10px;color:var(--accent-light);margin-top:2px">Click to drill down →</div>` : ""}`;
        tip.style.left = `${Math.min(cssW - 230, Math.max(8, mx + 12))}px`;
        tip.style.top = `${Math.min(cssH - 80, Math.max(8, my + 12))}px`;
      } else if (tip) {
        canvas.style.cursor = "default";
        tip.style.display = "none";
      }
    };

    canvas.onmouseleave = () => {
      drawRects(-1);
      if (tip) tip.style.display = "none";
    };

    canvas.onclick = (ev) => {
      const br = canvas.getBoundingClientRect();
      const mx = ev.clientX - br.left;
      const my = ev.clientY - br.top;
      const hit = rects.find((r) => mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h);
      if (hit && hit.item.canDrill) {
        st.drillPath = hit.item.path;
        renderStorageTreemap(panel);
      }
    };
  }

  function renderScanResult(panel, data, usedBytes) {
    const entries = (data.entries || []).filter((e) => e && e.path);
    const topFiles = data.top_files || [];
    const fileTypes = data.file_types || [];
    panel._scan = {
      mount: data.mountpoint || "/",
      entries,
      topFiles,
      fileTypes,
      used: usedBytes,
      scannedAt: data.scanned_at,
      count: data.count || entries.length,
      treemapMode: "mixed",
      drillPath: "",
    };
    const maxDepth = entries.reduce((a, e) => Math.max(a, num(e.depth, 1)), 1);
    const opts = [`<option value="1">Top level</option>`];
    if (maxDepth >= 2) opts.push(`<option value="2">Up to 2 levels</option>`);
    if (maxDepth >= 3) opts.push(`<option value="99">All levels</option>`);

    const legendHTML = TREEMAP_CATEGORY_COLORS.map(
      (c) => `<span class="tm-legend-item"><span class="tm-swatch" style="background:${c.color}"></span>${esc(c.label)}</span>`,
    ).join("");

    const ftHTML = fileTypes.length
      ? `<div class="sess-summary-grid" style="margin-top:10px">${fileTypes
          .map((ft) => {
            const cat = _treemapCategoryFor({ ext: ft.extension, isDir: false });
            return `<div class="sess-summary-card" style="border-top:2px solid ${cat.color}">
              <span class="sess-summary-user">.${esc(ft.extension)}</span>
              <span class="sess-summary-count">${esc(ft.size_human || ft.count)}</span>
              <span class="sess-summary-lbl">${esc(ft.count)} file${ft.count === 1 ? "" : "s"}</span>
            </div>`;
          })
          .join("")}</div>`
      : "";
    const tfHTML = topFiles.length
      ? `<div style="margin-top:12px"><div class="sess-section-title"><i class="fas fa-file"></i> Largest Files (${topFiles.length})</div>
         <div class="proc-table-wrap"><table class="proc-table analysis-table">
         <thead><tr><th>#</th><th>Type</th><th>File Path</th><th>Size</th></tr></thead>
         <tbody>${topFiles.slice(0, 20).map((f, i) => {
           const base = String(f.path || "").split("/").pop() || "";
           const ext = base.includes(".") ? base.split(".").pop() : "";
           const cat = _treemapCategoryFor({ ext, isDir: false });
           return `<tr>
             <td class="dim">${i + 1}</td>
             <td><span class="tm-swatch" style="background:${cat.color}"></span> <span class="mono">${esc(ext ? "." + ext : "file")}</span></td>
             <td class="mono" title="${esc(f.path)}">${esc(f.path)}</td>
             <td>${esc(f.size)}</td>
           </tr>`;
         }).join("")}</tbody>
         </table></div></div>`
      : "";
    const warningsList = Array.isArray(data.warnings) ? data.warnings : [];
    const warningsHTML = warningsList.length
      ? `<div class="analysis-warning"><i class="fas fa-exclamation-triangle"></i><div>${warningsList.map((w) => `<div>${esc(w)}</div>`).join("")}</div></div>`
      : "";
    panel.innerHTML = `
      <div class="analysis-panel-inner">
        <div class="analysis-header">
          <span class="analysis-meta"><i class="fas fa-folder-open"></i>
            ${panel._scan.count} folders · scanned ${esc(String(data.scanned_at || "").replace("T", " "))} (server time)</span>
          <span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <div class="tm-mode-btns">
              <button type="button" class="tm-mode-btn active" data-tm-mode="mixed">Folders &amp; Files Map</button>
              <button type="button" class="tm-mode-btn" data-tm-mode="files">Largest Files Map</button>
              <button type="button" class="tm-mode-btn" data-tm-mode="filetypes">File Types Color Map</button>
            </div>
            <select class="analysis-depth-select">${opts.join("")}</select>
            <button class="btn-link" data-action="close-panel">Close</button>
          </span>
        </div>
        ${warningsHTML}
        <div class="tm-container">
          <div class="tm-breadcrumb"></div>
          <div class="tm-canvas-wrap">
            <canvas class="tm-canvas"></canvas>
            <div class="tm-tooltip" style="display:none"></div>
          </div>
          <div class="tm-legend">${legendHTML}</div>
        </div>
        <div class="analysis-body"></div>
        ${ftHTML}
        ${tfHTML}
      </div>`;
    renderStorageTreemap(panel);
    renderScanRows(panel, 1);
  }

  function renderScanRows(panel, depthLimit) {
    const st = panel._scan;
    const body = panel.querySelector(".analysis-body");
    if (!st || !body) return;
    const rows = st.entries
      .filter((e) => num(e.depth, 1) <= depthLimit)
      .sort((a, b) => num(b.size_bytes) - num(a.size_bytes))
      .slice(0, 60);
    if (!rows.length) {
      body.innerHTML = `<div class="sess-empty">No folders found at this depth.</div>`;
      return;
    }
    const top = Math.max(1, num(rows[0].size_bytes));
    body.innerHTML = `
      <div class="proc-table-wrap">
        <table class="proc-table analysis-table">
          <thead><tr><th>#</th><th>Folder</th><th>Size</th><th>${st.used > 0 ? "% of used" : "Relative"}</th></tr></thead>
          <tbody>
            ${rows
              .map((e, i) => {
                const bytes = num(e.size_bytes);
                const share = st.used > 0 ? Math.min(100, (bytes / st.used) * 100) : (bytes / top) * 100;
                return `<tr>
                  <td class="dim">${i + 1}</td>
                  <td class="mono" title="${esc(e.path)}">${esc(e.path)}</td>
                  <td>${e.error ? `<span class="warning">${esc(e.size_human || "timeout")}</span>` : esc(e.size_human || fmtBytes(bytes))}</td>
                  <td><div style="display:flex;align-items:center;gap:8px">
                    <div class="storage-bar-track" style="width:90px;margin:0"><div class="storage-bar-fill normal" style="width:${share.toFixed(1)}%"></div></div>
                    <span class="dim">${share.toFixed(1)}%</span></div></td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>`;
  }

  /* ═══════════════════════════════════════════════════════════════
     12. TAB: PROCESSES
  ═══════════════════════════════════════════════════════════════ */
  function renderProcessesTab(s, el) {
    if (!el.querySelector("#proc-search")) {
      el.innerHTML = `
        <div id="proc-notice"></div>
        <div class="proc-toolbar">
          <span class="proc-count" id="proc-count"></span>
          <div class="proc-filter-wrap"><i class="fas fa-search"></i>
            <input class="proc-search" id="proc-search" placeholder="Filter by name, user, PID or command…" autocomplete="off"></div>
        </div>
        <div id="proc-body"></div>`;
    }
    updateProcessTable(s);
  }

  function updateProcessTable(s) {
    const m = metricsOf(s);
    const notice = $("proc-notice");
    if (notice) notice.innerHTML = noticeHTML(s);
    const q = (($("proc-search") || {}).value || "").trim().toLowerCase();
    let rows = (m.processes || []).slice();
    const total = rows.length;
    if (q) {
      rows = rows.filter((p) =>
        `${p.pid} ${p.name} ${p.user} ${p.cmd}`.toLowerCase().includes(q),
      );
    }
    const { key, dir } = procSort;
    rows.sort((a, b) => {
      const x = a[key],
        y = b[key];
      if (typeof x === "string" || typeof y === "string") return String(x).localeCompare(String(y)) * dir;
      return (num(x) - num(y)) * dir;
    });

    const count = $("proc-count");
    if (count) {
      count.textContent = `${rows.length} of ${total} shown (top by CPU)${
        isNum(m.process_count) ? ` · ${m.process_count} running in total` : ""
      }`;
    }
    const arrow = (k) => (procSort.key === k ? (procSort.dir === 1 ? " ▲" : " ▼") : "");
    const th = (k, label) => `<th data-sort="${k}" style="cursor:pointer">${label}${arrow(k)}</th>`;

    const body = $("proc-body");
    if (!body) return;
    if (!rows.length) {
      body.innerHTML = `<div class="sess-empty">No processes match “${esc(q)}”.</div>`;
      return;
    }
    body.innerHTML = `
      <div class="proc-table-wrap">
        <table class="proc-table">
          <thead><tr>${th("pid", "PID")}${th("name", "Name")}${th("user", "User")}${th("cpu", "CPU %")}${th("mem", "MEM %")}<th>Status</th>${th("threads", "Threads")}<th>Command</th><th>Action</th></tr></thead>
          <tbody>
            ${rows
              .map((p) => {
                const rc =
                  num(p.cpu) >= settings.cpuCritical ? "row-critical" : num(p.cpu) >= settings.cpuWarning ? "row-warn" : "";
                return `<tr class="${rc}">
                  <td class="mono dim">${esc(p.pid)}</td>
                  <td class="proc-name-cell"><b>${esc(p.name)}</b></td>
                  <td><span class="user-badge">${esc(p.user)}</span></td>
                  <td><span class="${cpuLevel(p.cpu)}">${num(p.cpu).toFixed(1)}</span></td>
                  <td><span class="${memLevel(p.mem)}">${num(p.mem).toFixed(1)}</span></td>
                  <td><span class="status-pill ${p.status === "running" ? "running" : ""}">${esc(p.status)}</span></td>
                  <td class="dim">${esc(p.threads)}</td>
                  <td class="cmd-cell mono dim" title="${esc(p.cmd)}">${esc(p.cmd)}</td>
                  <td><button class="btn-danger btn-xs" onclick="killProcessRow('${esc(s.agent_id)}',${num(p.pid)},'${esc(p.name)}')" title="Terminate process"><i class="fas fa-skull-crossbones"></i> Kill</button></td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>`;
  }

  /* ═══════════════════════════════════════════════════════════════
     13. TAB: SERVICES (Custom-Written / Non-Default Services First + Custom Only View)
  ═══════════════════════════════════════════════════════════════ */
  const SVC_OS_DEFAULTS = new Set([
    "accounts-daemon", "alsa-restore", "alsa-state", "anacron", "apparmor", "apport", "apport-autoreport",
    "apt-daily", "apt-daily-upgrade", "auditd", "auth-rpcgss-module", "auto-cpufreq", "avahi-daemon",
    "blk-availability", "blueman-mechanism", "cloud-config", "cloud-final", "cloud-init", "cloud-init-hotplugd",
    "cloud-init-local", "cloud-init-main", "cloud-init-network", "colord", "connman", "console-screen",
    "console-setup", "cron", "cups", "cups-browsed", "dbus", "dm-event", "dmesg", "dpkg-db-backup",
    "dracut-shutdown", "e2scrub_all", "e2scrub_reap", "emergency", "fcoe", "firewalld", "fstrim", "fwupd",
    "fwupd-refresh", "gdm", "gdm3", "getty-static", "getty@tty1", "gnome-remote-desktop", "gpu-manager",
    "grub-common", "grub-initrd-fallback", "grub2-common", "gssproxy", "hv_kvp_daemon", "initrd-cleanup",
    "initrd-parse-etc", "initrd-switch-root", "initrd-udevadm-cleanup-db", "iscsi", "iscsi-shutdown", "iscsid",
    "kbd", "kdump-tools", "kerneloops", "keyboard-setup", "kmod-static-nodes", "ldconfig", "libvirt-guests",
    "libvirtd", "lm-sensors", "logrotate", "lvm2-lvmpolld", "lvm2-monitor", "man-db",
    "mkinitcpio-generate-shutdown-ramfs", "modemmanager", "motd-news", "netplan-configure", "netplan-ovs-cleanup",
    "networkd-dispatcher", "networking", "networkmanager", "networkmanager-wait-online", "nslcd", "oem-config",
    "plymouth-quit", "plymouth-quit-wait", "plymouth-read-write", "plymouth-start", "polkit",
    "power-profiles-daemon", "procps", "rc-local", "resolvconf", "rpcbind", "rsyslog", "rtkit-daemon",
    "secureboot-db", "snapd", "snapd.seeded", "ssh", "sshd", "sudo", "switcheroo-control", "thermald",
    "tuned", "ua-reboot-cmds", "ubuntu-advantage", "udev", "udisks2", "ufw", "unattended-upgrades", "upower",
    "uuidd", "whoopsie", "wpa_supplicant", "nfs-server", "nfs-utils", "nfs-client.target",
  ]);
  const SVC_PIN_KEY = "sm_custom_svc_pins_v1";
  let _svcFilterMode = "custom"; // "custom" | "all" | "active" | "failed"

  function _getPinnedCustomServices() {
    try {
      const raw = localStorage.getItem(SVC_PIN_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function _isCustomService(x, pins) {
    const rawName = String(x.name || "").trim();
    const lc = rawName.toLowerCase();
    if (pins && Object.prototype.hasOwnProperty.call(pins, lc)) return !!pins[lc];
    if (typeof x.is_custom === "boolean") return x.is_custom;
    if (lc.startsWith("systemd-") || lc.startsWith("modprobe@") || lc.startsWith("serial-getty@") || lc.startsWith("user@")) return false;
    return !SVC_OS_DEFAULTS.has(lc);
  }

  window.setServiceFilterMode = (mode) => {
    _svcFilterMode = mode || "all";
    const s = currentServer();
    if (s) updateServiceTable(s);
  };

  window.toggleCustomServicePin = (svcName, nextState) => {
    const pins = _getPinnedCustomServices();
    pins[String(svcName || "").toLowerCase()] = !!nextState;
    try {
      localStorage.setItem(SVC_PIN_KEY, JSON.stringify(pins));
    } catch (_) {}
    const s = currentServer();
    if (s) updateServiceTable(s);
  };

  window.isCustomServiceUnit = (x) => _isCustomService(x, _getPinnedCustomServices());

  function renderServicesTab(s, el) {
    if (!el.querySelector("#svc-search")) {
      el.innerHTML = `
        <div id="svc-notice"></div>
        <div id="svc-stacks-section" style="margin-bottom:16px"></div>
        <div class="proc-toolbar" style="flex-wrap:wrap;gap:8px">
          <span class="proc-count" id="svc-count"></span>
          <div id="svc-mode-pills" style="display:flex;gap:5px;flex-wrap:wrap"></div>
          <div class="proc-filter-wrap" style="margin-left:auto"><i class="fas fa-search"></i>
            <input class="proc-search" id="svc-search" placeholder="Filter services…" autocomplete="off"></div>
        </div>
        <div id="svc-body"></div>`;
    }
    updateServiceTable(s);
  }

  function updateServiceTable(s) {
    const m = metricsOf(s);
    const notice = $("svc-notice");
    if (notice) notice.innerHTML = noticeHTML(s);
    const stacksBox = $("svc-stacks-section");
    if (stacksBox && typeof window.renderModalServiceStacks === "function") {
      window.renderModalServiceStacks(s, stacksBox);
    }
    const all = m.services || [];
    const pins = _getPinnedCustomServices();
    const annotated = all.map((x) => ({ ...x, _custom: _isCustomService(x, pins) }));

    const customCnt = annotated.filter((x) => x._custom).length;
    const failedCnt = annotated.filter((x) => x.active === "failed").length;
    const activeCnt = annotated.filter((x) => x.active === "active").length;

    const pillsEl = $("svc-mode-pills");
    if (_svcFilterMode === "custom" && customCnt === 0 && all.length > 0) _svcFilterMode = "all";
    if (pillsEl) {
      pillsEl.innerHTML = `
        <button type="button" class="log-sev-pill ${_svcFilterMode === "custom" ? "active" : ""}" onclick="setServiceFilterMode('custom')">
          <i class="fas fa-star"></i> Custom Only (${customCnt})
        </button>
        <button type="button" class="log-sev-pill ${_svcFilterMode === "all" ? "active" : ""}" onclick="setServiceFilterMode('all')">
          All (${all.length})
        </button>
        <button type="button" class="log-sev-pill ${_svcFilterMode === "active" ? "active" : ""}" onclick="setServiceFilterMode('active')">
          Active (${activeCnt})
        </button>
        <button type="button" class="log-sev-pill ${_svcFilterMode === "failed" ? "active" : ""}" onclick="setServiceFilterMode('failed')">
          Failed (${failedCnt})
        </button>`;
    }

    const q = (($("svc-search") || {}).value || "").trim().toLowerCase();
    let rows = annotated.filter((x) => {
      if (q) return `${x.name} ${x.description} ${x.active} ${x.sub}`.toLowerCase().includes(q);
      if (_svcFilterMode === "custom") return x._custom;
      if (_svcFilterMode === "active") return x.active === "active";
      if (_svcFilterMode === "failed") return x.active === "failed";
      return true;
    });

    const rank = (x) => (x.active === "failed" ? 0 : x.active === "active" ? 1 : 2);
    rows.sort((a, b) => (a._custom === b._custom ? 0 : a._custom ? -1 : 1) || rank(a) - rank(b) || String(a.name).localeCompare(String(b.name)));

    const count = $("svc-count");
    if (count) count.textContent = `${rows.length} shown · ${customCnt} custom · ${activeCnt} active · ${failedCnt} failed`;

    const body = $("svc-body");
    if (!body) return;
    if (!all.length) {
      body.innerHTML = `<div class="sess-empty">The agent did not report any systemd services (is systemd available on this host?).</div>`;
      return;
    }
    if (!rows.length) {
      body.innerHTML = `<div class="sess-empty">No services match current filter${q ? ` “${esc(q)}”` : ""}. Click <b>All (${all.length})</b> to inspect OS services.</div>`;
      return;
    }
    const act = (a) => (["active", "failed", "inactive"].includes(a) ? a : "inactive");
    body.innerHTML = `
      <div class="proc-table-wrap">
        <table class="proc-table">
          <thead><tr><th>Service</th><th>Type</th><th>Load</th><th>Active</th><th>Sub</th><th>Description</th><th>Control</th></tr></thead>
          <tbody>
            ${rows
              .map(
                (x) => `<tr class="${x.active === "failed" ? "row-critical" : ""}">
                  <td class="proc-name-cell"><b>${esc(x.name)}</b></td>
                  <td>
                    <button type="button" class="mnt-badge ${x._custom ? "mnt-ok" : "mnt-muted"}" style="border:none;cursor:pointer" onclick="toggleCustomServicePin('${esc(x.name)}', ${!x._custom})" title="Click to mark as ${x._custom ? "Default OS" : "Custom"} service">
                      ${x._custom ? "Custom" : "Default"}
                    </button>
                  </td>
                  <td><span class="svc-badge ${x.load === "loaded" ? "loaded" : "inactive"}">${esc(x.load || "—")}</span></td>
                  <td><span class="svc-badge ${act(x.active)}">${esc(x.active || "—")}</span></td>
                  <td class="dim">${esc(x.sub || "—")}</td>
                  <td class="cmd-cell dim" style="max-width:260px" title="${esc(x.description)}">${esc(x.description || "")}</td>
                  <td style="white-space:nowrap">
                    <button class="btn-secondary btn-xs" onclick="controlServiceRow('${esc(s.agent_id)}','${esc(x.name)}','restart')" title="Restart service"><i class="fas fa-redo"></i></button>
                    <button class="btn-${x.active === "active" ? "danger" : "success"} btn-xs" onclick="controlServiceRow('${esc(s.agent_id)}','${esc(x.name)}','${x.active === "active" ? "stop" : "start"}')" title="${x.active === "active" ? "Stop" : "Start"} service"><i class="fas fa-${x.active === "active" ? "stop" : "play"}"></i></button>
                    <button class="btn-secondary btn-xs" onclick="openServiceLogs('${esc(x.name)}')" title="View journalctl logs"><i class="fas fa-file-alt"></i> Logs</button>
                  </td>
                </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>`;
  }

  /* ═══════════════════════════════════════════════════════════════
     14. TAB: NETWORK
  ═══════════════════════════════════════════════════════════════ */
  function netCard(name, ip, recv, sent, pktRx, pktTx, errs, icon) {
    const stat = (cls, ic, val, lbl) => `
      <div class="net-stat">
        <div class="net-stat-icon ${cls}"><i class="fas ${ic}"></i></div>
        <div><div class="net-stat-val">${val}</div><div class="net-stat-lbl">${lbl}</div></div>
      </div>`;
    return `
      <div class="net-card">
        <div class="net-card-header">
          <span class="net-iface-name"><i class="fas ${icon}"></i> ${esc(name)}</span>
          <span class="net-iface-ip">${esc(ip || "")}</span>
        </div>
        <div class="net-stats">
          ${stat("down", "fa-arrow-down", fmtBytes(recv), "Received")}
          ${stat("up", "fa-arrow-up", fmtBytes(sent), "Sent")}
          ${stat("", "fa-exchange-alt", pktRx === null ? "—" : `${compactNum(pktRx)} / ${compactNum(pktTx)}`, "Packets rx / tx")}
          ${stat("err", "fa-exclamation-triangle", errs === null ? "—" : compactNum(errs), "Errors")}
        </div>
      </div>`;
  }

  function renderNetworkTab(s, el) {
    const m = metricsOf(s);
    const ifaces = m.network_interfaces || [];
    const tot = m.network;
    const add = m.additional_params || {};
    const cards = [];
    if (tot) {
      cards.push(netCard("All interfaces", "since boot", tot.bytes_recv, tot.bytes_sent, null, null, null, "fa-globe"));
    }
    ifaces.forEach((i) => {
      cards.push(
        netCard(
          i.name,
          i.ip,
          i.bytes_recv,
          i.bytes_sent,
          num(i.packets_recv),
          num(i.packets_sent),
          num(i.errin) + num(i.errout),
          "fa-ethernet",
        ),
      );
    });
    const rateBar = add.net_io
      ? `<div class="tab-notice" style="color:var(--info);border-color:rgba(6,182,212,.25);background:rgba(6,182,212,.07)">
           <i class="fas fa-tachometer-alt"></i> Live I/O rate: RX <b>${fmtBytes(add.net_io.rx_rate_bytes_sec)}/s</b> · TX <b>${fmtBytes(add.net_io.tx_rate_bytes_sec)}/s</b>
           <button class="btn-secondary btn-xs" style="margin-left:auto" onclick="runQuickModalMesh('${esc(s.name)}')"><i class="fas fa-project-diagram"></i> Ping Mesh Test</button>
         </div>`
      : "";
    const ports = m.listening_ports || s.listening_ports || [];
    const connStates = m.network_connections || s.network_connections || {};
    const statePills = Object.keys(connStates).length
      ? `<div class="sess-summary-grid" style="margin-top:14px">${Object.entries(connStates)
          .map(([st, cnt]) => `<div class="sess-summary-card"><span class="sess-summary-user">${esc(st)}</span><span class="sess-summary-count">${esc(cnt)}</span><span class="sess-summary-lbl">sockets</span></div>`)
          .join("")}</div>`
      : "";
    const portsHTML = ports.length
      ? `<div style="margin-top:16px"><div class="sess-section-title"><i class="fas fa-plug"></i> Open Listening Ports (${ports.length})</div>
         <div class="proc-table-wrap"><table class="proc-table">
         <thead><tr><th>Proto</th><th>Local Address</th><th>Port</th><th>Process</th></tr></thead>
         <tbody>${ports.map((p) => `<tr><td class="mono">${esc(p.proto)}</td><td class="mono dim">${esc(p.address)}</td><td><b>${esc(p.port)}</b></td><td class="cmd-cell mono dim">${esc(p.process || "—")}</td></tr>`).join("")}</tbody>
         </table></div></div>`
      : "";
    el.innerHTML = `${noticeHTML(s)}${rateBar}${
      cards.length
        ? `<div class="net-grid">${cards.join("")}</div>`
        : `<div class="ov-no-data">No network interface data reported.</div>`
    }
      ${statePills}
      ${portsHTML}
      <div id="modal-mesh-output" style="margin-top:12px"></div>
      <p class="dim" style="font-size:11px;margin-top:12px">Counters are totals since the server booted.</p>`;
  }

  /* ═══════════════════════════════════════════════════════════════
     15. TAB: SESSIONS (+ kick)
  ═══════════════════════════════════════════════════════════════ */
  function renderSessionsTab(s, el) {
    const sess = metricsOf(s).sessions || {};
    const active = sess.active || [];
    const history = sess.history || [];
    const summary = sess.user_summary || [];

    const activeHTML = active.length
      ? `<div class="proc-table-wrap"><table class="proc-table">
          <thead><tr><th>User</th><th>TTY</th><th>From</th><th>Since (server time)</th><th>PID</th><th></th></tr></thead>
          <tbody>
            ${active
              .map(
                (a) => `<tr>
                <td><span class="user-badge">${esc(a.user)}</span></td>
                <td class="mono">${esc(a.tty)}</td>
                <td class="mono">${esc(a.from)}</td>
                <td>${esc(a.login_at)}</td>
                <td class="mono dim">${esc(a.pid ?? "—")}</td>
                <td style="text-align:right">
                  <button class="btn-kick" data-action="kick" data-pid="${esc(a.pid ?? "")}" data-tty="${esc(a.tty)}" data-user="${esc(a.user)}">
                    <i class="fas fa-user-times"></i> Kick</button>
                </td></tr>`,
              )
              .join("")}
          </tbody></table></div>`
      : `<div class="sess-empty">Nobody is logged in right now.</div>`;

    const summaryHTML = summary.length
      ? `<div class="sess-summary-grid">${summary
          .map(
            (u) => `<div class="sess-summary-card">
              <span class="sess-summary-user">${esc(u.user)}</span>
              <span class="sess-summary-count">${esc(u.sessions)}</span>
              <span class="sess-summary-lbl">sessions</span></div>`,
          )
          .join("")}</div>`
      : `<div class="sess-empty">No login history available.</div>`;

    const histHTML = history.length
      ? `<div class="proc-table-wrap"><table class="proc-table">
          <thead><tr><th>User</th><th>TTY</th><th>From</th><th>Login</th><th>Duration</th><th>Status</th></tr></thead>
          <tbody>
            ${history
              .map(
                (h) => `<tr>
                <td><span class="user-badge">${esc(h.user)}</span></td>
                <td class="mono">${esc(h.tty)}</td>
                <td class="mono">${esc(h.from)}</td>
                <td>${esc(String(h.login_at || "—").replace("T", " "))}</td>
                <td class="dim">${esc(h.duration || "—")}</td>
                <td><span class="status-pill ${h.active ? "running" : ""}">${h.active ? "active" : "ended"}</span></td>
              </tr>`,
              )
              .join("")}
          </tbody></table></div>`
      : `<div class="sess-empty">No login history available.</div>`;

    el.innerHTML = `
      ${noticeHTML(s)}
      ${sess.error ? `<div class="analysis-error" style="margin-bottom:14px"><i class="fas fa-exclamation-circle"></i> Agent error: ${esc(sess.error)}</div>` : ""}
      <div class="sess-section">
        <div class="sess-section-title"><i class="fas fa-user-clock"></i> Active sessions (${active.length})</div>${activeHTML}
      </div>
      <div class="sess-section">
        <div class="sess-section-title"><i class="fas fa-users"></i> Sessions per user</div>${summaryHTML}
      </div>
      <div class="sess-section">
        <div class="sess-section-title"><i class="fas fa-history"></i> Login history (last ${history.length})</div>${histHTML}
      </div>`;
  }

  async function kickSession(btn) {
    const s = currentServer();
    if (!s) return;
    const { pid, tty, user } = btn.dataset;
    if (!pid && !tty) return;
    if (!window.confirm(`Disconnect ${user || "this user"} (${tty || "pid " + pid}) on ${s.name}?`)) return;
    btn.disabled = true;
    try {
      await postJSON(`${API_BASE}/server_monitor/api/agents/${encodeURIComponent(s.agent_id)}/kick-session`, {
        pid: pid ? Number(pid) : null,
        tty: tty || "",
        user: user || "",
      });
      showToast(`Kick queued for ${user || tty} — the agent applies it on its next poll`, "success");
    } catch (err) {
      showToast(`Kick failed: ${err.message}`, "error");
    } finally {
      btn.disabled = false;
    }
  }

  /* ═══════════════════════════════════════════════════════════════
     16. TAB: HISTORY  (charts are drawn by analytics.js → IST axis)
  ═══════════════════════════════════════════════════════════════ */
  function renderHistoryTab(s) {
    const tab = $("history-tab");
    if (!tab) return;
    if (!$("hist-range")) {
      const bar = document.createElement("div");
      bar.id = "hist-range";
      bar.className = "hist-range";
      bar.innerHTML = `
        <span class="hist-range-label"><i class="far fa-clock"></i> Range · times in IST</span>
        ${[
          [6, "6h"],
          [24, "24h"],
          [48, "48h"],
          [168, "7d"],
        ]
          .map(([h, l]) => `<button class="hist-range-btn" data-hours="${h}">${l}</button>`)
          .join("")}`;
      tab.insertBefore(bar, tab.firstChild);
    }
    document.querySelectorAll("#hist-range .hist-range-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.hours) === historyHours);
    });
    if (typeof window.renderModalHistory === "function") {
      window.renderModalHistory(s.agent_id, historyHours);
    } else {
      ["hc-cpu", "hc-mem", "hc-sto"].forEach((id) => {
        const box = $(id);
        if (box) box.innerHTML = `<div class="ov-no-data">analytics.js is not loaded.</div>`;
      });
    }
  }

  /* ═══════════════════════════════════════════════════════════════
     17. EVENTS  (delegated — no inline handlers with dynamic strings)
  ═══════════════════════════════════════════════════════════════ */
  function wireEvents() {
    // --- dashboard / alerts / retry ---
    document.addEventListener("click", (e) => {
      const t = e.target;

      const retry = t.closest('[data-action="retry"]');
      if (retry) return void fetchServers();

      const srvAlertsBtn = t.closest('[data-action="server-alerts"]');
      if (srvAlertsBtn) {
        const card = srvAlertsBtn.closest(".server-card");
        if (card) openModal(card.dataset.agentId, "alerts");
        return;
      }

      const analyse = t.closest('[data-action="analyse"]');
      if (analyse) {
        const card = analyse.closest(".server-card");
        if (card) openModal(card.dataset.agentId, "storage");
        return;
      }

      const card = t.closest(".server-card");
      if (card) return void openModal(card.dataset.agentId, "overview");

      const openHostBtn = t.closest("[data-open-host]");
      if (openHostBtn) {
        const s = serversData.find((x) => x.name === openHostBtn.dataset.openHost);
        if (s) openModal(s.agent_id, "overview");
        return;
      }

      const toggleGroupBtn = t.closest("[data-toggle-group]");
      if (toggleGroupBtn) {
        const gid = toggleGroupBtn.dataset.toggleGroup;
        const cardEl = toggleGroupBtn.closest(".alert-group-card");
        if (collapsedAlertGroups.has(gid)) {
          collapsedAlertGroups.delete(gid);
          cardEl?.classList.remove("collapsed");
          toggleGroupBtn.setAttribute("aria-expanded", "true");
          const chev = toggleGroupBtn.querySelector(".alert-group-chevron");
          if (chev) chev.className = "fas fa-chevron-down alert-group-chevron";
        } else {
          collapsedAlertGroups.add(gid);
          cardEl?.classList.add("collapsed");
          toggleGroupBtn.setAttribute("aria-expanded", "false");
          const chev = toggleGroupBtn.querySelector(".alert-group-chevron");
          if (chev) chev.className = "fas fa-chevron-right alert-group-chevron";
        }
        return;
      }

      const alertGroupBtn = t.closest("[data-alert-group]");
      if (alertGroupBtn) {
        alertsGroupMode = alertGroupBtn.dataset.alertGroup;
        localStorage.setItem("monitorAlertsGroupBy", alertsGroupMode);
        renderAlertsPage();
        return;
      }

      const alertSevBtn = t.closest("[data-alert-sev]");
      if (alertSevBtn) {
        alertsSeverityFilter = alertSevBtn.dataset.alertSev;
        renderAlertsPage();
        return;
      }

      if (t.closest("#alerts-expand-all-btn")) {
        const prefix = `${alertsGroupMode}:`;
        for (const k of Array.from(collapsedAlertGroups)) {
          if (k.startsWith(prefix)) collapsedAlertGroups.delete(k);
        }
        renderAlertsPage();
        return;
      }

      if (t.closest("#alerts-collapse-all-btn")) {
        document.querySelectorAll("#alerts-container .alert-group-card[data-group-id]").forEach((el) => {
          collapsedAlertGroups.add(el.dataset.groupId);
        });
        renderAlertsPage();
        return;
      }

      const restartBtn = t.closest("[data-app-restart]");
      if (restartBtn) {
        window.controlServiceRow(restartBtn.dataset.agentId, restartBtn.dataset.unit, "restart");
        return;
      }

      const dismissBtn = t.closest("[data-app-dismiss]");
      if (dismissBtn) {
        window.dismissAppServiceAlert(dismissBtn.dataset.agentId, dismissBtn.dataset.baselineKey, dismissBtn.dataset.label);
        return;
      }

      const alertCard = t.closest(".alert-card[data-alert-server]");
      if (alertCard) {
        const s = serversData.find((x) => x.name === alertCard.dataset.alertServer);
        if (s) {
          const type = alertCard.dataset.alertType;
          const targetTab =
            type === "RIDAM" || type === "GeoEntity"
              ? "alerts"
              : type === "Mount"
                ? "mounts"
                : type === "Storage"
                  ? "storage"
                  : type === "CPU" || type === "Memory"
                    ? "processes"
                    : "overview";
          openModal(s.agent_id, targetTab);
        }
      }
    });

    const alertsSearch = $("alerts-search-input");
    if (alertsSearch) {
      alertsSearch.addEventListener("input", () => {
        alertsSearchQuery = alertsSearch.value || "";
        renderAlertsPage();
      });
    }

    // --- modal ---
    const modal = $("server-modal");
    if (modal) {
      modal.addEventListener("click", (e) => {
        const t = e.target;
        if (t === modal) return void closeModal();

        const tab = t.closest(".tab[data-tab]");
        if (tab) return void activateTab(tab.dataset.tab);

        const go = t.closest("[data-goto-tab]");
        if (go) return void activateTab(go.dataset.gotoTab);

        const sw = t.closest("[data-switch]");
        if (sw) return void stepServer(Number(sw.dataset.switch));

        const scan = t.closest('[data-action="scan"]');
        if (scan) return void startStorageScan(scan);

        const tmModeBtn = t.closest(".tm-mode-btn[data-tm-mode]");
        if (tmModeBtn) {
          const panel = tmModeBtn.closest(".storage-analysis-panel");
          if (panel && panel._scan) {
            panel._scan.treemapMode = tmModeBtn.dataset.tmMode;
            panel._scan.drillPath = "";
            panel.querySelectorAll(".tm-mode-btn").forEach((b) => b.classList.toggle("active", b === tmModeBtn));
            renderStorageTreemap(panel);
          }
          return;
        }

        const tmCrumbBtn = t.closest("[data-drill]");
        if (tmCrumbBtn) {
          const panel = tmCrumbBtn.closest(".storage-analysis-panel");
          if (panel && panel._scan) {
            panel._scan.drillPath = tmCrumbBtn.dataset.drill || "";
            renderStorageTreemap(panel);
          }
          return;
        }

        const closeP = t.closest('[data-action="close-panel"]');
        if (closeP) {
          const panel = closeP.closest(".storage-analysis-panel");
          if (panel) {
            panel.style.display = "none";
            panel.innerHTML = "";
          }
          return;
        }

        const kick = t.closest('[data-action="kick"]');
        if (kick) return void kickSession(kick);

        const range = t.closest(".hist-range-btn");
        if (range) {
          historyHours = Number(range.dataset.hours) || 24;
          const s = currentServer();
          if (s) renderHistoryTab(s);
          return;
        }

        const th = t.closest("th[data-sort]");
        if (th) {
          const k = th.dataset.sort;
          procSort = procSort.key === k ? { key: k, dir: -procSort.dir } : { key: k, dir: k === "name" || k === "user" ? 1 : -1 };
          const s = currentServer();
          if (s) updateProcessTable(s);
        }
      });

      modal.addEventListener("change", (e) => {
        if (e.target.matches("#switcher-select")) switchServer(e.target.value);
        if (e.target.matches(".analysis-depth-select")) {
          const panel = e.target.closest(".storage-analysis-panel");
          if (panel) renderScanRows(panel, Number(e.target.value) || 1);
        }
      });

      modal.addEventListener("input", (e) => {
        const s = currentServer();
        if (!s) return;
        if (e.target.matches("#proc-search")) updateProcessTable(s);
        if (e.target.matches("#svc-search")) updateServiceTable(s);
      });
    }

    // --- search box ---
    const search = $("serverSearch");
    if (search) search.addEventListener("input", applySearch);

    // --- keyboard (modal tab navigation, 1-9 jump, [ / ] server switch, Esc close) ---
    document.addEventListener("keydown", (e) => {
      const modal = $("server-modal");
      const modalOpen = modal && modal.classList.contains("show") && currentAgentId;
      if (!modalOpen) return;

      if (e.key === "Escape") {
        e.preventDefault();
        closeModal();
        return;
      }

      const target = e.target;
      const inEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      const focusedTab = target && target.closest ? target.closest("#server-modal .tab[data-tab]") : null;
      if (focusedTab && (e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        activateTab(focusedTab.dataset.tab, true);
        return;
      }

      if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        stepServer(e.key === "ArrowRight" ? 1 : -1);
        return;
      }

      if (inEditable) return;

      const curIdx = Math.max(0, TAB_IDS.indexOf(activeTab));
      if (e.key === "ArrowDown" || e.key === "ArrowRight") {
        e.preventDefault();
        const nextTab = TAB_IDS[(curIdx + 1) % TAB_IDS.length];
        activateTab(nextTab, true);
        return;
      }
      if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
        e.preventDefault();
        const prevTab = TAB_IDS[(curIdx - 1 + TAB_IDS.length) % TAB_IDS.length];
        activateTab(prevTab, true);
        return;
      }
      if (e.key === "Home") {
        e.preventDefault();
        activateTab(TAB_IDS[0], true);
        return;
      }
      if (e.key === "End") {
        e.preventDefault();
        activateTab(TAB_IDS[TAB_IDS.length - 1], true);
        return;
      }
      if (e.key >= "1" && e.key <= "9" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const numIdx = Number(e.key) - 1;
        if (TAB_IDS[numIdx]) {
          e.preventDefault();
          activateTab(TAB_IDS[numIdx], true);
        }
        return;
      }
      if (e.key === "[" || e.key === "]") {
        e.preventDefault();
        stepServer(e.key === "]" ? 1 : -1);
      }
    });

    // --- refresh immediately when the tab becomes visible again ---
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) fetchServers();
    });
  }

  /* ═══════════════════════════════════════════════════════════════
     18. INIT + PUBLIC API
  ═══════════════════════════════════════════════════════════════ */
  function init() {
    loadSettings();
    applySettings();
    applySettingsToForm();
    initThemeSwitcher();
    initNavigation();
    initSidebarToggle();
    startClock();
    wireEvents();
    _hydrateSnapshotOnLoad();
    setTimeout(() => window.hide3DLoader(true), 4500);
    fetchServers();
    startPolling();
  }

  // Globals used by index.html inline handlers and by agents.js / alerts.js / features.js
  window.showToast = showToast;
  window.fetchServers = fetchServers;
  window.openModal = openModal;
  window.closeModal = closeModal;
  window.filterServers = filterServers;
  window.closeFilteredView = closeFilteredView;
  window.saveSettings = saveSettings;
  window.showPage = showPage;
  window.rerenderForPreset = () => {
    safe(renderDashboard);
    safe(loadAlerts);
    safe(updateCriticalBanner);
    if (typeof window.loadFleetOverview === "function" && $("overview-page")?.classList.contains("active")) {
      safe(window.loadFleetOverview);
    }
    if (typeof window.loadServiceStacksPage === "function" && $("services-page")?.classList.contains("active")) {
      safe(window.loadServiceStacksPage);
    }
  };
  window.refreshCurrentMountsTab = () => {
    const s = currentServer();
    if (s && activeTab === "mounts") renderTab("mounts");
  };
  window.modalPowerAction = (action) => {
    if (!currentAgentId) return;
    if (typeof window.openPowerControlModal === "function") {
      window.openPowerControlModal([currentAgentId], action);
    }
  };
  window.controlServiceRow = (agentId, unit, action) => {
    if (!confirm(`${action.toUpperCase()} service "${unit}"?`)) return;
    showToast(`${action} ${unit}…`, "info");
    postJSON(`${API_BASE}/server_monitor/api/services/control`, { agent_id: agentId, unit, action })
      .then((d) => {
        showToast(d.success ? `${unit}: ${action} OK (${d.active_state || "done"})` : (d.error || "Failed"), d.success ? "success" : "error");
        fetchServers();
      })
      .catch((e) => showToast(e.message, "error"));
  };
  window.openServiceLogs = (unitName) => {
    const unit = unitName.endsWith(".service") ? unitName : `${unitName}.service`;
    activateTab("diagnostics");
    setTimeout(() => {
      const sel = $("modal-jc-unit-select");
      const inp = $("modal-jc-unit");
      const chk = $("modal-jc-use-unit");
      if (chk) chk.checked = true;
      if (inp) inp.value = unit;
      if (sel) {
        const hasOpt = [...sel.options].some((o) => o.value === unit);
        if (hasOpt) sel.value = unit;
      }
      if (typeof window.updateCmdPreview === "function") window.updateCmdPreview("modal");
      if (typeof window.executeJournalctl === "function") window.executeJournalctl("modal");
    }, 60);
  };
  window.dismissAppServiceAlert = (agentId, baselineKey, label) => {
    if (!agentId) return;
    if (!confirm(`Dismiss stopped/missing alert for "${label || "service"}" and remove it from the running baseline?`)) return;
    postJSON(`${API_BASE}/server_monitor/api/app-service-alerts/clear`, {
      agent_id: agentId,
      baseline_key: baselineKey || null,
    })
      .then((d) => {
        showToast(
          d.success ? `Cleared alert baseline for ${label || "service"}` : (d.error || "Failed to clear"),
          d.success ? "success" : "error",
        );
        Promise.all([
          fetchServers(),
          typeof loadAlerts === "function" ? loadAlerts() : Promise.resolve(),
        ]).then(() => {
          const pane = $("alerts-tab");
          if (currentAgentId === agentId && pane && pane.classList.contains("active")) {
            renderTab("alerts");
          }
        });
      })
      .catch((e) => showToast(e.message, "error"));
  };
  window.killProcessRow = (agentId, pid, name) => {
    const force = confirm(`Terminate process ${name} (PID ${pid})?\nOK = SIGTERM, Cancel = abort`);
    if (!force) return;
    postJSON(`${API_BASE}/server_monitor/api/processes/kill`, { agent_id: agentId, pid, signal: "SIGTERM" })
      .then((d) => {
        showToast(d.success ? `Sent SIGTERM to PID ${pid}` : (d.error || "Failed"), d.success ? "success" : "error");
        fetchServers();
      })
      .catch((e) => showToast(e.message, "error"));
  };
  window.runQuickModalMesh = (serverName) => {
    const box = $("modal-mesh-output");
    if (!box) return;
    box.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Running ping mesh from ${esc(serverName)}…</div>`;
    postJSON(`${API_BASE}/server_monitor/api/network_speed_test`, { server: serverName })
      .then((d) => {
        const rows = d.results || [];
        box.innerHTML = rows.length
          ? `<div class="proc-table-wrap"><table class="proc-table">
              <thead><tr><th>Target</th><th>IP</th><th>Status</th><th>Latency</th><th>Jitter</th><th>Loss</th><th>Hops</th></tr></thead>
              <tbody>${rows.map((r) => `<tr>
                <td><b>${esc(r.name)}</b></td><td class="mono dim">${esc(r.ip)}</td>
                <td>${r.reachable ? "Reachable" : "Unreachable"}</td>
                <td class="mono">${r.latency_ms != null ? r.latency_ms + " ms" : "—"}</td>
                <td class="mono">${r.jitter_ms != null ? r.jitter_ms + " ms" : "—"}</td>
                <td class="mono">${r.packet_loss_pct != null ? r.packet_loss_pct + "%" : "—"}</td>
                <td class="mono">${r.hops ?? "—"}</td>
              </tr>`).join("")}</tbody></table></div>`
          : `<div class="sess-empty">No other servers to ping.</div>`;
      })
      .catch((e) => (box.innerHTML = `<div class="analysis-error">${esc(e.message)}</div>`));
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();