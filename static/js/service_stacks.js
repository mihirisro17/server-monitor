/* service_stacks.js — Fleet Service-Wise & Server-Wise Discovery UI
   Covers Web Servers (Nginx, Apache, Tomcat, Caddy, HAProxy), Databases
   (PostgreSQL, MySQL/MariaDB, MongoDB, Redis, PgBouncer), NTP, DHCP, DNS,
   WSGI/ASGI (Gunicorn, Uvicorn, uWSGI, Waitress), and Python Web Apps (Flask, Django, FastAPI). */
(function () {
  "use strict";

  const API_BASE = "";
  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  let _invCache = null;
  let _inflight = null;
  let _viewMode = "service"; // "service" | "server"
  let _catFilter = "all";
  let _techFilter = ""; // exact service_key filter (e.g. "nginx", "flask", "django", "gunicorn", "uvicorn")
  let _statusFilter = "all"; // "all" | "running" | "failed"
  let _hideClientDaemons = true; // hides default OS systemd-timesyncd clients unless explicitly toggled
  let _collapsedGroups = new Set();
  let _serverModalCat = "all";

  const CAT_STYLE = {
    web: { label: "Web Server", icon: "fa-globe", color: "#38bdf8", badgeCls: "ss-cat-web" },
    database: { label: "Database", icon: "fa-database", color: "#a855f7", badgeCls: "ss-cat-db" },
    nfs: { label: "NFS Server", icon: "fa-hdd", color: "#14b8a6", badgeCls: "ss-cat-nfs" },
    ntp: { label: "NTP / Time", icon: "fa-clock", color: "#22d3ee", badgeCls: "ss-cat-ntp" },
    dhcp: { label: "DHCP Server", icon: "fa-ethernet", color: "#f59e0b", badgeCls: "ss-cat-dhcp" },
    dns: { label: "DNS Server", icon: "fa-sitemap", color: "#10b981", badgeCls: "ss-cat-dns" },
    wsgi: { label: "WSGI / ASGI", icon: "fa-cogs", color: "#6366f1", badgeCls: "ss-cat-wsgi" },
    framework: { label: "Python Framework", icon: "fa-code", color: "#ec4899", badgeCls: "ss-cat-fw" },
  };

  function getScopedInventory(raw) {
    if (!raw) return null;
    if (!window.hasActivePreset || !window.hasActivePreset("services") || !window.filterByActivePreset) {
      return raw;
    }
    const allowedIds = new Set(
      (window.filterByActivePreset(
        (raw.servers || []).map((s) => ({ ...s, id: s.agent_id })),
        "services",
      ) || []).map((s) => String(s.agent_id)),
    );
    const filteredServers = (raw.servers || []).filter((s) => allowedIds.has(String(s.agent_id)));
    const filteredIdx = (raw.services_index || [])
      .map((sv) => {
        const srvs = (sv.servers || []).filter((x) => allowedIds.has(String(x.agent_id)));
        return {
          ...sv,
          servers: srvs,
          server_count: srvs.length,
          instance_count: srvs.reduce((a, x) => a + (x.instances || []).length, 0),
          running_count: srvs.reduce((a, x) => a + (x.running_count || 0), 0),
          failed_count: srvs.reduce((a, x) => a + (x.failed_count || 0), 0),
        };
      })
      .filter((sv) => sv.server_count > 0);
    return { ...raw, servers: filteredServers, services_index: filteredIdx };
  }

  function _fetchInventory(force) {
    if (_inflight && !force) return _inflight;
    const url = `${API_BASE}/server_monitor/api/service-stacks${force ? "?refresh=1" : ""}`;
    _inflight = fetch(url, { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        _invCache = d;
        return d;
      })
      .finally(() => {
        _inflight = null;
      });
    return _inflight;
  }

  window.loadServiceStacksPage = function (force) {
    const body = $("ss-main-body");
    if (body && !_invCache) {
      body.innerHTML = `<div class="ap-loading"><i class="fas fa-spinner fa-spin"></i> Discovering Web, DB, NTP, DHCP, DNS, WSGI &amp; Flask/Django stacks across servers…</div>`;
    }
    return _fetchInventory(Boolean(force))
      .then((data) => {
        _renderPage(getScopedInventory(data));
      })
      .catch((err) => {
        if (body) {
          body.innerHTML = `<div class="analysis-error"><i class="fas fa-exclamation-triangle"></i> Failed to load service stacks: ${esc(err.message)}</div>`;
        }
      });
  };

  window.ssSetViewMode = function (mode) {
    _viewMode = mode === "server" ? "server" : "service";
    _renderPage(getScopedInventory(_invCache));
  };

  window.ssSetCategory = function (cat) {
    _catFilter = cat || "all";
    _techFilter = "";
    _renderPage(getScopedInventory(_invCache));
  };

  window.ssToggleTechFilter = function (techKey, catKey) {
    if (_techFilter === techKey) {
      _techFilter = "";
      _catFilter = "all";
    } else {
      _techFilter = techKey || "";
      if (catKey) _catFilter = catKey;
    }
    _renderPage(getScopedInventory(_invCache));
  };

  window.ssOnFilterChange = function () {
    _statusFilter = $("ss-status-filter")?.value || "all";
    _hideClientDaemons = Boolean($("ss-hide-clients")?.checked);
    _renderPage(getScopedInventory(_invCache));
  };

  window.ssToggleGroup = function (key) {
    if (_collapsedGroups.has(key)) _collapsedGroups.delete(key);
    else _collapsedGroups.add(key);
    _renderPage(getScopedInventory(_invCache));
  };

  window.ssExpandAll = function (expand) {
    const inv = getScopedInventory(_invCache);
    if (!inv) return;
    _collapsedGroups.clear();
    if (!expand) {
      if (_viewMode === "service") {
        (inv.services_index || []).forEach((s) => _collapsedGroups.add(`svc:${s.service_key}`));
      } else {
        (inv.servers || []).forEach((s) => _collapsedGroups.add(`srv:${s.agent_id}`));
      }
    }
    _renderPage(inv);
  };

  window.ssOpenServerServicesModal = function (agentId) {
    if (typeof window.openModal === "function") {
      window.openModal(agentId, "services");
    }
  };

  window.ssScanFleet = function (serverTarget) {
    const target = serverTarget || "ALL";
    const statusEl = $("ss-scan-status");
    const btn = $("ss-scan-all-btn");
    if (btn && target === "ALL") btn.disabled = true;
    if (statusEl) {
      statusEl.style.display = "inline-flex";
      statusEl.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${target === "ALL" ? "Scanning & syncing agents fleet-wide…" : `Scanning ${esc(target)}…`}`;
    }
    fetch(`${API_BASE}/server_monitor/api/service-stacks/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: target, push_ota: true }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!d.success) {
          if (typeof window.showToast === "function") window.showToast(d.error || "Scan failed", "error");
          return;
        }
        const msg =
          d.mode === "completed"
            ? `${d.server}: scanned ${d.count} stacks`
            : d.mode === "ota_queued"
              ? d.message
              : `Dispatched live scan to ${d.scanned_count || 0} host(s)${d.ota_count ? ` + OTA update to ${d.ota_count}` : ""}`;
        if (typeof window.showToast === "function") window.showToast(msg, "success");
        setTimeout(() => window.loadServiceStacksPage(true), target === "ALL" ? 2800 : 400);
        if (target === "ALL") setTimeout(() => window.loadServiceStacksPage(true), 6500);
      })
      .catch((e) => {
        if (typeof window.showToast === "function") window.showToast(e.message, "error");
      })
      .finally(() => {
        if (btn && target === "ALL") btn.disabled = false;
        if (statusEl) setTimeout(() => { statusEl.style.display = "none"; }, 2200);
      });
  };

  function _matchesInstance(inst, q, serverBlob) {
    if (_statusFilter === "running" && inst.status === "failed") return false;
    if (_statusFilter === "failed" && inst.status !== "failed") return false;
    if (_hideClientDaemons && inst.service_key === "timesyncd") return false;
    if (_catFilter !== "all" && !_techFilter && inst.category !== _catFilter) return false;
    if (_techFilter) {
      const fwLow = (inst.framework || "").toLowerCase();
      const appLow = (inst.app_name || "").toLowerCase();
      const matchTech =
        inst.service_key === _techFilter ||
        inst.engine === _techFilter ||
        appLow === _techFilter ||
        (_techFilter === "flask" && fwLow.includes("flask")) ||
        (_techFilter === "django" && fwLow.includes("django")) ||
        (_techFilter === "fastapi" && fwLow.includes("fastapi"));
      if (!matchTech) return false;
    }
    if (!q) return true;
    const hay = `${serverBlob || ""} ${inst.service_name} ${inst.service_key} ${inst.app_name || ""} ${inst.category_label} ${inst.framework} ${inst.runtime} ${inst.role} ${(inst.ports || []).join(" ")} ${inst.unit} ${inst.app_target} ${inst.cwd} ${inst.env_name} ${inst.command} ${inst.details}`.toLowerCase();
    return hay.includes(q);
  }

  function _renderAppBadge(st) {
    const nm = String(st.app_name || "").trim();
    if (!nm) return "";
    const low = nm.toLowerCase();
    const cls = low === "geoentity" ? "geoentity" : low === "ridam" ? "ridam" : "";
    return `<span class="ss-app-badge ${cls}" title="Detected Application / Service Name">${esc(nm)}</span>`;
  }

  function _renderPortPills(ports) {
    if (!ports || !ports.length) return `<span class="dim">—</span>`;
    return ports
      .slice(0, 8)
      .map((p) => `<span class="ss-port-pill">${esc(p)}</span>`)
      .join("") + (ports.length > 8 ? ` <span class="dim">+${ports.length - 8}</span>` : "");
  }

  function _renderStatusPill(inst) {
    if (inst.status === "failed") {
      return `<span class="ss-st-badge failed"><i class="fas fa-times-circle"></i> Failed</span>`;
    }
    if (inst.source === "docker") {
      return `<span class="ss-st-badge docker"><i class="fab fa-docker"></i> Docker</span>`;
    }
    if (inst.confidence === "inferred") {
      return `<span class="ss-st-badge inferred" title="Waiting for agent OTA 2.1.0 for deep AST/cwd inspection"><i class="fas fa-bolt"></i> Running (Basic)</span>`;
    }
    return `<span class="ss-st-badge running"><i class="fas fa-check-circle"></i> Running</span>`;
  }

  function _renderKpis(inv) {
    const el = $("ss-kpis");
    if (!el || !inv) return;
    const sm = inv.summary || {};
    const cards = [
      {
        key: "cat:web", cat: "web", tech: "", icon: "fa-globe", cls: "web",
        val: sm.web_servers ?? 0, lbl: "Web Servers",
        sub: "Nginx · Apache · Tomcat", active: _catFilter === "web" && !_techFilter,
      },
      {
        key: "cat:database", cat: "database", tech: "", icon: "fa-database", cls: "db",
        val: sm.db_servers ?? 0, lbl: "DB Servers",
        sub: "Postgres · Mongo · Redis · MySQL", active: _catFilter === "database" && !_techFilter,
      },
      {
        key: "cat:nfs", cat: "nfs", tech: "", icon: "fa-hdd", cls: "nfs",
        val: sm.nfs_servers ?? 0, lbl: "NFS Servers",
        sub: "nfsd :2049 · Exports", active: _catFilter === "nfs" && !_techFilter,
      },
      {
        key: "cat:ntp", cat: "ntp", tech: "", icon: "fa-clock", cls: "ntp",
        val: sm.ntp_servers ?? 0, lbl: "NTP Servers",
        sub: `NTPd / Chrony (${sm.ntp_any ?? 0} total time)`, active: _catFilter === "ntp" && !_techFilter,
      },
      {
        key: "cat:dhcp", cat: "dhcp", tech: "", icon: "fa-ethernet", cls: "dhcp",
        val: sm.dhcp_servers ?? 0, lbl: "DHCP Servers",
        sub: "Dnsmasq · ISC DHCP · Kea", active: _catFilter === "dhcp" && !_techFilter,
      },
      {
        key: "cat:dns", cat: "dns", tech: "", icon: "fa-sitemap", cls: "dns",
        val: sm.dns_servers ?? 0, lbl: "DNS Servers",
        sub: "Dnsmasq · BIND9 · Unbound", active: _catFilter === "dns" && !_techFilter,
      },
      {
        key: "tech:gunicorn", cat: "wsgi", tech: "gunicorn", icon: "fa-cogs", cls: "wsgi",
        val: sm.gunicorn_servers ?? 0, lbl: "Gunicorn Servers",
        sub: `${sm.uvicorn_servers ?? 0} Uvicorn · ${sm.uwsgi_servers ?? 0} uWSGI`, active: _techFilter === "gunicorn",
      },
      {
        key: "tech:flask", cat: "framework", tech: "flask", icon: "fa-flask", cls: "flask",
        val: sm.flask_servers ?? 0, lbl: "Flask Services",
        sub: "Standalone · Gunicorn · uWSGI", active: _techFilter === "flask",
      },
      {
        key: "tech:django", cat: "framework", tech: "django", icon: "fa-layer-group", cls: "django",
        val: sm.django_servers ?? 0, lbl: "Django Services",
        sub: `${sm.fastapi_servers ?? 0} FastAPI servers`, active: _techFilter === "django",
      },
    ];

    el.innerHTML = cards
      .map(
        (c) => `
      <button type="button" class="ss-kpi-card ${c.cls} ${c.active ? "active" : ""}"
        onclick="${c.tech ? `ssToggleTechFilter('${c.tech}','${c.cat}')` : `ssSetCategory('${_catFilter === c.cat && !_techFilter ? "all" : c.cat}')`}"
        title="Click to filter by ${esc(c.lbl)}">
        <div class="ss-kpi-top">
          <span class="ss-kpi-icon"><i class="fas ${c.icon}"></i></span>
          <span class="ss-kpi-val">${c.val}</span>
        </div>
        <div class="ss-kpi-lbl">${esc(c.lbl)}</div>
        <div class="ss-kpi-sub">${esc(c.sub)}</div>
      </button>`,
      )
      .join("");
  }

  function _renderTechChips(inv) {
    const wrap = $("ss-tech-chips");
    if (!wrap || !inv) return;
    const quick = [
      ["nginx", "web", "Nginx"],
      ["apache2", "web", "Apache"],
      ["tomcat", "web", "Tomcat"],
      ["postgresql", "database", "PostgreSQL"],
      ["mysql", "database", "MySQL/MariaDB"],
      ["mongodb", "database", "MongoDB"],
      ["redis", "database", "Redis"],
      ["pgbouncer", "database", "PgBouncer"],
      ["nfs_server", "nfs", "NFS Server"],
      ["ntpd", "ntp", "NTPd"],
      ["chrony", "ntp", "Chrony NTP"],
      ["dnsmasq_dhcp", "dhcp", "DHCP (Dnsmasq)"],
      ["isc_dhcp", "dhcp", "ISC DHCP"],
      ["dnsmasq_dns", "dns", "DNS (Dnsmasq)"],
      ["bind9", "dns", "BIND9"],
      ["gunicorn", "wsgi", "Gunicorn"],
      ["uvicorn", "wsgi", "Uvicorn"],
      ["uwsgi", "wsgi", "uWSGI"],
      ["flask", "framework", "Flask Apps"],
      ["django", "framework", "Django Apps"],
      ["fastapi", "framework", "FastAPI"],
      ["geoentity", "framework", "geoentity"],
      ["ridam", "framework", "ridam"],
    ];
    const countsByKey = {};
    (inv.services_index || []).forEach((sv) => {
      countsByKey[sv.service_key] = sv.server_count;
    });

    wrap.innerHTML = quick
      .filter(([k]) => (countsByKey[k] || 0) > 0 || ["uvicorn", "uwsgi", "django", "nginx", "apache2", "postgresql", "nfs_server", "gunicorn", "flask", "geoentity", "ridam"].includes(k))
      .map(([k, cat, label]) => {
        const cnt = countsByKey[k] || 0;
        const active = _techFilter === k;
        return `<button type="button" class="ss-chip ${active ? "active" : ""} ${cnt === 0 ? "empty" : ""}" onclick="ssToggleTechFilter('${k}','${cat}')">
          <span>${esc(label)}</span><span class="ss-chip-cnt">${cnt}</span>
        </button>`;
      })
      .join("");
  }

  function _renderServiceWise(inv, q) {
    const groups = [];
    (inv.services_index || []).forEach((sv) => {
      if (_hideClientDaemons && sv.service_key === "timesyncd") return;
      if (_catFilter !== "all" && !_techFilter && sv.category !== _catFilter) return;
      if (_techFilter && sv.service_key !== _techFilter) return;

      const filteredHosts = [];
      (sv.servers || []).forEach((h) => {
        const srvBlob = `${h.server_name} ${h.ip} ${h.room_number} ${h.rack_number} ${h.group}`;
        const matchingInsts = (h.instances || []).filter((inst) => {
          if (_statusFilter === "running" && inst.status === "failed") return false;
          if (_statusFilter === "failed" && inst.status !== "failed") return false;
          if (!q) return true;
          const hay = `${srvBlob} ${sv.service_name} ${sv.category_label} ${inst.app_name || ""} ${inst.framework} ${inst.runtime} ${(inst.ports || []).join(" ")} ${inst.unit} ${inst.app_target} ${inst.cwd} ${inst.env_name} ${inst.command} ${inst.details}`.toLowerCase();
          return hay.includes(q);
        });
        if (matchingInsts.length) {
          filteredHosts.push({ ...h, instances: matchingInsts });
        }
      });

      if (filteredHosts.length) {
        groups.push({ ...sv, servers: filteredHosts });
      }
    });

    if (!groups.length) {
      return `<div class="sess-empty"><i class="fas fa-search" style="font-size:24px;opacity:.45;display:block;margin-bottom:8px"></i>No matching services or servers found for the current filters.</div>`;
    }

    return groups
      .map((sv) => {
        const cs = CAT_STYLE[sv.category] || CAT_STYLE.wsgi;
        const gKey = `svc:${sv.service_key}`;
        const collapsed = _collapsedGroups.has(gKey);
        const totalInst = sv.servers.reduce((a, h) => a + h.instances.length, 0);
        const failInst = sv.servers.reduce((a, h) => a + h.instances.filter((i) => i.status === "failed").length, 0);
        const allPorts = Array.from(new Set(sv.servers.flatMap((h) => h.instances.flatMap((i) => i.ports || [])))).sort();

        const rowsHtml = sv.servers
          .flatMap((h) =>
            h.instances.map((inst) => {
              const loc = [h.room_number ? `Rm ${h.room_number}` : "", h.rack_number ? `Rack ${h.rack_number}` : ""].filter(Boolean).join(" · ");
              const rtFw = [
                _renderAppBadge(inst),
                inst.runtime && inst.runtime !== sv.service_name ? `<span class="ss-rt-pill">${esc(inst.runtime)}</span>` : "",
                inst.framework ? `<span class="ss-fw-pill ${esc(inst.framework.toLowerCase().split(" ")[0])}">${esc(inst.framework)}</span>` : "",
                inst.role && !inst.framework ? `<span class="dim" style="font-size:11px">${esc(inst.role)}</span>` : "",
              ].filter(Boolean).join(" ");
              const appMeta = [
                inst.app_target ? `<div><b>Target:</b> <code>${esc(inst.app_target)}</code></div>` : "",
                inst.env_name ? `<div><b>Env:</b> <code>${esc(inst.env_name)}</code></div>` : "",
                inst.cwd ? `<div class="dim" title="${esc(inst.cwd)}"><b>Dir:</b> <code>${esc(inst.cwd)}</code></div>` : "",
                inst.details ? `<div class="dim">${esc(inst.details)}</div>` : "",
              ].filter(Boolean).join("");

              return `
                <tr class="${inst.status === "failed" ? "row-critical" : ""}">
                  <td>
                    <button type="button" class="ss-host-link" onclick="ssOpenServerServicesModal('${esc(h.agent_id)}')" title="Open ${esc(h.server_name)} service stacks &amp; controls">
                      <span class="ss-dot ${h.server_status === "online" ? "on" : "off"}"></span>
                      <b>${esc(h.server_name)}</b>
                    </button>
                    <div class="mono dim" style="font-size:11px">${esc(h.ip)}${loc ? ` · ${esc(loc)}` : ""}</div>
                  </td>
                  <td>${_renderStatusPill(inst)}</td>
                  <td>${rtFw || `<span class="dim">${esc(sv.service_name)}</span>`}</td>
                  <td>${_renderPortPills(inst.ports)}</td>
                  <td class="mono">${inst.worker_count ? `${inst.worker_count}w` : "—"}${inst.pids && inst.pids.length ? `<div class="dim" style="font-size:10px">PID ${esc(inst.pids.slice(0, 3).join(", "))}</div>` : ""}</td>
                  <td class="mono">${inst.unit ? `<code>${esc(inst.unit)}</code>` : `<span class="dim">—</span>`}</td>
                  <td class="ss-app-meta-cell">
                    ${appMeta || `<span class="dim" title="${esc(inst.command)}">${esc((inst.command || "—").slice(0, 90))}</span>`}
                    ${inst.command ? `<div class="ss-cmd-preview mono dim" title="${esc(inst.command)}">${esc(inst.command)}</div>` : ""}
                  </td>
                </tr>`;
            }),
          )
          .join("");

        return `
          <div class="chart-card ss-group-card ${collapsed ? "collapsed" : ""}">
            <div class="ss-group-head" onclick="ssToggleGroup('${esc(gKey)}')">
              <div class="ss-group-title-left">
                <i class="fas fa-chevron-${collapsed ? "right" : "down"} ss-chev"></i>
                <span class="ss-cat-badge ${cs.badgeCls}"><i class="fas ${cs.icon}"></i> ${esc(sv.category_label)}</span>
                <h4 class="ss-svc-name">${esc(sv.service_name)}</h4>
                <span class="mnt-badge mnt-ok">${sv.servers.length} server${sv.servers.length === 1 ? "" : "s"}</span>
                <span class="mnt-badge mnt-muted">${totalInst} instance${totalInst === 1 ? "" : "s"}</span>
                ${failInst ? `<span class="mnt-badge mnt-crit">${failInst} failed</span>` : ""}
              </div>
              <div class="ss-group-ports" onclick="event.stopPropagation()">
                ${allPorts.slice(0, 6).map((p) => `<span class="ss-port-pill dim">${esc(p)}</span>`).join("")}
                ${allPorts.length > 6 ? `<span class="dim" style="font-size:11px">+${allPorts.length - 6} ports</span>` : ""}
              </div>
            </div>
            ${collapsed ? "" : `
              <div class="proc-table-wrap ss-table-wrap">
                <table class="proc-table ss-table">
                  <thead>
                    <tr>
                      <th>Server</th>
                      <th>Status</th>
                      <th>App / Runtime / Framework</th>
                      <th>Ports</th>
                      <th>Workers / PIDs</th>
                      <th>Systemd Unit / Container</th>
                      <th>App Target · Working Dir · Command</th>
                    </tr>
                  </thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              </div>`}
          </div>`;
      })
      .join("");
  }

  function _renderServerWise(inv, q) {
    const hosts = [];
    (inv.servers || []).forEach((s) => {
      const srvBlob = `${s.server_name} ${s.ip} ${s.room_number} ${s.rack_number} ${s.group}`;
      const matched = (s.stacks || []).filter((st) => _matchesInstance(st, q, srvBlob));
      if (matched.length || (!q && _catFilter === "all" && !_techFilter && _statusFilter === "all")) {
        hosts.push({ ...s, stacks: matched });
      }
    });

    if (!hosts.length) {
      return `<div class="sess-empty">No servers match the selected service stack filter${q ? ` “${esc(q)}”` : ""}.</div>`;
    }

    return hosts
      .map((s) => {
        const gKey = `srv:${s.agent_id}`;
        const collapsed = _collapsedGroups.has(gKey);
        const loc = [s.room_number ? `Rm ${s.room_number}` : "", s.rack_number ? `Rack ${s.rack_number}` : ""].filter(Boolean).join(" · ");
        const pills = s.stacks
          .slice(0, 8)
          .map((st) => {
            const cs = CAT_STYLE[st.category] || CAT_STYLE.wsgi;
            const labelBase = st.app_name ? `${st.app_name} (${st.service_name})` : st.service_name + (st.framework && st.framework !== st.service_name ? ` (${st.framework})` : "");
            const pSuffix = st.ports && st.ports.length ? ` :${st.ports[0].split(":").pop()}` : "";
            return `<span class="ss-cat-badge ${cs.badgeCls}" style="font-size:10.5px">${esc(labelBase + pSuffix)}</span>`;
          })
          .join("");

        return `
          <div class="chart-card ss-group-card ${collapsed ? "collapsed" : ""}">
            <div class="ss-group-head" onclick="ssToggleGroup('${esc(gKey)}')">
              <div class="ss-group-title-left">
                <i class="fas fa-chevron-${collapsed ? "right" : "down"} ss-chev"></i>
                <span class="ss-dot ${s.status === "online" ? "on" : "off"}"></span>
                <h4 class="ss-svc-name">${esc(s.server_name)}</h4>
                <span class="mono dim" style="font-size:12px">${esc(s.ip)}${loc ? ` · ${esc(loc)}` : ""}</span>
                <span class="mnt-badge ${s.stacks.length ? "mnt-ok" : "mnt-muted"}">${s.stacks.length} stack${s.stacks.length === 1 ? "" : "s"}</span>
                ${s.deep_scanned ? `<span class="ss-scan-pill deep"><i class="fas fa-microscope"></i> Deep</span>` : `<span class="ss-scan-pill basic"><i class="fas fa-bolt"></i> Basic</span>`}
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap" onclick="event.stopPropagation()">
                ${pills}
                <button type="button" class="btn-secondary btn-xs" onclick="ssScanFleet('${esc(s.agent_id)}')" title="Rescan this server now"><i class="fas fa-sync"></i></button>
                <button type="button" class="btn-primary btn-xs" onclick="ssOpenServerServicesModal('${esc(s.agent_id)}')"><i class="fas fa-external-link-alt"></i> Details</button>
              </div>
            </div>
            ${collapsed ? "" : s.stacks.length ? `
              <div class="proc-table-wrap ss-table-wrap">
                <table class="proc-table ss-table">
                  <thead>
                    <tr>
                      <th>Category</th>
                      <th>Service / Engine</th>
                      <th>Framework / Role</th>
                      <th>Status</th>
                      <th>Listening Ports</th>
                      <th>Workers / PIDs</th>
                      <th>Unit / Container</th>
                      <th>Target · Working Dir · Command</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${s.stacks.map((st) => {
                      const cs = CAT_STYLE[st.category] || CAT_STYLE.wsgi;
                      return `
                        <tr class="${st.status === "failed" ? "row-critical" : ""}">
                          <td><span class="ss-cat-badge ${cs.badgeCls}"><i class="fas ${cs.icon}"></i> ${esc(st.category_label)}</span></td>
                          <td><b>${esc(st.app_name || st.service_name)}</b>${st.app_name ? `<div class="dim" style="font-size:10.5px">${esc(st.service_name)}</div>` : ""}${st.env_name ? `<div class="mono dim" style="font-size:10.5px">env: ${esc(st.env_name)}</div>` : ""}</td>
                          <td>
                            ${_renderAppBadge(st)}
                            ${st.framework ? `<span class="ss-fw-pill ${esc(st.framework.toLowerCase().split(" ")[0])}">${esc(st.framework)}</span> ` : ""}
                            <span class="dim" style="font-size:11.5px">${esc(st.role || "")}</span>
                          </td>
                          <td>${_renderStatusPill(st)}</td>
                          <td>${_renderPortPills(st.ports)}</td>
                          <td class="mono">${st.worker_count ? `${st.worker_count}w` : "—"}${st.pids && st.pids.length ? `<div class="dim" style="font-size:10px">PID ${esc(st.pids.slice(0, 3).join(", "))}</div>` : ""}</td>
                          <td class="mono">${st.unit ? `<code>${esc(st.unit)}</code>` : `<span class="dim">—</span>`}</td>
                          <td class="ss-app-meta-cell">
                            ${st.app_target ? `<div><b>Target:</b> <code>${esc(st.app_target)}</code></div>` : ""}
                            ${st.cwd ? `<div class="dim"><b>Dir:</b> <code>${esc(st.cwd)}</code></div>` : ""}
                            ${st.details ? `<div class="dim">${esc(st.details)}</div>` : ""}
                            ${st.command ? `<div class="ss-cmd-preview mono dim" title="${esc(st.command)}">${esc(st.command)}</div>` : ""}
                          </td>
                        </tr>`;
                    }).join("")}
                  </tbody>
                </table>
              </div>` : `<div class="sess-empty" style="padding:14px">No matching Web, DB, NTP, DHCP, DNS, WSGI or Flask/Django services detected on ${esc(s.server_name)}.</div>`}
          </div>`;
      })
      .join("");
  }

  function _renderPage(inv) {
    if (!inv) return;
    _renderKpis(inv);
    _renderTechChips(inv);

    const otaBanner = $("ss-ota-banner");
    if (otaBanner) {
      const outdated = inv.ota_outdated_servers || [];
      if (outdated.length) {
        otaBanner.style.display = "flex";
        otaBanner.innerHTML = `
          <span><i class="fas fa-cloud-download-alt"></i> <b>${outdated.length} server(s)</b> are still running an older agent script (basic socket/service matching until OTA finishes): <code>${esc(outdated.slice(0, 8).join(", "))}${outdated.length > 8 ? ` +${outdated.length - 8}` : ""}</code></span>
          <button type="button" class="btn-primary btn-xs" onclick="ssScanFleet('ALL')"><i class="fas fa-rocket"></i> Push OTA &amp; Deep Scan All</button>`;
      } else {
        otaBanner.style.display = "none";
      }
    }

    const btnSvc = $("ss-mode-service");
    const btnSrv = $("ss-mode-server");
    if (btnSvc) btnSvc.classList.toggle("active", _viewMode === "service");
    if (btnSrv) btnSrv.classList.toggle("active", _viewMode === "server");

    document.querySelectorAll("#ss-cat-pills .ss-cat-pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.cat === _catFilter);
    });

    const q = ($("ss-search")?.value || "").trim().toLowerCase();
    const body = $("ss-main-body");
    if (!body) return;
    body.innerHTML = _viewMode === "service" ? _renderServiceWise(inv, q) : _renderServerWise(inv, q);
  }

  /* ═══════════════════════════════════════════════════════════════
     PER-SERVER MODAL HELPERS (Server-Wise inside Overview & Services tabs)
  ═══════════════════════════════════════════════════════════════ */
  function _getLocalOrCachedStacksForServer(s) {
    const aid = s.agent_id || s.id;
    const inv = _invCache && (_invCache.servers || []).find((x) => x.agent_id === aid);
    if (inv && Array.isArray(inv.stacks)) return { stacks: inv.stacks, deep: Boolean(inv.deep_scanned) };

    const m = (s && s.latest_metrics) || {};
    if (Array.isArray(m.service_stacks)) return { stacks: m.service_stacks, deep: true };
    return { stacks: [], deep: false };
  }

  window.ssSetModalCat = function (cat) {
    _serverModalCat = cat || "all";
    const s = (window.currentServersData || []).find((x) => x.agent_id === window._ssModalCurrentAgentId);
    const box = $("svc-stacks-section");
    if (s && box) window.renderModalServiceStacks(s, box);
  };

  window.renderModalOverviewStacksSummary = function (s) {
    const { stacks } = _getLocalOrCachedStacksForServer(s);
    const pills = stacks
      .filter((st) => st.service_key !== "timesyncd")
      .slice(0, 12)
      .map((st) => {
        const cs = CAT_STYLE[st.category] || CAT_STYLE.wsgi;
        const baseLbl = st.app_name ? `${st.app_name} · ${st.service_name}` : st.service_name;
        const fw = st.framework && st.framework !== st.service_name ? ` · ${st.framework}` : "";
        const port = st.ports && st.ports.length ? ` (${st.ports[0]})` : "";
        return `<span class="ss-cat-badge ${cs.badgeCls}" title="${esc(st.role || st.command || "")}">
          <i class="fas ${cs.icon}"></i> ${esc(baseLbl + fw + port)}
        </span>`;
      })
      .join("");

    if (!pills && s.service_stack_summary && Array.isArray(s.service_stack_summary.tags) && s.service_stack_summary.tags.length) {
      const tagPills = s.service_stack_summary.tags
        .filter((t) => t !== "timesyncd")
        .map((t) => `<span class="ss-port-pill">${esc(t)}</span>`)
        .join("");
      if (!tagPills) return "";
      return `
        <div class="ov-card" style="grid-column: 1 / -1">
          <div class="ov-card-title" style="justify-content:space-between">
            <span><i class="fas fa-cubes"></i> Detected Web, DB, Infra &amp; Python App Stacks</span>
            <button type="button" class="btn-link" data-goto-tab="services">Inspect stacks →</button>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">${tagPills}</div>
        </div>`;
    }
    if (!pills) return "";
    return `
      <div class="ov-card" style="grid-column: 1 / -1">
        <div class="ov-card-title" style="justify-content:space-between">
          <span><i class="fas fa-cubes"></i> Detected Web, DB, Infra &amp; Python App Stacks (${stacks.filter((x) => x.service_key !== "timesyncd").length})</span>
          <button type="button" class="btn-link" data-goto-tab="services">Full details &amp; ports →</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">${pills}</div>
      </div>`;
  };

  window.renderModalServiceStacks = function (s, containerEl) {
    if (!s || !containerEl) return;
    window._ssModalCurrentAgentId = s.agent_id;
    let { stacks, deep } = _getLocalOrCachedStacksForServer(s);

    // If modal opens before /api/service-stacks was ever fetched, fetch per-server endpoint on demand
    if (!stacks.length && !containerEl.dataset.fetchedFor) {
      containerEl.dataset.fetchedFor = s.agent_id;
      fetch(`${API_BASE}/server_monitor/api/servers/${encodeURIComponent(s.agent_id)}/service-stacks`, { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.stacks) && d.stacks.length && window._ssModalCurrentAgentId === s.agent_id) {
            containerEl.innerHTML = _buildModalStacksHtml(s, d.stacks, Boolean(d.deep_scanned));
          }
        })
        .catch(() => {});
    }
    containerEl.innerHTML = _buildModalStacksHtml(s, stacks, deep);
  };

  function _buildModalStacksHtml(s, stacks, deep) {
    const visible = stacks.filter((st) => st.service_key !== "timesyncd" || _serverModalCat === "ntp");
    const counts = { all: visible.length };
    visible.forEach((st) => {
      counts[st.category] = (counts[st.category] || 0) + 1;
    });
    const shown = _serverModalCat === "all" ? visible : visible.filter((st) => st.category === _serverModalCat);

    const catButtons = [
      ["all", `All (${counts.all || 0})`],
      ["web", `Web (${counts.web || 0})`],
      ["database", `DB (${counts.database || 0})`],
      ["nfs", `NFS (${counts.nfs || 0})`],
      ["ntp", `NTP (${counts.ntp || 0})`],
      ["dhcp", `DHCP (${counts.dhcp || 0})`],
      ["dns", `DNS (${counts.dns || 0})`],
      ["wsgi", `Gunicorn/Uvicorn/WSGI (${counts.wsgi || 0})`],
      ["framework", `Flask/Django (${counts.framework || 0})`],
    ]
      .filter(([k]) => k === "all" || (counts[k] || 0) > 0)
      .map(
        ([k, lbl]) =>
          `<button type="button" class="log-sev-pill ${_serverModalCat === k ? "active" : ""}" onclick="ssSetModalCat('${k}')">${esc(lbl)}</button>`,
      )
      .join("");

    return `
      <div class="ss-modal-box">
        <div class="ss-modal-head">
          <div>
            <h4 style="margin:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <i class="fas fa-cubes" style="color:var(--accent)"></i>
              Detected Application &amp; Server Stacks (${visible.length})
              <span class="ss-scan-pill ${deep ? "deep" : "basic"}">${deep ? "Deep Inspected" : "Inferred"}</span>
            </h4>
            <div class="dim" style="font-size:11.5px;margin-top:2px">Web Servers, DBs, NTP/DHCP/DNS, Gunicorn/Uvicorn/WSGI, Flask &amp; Django detected on ${esc(s.name)}</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-secondary btn-xs" onclick="ssScanFleet('${esc(s.agent_id)}');setTimeout(()=>{if(window.fetchServers)fetchServers();},1200)"><i class="fas fa-sync"></i> Rescan Stacks</button>
            <button type="button" class="btn-primary btn-xs" onclick="if(window.closeModal)closeModal();if(window.showPage){showPage('services');ssSetViewMode('server');}"><i class="fas fa-th-large"></i> Open Service Stacks Tab</button>
          </div>
        </div>
        ${visible.length ? `<div style="display:flex;gap:5px;flex-wrap:wrap;margin:10px 0">${catButtons}</div>` : ""}
        ${
          shown.length
            ? `<div class="proc-table-wrap">
                <table class="proc-table ss-table">
                  <thead>
                    <tr>
                      <th>Category</th>
                      <th>Service / Engine</th>
                      <th>Framework</th>
                      <th>Status</th>
                      <th>Ports</th>
                      <th>Workers</th>
                      <th>Unit / Container</th>
                      <th>Target · Working Dir · Command</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${shown
                      .map((st) => {
                        const cs = CAT_STYLE[st.category] || CAT_STYLE.wsgi;
                        return `
                          <tr class="${st.status === "failed" ? "row-critical" : ""}">
                            <td><span class="ss-cat-badge ${cs.badgeCls}"><i class="fas ${cs.icon}"></i> ${esc(st.category_label)}</span></td>
                            <td><b>${esc(st.app_name || st.service_name)}</b>${st.app_name ? `<div class="dim" style="font-size:10px">${esc(st.service_name)}</div>` : ""}${st.env_name ? `<div class="mono dim" style="font-size:10px">env: ${esc(st.env_name)}</div>` : ""}</td>
                            <td>${_renderAppBadge(st)} ${st.framework ? `<span class="ss-fw-pill ${esc(st.framework.toLowerCase().split(" ")[0])}">${esc(st.framework)}</span>` : `<span class="dim">${esc(st.role || "—")}</span>`}</td>
                            <td>${_renderStatusPill(st)}</td>
                            <td>${_renderPortPills(st.ports)}</td>
                            <td class="mono">${st.worker_count ? `${st.worker_count}w` : "—"}</td>
                            <td class="mono">${st.unit ? `<code>${esc(st.unit)}</code>` : "—"}</td>
                            <td class="ss-app-meta-cell">
                              ${st.app_target ? `<div><b>Target:</b> <code>${esc(st.app_target)}</code></div>` : ""}
                              ${st.cwd ? `<div class="dim"><b>Dir:</b> <code>${esc(st.cwd)}</code></div>` : ""}
                              ${st.details ? `<div class="dim">${esc(st.details)}</div>` : ""}
                              ${st.command ? `<div class="ss-cmd-preview mono dim" title="${esc(st.command)}">${esc(st.command)}</div>` : ""}
                            </td>
                          </tr>`;
                      })
                      .join("")}
                  </tbody>
                </table>
              </div>`
            : `<div class="sess-empty" style="padding:12px">No Web, DB, NTP, DHCP, DNS, WSGI or Flask/Django stacks detected on this server yet.</div>`
        }
      </div>`;
  }
})();
