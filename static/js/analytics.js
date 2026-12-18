/**
 * analytics.js — Analytics page: IST datetime axis, fixed tooltip, multi-server compare.
 * Loaded AFTER monitor.js so it overrides window.loadAnalytics.
 */
"use strict";

(function () {
  /* ───────── IST helpers (UTC+5:30) ───────── */
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const pad = n => String(n).padStart(2, "0");

  // SQLite timestamps may have no tz suffix → force UTC
  function parseUTC(iso) {
    if (!iso) return NaN;
    return new Date(/[Zz]|[+\-]\d{2}:\d{2}$/.test(iso) ? iso : iso + "Z").getTime();
  }
  const ist = ms => new Date(ms + IST_OFFSET_MS);
  const fmtTime     = ms => { const d = ist(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const fmtDateTime = ms => { const d = ist(ms); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
  const fmtTooltip  = ms => { const d = ist(ms); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} IST`; };

  function esc(s) {
    return String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  }

  const COLORS = ["#667eea","#f59e0b","#10b981","#ef4444","#06b6d4","#a78bfa","#f97316","#84cc16"];
  let compareMode = false;
  let serverList  = [];
  let lastExportState = { mode: "single", label: "fleet", hours: 24, datasets: [] };

  /* ───────── Server list (self-contained) ───────── */
  function loadServers() {
    return fetch(`${API_BASE}/server_monitor/api/agents`)
      .then(r => r.json())
      .then(data => {
        let raw = (data.agents || data || []).map(a => ({
          id: a.id || a.agent_id,
          name: a.name || a.ip,
          ip: (a.ip || a.name || "").trim(),
        }));
        if (typeof window.filterByActivePreset === "function") {
          raw = window.filterByActivePreset(raw, "analytics");
        }
        serverList = raw;
        populate();
      })
      .catch(e => console.warn("analytics: server list error", e));
  }

  function populate() {
    const sel = document.getElementById("analytics-server-select");
    if (sel) {
      const cur = sel.value;
      sel.innerHTML = `<option value="">Select a server IP…</option>` +
        serverList.map(s => `<option value="${esc(s.id)}" title="${esc(s.name)}" ${s.id === cur ? "selected" : ""}>${esc(s.ip)}</option>`).join("");
      if (!sel.value && serverList.length) sel.value = serverList[0].id;
    }

    const picker = document.getElementById("analytics-multi-select");
    if (picker) {
      const prev = new Set([...picker.querySelectorAll(".msp-chip.checked")].map(c => c.dataset.id));
      picker.innerHTML = `
        <div class="msp-head-row">
          <span class="msp-label">Compare IPs:</span>
          <button type="button" class="msp-act-btn" onclick="analyticsSelectAll(true)">Select All</button>
          <button type="button" class="msp-act-btn" onclick="analyticsSelectAll(false)">Deselect All</button>
        </div>` +
        serverList.map((s, i) => {
          const checked = prev.size ? prev.has(s.id) : i < 2;
          return `<label class="msp-chip ${checked ? "checked" : ""}" data-id="${esc(s.id)}" data-name="${esc(s.ip)}" data-host="${esc(s.name)}" title="${esc(s.name)}"
                    data-color="${COLORS[i % COLORS.length]}" style="--swatch-color:${COLORS[i % COLORS.length]}"
                    onclick="onMspClick(this,event)"><span class="msp-dot"></span>${esc(s.ip)}</label>`;
        }).join("");
    }
  }

  window.analyticsSelectAll = function (flag) {
    const picker = document.getElementById("analytics-multi-select");
    if (!picker) return;
    picker.querySelectorAll(".msp-chip").forEach(ch => ch.classList.toggle("checked", Boolean(flag)));
    window.loadAnalytics();
  };

  window.onMspClick = function (chip, e) {
    e.preventDefault();
    chip.classList.toggle("checked");
    window.loadAnalytics();
  };

  window.toggleAnalyticsCompare = function () {
    compareMode = !compareMode;
    document.getElementById("analytics-compare-toggle")?.classList.toggle("active", compareMode);
    const single = document.getElementById("analytics-single-wrap");
    const multi  = document.getElementById("analytics-multi-wrap");
    if (single) single.style.display = compareMode ? "none" : "flex";
    if (multi)  multi.style.display  = compareMode ? "flex" : "none";
    window.loadAnalytics();
  };

  /* ───────── Loader ───────── */
  function fetchHistory(id, hours) {
    return fetch(`${API_BASE}/server_monitor/api/agents/${id}/history?hours=${hours}`)
      .then(r => r.json()).then(d => d.history || []);
  }

  function calcStats(vals) {
    const clean = vals.filter(v => typeof v === "number" && !isNaN(v));
    if (!clean.length) return null;
    const sum = clean.reduce((a, b) => a + b, 0);
    return {
      avg: sum / clean.length,
      max: Math.max(...clean),
      min: Math.min(...clean),
      latest: clean[clean.length - 1],
    };
  }

  function renderKpiStrip(title, rows) {
    const box = document.getElementById("analytics-kpi-strip");
    if (!box) return;
    if (!rows || !rows.length) {
      box.innerHTML = "";
      return;
    }
    const cpu = calcStats(rows.map(r => r.cpu));
    const mem = calcStats(rows.map(r => r.memory));
    const sto = calcStats(rows.map(r => r.storage));
    const rx  = calcStats(rows.map(r => r.net_rx_mbs));
    const tx  = calcStats(rows.map(r => r.net_tx_mbs));
    const load = calcStats(rows.map(r => r.load_1m));
    const temp = calcStats(rows.map(r => r.max_temp_c));
    const gutil = calcStats(rows.map(r => r.gpu_util));
    const nfsl  = calcStats(rows.map(r => r.nfs_latency_ms));

    const fmtPct = s => s ? `${s.avg.toFixed(1)}%` : "—";
    const cards = [
      {
        label: `CPU · ${title}`,
        icon: "fa-microchip",
        color: "#667eea",
        val: fmtPct(cpu),
        sub: cpu ? `Peak ${cpu.max.toFixed(1)}% · Min ${cpu.min.toFixed(1)}%` : "No samples",
      },
      {
        label: "Memory Avg",
        icon: "fa-memory",
        color: "#06b6d4",
        val: fmtPct(mem),
        sub: mem ? `Peak ${mem.max.toFixed(1)}% · Latest ${mem.latest.toFixed(1)}%` : "No samples",
      },
      {
        label: "Root Storage",
        icon: "fa-hdd",
        color: "#10b981",
        val: fmtPct(sto),
        sub: sto ? `Peak ${sto.max.toFixed(1)}% (${rows.length} pts)` : "No samples",
      },
      {
        label: "Peak Network I/O",
        icon: "fa-network-wired",
        color: "#38bdf8",
        val: (rx || tx) ? `${Math.max(rx ? rx.max : 0, tx ? tx.max : 0).toFixed(2)} MB/s` : "—",
        sub: (rx || tx) ? `Avg RX ${rx ? rx.avg.toFixed(2) : "0"} · TX ${tx ? tx.avg.toFixed(2) : "0"} MB/s` : "No rate telemetry",
      },
      {
        label: "Max Load / Thermal",
        icon: "fa-thermometer-half",
        color: "#f59e0b",
        val: temp ? `${temp.max.toFixed(1)}°C` : (load ? `${load.max.toFixed(2)}` : "—"),
        sub: `${load ? `Peak load ${load.max.toFixed(2)}` : "Load —"}${temp ? ` · Avg ${temp.avg.toFixed(1)}°C` : ""}`,
      },
    ];
    if (gutil) {
      cards.push({
        label: "GPU Compute Avg",
        icon: "fa-braille",
        color: "#a78bfa",
        val: `${gutil.avg.toFixed(1)}%`,
        sub: `Peak ${gutil.max.toFixed(1)}% · Latest ${gutil.latest.toFixed(1)}%`,
      });
    } else if (nfsl) {
      cards.push({
        label: "NFS Latency Peak",
        icon: "fa-server",
        color: nfsl.max >= 100 ? "#ef4444" : "#34d399",
        val: `${nfsl.max.toFixed(1)} ms`,
        sub: `Avg ${nfsl.avg.toFixed(2)} ms · Min ${nfsl.min.toFixed(2)} ms`,
      });
    }
    box.innerHTML = cards.map(c => `
      <div class="an-kpi-card">
        <div class="an-kpi-top">
          <span>${esc(c.label)}</span>
          <i class="fas ${c.icon}" style="color:${c.color}"></i>
        </div>
        <div class="an-kpi-val" style="color:${c.color}">${esc(c.val)}</div>
        <div class="an-kpi-sub">${esc(c.sub)}</div>
      </div>`).join("");
  }

  window.refreshAnalyticsView = function () {
    window.loadAnalytics();
    if (typeof window.loadAnalyticsExtras === "function") {
      window.loadAnalyticsExtras();
    }
  };

  window.exportAnalyticsCSV = function () {
    const sets = lastExportState && Array.isArray(lastExportState.datasets) ? lastExportState.datasets : [];
    const totalRows = sets.reduce((acc, s) => acc + (s.rows ? s.rows.length : 0), 0);
    if (!totalRows) {
      if (typeof window.showToast === "function") window.showToast("Load a server chart first to export CSV.", "warning");
      return;
    }
    const qCsv = (v) => {
      const s = v == null ? "" : String(v);
      return /[,"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [
      "Host,Timestamp (IST),CPU (%),Memory (%),Root Storage (%),Net RX (MB/s),Net TX (MB/s),Load 1m,Sensor Avg (C),Peak Temp (C),Inlet Temp (C),GPU Util (%),NFS Latency (ms)",
    ];
    sets.forEach(ds => {
      (ds.rows || []).forEach(r => {
        const ms = parseUTC(r.timestamp);
        const tsStr = isNaN(ms) ? (r.timestamp || "") : fmtTooltip(ms);
        lines.push([
          ds.name || "",
          tsStr,
          r.cpu ?? "",
          r.memory ?? "",
          r.storage ?? "",
          r.net_rx_mbs ?? "",
          r.net_tx_mbs ?? "",
          r.load_1m ?? "",
          r.sensor_avg_c ?? "",
          r.max_temp_c ?? "",
          r.inlet_temp_c ?? "",
          r.gpu_util ?? "",
          r.nfs_latency_ms ?? "",
        ].map(qCsv).join(","));
      });
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug = String(lastExportState.label || "analytics").replace(/[^a-zA-Z0-9._-]+/g, "_");
    const winSuffix = lastExportState.hours === 0 ? "full" : `${lastExportState.hours || 24}h`;
    a.href = url;
    a.download = `analytics_${slug}_${winSuffix}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (typeof window.showToast === "function") {
      window.showToast(`Exported ${totalRows} analytics samples to CSV`, "success");
    }
  };

  window.loadAnalytics = function () {
    const hours = parseInt(document.getElementById("analytics-hours")?.value || "24", 10);

    if (compareMode) {
      const chips = [...document.querySelectorAll("#analytics-multi-select .msp-chip.checked")];
      if (!chips.length) {
        renderKpiStrip("", []);
        ["analytics-cpu-chart", "analytics-mem-chart", "analytics-sto-chart", "analytics-net-chart", "analytics-load-chart", "analytics-temp-chart"].forEach(cid => {
          const el = document.getElementById(cid);
          if (el) el.innerHTML = `<div class="sess-empty">Select at least one server IP above (or click Select All).</div>`;
        });
        return;
      }
      Promise.all(chips.map(c =>
        fetchHistory(c.dataset.id, hours).then(rows => ({ name: c.dataset.name, color: c.dataset.color, rows }))
      )).then(results => {
        const mergedRows = results.flatMap(r => r.rows);
        lastExportState = { mode: "compare", label: `${results.length}_hosts`, hours, datasets: results };
        renderKpiStrip(`${results.length} Hosts`, mergedRows);
        multiChart("analytics-cpu-chart",  results, r => r.cpu,           hours, { unit: "%",    yMax: 100 });
        multiChart("analytics-mem-chart",  results, r => r.memory,        hours, { unit: "%",    yMax: 100 });
        multiChart("analytics-sto-chart",  results, r => r.storage,       hours, { unit: "%",    yMax: 100 });
        multiChart("analytics-net-chart",  results, r => r.net_total_mbs, hours, { unit: " MB/s", yMax: null });
        multiChart("analytics-load-chart", results, r => r.load_1m,       hours, { unit: "",     yMax: null });
        multiChart("analytics-temp-chart", results, r => r.max_temp_c,    hours, { unit: "°C",   yMax: null });
      }).catch(e => console.error("analytics compare:", e));
      return;
    }

    const sel = document.getElementById("analytics-server-select");
    const id = sel?.value;
    if (!id) return;
    const hostLabel = sel?.options?.[sel.selectedIndex]?.text || "Server";
    fetchHistory(id, hours).then(rows => {
      lastExportState = { mode: "single", label: hostLabel, hours, datasets: [{ name: hostLabel, rows }] };
      renderKpiStrip(hostLabel, rows);
      singleChart("analytics-cpu-chart", "CPU %",     rows, r => r.cpu,     hours, "#667eea", { unit: "%", yMax: 100 });
      singleChart("analytics-mem-chart", "Memory %",  rows, r => r.memory,  hours, "#06b6d4", { unit: "%", yMax: 100 });
      singleChart("analytics-sto-chart", "Storage %", rows, r => r.storage, hours, "#10b981", { unit: "%", yMax: 100 });
      dualChart("analytics-net-chart", rows, hours, [
        { name: "RX (Download)", fn: r => r.net_rx_mbs, color: "#06b6d4" },
        { name: "TX (Upload)",   fn: r => r.net_tx_mbs, color: "#a78bfa" },
      ], " MB/s");
      singleChart("analytics-load-chart", "Load 1m", rows, r => r.load_1m, hours, "#f59e0b", { unit: "", yMax: null });
      singleChart("analytics-temp-chart", "Peak Temp", rows, r => r.max_temp_c, hours, "#ef4444", {
        unit: "°C",
        yMax: null,
        plotLines: [
          { value: 75, color: "rgba(245, 158, 11, 0.45)", dashStyle: "Dash", width: 1 },
          { value: 85, color: "rgba(239, 68, 68, 0.55)",  dashStyle: "Dash", width: 1 },
        ],
      });
    }).catch(e => console.error("analytics:", e));
  };

  /* ───────── Shared chart pieces ───────── */
  if (typeof Highcharts !== "undefined" && Highcharts.setOptions) {
    Highcharts.setOptions({
      exporting: {
        buttons: {
          contextButton: {
            symbolStroke: "#a5b4fc",
            symbolFill: "#a5b4fc",
            theme: {
              fill: "rgba(102, 126, 234, 0.14)",
              stroke: "rgba(102, 126, 234, 0.32)",
              "stroke-width": 1,
              r: 7,
              states: {
                hover: { fill: "rgba(102, 126, 234, 0.28)", stroke: "rgba(102, 126, 234, 0.6)" },
                select: { fill: "rgba(102, 126, 234, 0.35)", stroke: "rgba(102, 126, 234, 0.7)" },
              },
            },
          },
        },
      },
      navigation: {
        menuStyle: {
          background: "#0f172a",
          border: "1px solid rgba(102, 126, 234, 0.3)",
          borderRadius: "8px",
          padding: "4px",
          boxShadow: "0 10px 30px rgba(0, 0, 0, 0.55)",
        },
        menuItemStyle: {
          color: "#e2e8f0",
          fontSize: "12px",
          padding: "6px 10px",
          borderRadius: "5px",
        },
        menuItemHoverStyle: {
          background: "rgba(102, 126, 234, 0.25)",
          color: "#ffffff",
        },
      },
    });
  }

  function toPoints(rows, valueFn) {
    const out = [];
    rows.forEach(r => {
      const t = parseUTC(r.timestamp), v = valueFn(r);
      if (!isNaN(t) && v != null && !isNaN(v)) out.push([t, Math.round(v * 10) / 10]);
    });
    return out;
  }

  function baseOptions(hours, opts) {
    opts = opts || {};
    const unit = opts.unit !== undefined ? opts.unit : "%";
    const yAxisCfg = {
      min: opts.yMin !== undefined ? opts.yMin : 0,
      title: { text: null },
      gridLineColor: "var(--border,#1e293b)",
      labels: {
        format: `{value}${unit}`,
        style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" },
      },
    };
    if (opts.yMax !== null && opts.yMax !== undefined) {
      yAxisCfg.max = opts.yMax;
    } else if (opts.yMax === undefined) {
      yAxisCfg.max = 100;
    }
    if (opts.plotLines) yAxisCfg.plotLines = opts.plotLines;

    return {
      time:    { timezoneOffset: -330 },            // tick positions align to IST
      chart:   {
        type: "areaspline",
        backgroundColor: "transparent",
        height: 220,
        zoomType: "x",
        resetZoomButton: { theme: { fill: "#1e293b", stroke: "#475569", style: { color: "#e2e8f0", fontSize: "10px" }, r: 5 } },
        animation: false,
        style: { fontFamily: "inherit" },
      },
      title:   { text: null },
      credits: { enabled: false },
      xAxis: {
        type: "datetime",
        tickPixelInterval: (hours === 0 || hours > 24) ? 115 : 90,
        lineColor: "var(--border,#334155)",
        tickColor: "var(--border,#334155)",
        labels: {
          style: { fontSize: "10px", color: "var(--text-muted,#94a3b8)" },
          rotation: (hours === 0 || hours >= 48) ? -35 : 0,
          formatter: function () { return (hours > 0 && hours <= 24) ? fmtTime(this.value) : fmtDateTime(this.value); },
        },
      },
      yAxis: yAxisCfg,
    };
  }

  const tipBase = { useHTML: true, outside: true, backgroundColor: "transparent", borderWidth: 0, shadow: false, padding: 0 };

  function fill(color, a) {
    return { linearGradient: { x1:0, y1:0, x2:0, y2:1 },
             stops: [[0, Highcharts.color(color).setOpacity(a).get("rgba")], [1, Highcharts.color(color).setOpacity(0).get("rgba")]] };
  }

  /* ───────── Single server ───────── */
  function singleChart(id, name, rows, valueFn, hours, color, opts) {
    const el = document.getElementById(id);
    if (!el) return;
    opts = opts || {};
    const unit = opts.unit !== undefined ? opts.unit : "%";
    const data = toPoints(rows, valueFn);
    if (!data.length) {
      el.innerHTML = `<div class="sess-empty">No ${esc(name)} data in this window.</div>`;
      return;
    }
    const opt = baseOptions(hours, opts);
    opt.legend  = { enabled: false };
    opt.tooltip = Object.assign({}, tipBase, {
      formatter: function () {
        return `<div class="an-tooltip">
          <div style="color:#94a3b8;font-size:11px;margin-bottom:4px">${fmtTooltip(this.x)}</div>
          <div style="color:${color};font-weight:700;font-size:13px">${esc(name)}: ${this.y}${esc(unit)}</div></div>`;
      },
    });
    opt.series = [{ name, data, color, fillColor: fill(color, 0.28), lineWidth: 2,
                    marker: { enabled: data.length <= 60, radius: 2 }, connectNulls: false }];
    Highcharts.chart(id, opt);
  }

  /* ───────── Dual metric single server (e.g. RX + TX) ───────── */
  function dualChart(id, rows, hours, seriesDefs, unit) {
    const el = document.getElementById(id);
    if (!el) return;
    const built = seriesDefs.map(s => ({
      name: s.name,
      color: s.color,
      data: toPoints(rows, s.fn),
      lineWidth: 2,
      fillColor: fill(s.color, 0.14),
      marker: { enabled: false },
      connectNulls: false,
    }));
    if (!built.some(s => s.data.length)) {
      el.innerHTML = `<div class="sess-empty">No rate telemetry recorded in this window.</div>`;
      return;
    }
    const opt = baseOptions(hours, { unit: unit || "", yMax: null });
    opt.legend = {
      enabled: true, align: "right", verticalAlign: "top",
      itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px", fontWeight: "600" },
    };
    opt.tooltip = Object.assign({}, tipBase, {
      shared: true,
      formatter: function () {
        const lines = this.points.map(p =>
          `<div style="display:flex;align-items:center;gap:6px;margin-top:3px">
            <span style="width:8px;height:8px;border-radius:50%;background:${p.color};display:inline-block"></span>
            <span style="color:#cbd5e1">${esc(p.series.name)}:</span>
            <span style="color:${p.color};font-weight:700">${p.y}${esc(unit || "")}</span></div>`).join("");
        return `<div class="an-tooltip"><div style="color:#94a3b8;font-size:11px;margin-bottom:5px">${fmtTooltip(this.x)}</div>${lines}</div>`;
      },
    });
    opt.series = built;
    Highcharts.chart(id, opt);
  }

  /* ───────── Compare (2+ servers, one chart) ───────── */
  function multiChart(id, results, valueFn, hours, opts) {
    const el = document.getElementById(id);
    if (!el) return;
    opts = opts || {};
    const unit = opts.unit !== undefined ? opts.unit : "%";
    const series = results.map(r => ({
      name: r.name, color: r.color, data: toPoints(r.rows, valueFn),
      lineWidth: 2, fillColor: fill(r.color, 0.12), marker: { enabled: false }, connectNulls: false,
    }));
    if (!series.some(s => s.data.length)) {
      el.innerHTML = `<div class="sess-empty">No telemetry samples for selected hosts.</div>`;
      return;
    }
    const opt = baseOptions(hours, opts);
    opt.legend = { enabled: true, align: "right", verticalAlign: "top",
                   itemStyle: { color: "var(--text-secondary,#94a3b8)", fontSize: "11px", fontWeight: "600" } };
    opt.tooltip = Object.assign({}, tipBase, {
      shared: true,
      formatter: function () {
        const rows = this.points.map(p =>
          `<div style="display:flex;align-items:center;gap:6px;margin-top:3px">
            <span style="width:8px;height:8px;border-radius:50%;background:${p.color};display:inline-block"></span>
            <span style="color:#cbd5e1">${esc(p.series.name)}:</span>
            <span style="color:${p.color};font-weight:700">${p.y}${esc(unit)}</span></div>`).join("");
        return `<div class="an-tooltip"><div style="color:#94a3b8;font-size:11px;margin-bottom:5px">${fmtTooltip(this.x)}</div>${rows}</div>`;
      },
    });
    opt.series = series;
    Highcharts.chart(id, opt);
  }

  /* ───────── Server-modal History tab (#hc-cpu / #hc-mem / #hc-sto) ───────── */
  window.renderModalHistory = function (agentId, hours) {
    hours = parseInt(hours || 24, 10);
    fetchHistory(agentId, hours).then(rows => {
      singleChart("hc-cpu", "CPU %",     rows, r => r.cpu,     hours, "#667eea");
      singleChart("hc-mem", "Memory %",  rows, r => r.memory,  hours, "#06b6d4");
      singleChart("hc-sto", "Storage %", rows, r => r.storage, hours, "#10b981");
    });
  };

  /* ───────── Init ───────── */
  document.addEventListener("DOMContentLoaded", () => {
    loadServers();
    // refresh list + draw whenever the Analytics tab is opened
    document.querySelector('[data-page="analytics"]')?.addEventListener("click", () => {
      loadServers().then(() => window.loadAnalytics());
    });
  });
})();
