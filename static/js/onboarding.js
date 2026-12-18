/**
 * onboarding.js — Interactive First-Time Welcome, Step-by-Step Guided Tour,
 * and Complete Operational User Manual for Server Monitor.
 */
"use strict";

(function () {
  const TUT_ENABLED_KEY = "monitorTutorialEnabled";
  const TUT_SEEN_KEY = "monitorTutorialSeen";

  function _injectOnboardingStyles() {
    if (document.getElementById("vedas-onboarding-styles")) return;
    const style = document.createElement("style");
    style.id = "vedas-onboarding-styles";
    style.textContent = `
      .close-btn, .welcome-close-abs, .tour-close-btn {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        padding: 0 !important;
        line-height: 1 !important;
        flex-shrink: 0 !important;
        box-sizing: border-box !important;
      }
      .close-btn { width: 30px; height: 30px; border-radius: 8px; }
      .welcome-close-abs {
        position: absolute !important; top: 10px !important; right: 10px !important;
        width: 28px !important; height: 28px !important; z-index: 4 !important;
      }
      .tour-close-btn {
        width: 28px !important; height: 28px !important; border-radius: 8px !important;
        border: 1px solid var(--border-hover, rgba(255,255,255,0.18)) !important;
        background: var(--surface-subtle, rgba(255,255,255,0.06)) !important;
        color: var(--text-secondary, #94a3b8) !important;
        font-size: 13px !important; cursor: pointer !important;
        transition: background 0.16s ease, color 0.16s ease, border-color 0.16s ease !important;
      }
      .tour-close-btn:hover {
        background: rgba(239, 68, 68, 0.16) !important;
        color: var(--danger, #ef4444) !important;
        border-color: rgba(239, 68, 68, 0.42) !important;
      }
      .close-btn i, .welcome-close-abs i, .tour-close-btn i {
        margin: 0 !important; line-height: 1 !important; display: block !important;
      }
      #welcome-tutorial-modal.modal-overlay {
        position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
        padding: 18px; z-index: 9910; background: rgba(2, 6, 23, 0.78); backdrop-filter: blur(8px);
      }
      .welcome-modal-card {
        width: min(920px, 95vw); max-height: calc(100vh - 28px); overflow-y: auto; margin: auto;
        background: var(--bg-secondary, #0d1424); border: 1px solid var(--border-hover, rgba(255,255,255,0.18));
        border-radius: 18px; padding: 18px 22px 20px;
        box-shadow: 0 28px 72px rgba(0, 0, 0, 0.75);
      }
      .welcome-3d-wrap { height: 310px; }
      @media (max-height: 780px) { .welcome-3d-wrap { height: 245px; } }
      @media (max-height: 660px) { .welcome-3d-wrap { height: 200px; } }
      #tour-overlay-root { position: fixed; inset: 0; z-index: 9800; }
      .tour-backdrop { position: fixed; inset: 0; z-index: 9800; background: rgba(2, 6, 23, 0.64); }
      #tour-overlay-root.has-target .tour-backdrop { background: transparent; backdrop-filter: none; }
      .tour-highlight-ring {
        position: fixed; z-index: 9801; pointer-events: none; border-radius: 11px;
        border: 2px solid var(--accent-light, #a5b4fc);
        box-shadow: 0 0 0 2px rgba(102, 126, 234, 0.35), 0 0 0 9999px rgba(2, 6, 23, 0.64), 0 0 24px rgba(102, 126, 234, 0.55);
        transition: left 0.2s cubic-bezier(0.22,1,0.36,1), top 0.2s cubic-bezier(0.22,1,0.36,1), width 0.2s cubic-bezier(0.22,1,0.36,1), height 0.2s cubic-bezier(0.22,1,0.36,1);
      }
      .tour-popover {
        position: fixed; z-index: 9805; width: min(420px, calc(100vw - 24px));
        background: var(--bg-secondary, #0d1424); color: var(--text-primary, #e2e8f0);
        border: 1px solid var(--border-hover, rgba(255,255,255,0.18));
        border-radius: 14px; padding: 0; overflow: visible;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.78), 0 0 0 1px rgba(102, 126, 234, 0.22);
        transition: top 0.2s cubic-bezier(0.22,1,0.36,1), left 0.2s cubic-bezier(0.22,1,0.36,1), opacity 0.14s ease;
      }
      .tour-progress-track { width: 100%; height: 3px; background: var(--surface-subtle, rgba(255,255,255,0.06)); border-radius: 14px 14px 0 0; overflow: hidden; }
      .tour-progress-fill { height: 100%; background: linear-gradient(90deg, var(--info, #06b6d4), var(--accent, #667eea)); transition: width 0.25s ease; }
      .tour-pop-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 10px 14px; border-bottom: 1px solid var(--border, rgba(255,255,255,0.08));
        background: var(--surface-subtle, rgba(255,255,255,0.04));
        border-radius: 11px 11px 0 0;
      }
      .tour-head-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .tour-head-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; position: relative; }
      .tour-step-badge {
        font-size: 11px; font-weight: 800; padding: 3px 9px; border-radius: 99px;
        background: rgba(102, 126, 234, 0.18); border: 1px solid rgba(102, 126, 234, 0.38);
        color: var(--accent-light, #a5b4fc); white-space: nowrap;
      }
      .tour-section-tag {
        font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;
        color: var(--text-muted, #94a3b8); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .tour-picker { position: relative; width: auto; }
      .tour-picker-btn {
        display: inline-flex; align-items: center; gap: 6px; padding: 0 9px; height: 28px; width: auto;
        border-radius: 8px; background: var(--bg-card, #111827);
        border: 1px solid var(--border-hover, rgba(255,255,255,0.18));
        color: var(--text-secondary, #cbd5e1); font-size: 11px; font-weight: 600; cursor: pointer;
      }
      .tour-picker-btn:hover, .tour-picker.open .tour-picker-btn {
        border-color: var(--accent, #667eea); color: var(--text-primary, #f8fafc);
      }
      .tour-picker-menu {
        position: absolute; top: calc(100% + 6px); right: 0; left: auto; width: 310px; max-width: calc(100vw - 36px);
        max-height: 260px; overflow-y: auto; background: var(--bg-secondary, #0d1424);
        border: 1px solid var(--accent, #667eea); border-radius: 10px;
        box-shadow: 0 20px 46px rgba(0, 0, 0, 0.8); padding: 5px; display: none; z-index: 9815;
      }
      .tour-picker.drop-up .tour-picker-menu { top: auto; bottom: calc(100% + 6px); }
      .tour-picker.open .tour-picker-menu { display: flex; flex-direction: column; gap: 2px; }
      .tour-pop-inner { padding: 13px 15px 13px; display: flex; flex-direction: column; gap: 10px; }
      .tour-pop-title { margin: 0; font-size: 14.5px; font-weight: 800; color: var(--text-primary, #e2e8f0); display: flex; align-items: center; gap: 9px; line-height: 1.3; }
      .tour-pop-title-icon {
        width: 26px; height: 26px; border-radius: 7px; display: inline-flex; align-items: center; justify-content: center;
        background: rgba(102, 126, 234, 0.18); border: 1px solid rgba(102, 126, 234, 0.35);
        color: var(--accent-light, #a5b4fc); font-size: 12px; flex-shrink: 0;
      }
      .tour-pop-body { margin: 0; font-size: 12px; line-height: 1.55; color: var(--text-secondary, #94a3b8); max-height: 36vh; overflow-y: auto; }
      .tour-bullets { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 7px; list-style: disc; }
      .tour-pop-actions {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding-top: 10px; border-top: 1px solid var(--border, rgba(255,255,255,0.08));
      }
      .tour-backdrop-hint { font-size: 10.5px; color: var(--text-muted, #64748b); white-space: nowrap; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }
  _injectOnboardingStyles();

  /* ══════════════════════════════════════════════
     TAB DIRECTORY (HIGHLIGHT WORD + BULLETS)
  ══════════════════════════════════════════════ */
  const TAB_DIRECTORY_GROUPS = [
    {
      group: "Left Sidebar Tabs & Controls",
      icon: "fa-columns",
      items: [
        {
          tab: "Overview Tab",
          icon: "fa-chart-pie",
          tone: "blue",
          target: { kind: "page", page: "overview" },
          bullets: [
            ["KPI Status Strip", "Total Servers, Healthy, Warning, Critical/Offline, Healthy Mounts, Avg CPU, Avg Memory & Avg Disk."],
            ["Node Hex Map", "Live health status bar, search by hostname/IP, group by Room or Group, color by Status/CPU/Mem/Disk, click hex to open Server Card."],
            ["Infrastructure Snapshot", "Deduplicated Room Inlet Temperature (°C), Alarms, Devices & Problematic counts — click any Room row to inspect all devices in that room."],
            ["Alert Intelligence & Trends", "Nodes with Most Alerts, Recent Activity feed, Top Repeating Alerts, Availability Summary & Fleet CPU/Mem/Disk trends."],
          ],
        },
        {
          tab: "Servers Tab",
          icon: "fa-tachometer-alt",
          tone: "green",
          target: { kind: "page", page: "dashboard" },
          bullets: [
            ["Grouped Server Cards", "Live Online/Warning/Critical/Offline badges, Hostname, IP, Room/Rack, Uptime & CPU/Memory/Disk bars."],
            ["Quick Storage Launch", "Analyse Storage button opens a host's Disks tab directly for WinDirStat Cushion Treemap inspection."],
            ["Server Card Modal", "Click any host card to open the 9-tab Server Detail Modal (Overview, Disks, Mounts, Processes, Services, Network, Sessions, Logs & Crash, History)."],
          ],
        },
        {
          tab: "Alerts Tab",
          icon: "fa-bell",
          tone: "amber",
          target: { kind: "page", page: "alerts" },
          bullets: [
            ["Grouped & Collapsible Views", "Switch between By Alert category, By Host server, and Flat list with Expand All / Collapse All toggles."],
            ["Triage & Deep Jump", "Critical/Warning severity filters, keyword search, and one-click jump directly into the affected host's relevant Server Card tab."],
          ],
        },
        {
          tab: "Analytics Tab",
          icon: "fa-chart-line",
          tone: "cyan",
          target: { kind: "page", page: "analytics" },
          bullets: [
            ["IP-Based History", "Select any server by IP address to view IST time-series charts (CPU %, Memory %, Root Storage %, Temperatures), 7-day Health Scores & Alert Trends."],
            ["Multi-Host Comparison", "Compare mode overlays multiple IPs on shared CPU/Mem/Disk charts with Select All / Deselect All quick toggles."],
          ],
        },
        {
          tab: "Custom View Tab",
          icon: "fa-columns",
          tone: "blue",
          target: { kind: "page", page: "custom-view" },
          bullets: [
            ["Widget Builder", "Pick any combination of Hosts, Entities (CPU, Mem, Disk, Mounts, Network, Processes) & Chart/Table visualizations."],
            ["Drag & Merge Canvas", "Drag widgets onto each other to merge them for side-by-side comparison or drag onto dividers to reorder."],
          ],
        },
        {
          tab: "Mounts Portal Tab",
          icon: "fa-hdd",
          tone: "green",
          target: { kind: "page", page: "mounts" },
          bullets: [
            ["fstab vs Kernel Verification", "Hang-safe 3s mount probes with distinct status colors: Green (Healthy), Amber (Warning/RO), Orange (Critical >=95%), Red (Unmounted), Magenta (Stale/Error)."],
            ["Host-Selection Comparison", "Collapsible Cross-Host Matrix merges identical shares across subnets (Union-Find) so multi-host mismatches stand out cleanly."],
            ["Repair & Benchmark", "Per-host collapsed cards with Mount / Force Remount / Remount RW, Diagnose (ping + dmesg), and Disk Speed Test."],
          ],
        },
        {
          tab: "Service Stacks Tab",
          icon: "fa-cubes",
          tone: "cyan",
          target: { kind: "page", page: "services" },
          bullets: [
            ["Service-Wise & Server-Wise Discovery", "Shows across all hosts where Nginx, Apache, Tomcat, PostgreSQL, MongoDB, Redis, MySQL, NFS Servers, Chrony/NTPd, DHCP, DNS, Gunicorn, Uvicorn, uWSGI, Flask & Django apps run (including geoentity & ridam app mapping)."],
            ["Full Runtime Details & Live Scan", "Includes bound ports, worker counts, systemd units / Docker containers, Python envs, app targets, working folders (cwd) & one-click Scan All Servers Now."],
          ],
        },
        {
          tab: "Diagnostics Tab",
          icon: "fa-stethoscope",
          tone: "cyan",
          target: { kind: "page", page: "diagnostics" },
          bullets: [
            ["6 Sub-Consoles", "Network Mesh, Crashes & Reboots, Logs / GPU / Temps, User-Wise SSH Tracking, Audit Logs & Historical Binary Archives / CSV Export."],
          ],
        },
        {
          tab: "Settings Tab",
          icon: "fa-cog",
          tone: "blue",
          target: { kind: "page", page: "settings" },
          bullets: [
            ["Monitoring Preferences", "Polling refresh interval, CPU/Memory alert thresholds, Offline visibility, Compact mode & Dark/Light/Blue/Purple themes."],
            ["Tutorial Controls", "Toggle First-Time Welcome Tutorial ON/OFF, Replay Guided Tour, or launch User Manual."],
          ],
        },
        {
          tab: "User Manual Tab",
          icon: "fa-book-open",
          tone: "green",
          target: { kind: "page", page: "manual" },
          bullets: [
            ["Operations Guide", "Searchable Table of Contents covering Agent Architecture, Tab Directory, Storage Treemap, Mount Colors, GPU/SSH Forensics & Presets."],
          ],
        },
        {
          tab: "Manage Agents (Sidebar)",
          icon: "fa-robot",
          tone: "amber",
          target: { kind: "action", action: "agents" },
          bullets: [
            ["One-Click SSH Provisioning", "Add IP/SSH credentials, Test Connection, stream live [1/5]–[5/5] setup logs (works offline with Python stdlib fallback)."],
            ["Fleet Admin Controls", "Inline rename, Room/Rack/Asset tags, Poll interval (5s–300s), Hide toggle, SSH Re-install & Push OTA Update fleet-wide."],
          ],
        },
        {
          tab: "Power Control & API Explorer",
          icon: "fa-power-off",
          tone: "amber",
          target: { kind: "action", action: "power" },
          bullets: [
            ["Power Control", "Operator-authenticated single or bulk Reboot / Shutdown logged to Audit Logs."],
            ["API Explorer", "Interactive REST endpoint browser, built-in safe test suite, live JSON payloads & HTTP status verification."],
          ],
        },
      ],
    },
    {
      group: "Server Card Modal — 9 Left-Side Vertical Tabs",
      icon: "fa-server",
      items: [
        {
          tab: "1. Overview",
          icon: "fa-tachometer-alt",
          tone: "blue",
          target: { kind: "serverTab", tab: "overview" },
          bullets: [
            ["Live Utilization Meters", "CPU %, Memory/Swap %, 1m/5m/15m Load Average, Uptime & Last Boot timestamp."],
            ["Hardware & Asset Identity", "Hostname, IP, Room/Rack/Asset ID, Serial Number, Server Model, OS/Kernel, GPU badge & Inlet Temperature."],
          ],
        },
        {
          tab: "2. Disks",
          icon: "fa-hdd",
          tone: "green",
          target: { kind: "serverTab", tab: "storage" },
          bullets: [
            ["Filesystem Inventory", "All mounted disks with Device, Mount Point, Used/Free/Total GB & utilization bars."],
            ["WinDirStat Cushion Treemap", "Click Analyse usage for size-proportional shaded boxes colored by file category (Archives, Logs, Code, Models, Media, DBs) with Folders, Largest Files & File Types views + breadcrumb drilldown."],
          ],
        },
        {
          tab: "3. Mounts",
          icon: "fa-folder-open",
          tone: "amber",
          target: { kind: "serverTab", tab: "mounts" },
          bullets: [
            ["Configured vs Kernel Status", "Host-level /etc/fstab vs /proc/mounts state, mount latency (ms), ro/rw flags & space warnings."],
            ["Recovery & Speed Test", "One-click Mount / Force Remount / Remount RW, Diagnose (ping + dmesg), and Storage Speed Benchmark."],
          ],
        },
        {
          tab: "4. Processes",
          icon: "fa-th-list",
          tone: "cyan",
          target: { kind: "serverTab", tab: "processes" },
          bullets: [
            ["Live Process Table", "Top CPU & Memory consuming PIDs, user owner, command line, real-time filtering & SIGTERM Terminate button."],
          ],
        },
        {
          tab: "5. Services",
          icon: "fa-cogs",
          tone: "blue",
          target: { kind: "serverTab", tab: "services" },
          bullets: [
            ["Discovered Application Stacks", "Server-wise summary of Web Servers, DBs, NTP/DHCP/DNS, Gunicorn, Uvicorn, Flask & Django apps with ports, cwd, targets & Rescan."],
            ["Systemd Unit Control", "Custom application services surfaced first alongside OS units, live Active/Sub states, Start/Stop/Restart & unit logs."],
          ],
        },
        {
          tab: "6. Network",
          icon: "fa-network-wired",
          tone: "cyan",
          target: { kind: "serverTab", tab: "network" },
          bullets: [
            ["Interfaces & Open Ports", "NIC IPv4 addresses, RX/TX byte counters, listening TCP/UDP sockets & active network ports."],
          ],
        },
        {
          tab: "7. Sessions",
          icon: "fa-user-clock",
          tone: "green",
          target: { kind: "serverTab", tab: "sessions" },
          bullets: [
            ["Active SSH Logins", "Connected users, client IP, TTY/PTS, idle duration, recent login history & Kick SSH Session button."],
          ],
        },
        {
          tab: "8. Logs & Crash",
          icon: "fa-terminal",
          tone: "amber",
          target: { kind: "serverTab", tab: "diagnostics" },
          bullets: [
            ["GPU & Live System Logs", "On-demand nvidia-smi GPU chart, journalctl / dmesg tail viewer & previous-boot Crash Analysis (OOM, panic, failed units)."],
          ],
        },
        {
          tab: "9. History",
          icon: "fa-chart-area",
          tone: "blue",
          target: { kind: "serverTab", tab: "history" },
          bullets: [
            ["IST Metric Trends", "Interactive Highcharts for CPU %, Memory % & Root Storage % across 6h, 24h, 48h & 7d ranges."],
          ],
        },
      ],
    },
    {
      group: "Diagnostics Console — 6 Sub-Tabs",
      icon: "fa-microscope",
      items: [
        {
          tab: "Network Mesh",
          icon: "fa-project-diagram",
          tone: "cyan",
          target: { kind: "diagSubtab", diag: "mesh" },
          bullets: [
            ["Latency & Jitter Matrix", "Server-to-server ping probe measuring RTT (ms), jitter, packet loss % & hop counts."],
          ],
        },
        {
          tab: "Crashes & Reboots",
          icon: "fa-bomb",
          tone: "amber",
          target: { kind: "diagSubtab", diag: "crashes" },
          bullets: [
            ["Crash Post-Mortem", "Boot-time changes & offline recovery log correlation (journalctl -b -1, OOM killer, kernel panic, segfaults)."],
          ],
        },
        {
          tab: "Logs, GPU & Temps",
          icon: "fa-terminal",
          tone: "green",
          target: { kind: "diagSubtab", diag: "logs-gpu" },
          bullets: [
            ["GPU Fleet & Live Charts", "Fleet GPU Servers count, GPU model distribution chart & live nvidia-smi utilization/VRAM/temp graphs + GPU processes."],
            ["Advanced Log & Temp Explorer", "Flag-driven journalctl (unit, priority, lines, grep), kernel dmesg & hardware/IPMI temperature probes."],
          ],
        },
        {
          tab: "SSH User Tracking",
          icon: "fa-user-shield",
          tone: "blue",
          target: { kind: "diagSubtab", diag: "users" },
          bullets: [
            ["User-Wise Session Map", "Lists every SSH user and shows which servers they accessed alongside running processes."],
            ["Folder & Env Inspector", "Click any process row to view /proc/<pid>/cwd working folder, Python/Conda env, full cmdline, masked env vars & open FDs."],
          ],
        },
        {
          tab: "Audit Logs",
          icon: "fa-clipboard-list",
          tone: "cyan",
          target: { kind: "diagSubtab", diag: "audit" },
          bullets: [
            ["Audited Operations Ledger", "Complete log of Mount repairs, Service controls, Process kills, SSH kicks & Power actions."],
          ],
        },
        {
          tab: "Archives & Export",
          icon: "fa-archive",
          tone: "green",
          target: { kind: "diagSubtab", diag: "archives" },
          bullets: [
            ["Compressed History & CSV", "Inspect aged compressed chunks (Metrics 7d+, Alerts 30d+, Snapshots 3d+) & download CSV/ZIP exports."],
          ],
        },
      ],
    },
  ];

  function _renderTabDirectoryHtml(withJumpButtons) {
    return TAB_DIRECTORY_GROUPS.map(
      (grp) => `
      <div class="td-group-block">
        <div class="td-group-title"><i class="fas ${grp.icon}"></i> ${_esc(grp.group)}</div>
        <div class="td-cards-list">
          ${grp.items
            .map((item) => {
              const searchBlob = `${grp.group} ${item.tab} ${item.bullets.map((b) => b.join(" ")).join(" ")}`.toLowerCase();
              const jumpAttr =
                withJumpButtons && item.target
                  ? `<button type="button" class="td-jump-btn" onclick='jumpToDirectoryTarget(${JSON.stringify(item.target)})'><i class="fas fa-external-link-alt"></i> Open</button>`
                  : "";
              return `
                <div class="td-card" data-td-search="${_esc(searchBlob)}">
                  <div class="td-card-head">
                    <span class="td-tab-hl tone-${item.tone || "blue"}"><i class="fas ${item.icon}"></i> ${_esc(item.tab)}</span>
                    ${jumpAttr}
                  </div>
                  <ul class="td-bullets">
                    ${item.bullets
                      .map(
                        ([kw, desc]) =>
                          `<li><span class="td-kw">${_esc(kw)}</span> ${_esc(desc)}</li>`,
                      )
                      .join("")}
                  </ul>
                </div>`;
            })
            .join("")}
        </div>
      </div>`,
    ).join("");
  }

  function ensureTabDirectoryDrawer() {
    if (document.getElementById("tab-directory-drawer")) return;
    const ov = document.createElement("div");
    ov.id = "tab-directory-drawer";
    ov.className = "tab-dir-overlay";
    ov.onclick = (e) => {
      if (e.target === ov) closeTabDirectoryDrawer();
    };
    ov.innerHTML = `
      <div class="tab-dir-drawer" role="dialog" aria-label="Tab & Feature Directory">
        <div class="tab-dir-head">
          <div>
            <h3><i class="fas fa-map-signs"></i> Tab &amp; Feature Directory</h3>
            <span class="dim" style="font-size:12px">Quick lookup showing which details are available inside every Sidebar, Server Card, and Diagnostics tab.</span>
          </div>
          <button type="button" class="close-btn" onclick="closeTabDirectoryDrawer()" title="Close"><i class="fas fa-times"></i></button>
        </div>
        <div class="tab-dir-toolbar">
          <div class="alerts-search-wrap" style="flex:1;min-width:190px">
            <i class="fas fa-search"></i>
            <input type="text" id="tab-dir-search" placeholder="Filter by tab, metric, or feature (e.g. treemap, gpu, cwd, fstab)…" oninput="filterTabDirectory(this.value)" autocomplete="off" />
          </div>
          <button type="button" class="btn-primary btn-xs" onclick="closeTabDirectoryDrawer();startGuidedTour(true)"><i class="fas fa-route"></i> Walkthrough Tour</button>
        </div>
        <div class="tab-dir-body" id="tab-dir-body">
          ${_renderTabDirectoryHtml(true)}
        </div>
      </div>`;
    document.body.appendChild(ov);
  }

  window.openTabDirectoryDrawer = function () {
    closeWelcomeModal(true);
    ensureTabDirectoryDrawer();
    const ov = document.getElementById("tab-directory-drawer");
    if (ov) ov.classList.add("show");
    const inp = document.getElementById("tab-dir-search");
    if (inp) {
      inp.value = "";
      filterTabDirectory("");
      setTimeout(() => inp.focus(), 80);
    }
  };

  window.closeTabDirectoryDrawer = function () {
    const ov = document.getElementById("tab-directory-drawer");
    if (ov) ov.classList.remove("show");
  };

  window.filterTabDirectory = function (query) {
    const q = String(query || "").trim().toLowerCase();
    document.querySelectorAll("#tab-dir-body .td-group-block").forEach((grp) => {
      let visibleCount = 0;
      grp.querySelectorAll(".td-card").forEach((card) => {
        const hay = card.dataset.tdSearch || card.textContent.toLowerCase();
        const show = !q || hay.includes(q);
        card.style.display = show ? "" : "none";
        if (show) visibleCount++;
      });
      grp.style.display = visibleCount > 0 ? "" : "none";
    });
  };

  window.jumpToDirectoryTarget = async function (target) {
    if (!target) return;
    closeTabDirectoryDrawer();
    endGuidedTour();
    if (target.kind === "page") {
      if (typeof window.closeModal === "function") window.closeModal();
      const nav = document.querySelector(`.sidebar-nav .nav-item[data-page="${target.page}"]`);
      if (nav) nav.click();
      else if (typeof window.showPage === "function") window.showPage(target.page);
    } else if (target.kind === "action") {
      if (typeof window.closeModal === "function") window.closeModal();
      if (target.action === "agents" && typeof window.openAgentsPanel === "function") window.openAgentsPanel();
      else if (target.action === "power" && typeof window.openPowerControlModal === "function") window.openPowerControlModal();
    } else if (target.kind === "serverTab") {
      const id = await _pickTourServerId();
      if (id && typeof window.openModal === "function") {
        window.openModal(id, target.tab || "overview");
      } else {
        const nav = document.querySelector('.sidebar-nav .nav-item[data-page="dashboard"]');
        if (nav) nav.click();
        if (typeof window.showToast === "function") window.showToast("Add or wait for a server card first to open its modal tab.", "info");
      }
    } else if (target.kind === "diagSubtab") {
      if (typeof window.closeModal === "function") window.closeModal();
      const nav = document.querySelector('.sidebar-nav .nav-item[data-page="diagnostics"]');
      if (nav) nav.click();
      setTimeout(() => {
        const sub = document.querySelector(`#diag-subtabs .diag-subtab[data-diag="${target.diag}"]`);
        if (sub) sub.click();
      }, 120);
    }
  };

  const MANUAL_SECTIONS = [
    {
      id: "tab-directory",
      icon: "fa-map-signs",
      title: "1. Tab & Feature Directory (What's Inside Every Tab)",
      summary: "Highlight-coded reference of every Sidebar tab, 9 Server Card tabs & 6 Diagnostics sub-tabs.",
      html: _renderTabDirectoryHtml(true),
    },
    {
      id: "architecture",
      icon: "fa-sitemap",
      title: "2. How Server Monitor Works (Architecture)",
      summary: "Push-based systemd agents, 5-second command polling, SQLite telemetry & OTA updates.",
      html: `
        <p><b>Server Monitor</b> uses a lightweight Python agent (<code>/opt/server-agent/agent.py</code>) running as <code>monitor-agent.service</code> on every managed Linux host, reporting back to this central Flask server (<code>app.py</code> + <code>monitor.db</code>).</p>
        <div class="man-flow-grid">
          <div class="man-flow-step"><span class="man-step-num">1</span><b>Telemetry Push</b><p>Every <code>poll_interval</code> seconds (default 30s), the agent collects CPU, Memory, Disks, Mounts, Network I/O, GPU, Services, Processes &amp; SSH Sessions and POSTs JSON to <code>/api/agents/&lt;id&gt;/metrics</code>.</p></div>
          <div class="man-flow-step"><span class="man-step-num">2</span><b>Fast Command Queue (≤5s)</b><p>Every 5 seconds, agents poll <code>/pending-commands</code>. Actions like Storage Treemap Scan, Live Logs, GPU <code>nvidia-smi</code>, Mount Repair, Process Folder/Env Inspector, and Reboot execute without waiting for the 30s push cycle.</p></div>
          <div class="man-flow-step"><span class="man-step-num">3</span><b>Offline &amp; Air-Gapped Ready</b><p>On servers without DNS or PyPI/apt access, <code>agent.py</code> runs purely on Python 3 built-in libraries (<code>/proc</code>, <code>/sys</code>, <code>urllib.request</code>) with zero external packages needed.</p></div>
          <div class="man-flow-step"><span class="man-step-num">4</span><b>OTA Code Sync</b><p>Agents compare SHA-256 of <code>agent.py</code> via <code>/config</code> and automatically self-update + restart whenever central <code>agent.py</code> changes.</p></div>
        </div>
      `,
    },
    {
      id: "onboarding-agents",
      icon: "fa-robot",
      title: "3. Adding & Managing Servers (Provisioning)",
      summary: "How Manage Agents deploys via SSH, handles proxies, tokens, schedules & OTA.",
      html: `
        <ul>
          <li>Open <b>Manage Agents</b> from the sidebar bottom panel.</li>
          <li>Enter <b>Server Name</b>, <b>Server IP</b>, <b>SSH User</b>, and <b>SSH/sudo Password</b>, plus optional Room, Rack, Asset Tag &amp; Group.</li>
          <li>Click <b>Test Connection</b> to verify SSH + sudo access, then click <b>Install Agent</b> to stream live setup logs (steps <code>[1/5]</code> through <code>[5/5]</code>).</li>
          <li><b>Reverse Proxy &amp; Fallback URLs:</b> Central automatically writes both the proxy URL (e.g. <code>/server_monitor</code>) and direct LAN IP fallback into <code>/etc/monitor-agent/config.json</code>.</li>
          <li><b>Status indicators:</b> <span class="mnt-badge mnt-ok">Online</span> actively reporting · <span class="mnt-badge mnt-warn">Awaiting install</span> provisioned, waiting to register · <span class="mnt-badge mnt-crit">Install failed</span> SSH/install aborted (hover badge for exact reason, click <code>&gt;_</code> Re-install to retry).</li>
          <li>You can rename servers inline, assign Room/Rack/Asset tags, move groups, change polling interval (<code>5s–300s</code>), hide servers, or trigger <b>Push OTA Update</b> fleet-wide.</li>
        </ul>
      `,
    },
    {
      id: "overview-page-guide",
      icon: "fa-chart-pie",
      title: "4. Fleet Health Overview & Room Drilldown",
      summary: "KPI strip, Netdata-style Hex Map, Room Inlet Temperatures, Snapshots & Trends.",
      html: `
        <ul>
          <li><b>Top Verdict Banner &amp; KPI Strip:</b> Instant fleet summary across Total, Healthy, Warning, Critical/Offline, Healthy Mounts, Avg CPU, Avg Memory, and Avg Disk. Clicking tiles filters the fleet inventory below or jumps directly to Mounts/Analytics.</li>
          <li><b>Status Strip &amp; Node Hex Map:</b> Segmented bars summarize node health and active alerts. Filter nodes by name/IP, group by <i>Group</i> or <i>Room</i>, and color by <i>Status / CPU / Memory / Disk</i>. Click any hex cell to open that server's modal.</li>
          <li><b>Infrastructure Snapshot &amp; Room Temperatures:</b> Automatically deduplicates <code>inlet_temp_c</code> once per physical Room (no per-server repetition) and aggregates Alarms, Devices, and Problematic counts per Room. <b>Click any Room row</b> to inspect all servers and alarms inside that room.</li>
          <li><b>Alert Intelligence &amp; Fleet Charts:</b> View Nodes with Most Alerts (stacked Warning/Critical bar + table), Top Alerts, Availability Summary, Top Disk/Mem/CPU rankings, Fleet Average Trends, and Per-Server CPU lines.</li>
        </ul>
      `,
    },
    {
      id: "servers-storage-treemap",
      icon: "fa-hdd",
      title: "5. Servers Tab, 9-Tab Modal & Storage Cushion Treemap",
      summary: "Detailed host telemetry, service control, process killing, and WinDirStat-style storage map.",
      html: `
        <ul>
          <li><b>Servers Dashboard:</b> Grouped cards showing live status, CPU/Memory/Disk bars, and a quick <b>Analyse Storage</b> button.</li>
          <li><b>Server Detail Modal (9 Tabs):</b>
            <ol>
              <li><b>Overview:</b> CPU/RAM meters, Load, Uptime, Asset/Room/Rack, Serial, Model, OS, Kernel, GPU &amp; Inlet Temp.</li>
              <li><b>Disks &amp; Storage Analysis:</b> Click <b>Analyse usage</b> on any filesystem to trigger a live scan and render a <b>WinDirStat-style Cushion Treemap</b>: boxes are sized strictly proportional to disk usage and colored by file type (<i>Archives = Red, Logs = Blue, Code = Green, Models/Binaries = Gold, Media = Magenta, Databases = Cyan</i>). Switch between <b>Folders &amp; Files Map</b> (click any folder block to zoom in with breadcrumbs), <b>Largest Files Map</b>, and <b>File Types Color Map</b>, plus depth tables below.</li>
              <li><b>Mounts:</b> Per-host <code>/etc/fstab</code> vs <code>/proc/mounts</code> status with Repair &amp; Speed Test.</li>
              <li><b>Processes &amp; Services:</b> Sortable CPU/MEM processes (with <code>SIGTERM</code> kill) and systemd units (custom units prioritized; Start/Stop/Restart/Logs).</li>
              <li><b>Network, Sessions &amp; Diagnostics:</b> Listening ports, NIC traffic, active/past SSH logins (with Kick), live GPU chart, Crash Post-mortem, <code>journalctl</code>/<code>dmesg</code>, and Historical Charts.</li>
            </ol>
          </li>
        </ul>
      `,
    },
    {
      id: "alerts-analytics",
      icon: "fa-bell",
      title: "6. System Alerts, Analytics & Custom View Builder",
      summary: "Grouped collapsible alerts, Multi-IP analytics comparison, and drag-merge custom dashboards.",
      html: `
        <ul>
          <li><b>System Alerts Tab:</b> Switch between <b>By Alert</b> (Offline, Mount, Storage, CPU, Memory, Temperature), <b>By Host</b>, and <b>Flat</b> list. Collapse/expand individual groups or use <b>Expand All / Collapse All</b>, filter by Critical/Warning or search keyword, and click any alert to jump straight to that host's relevant tab.</li>
          <li><b>Analytics Tab:</b> Select any single server by <b>IP address</b>, or toggle <b>Compare</b> mode to compare multiple IPs on CPU, Memory &amp; Storage charts (with <b>Select All / Deselect All</b>, IST timestamps, 7-day Health Scores, and Alert Trends).</li>
          <li><b>Custom View Builder:</b> Combine custom host + metric widgets (CPU, Mem, Disk, Mounts, Network, Processes) and drag-drop widgets onto each other to merge them for side-by-side comparison.</li>
        </ul>
      `,
    },
    {
      id: "mounts-portal",
      icon: "fa-network-wired",
      title: "7. Mounts Analysis Portal & Color Legend",
      summary: "Automated fstab audits, host-selected cross-host comparison & storage recovery.",
      html: `
        <p>The Mounts Portal compares configured mounts in <code>/etc/fstab</code> against live kernel mounts in <code>/proc/mounts</code> using bounded 3-second subprocess probes so one hung NFS server never blocks telemetry.</p>
        <div class="man-color-list">
          <span><i class="mnt-dot dot-ok"></i> <b>HEALTHY (Green):</b> Mounted, responsive &amp; within space limits.</span>
          <span><i class="mnt-dot dot-warn"></i> <b>WARNING_SPACE / DEGRADED_RO / UNTRACKED_TEMP (Amber):</b> 85–94% full, mounted read-only, or temporary mount missing from fstab.</span>
          <span><i class="mnt-dot dot-space-crit"></i> <b>CRITICAL_SPACE (Orange):</b> Mounted &amp; reachable, but disk usage ≥ 95%.</span>
          <span><i class="mnt-dot dot-crit"></i> <b>UNMOUNTED (Red):</b> Expected in fstab, not currently mounted.</span>
          <span><i class="mnt-dot dot-stale"></i> <b>STALE / ERROR (Magenta):</b> Mount hung / timed out or I/O error.</span>
        </div>
        <ul>
          <li><b>Host-to-Host Mount Comparison:</b> Collapsed by default—expand to select specific hosts (or Select All), automatically merging identical shares across different paths/VLAN IPs into a single row for fast mismatch detection.</li>
          <li><b>Per-Host Cards:</b> Collapsed by default for clean scanning; expand any server to run <b>Mount / Force Remount / Remount RW</b>, <b>Diagnose</b> (ping + kernel dmesg), or <b>Speed Test</b> (write + uncached read throughput).</li>
        </ul>
      `,
    },
    {
      id: "diagnostics-forensics",
      icon: "fa-stethoscope",
      title: "8. Diagnostics: Mesh, Crashes, GPU, Logs & SSH Forensics",
      summary: "Fleet ping matrix, previous-boot crash analysis, GPU charts & user process cwd/env inspector.",
      html: `
        <ul>
          <li><b>Network Mesh:</b> Runs server-to-server ping tests measuring latency (ms), jitter, packet loss, and hop count.</li>
          <li><b>Crashes &amp; Reboots:</b> Automatically detects boot_time changes or offline recovery and inspects <code>journalctl -b -1</code> / <code>dmesg</code> / <code>wtmp</code> for OOM killer, kernel panic, hardware MCE, segfaults, or failed units.</li>
          <li><b>Logs, GPU &amp; Temps:</b> Shows Fleet GPU Servers &amp; GPU count chart, runs live <code>nvidia-smi</code> (with per-GPU utilization/VRAM/temp chart &amp; compute processes), IPMI/sensor temperatures, and full flag-driven <code>journalctl</code> &amp; <code>dmesg</code> explorer.</li>
          <li><b>SSH User Tracking (User-Wise):</b> Shows which user connected via SSH to which server(s) and their running processes. <b>Click any process row</b> (or <i>Folder &amp; Env</i>) to inspect its live working directory (<code>/proc/&lt;pid&gt;/cwd</code>), virtual/conda environment, full command line, masked environment variables, and open file descriptors.</li>
          <li><b>Audit Logs &amp; Archives:</b> Tracks every repair, kick, service control, and power action; export historical telemetry as CSV/ZIP.</li>
        </ul>
      `,
    },
    {
      id: "settings-presets-power",
      icon: "fa-sliders-h",
      title: "9. View Presets, Power Control & Settings",
      summary: "Personal view scoping, authenticated reboot/shutdown & tutorial controls.",
      html: `
        <ul>
          <li><b>Presets (Header bar):</b> Create personal server subsets with a chosen landing page; toggle Presets ON/OFF without changing global state for other operators.</li>
          <li><b>Power Control (Sidebar):</b> Admin-authenticated bulk/single Reboot or Shutdown with audit logging.</li>
          <li><b>Settings:</b> Configure polling refresh interval, CPU/Memory alert thresholds, Offline visibility, Compact mode, Dark/Light/Blue/Purple themes, and toggle the <b>First-Time Welcome &amp; Guided Tutorial</b> ON/OFF or replay it anytime.</li>
        </ul>
      `,
    },
  ];

  const TOUR_STEPS = [
    {
      section: "Overview · Left Rail",
      icon: "fa-chart-pie",
      title: "1. Fleet Health Overview Tab",
      page: "overview",
      selector: '#sidebar .nav-item[data-page="overview"]',
      bullets: [
        ["Starting Point", "This walkthrough first tours every major panel inside the Overview dashboard, then walks down each tab on the left sidebar and opens a live Server Card."],
        ["Overview Purpose", "Gives NOC operators a single-screen real-time pulse of all monitored servers, mount health, room temperatures, and 24h alarms."],
      ],
    },
    {
      section: "Overview · KPI Strip",
      icon: "fa-heartbeat",
      title: "2. Verdict Banner & Top KPI Tiles",
      page: "overview",
      selector: "#ov-kpis",
      bullets: [
        ["Health Counts", "Shows Total Servers, Healthy, Warning, Critical/Offline, Healthy Mounts & fleet-wide Avg CPU / Memory / Disk."],
        ["Interactive Drilldown", "Click any status tile to filter servers below, or click Healthy Mounts / Avg Metrics to jump straight to Mounts Portal & Analytics."],
      ],
    },
    {
      section: "Overview · Hex Map",
      icon: "fa-th",
      title: "3. Node Status Strip & Interactive Hex Map",
      page: "overview",
      selector: ".ov-hex-section",
      bullets: [
        ["Search & Group", "Filter by hostname or IP, group nodes by Physical Room or Role Group, and color cells by Status, CPU %, Memory %, or Disk %."],
        ["Instant Card Open", "Hover any hex tile for live utilization, or click a hex to immediately launch that server's 9-tab detail modal."],
      ],
    },
    {
      section: "Overview · Alert Intel",
      icon: "fa-bolt",
      title: "4. Most Alerting Nodes & Recent Activity",
      page: "overview",
      selector: ".ov-intel-split",
      bullets: [
        ["Top Alerting Hosts", "7-day stacked Warning vs Critical bar chart and host ranking table highlight recurring unstable nodes."],
        ["Recent Activity", "Live stream of top repeating alerts with one-click 'View all →' navigation into the System Alerts tab."],
      ],
    },
    {
      section: "Overview · Rooms",
      icon: "fa-building",
      title: "5. Infrastructure Snapshot & Room Inlet Temps",
      page: "overview",
      selector: ".ov-area-snapshot",
      bullets: [
        ["Deduplicated Temps", "Displays one accurate physical Inlet Temperature (°C) per Room/Group alongside total Alarms, Devices & Problematic counts."],
        ["Room Drilldown Modal", "Click any Room row (e.g. Room 6233 or 6238) to inspect every healthy and problematic server inside that room."],
      ],
    },
    {
      section: "Overview · Fleet Grids",
      icon: "fa-th-large",
      title: "6. Availability, HeatMap, Top Disks & Trends",
      page: "overview",
      selector: ".ov-area-avail",
      bullets: [
        ["Availability & Mounts", "Tracks online host ratio and healthy mount totals beside Fleet Health HeatMap tiles."],
        ["Resource Rankings", "Below this row sit Top Disk Usage Volumes, Memory/CPU heavy hosts, Fleet Average Trends & Per-Server CPU lines."],
      ],
    },
    {
      section: "Left Tab · Servers",
      icon: "fa-tachometer-alt",
      title: "7. Next Left Tab: Servers Inventory",
      page: "dashboard",
      selector: '#sidebar .nav-item[data-page="dashboard"]',
      bullets: [
        ["Grouped Server Cards", "Displays every host card grouped by role with live CPU/Memory/Disk progress bars and Room/Rack metadata."],
        ["Quick Storage Launch", "Each card has an Analyse Storage button. Next, we will automatically open a real Server Card to tour all 9 vertical tabs inside it!"],
      ],
    },
    {
      section: "Server Card (1/9)",
      icon: "fa-tachometer-alt",
      title: "Server Card — Left Tab 1: Overview",
      page: "dashboard",
      openServerTab: "overview",
      selector: '#server-modal .modal-tabs .tab[data-tab="overview"]',
      bullets: [
        ["Live Resource Gauges", "Shows CPU %, Memory/Swap %, 1m/5m/15m Load Average, Uptime & Last Boot timestamp."],
        ["Hardware & Location", "Displays Serial Number, Model, OS/Kernel, GPU badge, Inlet Temp & Room/Rack/Asset tags. Keyboard shortcuts 1–9 switch tabs fast!"],
      ],
    },
    {
      section: "Server Card (2/9)",
      icon: "fa-hdd",
      title: "Server Card — Left Tab 2: Disks & Treemap",
      page: "dashboard",
      openServerTab: "storage",
      selector: '#server-modal .modal-tabs .tab[data-tab="storage"]',
      bullets: [
        ["Filesystem Table", "Lists every local/mounted disk with Used/Free/Total GB and live utilization bars."],
        ["WinDirStat Cushion Treemap", "Click 'Analyse usage' to render size-proportional shaded boxes colored by file type (Archives, Logs, Code, Models, Media, DBs) with Largest Files & breadcrumb zoom."],
      ],
    },
    {
      section: "Server Card (3/9)",
      icon: "fa-folder-open",
      title: "Server Card — Left Tab 3: Mounts",
      page: "dashboard",
      openServerTab: "mounts",
      selector: '#server-modal .modal-tabs .tab[data-tab="mounts"]',
      bullets: [
        ["fstab vs /proc/mounts", "Verifies host mounts with 3s hang-safe probes showing latency (ms), ro/rw flags & space health."],
        ["Recovery & Speed Test", "One-click Mount / Force Remount / Remount RW, Diagnose (ping + dmesg), and throughput Speed Test."],
      ],
    },
    {
      section: "Server Card (4/9)",
      icon: "fa-th-list",
      title: "Server Card — Left Tab 4: Processes",
      page: "dashboard",
      openServerTab: "processes",
      selector: '#server-modal .modal-tabs .tab[data-tab="processes"]',
      bullets: [
        ["Live Top Processes", "Streams PID, user owner, CPU %, Memory % and full command line with instant filter search."],
        ["Safe Termination", "Send SIGTERM directly from the row when runaway processes spike host utilization."],
      ],
    },
    {
      section: "Server Card (5/9)",
      icon: "fa-cogs",
      title: "Server Card — Left Tab 5: Services",
      page: "dashboard",
      openServerTab: "services",
      selector: '#server-modal .modal-tabs .tab[data-tab="services"]',
      bullets: [
        ["Systemd Unit Manager", "Custom application services appear at the top above system units with Active/Sub states."],
        ["Inline Control & Logs", "Run Start, Stop, Restart or open live service journal logs in one click."],
      ],
    },
    {
      section: "Server Card (6/9)",
      icon: "fa-network-wired",
      title: "Server Card — Left Tab 6: Network",
      page: "dashboard",
      openServerTab: "network",
      selector: '#server-modal .modal-tabs .tab[data-tab="network"]',
      bullets: [
        ["Interfaces & Traffic", "Inspects NIC IPv4 addresses, interface speeds and live RX/TX throughput bytes."],
        ["Listening Ports", "Audits open TCP/UDP sockets and listening ports bound on the server."],
      ],
    },
    {
      section: "Server Card (7/9)",
      icon: "fa-user-clock",
      title: "Server Card — Left Tab 7: Sessions",
      page: "dashboard",
      openServerTab: "sessions",
      selector: '#server-modal .modal-tabs .tab[data-tab="sessions"]',
      bullets: [
        ["Active SSH / TTY Logins", "Shows connected usernames, remote client IPs, terminal ID, idle duration & recent login history."],
        ["Session Kick", "Administrators can terminate unauthorized or idle SSH sessions directly."],
      ],
    },
    {
      section: "Server Card (8/9)",
      icon: "fa-terminal",
      title: "Server Card — Left Tab 8: Logs & Crash",
      page: "dashboard",
      openServerTab: "diagnostics",
      selector: '#server-modal .modal-tabs .tab[data-tab="diagnostics"]',
      bullets: [
        ["Live GPU & System Logs", "Queries on-demand nvidia-smi telemetry charts and tails journalctl / dmesg logs."],
        ["Crash Post-Mortem", "Analyzes previous boots (-b -1) for OOM kills, kernel panics, MCE errors & failed systemd units."],
      ],
    },
    {
      section: "Server Card (9/9)",
      icon: "fa-chart-area",
      title: "Server Card — Left Tab 9: History",
      page: "dashboard",
      openServerTab: "history",
      selector: '#server-modal .modal-tabs .tab[data-tab="history"]',
      bullets: [
        ["IST Historical Curves", "Plots interactive Highcharts for CPU %, Memory % & Root Storage % across 6h, 24h, 48h & 7d ranges."],
      ],
    },
    {
      section: "Left Tab · Alerts",
      icon: "fa-bell",
      title: "8. Next Left Tab: System Alerts",
      page: "alerts",
      selector: '#sidebar .nav-item[data-page="alerts"]',
      bullets: [
        ["Grouped & Collapsible", "Switch between By Alert category, By Host, or Flat list with Expand All / Collapse All buttons."],
        ["Fast Triage", "Filter by Critical/Warning or keyword, and click any alert card to jump straight to that host's relevant tab."],
      ],
    },
    {
      section: "Left Tab · Analytics",
      icon: "fa-chart-line",
      title: "9. Next Left Tab: Analytics (IP Compare)",
      page: "analytics",
      selector: '#sidebar .nav-item[data-page="analytics"]',
      bullets: [
        ["IP-Based Selection", "Inspect historical CPU/Memory/Storage curves in IST cleanly labeled by server IP address."],
        ["Multi-Host Compare", "Enable Compare mode with Select All / Deselect All IP chips, 7-day Health Scores & Alert Trends."],
      ],
    },
    {
      section: "Left Tab · Custom View",
      icon: "fa-columns",
      title: "10. Next Left Tab: Custom View Builder",
      page: "custom-view",
      selector: '#sidebar .nav-item[data-page="custom-view"]',
      bullets: [
        ["Bespoke Widgets", "Combine any selected Hosts, Entities (CPU/Mem/Disk/Mounts/Net/Procs) & Chart/Table styles."],
        ["Drag & Merge", "Drag widgets directly onto one another to merge them side-by-side into composite cards."],
      ],
    },
    {
      section: "Left Tab · Mounts Portal",
      icon: "fa-hdd",
      title: "11. Next Left Tab: Mounts Analysis Portal",
      page: "mounts",
      selector: '#sidebar .nav-item[data-page="mounts"]',
      bullets: [
        ["Distinct Status Colors", "Green = Healthy · Amber = Warning / RO · Orange = Critical Space (≥95%) · Red = Unmounted · Magenta = Stale."],
        ["Cross-Host Comparison", "Collapsible host selector merges shared CIFS/NFS paths across subnets (Union-Find) to expose mismatches."],
      ],
    },
    {
      section: "Left Tab · Diagnostics",
      icon: "fa-stethoscope",
      title: "12. Next Left Tab: Diagnostics Console",
      page: "diagnostics",
      selector: '#sidebar .nav-item[data-page="diagnostics"]',
      bullets: [
        ["6 Forensic Consoles", "Includes Network Mesh ping matrix, Crashes & Reboots, Logs/GPU/Temps, SSH User Tracking, Audit Logs & Archives."],
      ],
    },
    {
      section: "Diagnostics · GPU & Logs",
      icon: "fa-microchip",
      title: "13. Diagnostics: GPU Charts, Temp & Logs",
      page: "diagnostics",
      diagSubtab: "logs-gpu",
      selector: '#diag-subtabs .diag-subtab[data-diag="logs-gpu"]',
      bullets: [
        ["Fleet GPU Overview", "Displays total GPU servers, GPU hardware distribution chart & live nvidia-smi utilization/VRAM/temp graphs."],
        ["Advanced Log Explorer", "Run remote flag-driven journalctl (unit, priority, lines, grep) and dmesg queries + thermal sensors."],
      ],
    },
    {
      section: "Diagnostics · SSH Users",
      icon: "fa-user-shield",
      title: "14. Diagnostics: User-Wise SSH Tracking",
      page: "diagnostics",
      diagSubtab: "users",
      selector: '#diag-subtabs .diag-subtab[data-diag="users"]',
      bullets: [
        ["User → Server Matrix", "Groups SSH activity user-wise showing which user logged into which servers and every active process."],
        ["Folder & Env Inspector", "Click any process row to inspect /proc/<pid>/cwd working folder, Conda/venv env, cmdline & masked env vars!"],
      ],
    },
    {
      section: "Settings & Tools",
      icon: "fa-sliders-h",
      title: "15. Settings & Sidebar Tools",
      page: "settings",
      selector: '#sidebar .nav-item[data-page="settings"]',
      bullets: [
        ["Thresholds & Themes", "Configure polling refresh rate, CPU/Memory alert limits, Offline node visibility, Compact view & Dark/Light/Blue/Purple themes."],
        ["Sidebar Admin Tools", "Use Manage Agents (SSH auto-install), Power Control & API Explorer at bottom-left, or toggle this Tutorial ON/OFF here. Click Finish to return to Overview!"],
      ],
    },
  ];

  let _tourIdx = 0;
  let _tourActive = false;

  function _esc(v) {
    return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function _isTutorialEnabled() {
    try {
      return localStorage.getItem(TUT_ENABLED_KEY) !== "false";
    } catch (_) {
      return true;
    }
  }

  window.setTutorialEnabled = function (enabled) {
    try {
      localStorage.setItem(TUT_ENABLED_KEY, enabled ? "true" : "false");
    } catch (_) {}
    const setChk = document.getElementById("tutorial-enabled");
    if (setChk) setChk.checked = Boolean(enabled);
    const welChk = document.getElementById("welcome-tut-toggle");
    if (welChk) welChk.checked = Boolean(enabled);
  };

  window.resetOnboardingTutorial = function () {
    try {
      localStorage.removeItem(TUT_SEEN_KEY);
      localStorage.setItem(TUT_ENABLED_KEY, "true");
    } catch (_) {}
    const setChk = document.getElementById("tutorial-enabled");
    if (setChk) setChk.checked = true;
    showWelcomeModal();
  };

  window.openUserManual = function () {
    closeWelcomeModal(true);
    closeTabDirectoryDrawer();
    endGuidedTour();
    const nav = document.querySelector('.nav-item[data-page="manual"]');
    if (nav) nav.click();
    else if (typeof window.showPage === "function") window.showPage("manual");
    renderUserManual();
  };

  /* ══════════════════════════════════════════════
     USER MANUAL RENDERER (#manual-page)
  ══════════════════════════════════════════════ */
  window.renderUserManual = function () {
    const page = document.getElementById("manual-page");
    if (!page) return;
    if (!page.dataset.built) {
      page.dataset.built = "1";
      page.innerHTML = `
        <div class="page-header-row">
          <div>
            <h2 class="page-title" style="margin-bottom:4px"><i class="fas fa-book-open"></i> Server Monitor — Operations &amp; User Manual</h2>
            <p class="dim" style="font-size:12px">Complete guide to how monitoring works, how to operate every module, and how alerts, storage, mounts, GPU &amp; SSH forensics behave.</p>
          </div>
          <div class="page-actions-row">
            <div class="alerts-search-wrap">
              <i class="fas fa-search"></i>
              <input type="text" id="manual-search-input" placeholder="Search manual topics…" oninput="filterManualSections(this.value)" autocomplete="off" />
            </div>
            <button type="button" class="btn-secondary btn-sm" onclick="openTabDirectoryDrawer()"><i class="fas fa-map-signs"></i> Tab Guide</button>
            <button type="button" class="btn-primary btn-sm" onclick="startGuidedTour(true)"><i class="fas fa-route"></i> Interactive Tour</button>
          </div>
        </div>
        <div class="man-layout">
          <aside class="man-toc">
            <div class="man-toc-title">Contents</div>
            ${MANUAL_SECTIONS.map((s) => `<a href="#man-${s.id}" class="man-toc-link" onclick="scrollManualSection('man-${s.id}');return false"><i class="fas ${s.icon}"></i><span>${_esc(s.title)}</span></a>`).join("")}
          </aside>
          <div class="man-body" id="manual-sections-list">
            ${MANUAL_SECTIONS.map((s) => `
              <section class="chart-card man-section" id="man-${s.id}">
                <div class="man-sec-head">
                  <h3><i class="fas ${s.icon}"></i> ${_esc(s.title)}</h3>
                  <span class="dim" style="font-size:12px">${_esc(s.summary)}</span>
                </div>
                <div class="man-sec-content">${s.html}</div>
              </section>
            `).join("")}
          </div>
        </div>`;
    }
  };

  window.scrollManualSection = function (elId) {
    const el = document.getElementById(elId);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  window.filterManualSections = function (query) {
    const q = String(query || "").trim().toLowerCase();
    document.querySelectorAll("#manual-sections-list .man-section").forEach((sec) => {
      sec.style.display = !q || sec.textContent.toLowerCase().includes(q) ? "" : "none";
    });
  };

  /* ══════════════════════════════════════════════
     WELCOME MODAL + THREE.JS 3D SERVER MONITORING SCENE
  ══════════════════════════════════════════════ */
  let _welcome3dRaf = null;
  let _welcome3dRenderer = null;

  function _stopWelcome3D() {
    if (_welcome3dRaf) {
      cancelAnimationFrame(_welcome3dRaf);
      _welcome3dRaf = null;
    }
    if (_welcome3dRenderer) {
      try {
        _welcome3dRenderer.dispose();
      } catch (_) {}
      _welcome3dRenderer = null;
    }
  }

  function _startWelcome3D() {
    _stopWelcome3D();
    const mount = document.getElementById("welcome-3d-stage");
    if (!mount) return;
    mount.innerHTML = "";

    const w = Math.max(360, mount.clientWidth || 860);
    const h = Math.max(220, mount.clientHeight || 310);

    if (typeof window.THREE === "undefined") {
      mount.innerHTML = `<div class="welcome-3d-fallback"><i class="fas fa-server"></i> <span>VEDAS Telemetry Mesh Ready</span></div>`;
      return;
    }

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      renderer.setSize(w, h);
      mount.appendChild(renderer.domElement);
      _welcome3dRenderer = renderer;
    } catch (_) {
      mount.innerHTML = `<div class="welcome-3d-fallback"><i class="fas fa-server"></i> <span>VEDAS 3D Telemetry Cluster</span></div>`;
      return;
    }

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x040712, 0.044);

    const camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 100);
    camera.position.set(0, 3.6, 10.4);
    camera.lookAt(0, 0.08, 0);

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        if (!_welcome3dRenderer) {
          ro.disconnect();
          return;
        }
        const nw = Math.max(320, mount.clientWidth || w);
        const nh = Math.max(180, mount.clientHeight || h);
        camera.aspect = nw / nh;
        camera.updateProjectionMatrix();
        _welcome3dRenderer.setSize(nw, nh);
      });
      ro.observe(mount);
    }

    // Rich Multi-Point Lighting
    scene.add(new THREE.AmbientLight(0x94a3ff, 0.9));
    const keyLight = new THREE.DirectionalLight(0x67e8f9, 1.5);
    keyLight.position.set(6, 9, 7);
    scene.add(keyLight);
    const leftLight = new THREE.PointLight(0x6366f1, 2.2, 24);
    leftLight.position.set(-5, 3.5, 2);
    scene.add(leftLight);
    const coreGlow = new THREE.PointLight(0x06b6d4, 2.4, 14);
    coreGlow.position.set(0, 1.4, 0);
    scene.add(coreGlow);

    // Holographic Polar Radar Grid Floor + Pulsing Sonar Waves
    const polarGrid = new THREE.PolarGridHelper(9.5, 16, 6, 48, 0x3b82f6, 0x0f172a);
    polarGrid.position.y = -1.35;
    polarGrid.material.transparent = true;
    polarGrid.material.opacity = 0.42;
    scene.add(polarGrid);

    const floorDisc = new THREE.Mesh(
      new THREE.CircleGeometry(4.2, 64),
      new THREE.MeshBasicMaterial({ color: 0x0ea5e9, transparent: true, opacity: 0.06, side: THREE.DoubleSide }),
    );
    floorDisc.rotation.x = -Math.PI / 2;
    floorDisc.position.y = -1.34;
    scene.add(floorDisc);

    const radarWaves = [];
    for (let wIdx = 0; wIdx < 2; wIdx++) {
      const wave = new THREE.Mesh(
        new THREE.RingGeometry(0.55, 0.64, 64),
        new THREE.MeshBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.45, side: THREE.DoubleSide }),
      );
      wave.rotation.x = -Math.PI / 2;
      wave.position.y = -1.33;
      scene.add(wave);
      radarWaves.push({ mesh: wave, phase: wIdx * 0.5 });
    }

    const cluster = new THREE.Group();
    scene.add(cluster);

    // ── Central VEDAS Datacenter Core Rack Tower ──
    const rackGroup = new THREE.Group();
    const rackBody = new THREE.Mesh(
      new THREE.BoxGeometry(1.25, 2.3, 1.15),
      new THREE.MeshStandardMaterial({ color: 0x090f20, metalness: 0.78, roughness: 0.22 }),
    );
    rackBody.position.y = -0.15;
    rackGroup.add(rackBody);

    const rackFrame = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1.29, 2.34, 1.19)),
      new THREE.LineBasicMaterial({ color: 0x67e8f9, transparent: true, opacity: 0.8 }),
    );
    rackFrame.position.y = -0.15;
    rackGroup.add(rackFrame);

    // Corner glowing neon rails
    const railOffsets = [
      [-0.63, -0.58],
      [0.63, -0.58],
      [-0.63, 0.58],
      [0.63, 0.58],
    ];
    railOffsets.forEach(([rx, rz]) => {
      const rail = new THREE.Mesh(
        new THREE.BoxGeometry(0.035, 2.3, 0.035),
        new THREE.MeshBasicMaterial({ color: 0x06b6d4 }),
      );
      rail.position.set(rx, -0.15, rz);
      rackGroup.add(rail);
    });

    // 7 illuminated server blades with front + back activity LED strips
    const rackLeds = [];
    for (let b = 0; b < 7; b++) {
      const y = -1.04 + b * 0.295;
      const blade = new THREE.Mesh(
        new THREE.BoxGeometry(1.06, 0.2, 1.18),
        new THREE.MeshStandardMaterial({ color: 0x1e293b, metalness: 0.65, roughness: 0.3 }),
      );
      blade.position.y = y;
      rackGroup.add(blade);

      const ledColor = b % 3 === 0 ? 0x06b6d4 : b === 3 ? 0xa855f7 : 0x10b981;
      const led = new THREE.Mesh(
        new THREE.BoxGeometry(0.68, 0.045, 0.03),
        new THREE.MeshBasicMaterial({ color: ledColor }),
      );
      led.position.set(-0.08, y, 0.605);
      rackGroup.add(led);
      rackLeds.push(led);

      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(0.035, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0x67e8f9 }),
      );
      dot.position.set(0.38, y, 0.61);
      rackGroup.add(dot);
    }

    // Floating holographic telemetry icosahedron core above central rack
    const holoCrystal = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.42, 0),
      new THREE.MeshStandardMaterial({ color: 0x22d3ee, emissive: 0x0891b2, emissiveIntensity: 0.7, wireframe: true }),
    );
    holoCrystal.position.y = 1.55;
    rackGroup.add(holoCrystal);

    const crystalCore = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.22, 0),
      new THREE.MeshBasicMaterial({ color: 0xa5b4fc, transparent: true, opacity: 0.85 }),
    );
    crystalCore.position.y = 1.55;
    rackGroup.add(crystalCore);

    cluster.add(rackGroup);

    // Dual counter-rotating HUD orbital rings
    const holoRingInner = new THREE.Mesh(
      new THREE.TorusGeometry(1.52, 0.024, 14, 72),
      new THREE.MeshBasicMaterial({ color: 0x667eea, transparent: true, opacity: 0.72 }),
    );
    holoRingInner.rotation.x = Math.PI / 2;
    holoRingInner.position.y = -0.82;
    cluster.add(holoRingInner);

    const holoRingOuter = new THREE.Mesh(
      new THREE.TorusGeometry(3.65, 0.022, 12, 96),
      new THREE.MeshBasicMaterial({ color: 0x06b6d4, transparent: true, opacity: 0.42 }),
    );
    holoRingOuter.rotation.x = Math.PI / 2;
    holoRingOuter.position.y = -1.24;
    cluster.add(holoRingOuter);

    const holoTiltRing = new THREE.Mesh(
      new THREE.TorusGeometry(1.75, 0.015, 10, 80),
      new THREE.MeshBasicMaterial({ color: 0x22d3ee, transparent: true, opacity: 0.36 }),
    );
    holoTiltRing.rotation.set(Math.PI / 2.6, 0.25, 0);
    holoTiltRing.position.y = 0.55;
    cluster.add(holoTiltRing);

    // ── 8 Orbiting Server Racks + Curved 3D Bézier Fiber Links + Data Pulses ──
    const nodeColors = [0x10b981, 0x06b6d4, 0x10b981, 0x8b5cf6, 0x10b981, 0xf59e0b, 0x06b6d4, 0x10b981];
    const satellites = [];
    const pulses = [];
    const nodeCount = 8;
    const coreHubPoint = new THREE.Vector3(0, 0.65, 0);

    for (let i = 0; i < nodeCount; i++) {
      const ang = (i / nodeCount) * Math.PI * 2;
      const radius = 3.6;
      const nx = Math.cos(ang) * radius;
      const nz = Math.sin(ang) * radius;
      const ny = -0.2 + (i % 2 === 0 ? 0.38 : -0.14);

      const nodeGroup = new THREE.Group();
      nodeGroup.position.set(nx, ny, nz);

      // Chassis
      const chassis = new THREE.Mesh(
        new THREE.BoxGeometry(0.56, 0.94, 0.5),
        new THREE.MeshStandardMaterial({ color: 0x0f172a, metalness: 0.7, roughness: 0.25 }),
      );
      nodeGroup.add(chassis);

      // Glowing frame
      const edge = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(0.58, 0.96, 0.52)),
        new THREE.LineBasicMaterial({ color: nodeColors[i], transparent: true, opacity: 0.9 }),
      );
      nodeGroup.add(edge);

      // 3 miniature status bars on satellite face
      for (let sb = 0; sb < 3; sb++) {
        const sLed = new THREE.Mesh(
          new THREE.BoxGeometry(0.36, 0.04, 0.03),
          new THREE.MeshBasicMaterial({ color: nodeColors[i] }),
        );
        sLed.position.set(0, -0.22 + sb * 0.22, 0.26);
        nodeGroup.add(sLed);
      }

      // Base status halo around node
      const halo = new THREE.Mesh(
        new THREE.TorusGeometry(0.46, 0.014, 8, 36),
        new THREE.MeshBasicMaterial({ color: nodeColors[i], transparent: true, opacity: 0.55 }),
      );
      halo.rotation.x = Math.PI / 2;
      halo.position.y = -0.5;
      nodeGroup.add(halo);

      // Floating beacon sphere
      const beacon = new THREE.Mesh(
        new THREE.SphereGeometry(0.08, 12, 12),
        new THREE.MeshBasicMaterial({ color: nodeColors[i] }),
      );
      beacon.position.y = 0.62;
      nodeGroup.add(beacon);

      cluster.add(nodeGroup);
      satellites.push({ group: nodeGroup, baseY: ny, phase: i * 0.85, halo });

      // Smooth 3D parabolic Bezier fiber-optic arc to Central Core
      const startPt = new THREE.Vector3(nx, ny + 0.15, nz);
      const midPt = new THREE.Vector3(nx * 0.48, ny + 1.35, nz * 0.48);
      const curve = new THREE.QuadraticBezierCurve3(startPt, midPt, coreHubPoint);
      const arcGeo = new THREE.BufferGeometry().setFromPoints(curve.getPoints(28));
      const arcMat = new THREE.LineBasicMaterial({ color: nodeColors[i], transparent: true, opacity: 0.42 });
      cluster.add(new THREE.Line(arcGeo, arcMat));

      // Two traveling telemetry packets per curved fiber link
      for (let pIdx = 0; pIdx < 2; pIdx++) {
        const pkt = new THREE.Mesh(
          new THREE.SphereGeometry(pIdx === 0 ? 0.068 : 0.048, 10, 10),
          new THREE.MeshBasicMaterial({ color: pIdx === 0 ? 0x67e8f9 : nodeColors[i] }),
        );
        cluster.add(pkt);
        pulses.push({
          mesh: pkt,
          curve,
          t: ((i / nodeCount) + pIdx * 0.5) % 1,
          speed: (0.0085 + (i % 3) * 0.002) * (pIdx === 0 ? 1 : -0.85),
        });
      }
    }

    // Floating telemetry particle stars
    const starCount = 160;
    const starPos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      starPos[i * 3] = (Math.random() - 0.5) * 18;
      starPos[i * 3 + 1] = (Math.random() - 0.25) * 7;
      starPos[i * 3 + 2] = (Math.random() - 0.5) * 16;
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
    const stars = new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ color: 0x93c5fd, size: 0.065, transparent: true, opacity: 0.7 }),
    );
    scene.add(stars);

    let targetMouseX = 0;
    let targetMouseY = 0;
    let smoothX = 0;
    let smoothY = 0;
    const onMove = (e) => {
      const r = mount.getBoundingClientRect();
      targetMouseX = ((e.clientX - r.left) / Math.max(1, r.width) - 0.5) * 0.7;
      targetMouseY = ((e.clientY - r.top) / Math.max(1, r.height) - 0.5) * 0.45;
    };
    mount.addEventListener("mousemove", onMove);

    let tick = 0;
    const animate = () => {
      _welcome3dRaf = requestAnimationFrame(animate);
      tick += 0.016;

      smoothX += (targetMouseX - smoothX) * 0.05;
      smoothY += (targetMouseY - smoothY) * 0.05;

      cluster.rotation.y += 0.004;
      cluster.rotation.x = smoothY * 0.22;
      camera.position.x = smoothX * 1.4;
      camera.position.y = 3.55 + Math.sin(tick * 0.65) * 0.16 - smoothY * 0.9;
      camera.lookAt(0, 0.08, 0);

      holoRingInner.rotation.z = tick * 0.65;
      holoRingOuter.rotation.z = -tick * 0.3;
      holoTiltRing.rotation.z = tick * 0.45;
      holoCrystal.rotation.y = tick * 1.1;
      holoCrystal.rotation.x = Math.sin(tick * 0.8) * 0.3;
      crystalCore.rotation.y = -tick * 1.6;
      stars.rotation.y = -tick * 0.035;

      radarWaves.forEach((rw) => {
        const p = (tick * 0.26 + rw.phase) % 1;
        const s = 1 + p * 6.5;
        rw.mesh.scale.set(s, s, 1);
        rw.mesh.material.opacity = (1 - p) * 0.42;
      });

      rackLeds.forEach((led, idx) => {
        led.scale.x = 0.68 + 0.32 * Math.sin(tick * 4.2 + idx * 1.15);
      });
      satellites.forEach((sat) => {
        sat.group.position.y = sat.baseY + Math.sin(tick * 1.7 + sat.phase) * 0.09;
        sat.group.lookAt(0, sat.group.position.y, 0);
        sat.halo.material.opacity = 0.4 + 0.25 * Math.sin(tick * 3 + sat.phase);
      });
      pulses.forEach((p) => {
        p.t = (p.t + p.speed + 1) % 1;
        p.curve.getPoint(p.t, p.mesh.position);
      });

      renderer.render(scene, camera);
    };
    animate();
  }

  function ensureWelcomeModal() {
    if (document.getElementById("welcome-tutorial-modal")) return;
    const div = document.createElement("div");
    div.id = "welcome-tutorial-modal";
    div.className = "modal-overlay";
    div.style.display = "none";
    div.innerHTML = `
      <div class="welcome-modal-card">
        <div class="welcome-3d-wrap">
          <div id="welcome-3d-stage" class="welcome-3d-stage"></div>
          <div class="welcome-3d-badge"><i class="fas fa-satellite-dish"></i> VEDAS LIVE TELEMETRY CLUSTER</div>
          <div class="welcome-3d-hud">
            <span><i class="fas fa-project-diagram"></i> Multi-Node Optical Telemetry Mesh</span>
            <span><i class="fas fa-shield-alt"></i> Real-Time Health · Mounts · GPU · SSH</span>
          </div>
          <button type="button" class="close-btn welcome-close-abs" onclick="closeWelcomeModal(true)" title="Skip"><i class="fas fa-times"></i></button>
        </div>
        <div class="welcome-hero">
          <div class="welcome-logo"><i class="fas fa-server"></i></div>
          <div>
            <h2>Welcome to VEDAS Server Monitoring</h2>
            <p>Unified real-time fleet health, WinDirStat storage maps, mount verification, GPU analytics &amp; SSH forensics.</p>
          </div>
        </div>
        <div class="welcome-feature-grid">
          <div class="welcome-feat"><i class="fas fa-th"></i><b>Fleet Overview &amp; Hex Map</b><span>Room inlet temps, clickable node hex map, and room-by-room alarm drilldown.</span></div>
          <div class="welcome-feat"><i class="fas fa-cubes"></i><b>Storage Cushion Treemap</b><span>Color-coded size-proportional storage visualization &amp; largest files/extensions.</span></div>
          <div class="welcome-feat"><i class="fas fa-hdd"></i><b>Mounts Portal &amp; Comparison</b><span>Live fstab vs kernel checks with distinct colors and cross-host share comparison.</span></div>
          <div class="welcome-feat"><i class="fas fa-user-shield"></i><b>GPU &amp; SSH Forensics</b><span>Live nvidia-smi charts, journalctl/dmesg logs, and process folder &amp; env inspector.</span></div>
        </div>
        <div class="welcome-footer">
          <label class="checkbox-label" style="margin:0">
            <input type="checkbox" id="welcome-tut-toggle" onchange="setTutorialEnabled(this.checked)" />
            Show welcome tutorial for first-time visitors (also configurable in Settings)
          </label>
          <div class="page-actions-row">
            <button type="button" class="btn-secondary btn-sm" onclick="closeWelcomeModal(true)">Skip</button>
            <button type="button" class="btn-secondary btn-sm" onclick="openTabDirectoryDrawer()"><i class="fas fa-map-signs"></i> Tab Guide</button>
            <button type="button" class="btn-secondary btn-sm" onclick="openUserManual()"><i class="fas fa-book-open"></i> User Manual</button>
            <button type="button" class="btn-primary btn-sm" onclick="startGuidedTour(true)"><i class="fas fa-play"></i> Start Step-by-Step Tour</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(div);
  }

  window.showWelcomeModal = function () {
    _injectOnboardingStyles();
    ensureWelcomeModal();
    const m = document.getElementById("welcome-tutorial-modal");
    const chk = document.getElementById("welcome-tut-toggle");
    if (chk) chk.checked = _isTutorialEnabled();
    if (m) {
      m.style.display = "flex";
      m.classList.add("show");
      requestAnimationFrame(() => {
        requestAnimationFrame(() => _startWelcome3D());
      });
    }
  };

  window.closeWelcomeModal = function (markSeen) {
    _stopWelcome3D();
    if (markSeen) {
      try {
        localStorage.setItem(TUT_SEEN_KEY, "true");
      } catch (_) {}
    }
    const m = document.getElementById("welcome-tutorial-modal");
    if (m) {
      m.style.display = "none";
      m.classList.remove("show");
    }
  };

  /* ══════════════════════════════════════════════
     INTERACTIVE STEP-BY-STEP TOUR
  ══════════════════════════════════════════════ */
  async function _pickTourServerId() {
    const domOnline = document.querySelector("#servers-container .server-card.online[data-agent-id]");
    if (domOnline) return domOnline.dataset.agentId;
    const domAny = document.querySelector(".server-card[data-agent-id]");
    if (domAny) return domAny.dataset.agentId;
    try {
      const base = typeof window.API_BASE === "string" ? window.API_BASE : "";
      const res = await fetch(`${base}/server_monitor/api/servers/list`);
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length) {
          const on = list.find((s) => s.status === "online") || list[0];
          return on && on.agent_id ? on.agent_id : null;
        }
      }
    } catch (_) {}
    return null;
  }

  let _tourSyncTimer = null;

  function _nudgeTourPopover() {
    const pop = document.getElementById("tour-popover");
    if (!pop) return;
    pop.classList.remove("nudge");
    void pop.offsetWidth;
    pop.classList.add("nudge");
    const menuWrap = document.getElementById("tour-picker");
    if (menuWrap) menuWrap.classList.remove("open");
  }

  function _plainTourTitle(title) {
    return String(title || "").replace(/^\d+\.\s*/, "");
  }

  window.toggleTourStepPicker = function (ev) {
    if (ev) ev.stopPropagation();
    const wrap = document.getElementById("tour-picker");
    const btn = document.getElementById("tour-picker-btn");
    if (!wrap) return;
    const willOpen = !wrap.classList.contains("open");
    wrap.classList.remove("drop-up");
    if (willOpen && btn) {
      const r = btn.getBoundingClientRect();
      if (r.bottom + 260 > window.innerHeight && r.top > 260) {
        wrap.classList.add("drop-up");
      }
    }
    wrap.classList.toggle("open", willOpen);
    if (willOpen) {
      const act = wrap.querySelector(".tour-picker-opt.active");
      if (act) act.scrollIntoView({ block: "nearest" });
    }
  };

  function ensureTourOverlay() {
    _injectOnboardingStyles();
    if (document.getElementById("tour-overlay-root")) return;
    const root = document.createElement("div");
    root.id = "tour-overlay-root";
    root.style.display = "none";
    root.innerHTML = `
      <div class="tour-backdrop" id="tour-backdrop"></div>
      <div class="tour-highlight-ring" id="tour-highlight-ring"></div>
      <div class="tour-popover" id="tour-popover" role="dialog" aria-label="Interactive Dashboard Tour">
        <div class="tour-progress-track"><div class="tour-progress-fill" id="tour-progress-fill"></div></div>
        <div class="tour-pop-head">
          <div class="tour-head-left">
            <span class="tour-step-badge" id="tour-step-badge">1 / ${TOUR_STEPS.length}</span>
            <span class="tour-section-tag" id="tour-section-tag">OVERVIEW</span>
          </div>
          <div class="tour-head-right">
            <div class="tour-picker" id="tour-picker">
              <button type="button" class="tour-picker-btn" id="tour-picker-btn" onclick="toggleTourStepPicker(event)" title="Jump to any tutorial step">
                <span class="tour-picker-label" id="tour-picker-label">Steps</span>
                <i class="fas fa-chevron-down tour-picker-chevron"></i>
              </button>
              <div class="tour-picker-menu" id="tour-picker-menu">
                ${TOUR_STEPS.map(
                  (s, idx) => `
                  <button type="button" class="tour-picker-opt" data-tour-idx="${idx}" onclick="jumpGuidedTour(${idx})">
                    <span>${idx + 1}. ${_esc(_plainTourTitle(s.title))}</span>
                    <span class="tour-picker-opt-tag">${_esc(s.section || "")}</span>
                  </button>`,
                ).join("")}
              </div>
            </div>
            <button type="button" class="tour-close-btn" onclick="endGuidedTour()" title="End Tour (Esc)" aria-label="Close Tutorial"><i class="fas fa-times"></i></button>
          </div>
        </div>
        <div class="tour-pop-inner">
          <h4 class="tour-pop-title" id="tour-pop-title"></h4>
          <div class="tour-pop-body" id="tour-pop-body"></div>
          <div class="tour-pop-actions">
            <span class="tour-backdrop-hint"><i class="fas fa-keyboard"></i> ← / → · Esc</span>
            <div style="margin-left:auto;display:flex;gap:6px">
              <button type="button" class="btn-secondary btn-sm" id="tour-prev-btn" onclick="stepGuidedTour(-1)">← Back</button>
              <button type="button" class="btn-primary btn-sm" id="tour-next-btn" onclick="stepGuidedTour(1)">Next →</button>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(root);

    const bd = document.getElementById("tour-backdrop");
    if (bd) bd.addEventListener("click", _nudgeTourPopover);

    const pop = document.getElementById("tour-popover");
    if (pop) {
      pop.addEventListener("click", (e) => {
        if (!e.target.closest("#tour-picker")) {
          const wrap = document.getElementById("tour-picker");
          if (wrap) wrap.classList.remove("open");
        }
      });
    }
  }

  function _placeRingAndPopover(target) {
    if (!_tourActive) return;
    const root = document.getElementById("tour-overlay-root");
    const ring = document.getElementById("tour-highlight-ring");
    const pop = document.getElementById("tour-popover");
    if (!root || !ring || !pop) return;

    const popW = Math.min(410, window.innerWidth - 24);
    pop.style.width = `${popW}px`;

    if (!target) {
      root.classList.remove("has-target");
      ring.style.display = "none";
      pop.style.top = "50%";
      pop.style.left = "50%";
      pop.style.transform = "translate(-50%, -50%)";
      pop.style.opacity = "1";
      return;
    }

    const rect = target.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      root.classList.remove("has-target");
      ring.style.display = "none";
      pop.style.top = "50%";
      pop.style.left = "50%";
      pop.style.transform = "translate(-50%, -50%)";
      pop.style.opacity = "1";
      return;
    }

    root.classList.add("has-target");
    const pad = 6;
    const rLeft = Math.max(4, rect.left - pad);
    const rTop = Math.max(4, rect.top - pad);
    const rWidth = Math.min(window.innerWidth - rLeft - 4, rect.width + pad * 2);
    const rHeight = Math.min(window.innerHeight - rTop - 4, rect.height + pad * 2);

    ring.style.display = "block";
    ring.style.left = `${rLeft}px`;
    ring.style.top = `${rTop}px`;
    ring.style.width = `${Math.max(24, rWidth)}px`;
    ring.style.height = `${Math.max(24, rHeight)}px`;

    pop.style.transform = "";
    const popH = Math.min(pop.offsetHeight || 290, window.innerHeight - 24);
    const margin = 16;

    let top;
    let left;
    // 1. Left-rail nav items or Server Card vertical left tabs -> dock cleanly to the right
    if (rect.width < 300 && rect.left < 380 && rect.right + popW + margin + 8 <= window.innerWidth) {
      left = rect.right + margin;
      top = Math.min(window.innerHeight - popH - 12, Math.max(12, rect.top - 16));
    } else if (rect.left - popW - margin >= 12 && rect.right > window.innerWidth * 0.55) {
      // 2. Right-aligned panels (e.g. Infrastructure Snapshot) -> dock cleanly to the left
      left = rect.left - popW - margin;
      top = Math.min(window.innerHeight - popH - 12, Math.max(12, rect.top));
    } else if (rect.bottom + popH + margin <= window.innerHeight - 10) {
      // 3. Below target
      top = rect.bottom + margin;
      left = Math.min(window.innerWidth - popW - 12, Math.max(12, rect.left));
    } else if (rect.top - popH - margin >= 10) {
      // 4. Above target
      top = rect.top - popH - margin;
      left = Math.min(window.innerWidth - popW - 12, Math.max(12, rect.left));
    } else if (rect.right + popW + margin <= window.innerWidth - 10) {
      // 5. Right of medium panels
      left = rect.right + margin;
      top = Math.min(window.innerHeight - popH - 12, Math.max(12, rect.top));
    } else {
      // 6. Clean bottom-right dock for full-width/tall cards
      left = window.innerWidth - popW - 18;
      top = window.innerHeight - popH - 18;
    }
    pop.style.top = `${Math.max(12, top)}px`;
    pop.style.left = `${Math.max(12, left)}px`;
    pop.style.opacity = "1";
  }

  function _positionTourStep() {
    if (!_tourActive) return;
    const step = TOUR_STEPS[_tourIdx];
    const root = document.getElementById("tour-overlay-root");
    const ring = document.getElementById("tour-highlight-ring");
    const pop = document.getElementById("tour-popover");
    if (!step || !ring || !pop || !root) return;

    if (_tourSyncTimer) {
      clearTimeout(_tourSyncTimer);
      _tourSyncTimer = null;
    }

    const wrap = document.getElementById("tour-picker");
    if (wrap) wrap.classList.remove("open");

    const pct = Math.round(((_tourIdx + 1) / TOUR_STEPS.length) * 100);
    const fillEl = document.getElementById("tour-progress-fill");
    if (fillEl) fillEl.style.width = `${pct}%`;

    document.getElementById("tour-step-badge").textContent = `${_tourIdx + 1} / ${TOUR_STEPS.length}`;
    const secEl = document.getElementById("tour-section-tag");
    if (secEl) secEl.textContent = step.section || "TOUR";

    const lblEl = document.getElementById("tour-picker-label");
    if (lblEl) lblEl.textContent = "All Steps";
    document.querySelectorAll("#tour-picker-menu .tour-picker-opt").forEach((opt) => {
      opt.classList.toggle("active", Number(opt.dataset.tourIdx) === _tourIdx);
    });

    const titleEl = document.getElementById("tour-pop-title");
    titleEl.innerHTML = `<span class="tour-pop-title-icon"><i class="fas ${step.icon || "fa-compass"}"></i></span><span>${_esc(step.title)}</span>`;

    const bodyEl = document.getElementById("tour-pop-body");
    if (Array.isArray(step.bullets) && step.bullets.length) {
      bodyEl.innerHTML = `<ul class="tour-bullets">${step.bullets
        .map(([kw, txt]) => `<li><span class="td-kw">${_esc(kw)}</span> ${_esc(txt)}</li>`)
        .join("")}</ul>`;
    } else {
      bodyEl.textContent = step.body || "";
    }
    bodyEl.scrollTop = 0;

    const prevBtn = document.getElementById("tour-prev-btn");
    const nextBtn = document.getElementById("tour-next-btn");
    if (prevBtn) prevBtn.disabled = _tourIdx === 0;
    if (nextBtn) nextBtn.textContent = _tourIdx === TOUR_STEPS.length - 1 ? "Finish ✓" : "Next →";

    const target = document.querySelector(step.selector);
    if (target) {
      target.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
      requestAnimationFrame(() => _placeRingAndPopover(target));
      _tourSyncTimer = setTimeout(() => {
        if (!_tourActive) return;
        _placeRingAndPopover(document.querySelector(step.selector));
        setTimeout(() => {
          if (_tourActive) _placeRingAndPopover(document.querySelector(step.selector));
        }, 280);
      }, 150);
    } else {
      _placeRingAndPopover(null);
    }
  }

  window.startGuidedTour = function () {
    closeWelcomeModal(true);
    closeTabDirectoryDrawer();
    ensureTourOverlay();
    _tourIdx = 0;
    _tourActive = true;
    const root = document.getElementById("tour-overlay-root");
    const pop = document.getElementById("tour-popover");
    if (pop) {
      pop.style.transform = "";
      pop.style.opacity = "0";
    }
    if (root) root.style.display = "block";
    _activateTourPage();
  };

  window.jumpGuidedTour = function (idxVal) {
    const idx = parseInt(idxVal, 10);
    if (!Number.isFinite(idx) || idx < 0 || idx >= TOUR_STEPS.length) return;
    const wrap = document.getElementById("tour-picker");
    if (wrap) wrap.classList.remove("open");
    _tourIdx = idx;
    _activateTourPage();
  };

  async function _activateTourPage() {
    const step = TOUR_STEPS[_tourIdx];
    if (!step) return;

    const modalEl = document.getElementById("server-modal");
    const modalOpen = Boolean(modalEl && modalEl.classList.contains("show"));

    if (step.openServerTab) {
      if (step.page) {
        const nav = document.querySelector(`.sidebar-nav .nav-item[data-page="${step.page}"]`);
        if (nav) nav.click();
        else if (typeof window.showPage === "function") window.showPage(step.page);
      }
      if (!modalOpen) {
        const id = await _pickTourServerId();
        if (id && typeof window.openModal === "function") {
          window.openModal(id, step.openServerTab);
        } else if (typeof window.showToast === "function") {
          window.showToast("No servers registered yet — showing tab description.", "info");
        }
      } else {
        const tabBtn = document.querySelector(`#server-modal .modal-tabs .tab[data-tab="${step.openServerTab}"]`);
        if (tabBtn) tabBtn.click();
      }
      setTimeout(_positionTourStep, 160);
      return;
    }

    if (modalOpen && typeof window.closeModal === "function") {
      window.closeModal();
    }

    if (step.page) {
      const nav = document.querySelector(`.sidebar-nav .nav-item[data-page="${step.page}"]`);
      if (nav) nav.click();
      else if (typeof window.showPage === "function") window.showPage(step.page);
    }
    if (step.diagSubtab) {
      setTimeout(() => {
        const sub = document.querySelector(`#diag-subtabs .diag-subtab[data-diag="${step.diagSubtab}"]`);
        if (sub) sub.click();
      }, 70);
    }
    setTimeout(_positionTourStep, 130);
  }

  window.stepGuidedTour = function (delta) {
    const next = _tourIdx + delta;
    if (next < 0) return;
    if (next >= TOUR_STEPS.length) {
      endGuidedTour();
      const ovNav = document.querySelector('.sidebar-nav .nav-item[data-page="overview"]');
      if (ovNav) ovNav.click();
      else if (typeof window.showPage === "function") window.showPage("overview");
      if (typeof window.showToast === "function") showToast("Guided tour completed!", "success");
      return;
    }
    _tourIdx = next;
    _activateTourPage();
  };

  window.endGuidedTour = function () {
    _tourActive = false;
    if (_tourSyncTimer) {
      clearTimeout(_tourSyncTimer);
      _tourSyncTimer = null;
    }
    try {
      localStorage.setItem(TUT_SEEN_KEY, "true");
    } catch (_) {}
    const root = document.getElementById("tour-overlay-root");
    if (root) {
      root.style.display = "none";
      root.classList.remove("has-target");
    }
    const wrap = document.getElementById("tour-picker");
    if (wrap) wrap.classList.remove("open");
    const modalEl = document.getElementById("server-modal");
    if (modalEl && modalEl.classList.contains("show") && typeof window.closeModal === "function") {
      window.closeModal();
    }
  };

  document.addEventListener("DOMContentLoaded", () => {
    renderUserManual();
    document.querySelectorAll('.nav-item[data-page="manual"]').forEach((el) => {
      el.addEventListener("click", () => renderUserManual());
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const picker = document.getElementById("tour-picker");
        if (picker && picker.classList.contains("open")) {
          picker.classList.remove("open");
          return;
        }
        const drawer = document.getElementById("tab-directory-drawer");
        if (drawer && drawer.classList.contains("show")) {
          closeTabDirectoryDrawer();
          return;
        }
        if (_tourActive) endGuidedTour();
        const wm = document.getElementById("welcome-tutorial-modal");
        if (wm && wm.style.display !== "none") closeWelcomeModal(true);
      } else if (_tourActive && !/^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "")) {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          stepGuidedTour(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          stepGuidedTour(-1);
        }
      }
    });
    window.addEventListener("resize", () => {
      if (_tourActive) _positionTourStep();
    });
    document.addEventListener(
      "scroll",
      (e) => {
        if (!_tourActive) return;
        if (e.target && e.target.closest && e.target.closest("#tour-popover")) return;
        const step = TOUR_STEPS[_tourIdx];
        if (step && step.selector) {
          _placeRingAndPopover(document.querySelector(step.selector));
        }
      },
      true,
    );

    // Show Welcome modal automatically on first visit unless disabled in Settings
    let seen = false;
    try {
      seen = localStorage.getItem(TUT_SEEN_KEY) === "true";
    } catch (_) {}
    if (_isTutorialEnabled() && !seen) {
      setTimeout(showWelcomeModal, 500);
    }
  });
})();
