// AGENTS_JS_VERSION = "2026-06-30-v3-with-apTestSSH"
/**
 * agents.js — Manage Servers panel
 * Full rewrite: clean layout, auto-install with live terminal,
 * token result without stale placeholders, 401 fix helper.
 */
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);

  function overlay() {
    return $("agents-modal");
  }

  window.openAgentsPanel = function () {
    overlay().style.display = "flex";
    apLoadAgents();
  };

  window.closeAgentsPanel = function () {
    overlay().style.display = "none";
    if (_sseSource) {
      _sseSource.close();
      _sseSource = null;
    }
    const box = $("ap-token-result");
    if (box) box.style.display = "none";
  };

  document.addEventListener("DOMContentLoaded", () => {
    overlay()?.addEventListener("click", (e) => {
      if (e.target === overlay()) closeAgentsPanel();
    });
  });

  /* ══════════════════════════════════════════════
     PASSWORD TOGGLE
  ══════════════════════════════════════════════ */
  window.apTogglePw = function () {
    const inp = $("ap-new-sshpass");
    const eye = $("ap-pw-eye");
    if (!inp) return;
    inp.type = inp.type === "password" ? "text" : "password";
    eye.className = inp.type === "password" ? "fas fa-eye" : "fas fa-eye-slash";
  };

  /* ══════════════════════════════════════════════
     TEST SSH CONNECTION
  ══════════════════════════════════════════════ */
  window.apTestSSH = function () {
    const server_ip = ($("ap-new-ip")?.value || "").trim();
    const ssh_user = ($("ap-new-sshuser")?.value || "sac").trim();
    const ssh_password = ($("ap-new-sshpass")?.value || "").trim();

    if (!server_ip) {
      showToast("Enter the server IP first", "error");
      return;
    }
    if (!ssh_password) {
      showToast("Enter the SSH password first", "error");
      return;
    }

    const testBtn = $("ap-test-btn");
    const installBtn = $("ap-provision-btn");
    const statusEl = $("ap-ssh-status");

    testBtn.disabled = true;
    testBtn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Testing…`;
    installBtn.disabled = true;
    if (statusEl) statusEl.style.display = "none";

    fetch(`${API_BASE}/server_monitor/api/ssh-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server_ip, ssh_user, ssh_password }),
    })
      .then((r) => r.json())
      .then((d) => {
        testBtn.disabled = false;
        testBtn.innerHTML = `<i class="fas fa-plug"></i> Test Connection`;

        if (statusEl) {
          statusEl.style.display = "block";
          if (d.ok) {
            const sudoIcon = d.sudo_ok
              ? `<i class="fas fa-check-circle" style="color:var(--success)"></i> sudo OK`
              : `<i class="fas fa-exclamation-triangle" style="color:var(--warning)"></i> sudo failed`;
            statusEl.className = "ap-ssh-status success";
            statusEl.innerHTML = `
              <i class="fas fa-check-circle"></i>
              <div>
                <strong>SSH connected</strong> as <code>${_esc(ssh_user)}@${_esc(server_ip)}</code>
                <div style="margin-top:3px;font-size:10px;opacity:.8">${sudoIcon}</div>
              </div>`;
            // Enable install only if both SSH and sudo work
            installBtn.disabled = !d.sudo_ok;
            if (!d.sudo_ok) {
              showToast(
                "SSH works but sudo failed — check the password is the sudo password",
                "error",
              );
            }
          } else {
            statusEl.className = "ap-ssh-status failed";
            statusEl.innerHTML = `<i class="fas fa-times-circle"></i> <div><strong>Connection failed</strong><div style="margin-top:3px;font-size:10px;opacity:.8">${_esc(d.message)}</div></div>`;
            installBtn.disabled = true;
            showToast(d.message, "error");
          }
        }
      })
      .catch((e) => {
        testBtn.disabled = false;
        testBtn.innerHTML = `<i class="fas fa-plug"></i> Test Connection`;
        showToast("Test error: " + e.message, "error");
      });
  };

  // Re-lock install button if any credential field changes
  ["ap-new-ip", "ap-new-sshuser", "ap-new-sshpass"].forEach((id) => {
    document.addEventListener("DOMContentLoaded", () => {
      $(id)?.addEventListener("input", () => {
        const btn = $("ap-provision-btn");
        const st = $("ap-ssh-status");
        if (btn) btn.disabled = true;
        if (st) st.style.display = "none";
      });
    });
  });

  /* ══════════════════════════════════════════════
     PROVISION + AUTO-INSTALL
  ══════════════════════════════════════════════ */
  window.apProvision = function () {
    const name = ($("ap-new-name")?.value || "").trim();
    const server_ip = ($("ap-new-ip")?.value || "").trim();
    const ssh_user = ($("ap-new-sshuser")?.value || "sac").trim();
    const ssh_password = ($("ap-new-sshpass")?.value || "").trim();
    const asset_id = ($("ap-new-assetid")?.value || "").trim();
    const room_number = ($("ap-new-room")?.value || "").trim();
    const rack_number = ($("ap-new-rack")?.value || "").trim();
    const group = $("ap-new-group")?.value || "default";
    const interval = parseInt($("ap-new-interval")?.value || "30");

    if (!name) {
      showToast("Enter a server name", "error");
      return;
    }
    if (!server_ip) {
      showToast("Enter the server IP", "error");
      return;
    }
    if (!ssh_password) {
      showToast("Enter the SSH/sudo password", "error");
      return;
    }

    const btn = $("ap-provision-btn");
    btn.disabled = true;
    btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Connecting…`;

    // Hide any previous result
    const box = $("ap-token-result");
    if (box) box.style.display = "none";

    const client_base_url =
      window.location.origin +
      (window.location.pathname.startsWith("/server_monitor") ? "/server_monitor" : "");

    fetch(`${API_BASE}/server_monitor/api/agents/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        server_ip,
        ssh_user,
        ssh_password,
        asset_id,
        room_number,
        rack_number,
        group,
        poll_interval: interval,
        client_base_url,
      }),
    })
      .then((r) => r.json())
      .then((d) => {
        btn.disabled = false;
        btn.innerHTML = `<i class="fas fa-rocket"></i> Install Agent Automatically`;

        if (d.error) {
          showToast(d.error, "error");
          return;
        }

        // Clear sensitive fields immediately
        if ($("ap-new-sshpass")) $("ap-new-sshpass").value = "";
        if ($("ap-new-name")) $("ap-new-name").value = "";
        if ($("ap-new-ip")) $("ap-new-ip").value = "";
        if ($("ap-new-assetid")) $("ap-new-assetid").value = "";
        if ($("ap-new-room")) $("ap-new-room").value = "";
        if ($("ap-new-rack")) $("ap-new-rack").value = "";

        // Open live terminal (SSE)
        _openTerminal(d.agent_id, d.server_ip || server_ip, d.name || name);
        apLoadAgents();
      })
      .catch((e) => {
        btn.disabled = false;
        btn.innerHTML = `<i class="fas fa-rocket"></i> Install Agent Automatically`;
        showToast("Error: " + e.message, "error");
      });
  };

  /* ══════════════════════════════════════════════
     LIVE INSTALL TERMINAL (SSE)
  ══════════════════════════════════════════════ */
  let _sseSource = null;

  function _openTerminal(agentId, host, name) {
    const terminal = $("ap-install-terminal");
    const body = $("ap-terminal-body");
    const hostEl = $("ap-terminal-host");
    const statusEl = $("ap-terminal-status");
    if (!terminal) return;

    body.innerHTML = "";
    if (hostEl) hostEl.textContent = `${name} (${host})`;
    statusEl.className = "ap-terminal-status running";
    statusEl.innerHTML = `<i class="fas fa-spinner fa-spin"></i> Installing…`;
    terminal.style.display = "block";
    setTimeout(
      () => terminal.scrollIntoView({ behavior: "smooth", block: "nearest" }),
      80,
    );

    if (_sseSource) {
      _sseSource.close();
      _sseSource = null;
    }

    _sseSource = new EventSource(
      `${API_BASE}/server_monitor/api/agents/${agentId}/install-stream`,
    );

    _sseSource.onmessage = (e) => {
      try {
        _appendLine(body, JSON.parse(e.data));
      } catch (_) {}
    };

    _sseSource.addEventListener("done", (e) => {
      _sseSource.close();
      _sseSource = null;
      const result = JSON.parse(e.data);
      if (result === "success") {
        statusEl.className = "ap-terminal-status success";
        statusEl.innerHTML = `<i class="fas fa-check-circle"></i> Installed successfully`;
        showToast(`${name} installed!`, "success");
        apLoadAgents();
        fetchServers();
      } else {
        statusEl.className = "ap-terminal-status failed";
        statusEl.innerHTML = `<i class="fas fa-times-circle"></i> Installation failed — see log`;
        showToast("Install failed — check the log", "error");
        apLoadAgents();
      }
    });

    _sseSource.onerror = () => {
      if (_sseSource) {
        _sseSource.close();
        _sseSource = null;
      }
      const s = statusEl.className;
      if (!s.includes("success") && !s.includes("failed")) {
        statusEl.className = "ap-terminal-status failed";
        statusEl.innerHTML = `<i class="fas fa-times-circle"></i> Stream disconnected`;
      }
    };
  }

  function _appendLine(body, line) {
    const el = document.createElement("div");
    el.className = "ap-log-line";
    if (/[✓✔]|successfully|complete/i.test(line)) el.classList.add("log-ok");
    else if (/[✗✘]|error|failed/i.test(line)) el.classList.add("log-err");
    else if (/[⚠]|warning/i.test(line)) el.classList.add("log-warn");
    else if (/^\[[\d/]+\]|^>>>/.test(line)) el.classList.add("log-step");
    el.textContent = line;
    body.appendChild(el);
    body.scrollTop = body.scrollHeight;
  }

  /* ══════════════════════════════════════════════
     COPY HELPER (works on HTTP too)
  ══════════════════════════════════════════════ */
  window.apCopy = function (elId, btn) {
    const text = $(elId)?.textContent || "";
    const orig = btn.innerHTML;
    const done = () => {
      btn.innerHTML = `<i class="fas fa-check" style="color:var(--success)"></i>`;
      setTimeout(() => (btn.innerHTML = orig), 1800);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard
        .writeText(text)
        .then(done)
        .catch(() => _fallbackCopy(text, done));
    } else {
      _fallbackCopy(text, done);
    }
  };

  function _fallbackCopy(text, cb) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand("copy");
      if (cb) cb();
    } catch (e) {}
    document.body.removeChild(ta);
  }

  /* ══════════════════════════════════════════════
     LOAD AGENTS LIST
  ══════════════════════════════════════════════ */
  window.apLoadAgents = function () {
    const listEl = $("ap-agent-list");
    const countEl = $("ap-count");
    if (!listEl) return;
    listEl.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Loading…</div>`;

    fetch(`${API_BASE}/server_monitor/api/agents?include_hidden=1`)
      .then((r) => r.json())
      .then((data) => {
        const agents = data.agents || [];
        if (countEl) countEl.textContent = agents.length;
        if (!agents.length) {
          listEl.innerHTML = `<div class="ap-empty"><i class="fas fa-robot"></i><p>No servers yet — fill the form above to add your first server</p></div>`;
          return;
        }
        listEl.innerHTML = agents.map((a) => _renderRow(a)).join("");
      })
      .catch((err) => {
        listEl.innerHTML = `<div class="ap-error"><i class="fas fa-exclamation-triangle"></i> ${_esc(err.message)}</div>`;
      });
  };

  /* ══════════════════════════════════════════════
     RENDER ONE AGENT ROW
  ══════════════════════════════════════════════ */
  function _renderRow(a) {
    const online = a.online;
    const pending = !a.registered;
    const installFailed = pending && Boolean(a.last_error);
    const m = a.latest_metrics || {};
    const cpu = m.cpu != null ? parseFloat(m.cpu).toFixed(1) + "%" : "—";
    const mem =
      m.memory?.percent != null
        ? parseFloat(m.memory.percent).toFixed(1) + "%"
        : "—";
    const cpuClr = _pctColor(parseFloat(m.cpu));
    const memClr = _pctColor(m.memory?.percent);
    const lastSeen = a.last_seen ? _timeAgo(a.last_seen) : "never";
    const dotCls = installFailed
      ? "failed"
      : pending
        ? "pending"
        : online
          ? "online"
          : "offline";
    const statusTxt = installFailed
      ? "Install failed"
      : pending
        ? "Awaiting install"
        : online
          ? "Online"
          : "Offline";
    const histTip =
      (a.schedule_history || [])
        .map((h) => `${_timeAgo(h.at)}: ${h.old}s→${h.new}s`)
        .join("\n") || "No changes";

    return `
    <div class="agent-row" id="agent-row-${_esc(a.id)}">
      <div class="agent-dot ${dotCls}" title="${statusTxt}"></div>

      <div class="agent-info">
        <div class="agent-name-row">
          <input class="agent-inline-name" value="${_esc(a.name)}"
            onblur="apInlineRename('${_esc(a.id)}', this.value)"
            onkeydown="if(event.key==='Enter') this.blur()" title="Click to rename"/>
        </div>
        <div class="agent-meta">
          <span class="agent-ip"><i class="fas fa-network-wired"></i> ${_esc(a.ip || "—")}</span>
          <span class="agent-group-tag">${_esc(a.group || "default")}</span>
          ${a.serial_number ? `<span class="agent-ip" title="Serial Number"><i class="fas fa-barcode"></i> ${_esc(a.serial_number)}</span>` : ""}
          ${
            !pending
              ? `<span class="mnt-badge ${a.ota_up_to_date ? "mnt-ok" : "mnt-warn"}" style="font-size:9px;padding:1px 6px" title="Agent code sync status">${a.ota_up_to_date ? "OTA Synced" : "OTA Pending"}</span>`
              : ""
          }
          <span class="agent-lastseen"><i class="fas fa-clock"></i> ${lastSeen}</span>
        </div>
        <div class="agent-loc-row">
          <label>ID:<input class="agent-loc-inp" value="${_esc(a.asset_id || "")}" placeholder="${_esc(a.id)}"
            onblur="apUpdateField('${_esc(a.id)}','asset_id',this.value)" onkeydown="if(event.key==='Enter')this.blur()" title="Server ID / Asset Tag (Agent ID: ${_esc(a.id)})"/></label>
          <label>Room:<input class="agent-loc-inp" value="${_esc(a.room_number || "")}" placeholder="—"
            onblur="apUpdateField('${_esc(a.id)}','room_number',this.value)" onkeydown="if(event.key==='Enter')this.blur()" title="Room Number"/></label>
          <label>Rack:<input class="agent-loc-inp" value="${_esc(a.rack_number || "")}" placeholder="—"
            onblur="apUpdateField('${_esc(a.id)}','rack_number',this.value)" onkeydown="if(event.key==='Enter')this.blur()" title="Rack Number"/></label>
        </div>
      </div>

      <div class="agent-metrics">
        ${
          !pending
            ? `
          <div class="agent-metric"><div class="val" style="color:${cpuClr}">${cpu}</div><div class="lbl">CPU</div></div>
          <div class="agent-metric"><div class="val" style="color:${memClr}">${mem}</div><div class="lbl">MEM</div></div>
        `
            : installFailed
              ? `<div class="pending-badge failed" title="${_esc(a.last_error)}"><i class="fas fa-exclamation-triangle"></i> ${statusTxt}</div>`
              : `<div class="pending-badge"><i class="fas fa-hourglass-half"></i> ${statusTxt}</div>`
        }
      </div>

      <div class="agent-schedule-ctrl" title="Interval (crontab)\n${histTip}">
        <div class="schedule-label"><i class="fas fa-sync-alt"></i> Interval</div>
        <select class="schedule-select"
          onchange="apChangeSchedule('${_esc(a.id)}', this.value, '${_esc(a.name)}')"
          ${pending ? "disabled" : ""}>
          ${[5, 10, 15, 30, 60, 120, 300]
            .map(
              (v) =>
                `<option value="${v}" ${a.poll_interval == v ? "selected" : ""}>${v}s</option>`,
            )
            .join("")}
        </select>
        ${(a.schedule_history || []).length ? `<div class="schedule-last-change"><i class="fas fa-history"></i> ${_timeAgo((a.schedule_history[0] || {}).at || "")}</div>` : ""}
      </div>

      <div class="agent-actions">
        <button class="ap-action-btn" title="${a.hidden ? "Show on dashboard" : "Hide from dashboard"}"
          onclick="apToggleHide('${_esc(a.id)}', ${a.hidden ? "false" : "true"}, '${_esc(a.name)}')">
          <i class="fas ${a.hidden ? "fa-eye" : "fa-eye-slash"}"></i>
        </button>
        <button class="ap-action-btn" title="Re-install / show command"
          onclick="apReinstall('${_esc(a.id)}','${_esc(a.name)}','${_esc(a.ip || "")}','${a.poll_interval}')">
          <i class="fas fa-terminal"></i>
        </button>
        <select class="ap-group-select" onchange="apChangeGroup('${_esc(a.id)}', this.value)" title="Move to group">
          ${[
            "default",
            "data",
            "gpus",
            "deployment",
            "staging",
            "development",
            "nginx",
          ]
            .map(
              (g) =>
                `<option value="${g}" ${a.group === g ? "selected" : ""}>${g}</option>`,
            )
            .join("")}
        </select>
        <button class="ap-action-btn danger" title="Remove" onclick="apDelete('${_esc(a.id)}','${_esc(a.name)}')">
          <i class="fas fa-trash"></i>
        </button>
      </div>
    </div>`;
  }

  /* ══════════════════════════════════════════════
     RE-INSTALL EXISTING AGENT (fixes 401 too)
     Regenerates token in DB, asks for SSH password,
     then runs install.sh again via the backend.
  ══════════════════════════════════════════════ */
  window.apReinstall = function (id, name, ip, interval) {
    const pass = prompt(
      `Re-install agent on "${name}" (${ip})\n\nEnter SSH/sudo password to push updated token and restart service:`,
    );
    if (pass === null) return; // cancelled
    if (!pass.trim()) {
      showToast("Password required", "error");
      return;
    }

    showToast(`Reinstalling ${name}…`, "info");

    // Step 1: regenerate token in DB
    fetch(`${API_BASE}/server_monitor/api/agents/${id}/regenerate-token`, { method: "POST" })
      .then((r) => r.json())
      .then((d) => {
        if (!d.ok) {
          showToast("Token regen failed", "error");
          return;
        }

        // Step 2: trigger re-install via provision-like endpoint
        const client_base_url =
          window.location.origin +
          (window.location.pathname.startsWith("/server_monitor") ? "/server_monitor" : "");
        return fetch(`${API_BASE}/server_monitor/api/agents/${id}/reinstall`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ssh_password: pass, client_base_url }),
        });
      })
      .then((r) => r && r.json())
      .then((d) => {
        if (!d || d.error) {
          showToast(d?.error || "Reinstall failed", "error");
          return;
        }
        _openTerminal(id, ip, name);
        apLoadAgents();
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     SCHEDULE CHANGE
  ══════════════════════════════════════════════ */
  window.apChangeSchedule = function (id, seconds, name) {
    fetch(`${API_BASE}/server_monitor/api/agents/${id}/schedule`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ poll_interval: parseInt(seconds) }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          showToast(
            `${name} → ${seconds}s (agent picks up on next poll)`,
            "success",
          );
          apLoadAgents();
        } else showToast(d.error || "Error", "error");
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     INLINE RENAME
  ══════════════════════════════════════════════ */
  window.apInlineRename = function (id, newName) {
    if (!newName.trim()) return;
    fetch(`${API_BASE}/server_monitor/api/agents/${id}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: newName.trim() }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          showToast("Renamed", "success");
          fetchServers();
        }
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  window.apUpdateField = function (id, field, val) {
    fetch(`${API_BASE}/server_monitor/api/agents/${id}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: val.trim() }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          showToast("Saved", "success");
          fetchServers();
        }
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     CHANGE GROUP
  ══════════════════════════════════════════════ */
  window.apChangeGroup = function (id, group) {
    fetch(`${API_BASE}/server_monitor/api/agents/${id}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          showToast(`Moved to "${group}"`, "success");
          apLoadAgents();
          fetchServers();
        }
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     HIDE / UNHIDE
  ══════════════════════════════════════════════ */
  window.apToggleHide = function (id, hidden, name) {
    fetch(`${API_BASE}/server_monitor/api/agents/${id}/hide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hidden }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          showToast(`"${name}" ${d.hidden ? "hidden from" : "shown on"} dashboard`, "success");
          apLoadAgents();
          fetchServers();
        }
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     OTA PUSH UPDATE TO ALL ONLINE AGENTS
  ══════════════════════════════════════════════ */
  window.apPushOtaAll = function () {
    showToast("Checking and queuing OTA agent.py updates…", "info");
    fetch(`${API_BASE}/server_monitor/api/agents/push-update-all`, { method: "POST" })
      .then((r) => r.json())
      .then((d) => {
        if (d.success) {
          const msg = d.count
            ? `OTA update queued for ${d.count} agent(s): ${d.queued_agents.join(", ")}`
            : "All online agents are already on the latest agent.py";
          showToast(msg, "success");
          setTimeout(apLoadAgents, 2500);
        } else {
          showToast(d.error || "OTA push failed", "error");
        }
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     DELETE
  ══════════════════════════════════════════════ */
  window.apDelete = function (id, name) {
    if (
      !confirm(
        `Remove "${name}"?\nDeletes all stored metrics and token.\nAgent service on the server keeps running until manually stopped.`,
      )
    )
      return;
    fetch(`${API_BASE}/server_monitor/api/agents/${id}`, { method: "DELETE" })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          showToast(`"${name}" removed`, "success");
          apLoadAgents();
          fetchServers();
        }
      })
      .catch((e) => showToast("Error: " + e.message, "error"));
  };

  /* ══════════════════════════════════════════════
     AUTO-REFRESH
  ══════════════════════════════════════════════ */
  setInterval(() => {
    if (overlay()?.style.display !== "none") apLoadAgents();
  }, 30000);

  /* ══════════════════════════════════════════════
     HELPERS
  ══════════════════════════════════════════════ */
  function _esc(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function _pctColor(v) {
    if (v == null || isNaN(v)) return "var(--text-muted)";
    if (v >= 90) return "var(--danger)";
    if (v >= 75) return "var(--warning)";
    return "var(--success)";
  }
  function _timeAgo(iso) {
    if (!iso) return "";
    const d = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (d < 60) return `${d}s ago`;
    if (d < 3600) return `${Math.floor(d / 60)}m ago`;
    return `${Math.floor(d / 3600)}h ago`;
  }
})();
