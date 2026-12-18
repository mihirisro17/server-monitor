/**
 * alerts.js — Alert notification bell and popup modal
 */
"use strict";

(function () {
  const btn   = () => document.getElementById("alertNotifyBtn");
  const modal = () => document.getElementById("alertNotifyModal");
  const list  = () => document.getElementById("alertNotifyList");

  function open()  { const m = modal(); if (m) m.style.display = "flex"; }
  function close() { const m = modal(); if (m) m.style.display = "none"; }

  document.addEventListener("DOMContentLoaded", () => {
    btn()?.addEventListener("click", () => {
      const m = modal();
      m.style.display = m.style.display === "none" ? "flex" : "none";
    });

    // Close X
    document.querySelectorAll(".alert-notify-close").forEach(b => b.addEventListener("click", close));

    // Click outside
    window.addEventListener("click", e => {
      const m = modal();
      if (m && e.target === m) close();
    });

    // Escape key
    document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });

    // Reuse monitor.js shared /api/alerts cache instead of duplicate polling
    window.addEventListener("sm:alerts-updated", (e) => {
      if (e && e.detail) renderAlerts(e.detail);
    });
    fetchAlerts();
  });

  function fetchAlerts() {
    const p = typeof window.getSharedAlerts === "function"
      ? window.getSharedAlerts()
      : fetch(`${API_BASE}/server_monitor/api/alerts`).then(r => r.json());
    p.then(data => renderAlerts(data))
      .catch(err => console.warn("Alert fetch error:", err));
  }

  function renderAlerts(data) {
    let alerts = data.alerts || [];
    let totalSrv = data.total_servers || 0;
    let alertSrv = data.alert_servers || 0;
    if (typeof window.hasActivePreset === "function" && window.hasActivePreset("dashboard") && Array.isArray(window.currentServersData)) {
      const scoped = window.filterByActivePreset(window.currentServersData, "dashboard");
      const allowed = new Set(scoped.map(s => s.name));
      alerts = alerts.filter(a => Array.isArray(a.affected_servers) && a.affected_servers.length
        ? a.affected_servers.some(n => allowed.has(n))
        : allowed.has(a.server));
      totalSrv = scoped.length;
      alertSrv = new Set(alerts.flatMap(a => Array.isArray(a.affected_servers) && a.affected_servers.length ? a.affected_servers.filter(n => allowed.has(n)) : [a.server])).size;
    }
    const count = alerts.length;
    const countEl = document.getElementById("alertNotifyCount");
    if (countEl) countEl.textContent = count;

    const tot = document.getElementById("totalServersCount");
    const alt = document.getElementById("alertServersCount");
    if (tot) tot.textContent = totalSrv;
    if (alt) alt.textContent = alertSrv;

    const l = list();
    if (!l) return;

    if (!alerts.length) {
      l.innerHTML = `<div style="text-align:center;padding:24px;color:var(--text-muted);font-size:13px;">
        <i class="fas fa-check-circle" style="font-size:24px;display:block;margin-bottom:8px;color:var(--success)"></i>
        All systems healthy
      </div>`;
      return;
    }

    l.innerHTML = alerts.map(a => {
      const lvl = (a.severity === "critical" || a.severity === "warning") ? a.severity
                : a.type === "Offline" ? "critical"
                : parseFloat((a.message.match(/[\d.]+/) || [0])[0]) >= 90 ? "critical" : "warning";
      const sharedPill = a.shared_count > 1
        ? ` <span class="alert-shared-pill">Shared · ${a.shared_count}</span>`
        : "";
      return `
      <div class="alert-notify-item ${lvl}">
        <div class="alert-server-name">${_esc(a.server)}${sharedPill}</div>
        <div class="alert-msg"><span class="alert-type-badge ${a.type}">${a.type}</span> ${_esc(a.message)}</div>
      </div>`;
    }).join("");
  }

  function _esc(str) {
    return String(str||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  }
})();