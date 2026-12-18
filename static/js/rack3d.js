/**
 * rack3d.js — Full 3D Datacenter Digital Twin & Walkable Visualization
 * Powered by http://192.168.3.220:5006 (/api/locations/digital-twin, /api/locations,
 * /api/assets, /api/topology) merged with live Server Monitor agent telemetry.
 *
 * Features:
 * - Room 6233: 4x 42U Racks + Workbench Table, Centralized Ceiling AC Ducts + 2 Standing Side Tower ACs + Tubelights
 * - Room 6238: 4x 42U Racks, 4 Wall-Mounted Split ACs + Tubelights
 * - Hardware-specific 3D faceplates (SERVER 2U/4U GPU, NETWORK Switches, STORAGE SAN/NAS, MISC)
 * - 3D Fiber Cable Topology arcs linking ports across racks + interactive Asset Inspector Drawer
 * - Human eye-level walkthrough controls (WASD/Arrows, Mouse Look, Scroll Walk, Room & Rack Teleport)
 */
"use strict";

(function () {
  if (typeof THREE === "undefined") {
    console.warn("[rack3d] THREE.js not loaded — 3D view disabled.");
    return;
  }

  const DT_BASE =
    typeof window !== "undefined" &&
    window.location &&
    window.location.origin &&
    /^https?:/i.test(window.location.origin)
      ? `${window.location.origin}/vedas_itam`
      : "http://192.168.2.137:8080/vedas_itam";
  const RACK_W = 0.94;
  const RACK_D = 1.16;
  const MAX_U = 42;
  const U_BASE_Y = 0.14;
  const U_HEIGHT = 0.052; // 42 * 0.052 = 2.184m usable bay
  const RACK_H = U_BASE_Y + MAX_U * U_HEIGHT + 0.14; // ~2.46m cabinet height
  const EYE_HEIGHT = 1.66;
  const AISLE_HALF_W = 1.85; // 3.7m wide cold-aisle walkway inside rooms
  const RACK_STEP_Z = 1.48;
  const ROOM_GAP_X = 2.4;

  let renderer = null;
  let scene = null;
  let camera = null;
  let animId = null;
  let mountedEl = null;
  let tooltipEl = null;
  let inspectorEl = null;
  let hudTopEl = null;

  let _dtCache = null;
  let _dtCacheTs = 0;
  let _dtLoading = false;
  let _showCables = true;
  let _selectedAssetId = null;

  const disposableGeos = [];
  const disposableMats = [];
  const disposableTexs = [];
  const assetMeshes = [];
  const rackHeaderMeshes = [];
  const pulseLeds = [];
  const cableMeshes = [];
  const cablePulses = [];
  let cableGroup = null;
  let hoveredCable = null;
  let airflowParticles = [];
  const labWorkerAnims = [];

  const keys = Object.create(null);
  let camPos = new THREE.Vector3(0, EYE_HEIGHT, 7.2);
  let yaw = 0;
  let pitch = -0.04;
  let flyAnim = null;

  let isDragging = false;
  let isStrafeDrag = false;
  let dragMoved = false;
  let lastPointer = { x: 0, y: 0 };
  let roomAnchors = [];
  let extraAnchors = [];
  let worldBounds = { minX: -16, maxX: 16, minZ: -12, maxZ: 14 };
  let overviewAnchor = {
    pos: new THREE.Vector3(0, 9.5, 13.0),
    yaw: 0,
    pitch: -0.62,
  };
  let entranceAnchor = {
    pos: new THREE.Vector3(0, EYE_HEIGHT, 7.2),
    yaw: 0,
    pitch: -0.04,
  };

  const raycaster = new THREE.Raycaster();
  const ndcMouse = new THREE.Vector2(-99, -99);

  function _esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function _natCmp(a, b) {
    return String(a).localeCompare(String(b), undefined, {
      numeric: true,
      sensitivity: "base",
    });
  }

  function _trackGeo(g) {
    disposableGeos.push(g);
    return g;
  }
  function _trackMat(m) {
    disposableMats.push(m);
    return m;
  }
  function _trackTex(t) {
    disposableTexs.push(t);
    return t;
  }

  function _clearSceneResources() {
    while (disposableGeos.length) disposableGeos.pop().dispose();
    while (disposableMats.length) disposableMats.pop().dispose();
    while (disposableTexs.length) disposableTexs.pop().dispose();
    assetMeshes.length = 0;
    rackHeaderMeshes.length = 0;
    pulseLeds.length = 0;
    cableMeshes.length = 0;
    cablePulses.length = 0;
    hoveredCable = null;
    airflowParticles.length = 0;
    labWorkerAnims.length = 0;
    _aoTex = null;
    _aoMat = null;
    if (typeof ceilingItems !== "undefined") ceilingItems.length = 0;
    cableGroup = null;
    if (tooltipEl) tooltipEl.style.display = "none";
  }

  async function _fetchDigitalTwinBundle(forceRefresh) {
    const now = Date.now();
    if (!forceRefresh && _dtCache && now - _dtCacheTs < 30000) {
      return _dtCache;
    }

    const fetchJson = async (url, timeoutMs) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          signal: ctrl.signal,
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      const [dt, locs, assetsResp, topo] = await Promise.all([
        fetchJson(`${DT_BASE}/api/locations/digital-twin`, 5000),
        fetchJson(`${DT_BASE}/api/locations`, 5000).catch(() => []),
        fetchJson(`${DT_BASE}/api/assets?page=1&size=2000`, 5000).catch(() => ({
          data: [],
        })),
        fetchJson(`${DT_BASE}/api/topology`, 5000).catch(() => []),
      ]);
      const assetsList = Array.isArray(assetsResp?.data)
        ? assetsResp.data
        : Array.isArray(assetsResp)
          ? assetsResp
          : [];
      const assetsById = {};
      assetsList.forEach((a) => {
        if (a && a.id != null) assetsById[String(a.id)] = a;
      });
      _dtCache = {
        success: true,
        source: DT_BASE,
        digital_twin: dt || { rooms: {} },
        locations: Array.isArray(locs) ? locs : [],
        topology: Array.isArray(topo) ? topo : [],
        assets_by_id: assetsById,
      };
      _dtCacheTs = Date.now();
      return _dtCache;
    } catch (directErr) {
      // Fallback to Flask backend proxy if browser cannot reach 3.220 directly
      const base = typeof API_BASE !== "undefined" ? API_BASE : "";
      const proxy = await fetchJson(
        `${base}/server_monitor/api/digital-twin${forceRefresh ? "?refresh=1" : ""}`,
        6000,
      );
      if (!proxy || !proxy.success) {
        throw directErr;
      }
      _dtCache = proxy;
      _dtCacheTs = Date.now();
      return _dtCache;
    }
  }

  function _matchLiveServer(asset, liveServers) {
    if (!Array.isArray(liveServers) || !liveServers.length) return null;
    const tag = String(asset.asset_tag || asset.vid || "")
      .trim()
      .toLowerCase();
    const host = String(asset.hostname || "")
      .split(".")[0]
      .trim()
      .toLowerCase();
    const ips = new Set(
      (Array.isArray(asset.ip_list) ? asset.ip_list : [])
        .concat(
          asset.ip_addresses ? String(asset.ip_addresses).split(/[\s,;]+/) : [],
        )
        .map((x) => String(x || "").trim())
        .filter(Boolean),
    );
    for (const s of liveServers) {
      if (s.ip && ips.has(String(s.ip).trim())) return s;
      const sName = String(s.name || "")
        .trim()
        .toLowerCase();
      const sAid = String(s.asset_id || "")
        .trim()
        .toLowerCase();
      if (tag && (sName === tag || sAid === tag)) return s;
      if (host && sName === host) return s;
    }
    return null;
  }

  function _peakTemp(liveSrv) {
    if (!liveSrv) return null;
    const add = liveSrv.additional_params || {};
    if (typeof add.inlet_temp_c === "number") return add.inlet_temp_c;
    const arr = Array.isArray(add.sensor_temps)
      ? add.sensor_temps
          .map((t) => t?.current)
          .filter((v) => typeof v === "number" && v > 0 && v < 150)
      : [];
    return arr.length ? Math.max(...arr) : null;
  }

  function _assetVisualState(asset, liveSrv, colorMode, healthBucketFn) {
    const aType = String(
      asset.asset_type_upper || asset.asset_type || "SERVER",
    ).toUpperCase();
    const retired = String(asset.status || "").toLowerCase() === "retired";
    const bucket = liveSrv
      ? healthBucketFn
        ? healthBucketFn(liveSrv)
        : liveSrv.status === "online"
          ? "Healthy"
          : "Offline"
      : retired
        ? "Retired"
        : "Inventory";

    let css = "#38bdf8";
    let hex = 0x38bdf8;
    const temp = _peakTemp(liveSrv);

    if (liveSrv) {
      const online = liveSrv.status === "online";
      const cpu = typeof liveSrv.cpu === "number" ? liveSrv.cpu : 0;
      const mem =
        typeof liveSrv.memory?.percent === "number"
          ? liveSrv.memory.percent
          : 0;
      if (colorMode === "cpu") {
        if (!online) {
          css = "#64748b";
          hex = 0x64748b;
        } else if (cpu >= 90) {
          css = "#ef4444";
          hex = 0xef4444;
        } else if (cpu >= 70) {
          css = "#f59e0b";
          hex = 0xf59e0b;
        } else {
          css = "#667eea";
          hex = 0x667eea;
        }
      } else if (colorMode === "memory") {
        if (!online) {
          css = "#64748b";
          hex = 0x64748b;
        } else if (mem >= 90) {
          css = "#ef4444";
          hex = 0xef4444;
        } else if (mem >= 75) {
          css = "#f59e0b";
          hex = 0xf59e0b;
        } else {
          css = "#06b6d4";
          hex = 0x06b6d4;
        }
      } else if (colorMode === "temp") {
        if (!online || temp === null) {
          css = "#64748b";
          hex = 0x64748b;
        } else if (temp >= 80) {
          css = "#ef4444";
          hex = 0xef4444;
        } else if (temp >= 68) {
          css = "#f59e0b";
          hex = 0xf59e0b;
        } else {
          css = "#10b981";
          hex = 0x10b981;
        }
      } else {
        if (bucket === "Offline") {
          css = "#64748b";
          hex = 0x64748b;
        } else if (bucket === "Critical") {
          css = "#ef4444";
          hex = 0xef4444;
        } else if (bucket === "Warning") {
          css = "#f59e0b";
          hex = 0xf59e0b;
        } else {
          css = "#10b981";
          hex = 0x10b981;
        }
      }
    } else if (retired) {
      css = "#64748b";
      hex = 0x64748b;
    } else if (aType === "NETWORK") {
      css = "#38bdf8";
      hex = 0x38bdf8;
    } else if (aType === "STORAGE") {
      css = "#14b8a6";
      hex = 0x14b8a6;
    } else if (aType === "MISC") {
      css = "#f59e0b";
      hex = 0xf59e0b;
    } else {
      css = "#818cf8";
      hex = 0x818cf8;
    }

    return { aType, retired, bucket, css, hex, temp };
  }

  function _inferUHeight(asset) {
    if (typeof asset.u_height === "number" && asset.u_height > 0)
      return Math.min(8, Math.round(asset.u_height));
    if ((asset.gpu_count || 0) > 0 || (asset.servers_specs?.gpu_count || 0) > 0)
      return 4;
    const t = String(
      asset.asset_type_upper || asset.asset_type || "",
    ).toUpperCase();
    if (t === "NETWORK" || t === "MISC") return 1;
    return 2;
  }

  function _isDeployedAsset(asset) {
    if (!asset || !asset.status) return true;
    return String(asset.status).trim().toUpperCase() === "DEPLOYED";
  }

  function _getAssetPurposes(asset) {
    if (!asset) return [];
    if (Array.isArray(asset.purposes) && asset.purposes.length) {
      return [
        ...new Set(asset.purposes.map((p) => String(p).trim()).filter(Boolean)),
      ];
    }
    if (asset.purpose) {
      return [
        ...new Set(
          String(asset.purpose)
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean),
        ),
      ];
    }
    return [];
  }

  function _extractAssetPower(asset) {
    if (!asset) return { tdp: 0, maxPower: 0 };
    const srv = asset.servers_specs || {};
    const misc = asset.misc_specs || {};

    let tdp = 0;
    if (asset.tdp_watts != null && !isNaN(Number(asset.tdp_watts))) {
      tdp = Number(asset.tdp_watts);
    } else if (srv.tdp_watts != null && !isNaN(Number(srv.tdp_watts))) {
      tdp = Number(srv.tdp_watts);
    } else {
      const m = String(asset.tdp || srv.tdp || "").match(
        /(\d+(?:\.\d+)?)\s*W/i,
      );
      if (m) tdp = parseFloat(m[1]);
    }

    let maxPower = 0;
    if (asset.max_power_watts && !isNaN(Number(asset.max_power_watts))) {
      maxPower = Number(asset.max_power_watts);
    } else if (srv.max_power_watts && !isNaN(Number(srv.max_power_watts))) {
      maxPower = Number(srv.max_power_watts);
    } else {
      const psuStr = String(
        asset.psu_configuration ||
          asset.power ||
          srv.psu_configuration ||
          srv.power ||
          misc.power_rating_va_or_watts ||
          "",
      );
      const multi = psuStr.match(/(\d+)\s*[xX*]\s*(\d+(?:\.\d+)?)\s*W/i);
      if (multi) {
        const cnt = parseInt(multi[1], 10);
        const w = parseFloat(multi[2]);
        const redundant = /redundant|1\+1|failover|spare/i.test(psuStr);
        maxPower = redundant ? w : cnt * w;
      } else {
        const single = psuStr.match(/(\d+(?:\.\d+)?)\s*(?:W|VA)/i);
        if (single) maxPower = parseFloat(single[1]);
      }
    }

    if (maxPower === 0 && tdp > 0) maxPower = Math.round(tdp * 1.25);
    if (tdp === 0 && maxPower > 0) tdp = Math.round(maxPower * 0.7);
    return { tdp, maxPower };
  }

  function _formatWatts(watts) {
    if (!watts || watts <= 0) return "0W";
    if (watts >= 1000) return (watts / 1000).toFixed(1) + "kW";
    return Math.round(watts) + "W";
  }

  function _fmtKw(w) {
    if (!w || w <= 0) return "0 W";
    return w >= 1000 ? `${(w / 1000).toFixed(2)} kW` : `${Math.round(w)} W`;
  }

  function _extractChassisHardware(asset, uHeight) {
    const srv = asset.servers_specs || {};
    const sto = asset.storage_specs || {};
    let diskCount = Number(
      asset.disk_count ?? sto.disk_count ?? srv.disk_count ?? 0,
    );
    if (!diskCount) {
      const raidStr = String(
        asset.raid_controller_config ||
          srv.raid_controller_config ||
          asset.disk_configuration ||
          sto.disk_configuration ||
          "",
      );
      const m = raidStr.match(/(\d+)\s*[xX*]/);
      if (m) diskCount = parseInt(m[1], 10);
      else if (
        Number(
          asset.local_storage_total_tb || srv.local_storage_total_tb || 0,
        ) > 0
      ) {
        diskCount = Math.min(12, Math.max(2, uHeight * 2));
      }
    }
    const psuStr = String(
      asset.psu_configuration || asset.power || srv.psu_configuration || "",
    );
    const pm = psuStr.match(/(\d+)\s*[xX*]/);
    let psuCount = 2;
    if (pm) psuCount = Math.min(4, Math.max(1, parseInt(pm[1], 10)));
    else if (/single|1x/i.test(psuStr)) psuCount = 1;
    else if ((asset.gpu_count || 0) >= 4 || uHeight >= 4) psuCount = 4;
    return { diskCount, psuCount };
  }

  function _makeCoolerUnitTexture(coolerU) {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = 240;
    const ctx = c.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, c.width, 0);
    grad.addColorStop(0, "#082f49");
    grad.addColorStop(1, "#0f172a");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, c.width, c.height);

    ctx.fillStyle = "#22d3ee";
    ctx.fillRect(0, 0, 14, c.height);
    ctx.strokeStyle = "#0891b2";
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, c.width - 4, c.height - 4);

    [82, 188].forEach((cx) => {
      ctx.beginPath();
      ctx.arc(cx, 120, 44, 0, Math.PI * 2);
      ctx.fillStyle = "#020617";
      ctx.fill();
      ctx.strokeStyle = "#22d3ee";
      ctx.lineWidth = 3.5;
      ctx.stroke();
      for (let a = 0; a < 6; a++) {
        ctx.beginPath();
        ctx.moveTo(cx, 120);
        ctx.arc(cx, 120, 38, a * 1.05, a * 1.05 + 0.52);
        ctx.closePath();
        ctx.fillStyle = "rgba(34,211,238,0.42)";
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(cx, 120, 10, 0, Math.PI * 2);
      ctx.fillStyle = "#0ea5e9";
      ctx.fill();
    });

    ctx.fillStyle = "#67e8f9";
    ctx.font = "bold 30px Inter, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("IN-RACK COOLER", 262, 62);
    ctx.fillStyle = "#e0f2fe";
    ctx.font = "bold 20px ui-monospace, monospace";
    ctx.fillText(`RESERVED U1–U${coolerU} (${coolerU}U)`, 262, 108);
    ctx.fillStyle = "#34d399";
    ctx.font = "bold 24px ui-monospace, monospace";
    ctx.fillText("17.5°C ACTIVE", 262, 162);

    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return _trackTex(tex);
  }

  /* ───────── High-DPI Canvas Textures ───────── */
  function _makeSignTexture(title, subtitle, accentCss) {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = 148;
    const ctx = c.getContext("2d");

    const bgGrad = ctx.createLinearGradient(0, 0, 0, c.height);
    bgGrad.addColorStop(0, "#09152b");
    bgGrad.addColorStop(1, "#040916");
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = accentCss || "#38bdf8";
    ctx.lineWidth = 5;
    ctx.strokeRect(4, 4, c.width - 8, c.height - 8);
    ctx.fillStyle = accentCss || "#38bdf8";
    ctx.fillRect(4, 4, c.width - 8, 11);

    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (subtitle) {
      ctx.font = "bold 40px Inter, system-ui, sans-serif";
      ctx.fillText(title, c.width / 2, 58);
      ctx.strokeStyle = "rgba(148, 163, 184, 0.25)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(48, 84);
      ctx.lineTo(c.width - 48, 84);
      ctx.stroke();
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "600 21px ui-monospace, monospace";
      ctx.fillText(subtitle, c.width / 2, 114);
    } else {
      ctx.font = "bold 54px Inter, system-ui, sans-serif";
      ctx.fillText(title, c.width / 2, c.height / 2 + 4);
    }

    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return _trackTex(tex);
  }

  function _makeURulerTexture() {
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 2048;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#081022";
    ctx.fillRect(0, 0, c.width, c.height);
    const step = c.height / MAX_U;
    for (let u = 1; u <= MAX_U; u++) {
      const y = c.height - u * step;
      if (u % 2 === 0) {
        ctx.fillStyle = "rgba(56, 189, 248, 0.08)";
        ctx.fillRect(0, y, c.width, step);
      }
      ctx.strokeStyle = "#38bdf8";
      ctx.lineWidth = u % 5 === 0 ? 3 : 1;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(c.width, y);
      ctx.stroke();

      ctx.fillStyle = u % 2 === 1 ? "#f8fafc" : "#7dd3fc";
      ctx.font = "bold 32px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(u).padStart(2, "0"), c.width / 2, y + step / 2);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return _trackTex(tex);
  }

  function _makeDeviceRearTexture(asset, uHeight, uStart, vis) {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = Math.max(72, Math.min(240, uHeight * 54));
    const ctx = c.getContext("2d");

    ctx.fillStyle = "#111827";
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = "#475569";
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, c.width - 4, c.height - 4);

    // Dual Redundant Hot-Swap PSU Bays (Left & Right ends of rear chassis)
    const psuCfg = String(asset.psu_configuration || asset.power || "").trim();
    const isDualPsu =
      /2x|dual|redundant/i.test(psuCfg) ||
      uHeight >= 2 ||
      vis.aType === "STORAGE";
    const psuW = 104;
    const psuH = Math.max(44, c.height - 16);
    const drawPsu = (px, idx) => {
      ctx.fillStyle = "#1e293b";
      ctx.fillRect(px, 8, psuW, psuH);
      ctx.strokeStyle = vis.retired ? "#475569" : "#10b981";
      ctx.lineWidth = 2;
      ctx.strokeRect(px, 8, psuW, psuH);
      // Fan grille circle/box + IEC C14 inlet socket
      ctx.fillStyle = "#090f1d";
      ctx.fillRect(px + 8, 14, 42, Math.max(18, psuH - 22));
      ctx.fillRect(px + 56, 16, 36, 22);
      ctx.fillStyle = "#64748b";
      ctx.fillRect(px + 64, 22, 5, 10);
      ctx.fillRect(px + 72, 20, 5, 10);
      ctx.fillRect(px + 80, 22, 5, 10);
      // Glowing green PSU LED + label
      ctx.fillStyle = vis.retired ? "#64748b" : "#22c55e";
      ctx.fillRect(px + psuW - 14, psuH - 6, 8, 6);
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "bold 13px ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.fillText(`PSU${idx}`, px + 56, psuH - 4);
    };
    drawPsu(10, 1);
    if (isDualPsu) drawPsu(c.width - psuW - 10, 2);

    // Center Rear I/O: Hostname/U label + PSU/TDP spec + RJ45/SFP rear port array
    const cx = psuW + 22;
    const cw = isDualPsu ? c.width - (psuW + 22) * 2 : c.width - psuW - 34;
    const tag = String(asset.asset_tag || asset.vid || "ASSET");
    const uEnd = uStart + uHeight - 1;
    const uStr = `U${uStart}${uHeight > 1 ? `-${uEnd}` : ""}`;

    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 20px Inter, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(`${tag} REAR`, cx, 10);

    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 16px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText(uStr, cx + cw, 11);

    const powerTxt =
      [psuCfg, asset.tdp ? `TDP ${asset.tdp}` : ""]
        .filter(Boolean)
        .join(" · ") || `${asset.asset_type || "Hardware"} Rear I/O`;
    ctx.fillStyle = "#86efac";
    ctx.font = "600 14px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.fillText(powerTxt.slice(0, 44), cx, 34);

    // Rear NIC / Management / Expansion port sockets
    if (c.height >= 80) {
      const py = Math.min(c.height - 26, 56);
      const nPorts = Math.max(4, Math.floor(cw / 26));
      for (let i = 0; i < nPorts; i++) {
        const px = cx + i * 24;
        ctx.fillStyle = "#050a14";
        ctx.fillRect(px, py, 18, 14);
        ctx.strokeStyle = i < 2 ? "#38bdf8" : "#475569";
        ctx.lineWidth = 1;
        ctx.strokeRect(px, py, 18, 14);
        ctx.fillStyle = !vis.retired && i % 2 === 0 ? "#10b981" : "#334155";
        ctx.fillRect(px + 2, py + 2, 4, 3);
      }
    }

    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return _trackTex(tex);
  }

  function _makeAcScreenTexture(label, tempText, accent) {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 96;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#091322";
    ctx.fillRect(0, 0, 256, 96);
    ctx.strokeStyle = accent || "#38bdf8";
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, 252, 92);
    ctx.fillStyle = "#38bdf8";
    ctx.font = "bold 36px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.fillText(tempText, 128, 44);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "bold 18px Inter, sans-serif";
    ctx.fillText(label, 128, 76);
    const tex = new THREE.CanvasTexture(c);
    return _trackTex(tex);
  }

  function _makeDeviceFaceTexture(
    asset,
    liveSrv,
    uHeight,
    uStart,
    vis,
    autoPlaced,
    isDimmed,
    isHighlighted,
  ) {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = Math.max(68, Math.min(240, uHeight * 52));
    const ctx = c.getContext("2d");
    const aType = vis.aType;
    const isGpu =
      (asset.gpu_count || 0) > 0 ||
      (asset.servers_specs?.gpu_count || 0) > 0 ||
      /^V\d+G\d+/i.test(asset.asset_tag || "");

    // Distinct chassis theme by asset type
    let c0 = "#162032",
      c1 = "#0f172a";
    if (aType === "NETWORK") {
      c0 = "#172554";
      c1 = "#0b132b";
    } else if (aType === "STORAGE") {
      c0 = "#13323a";
      c1 = "#0a1c24";
    } else if (aType === "MISC") {
      c0 = "#292218";
      c1 = "#14110b";
    }

    const grad = ctx.createLinearGradient(0, 0, c.width, 0);
    grad.addColorStop(0, c0);
    grad.addColorStop(1, c1);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, c.width, c.height);

    // Status stripe on left ear
    ctx.fillStyle = vis.css;
    ctx.fillRect(0, 0, 14, c.height);

    ctx.strokeStyle = isHighlighted
      ? "#38bdf8"
      : vis.retired
        ? "#475569"
        : "#334155";
    ctx.lineWidth = isHighlighted ? 7 : 2;
    ctx.strokeRect(1, 1, c.width - 2, c.height - 2);

    // Left physical front details (ports for NETWORK, drive bays for STORAGE/SERVER)
    const detailW = 215;
    if (aType === "NETWORK") {
      // Dense SFP28 / RJ45 port bank with glowing link LEDs
      const cols = 14;
      const rows = uHeight >= 2 ? 3 : 2;
      const pw = 11,
        ph = 11;
      const startY = Math.max(10, (c.height - rows * (ph + 4)) / 2);
      for (let r = 0; r < rows; r++) {
        for (let col = 0; col < cols; col++) {
          const px = 24 + col * 14;
          const py = startY + r * (ph + 4);
          ctx.fillStyle = "#040814";
          ctx.fillRect(px, py, pw, ph);
          ctx.fillStyle =
            (col + r) % 3 === 0 && !vis.retired ? "#10b981" : "#1e3a5f";
          ctx.fillRect(px + 2, py + 2, 4, 3);
        }
      }
    } else if (aType === "STORAGE") {
      // Hot-swap disk sled grid
      const cols = 6;
      const rows = Math.max(1, Math.min(4, uHeight));
      const bw = 30,
        bh = Math.max(12, Math.floor((c.height - 20) / rows) - 4);
      for (let r = 0; r < rows; r++) {
        for (let col = 0; col < cols; col++) {
          const bx = 24 + col * 34;
          const by = 10 + r * (bh + 4);
          ctx.fillStyle = "#071018";
          ctx.fillRect(bx, by, bw, bh);
          ctx.strokeStyle = "#2b4b5c";
          ctx.lineWidth = 1;
          ctx.strokeRect(bx, by, bw, bh);
          ctx.fillStyle = vis.retired ? "#475569" : "#14b8a6";
          ctx.fillRect(bx + 3, by + 3, 5, 4);
        }
      }
    } else {
      // Server drive caddies or GPU fan grilles
      const cols = isGpu ? 4 : 5;
      const rows = Math.max(1, Math.min(3, uHeight));
      const bw = isGpu ? 44 : 34;
      const bh = Math.max(14, Math.floor((c.height - 20) / rows) - 5);
      for (let r = 0; r < rows; r++) {
        for (let col = 0; col < cols; col++) {
          const bx = 24 + col * (bw + 5);
          const by = 10 + r * (bh + 5);
          ctx.fillStyle = "#090f1d";
          ctx.fillRect(bx, by, bw, bh);
          ctx.strokeStyle = isGpu ? "#10b981" : "#334155";
          ctx.lineWidth = 1;
          ctx.strokeRect(bx, by, bw, bh);
          ctx.fillStyle = liveSrv
            ? vis.css
            : vis.retired
              ? "#475569"
              : "#38bdf8";
          ctx.fillRect(bx + 4, by + 4, 4, 4);
        }
      }
    }

    // Text section
    const tx = detailW + 22;
    const tag = String(
      asset.asset_tag || asset.vid || asset.hostname || "ASSET",
    );
    const uEnd = uStart + uHeight - 1;
    const uTxt = `${uHeight}U · U${uStart}${uHeight > 1 ? `-${uEnd}` : ""}${autoPlaced ? "*" : ""}`;

    ctx.fillStyle = vis.retired ? "#94a3b8" : "#f8fafc";
    ctx.font =
      uHeight >= 3
        ? "bold 30px Inter, sans-serif"
        : "bold 24px Inter, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(tag, tx, uHeight >= 2 ? 12 : 8);

    // Role / Type pill on right
    const badge = isGpu
      ? `GPU ${asset.gpu_count || 4}x · ${uTxt}`
      : `${aType} · ${uTxt}`;
    ctx.fillStyle = isGpu
      ? "#34d399"
      : aType === "NETWORK"
        ? "#7dd3fc"
        : aType === "STORAGE"
          ? "#5eead4"
          : "#c7d2fe";
    ctx.font = "bold 17px ui-monospace, monospace";
    ctx.textAlign = "right";
    ctx.fillText(badge, c.width - 14, uHeight >= 2 ? 15 : 10);

    // Second line: live telemetry OR hardware model/specs
    ctx.textAlign = "left";
    const ipStr =
      (asset.ip_list && asset.ip_list[0]) || asset.ip_addresses || "";
    let line2 = "";
    if (liveSrv) {
      const cpu =
        typeof liveSrv.cpu === "number"
          ? `${liveSrv.cpu.toFixed(0)}% CPU`
          : "CPU —";
      const mem =
        typeof liveSrv.memory?.percent === "number"
          ? `${liveSrv.memory.percent.toFixed(0)}% RAM`
          : "";
      const tp = vis.temp !== null ? ` · ${vis.temp.toFixed(0)}°C` : "";
      line2 = `${ipStr ? ipStr + "  ·  " : ""}${cpu}  ${mem}${tp}`;
    } else if (aType === "NETWORK") {
      const role = asset.node_role || asset.model || "Switch";
      const ports = asset.port_count_fiber
        ? `${asset.port_count_fiber}x Fiber`
        : asset.port_count_copper
          ? `${asset.port_count_copper}x RJ45`
          : "";
      line2 = `${ipStr ? ipStr + " · " : ""}${ports || role}`;
    } else if (aType === "STORAGE") {
      const cap = asset.raw_capacity_tb
        ? `${asset.raw_capacity_tb}TB Raw`
        : asset.total_capacity_tb
          ? `${asset.total_capacity_tb}TB`
          : "";
      line2 = `${ipStr ? ipStr + " · " : ""}${cap || asset.model || "Storage Array"}`;
    } else {
      const cpuC = asset.cpu_cores_total ? `${asset.cpu_cores_total}c` : "";
      const ramG = asset.total_ram_gb ? `${asset.total_ram_gb}GB` : "";
      line2 = `${ipStr ? ipStr + " · " : ""}${[cpuC, ramG, asset.model].filter(Boolean).join(" ") || asset.status}`;
    }

    ctx.fillStyle = "#cbd5e1";
    ctx.font = "600 17px ui-monospace, monospace";
    const y2 = uHeight >= 2 ? 46 : 38;
    ctx.fillText(line2.slice(0, 38), tx, y2);

    // Extra line + live utilization gauge on 2U+
    if (uHeight >= 2 && c.height >= 100) {
      const modelTxt =
        [asset.make, asset.model].filter(Boolean).join(" ") ||
        asset.node_role ||
        "";
      if (modelTxt) {
        ctx.fillStyle = "#94a3b8";
        ctx.font = "15px Inter, sans-serif";
        ctx.fillText(modelTxt.slice(0, 44), tx, 74);
      }
      if (liveSrv) {
        const barW = c.width - tx - 18;
        const by = c.height - 18;
        ctx.fillStyle = "#090f1d";
        ctx.fillRect(tx, by, barW, 8);
        const pct = Math.min(100, Math.max(4, liveSrv.cpu || 0)) / 100;
        ctx.fillStyle = vis.css;
        ctx.fillRect(tx, by, Math.round(barW * pct), 8);
      }
    }

    if (isDimmed || vis.retired) {
      ctx.fillStyle = vis.retired
        ? "rgba(15, 23, 42, 0.35)"
        : "rgba(2, 6, 23, 0.72)";
      ctx.fillRect(0, 0, c.width, c.height);
    }

    const tex = new THREE.CanvasTexture(c);
    tex.anisotropy = 4;
    return _trackTex(tex);
  }

  function _flyTo(posVec, targetYaw, targetPitch, durMs) {
    flyAnim = {
      startPos: camPos.clone(),
      startYaw: yaw,
      startPitch: pitch,
      endPos: posVec.clone(),
      endYaw: targetYaw,
      endPitch: targetPitch,
      t0: performance.now(),
      dur: durMs || 700,
    };
  }

  function _normalizeAngleDiff(a, b) {
    let d = b - a;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return a + d;
  }

  /* ───────── 3D Architecture: realistic rooms, raised floor, false ceiling, tubelights, HVAC ───────── */
  const WALL_H = 3.5; // taller false-ceiling height for spacious server rooms
  const ceilingItems = []; // hidden when the camera is above the ceiling (Aerial view)
  const WALL_T = 0.12; // wall thickness

  function _canvasTex(size, draw, repX, repY) {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    draw(c.getContext("2d"), size);
    const t = _trackTex(new THREE.CanvasTexture(c));
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repX || 1, repY || 1);
    if (renderer)
      t.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return t;
  }

  // 600mm anti-static raised floor tile (solid slate or perforated cold-air plenum tile)
  function _tileTex(perforated, rx, ry) {
    return _canvasTex(
      256,
      (g, s) => {
        g.fillStyle = perforated ? "#1e293b" : "#334155";
        g.fillRect(0, 0, s, s);
        const grd = g.createLinearGradient(0, 0, s, s);
        grd.addColorStop(0, perforated ? "#4b5d73" : "#748296");
        grd.addColorStop(1, perforated ? "#364659" : "#5e6b7e");
        g.fillStyle = grd;
        g.fillRect(4, 4, s - 8, s - 8);
        if (perforated) {
          g.strokeStyle = "rgba(56, 189, 248, 0.35)";
          g.lineWidth = 2;
          g.strokeRect(8, 8, s - 16, s - 16);
          g.fillStyle = "#0b1322";
          for (let y = 24; y < s - 16; y += 14)
            for (let x = 24; x < s - 16; x += 14) {
              g.beginPath();
              g.arc(x, y, 3.6, 0, Math.PI * 2);
              g.fill();
            }
        } else {
          for (let i = 0; i < 240; i++) {
            g.fillStyle =
              Math.random() > 0.5
                ? "rgba(255,255,255,0.05)"
                : "rgba(15,23,42,0.05)";
            g.fillRect(Math.random() * s, Math.random() * s, 3, 3);
          }
        }
      },
      rx,
      ry,
    );
  }

  function _perfTiles(x, z, w, d) {
    const m = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(w, d)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          map: _tileTex(true, w / 0.6, d / 0.6),
          roughness: 0.48,
          metalness: 0.42,
        }),
      ),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, 0.012, z);
    scene.add(m);
  }

  function _buildRaisedFloor(totalW, totalD, centerX, centerZ) {
    // Corridor / building floor: modern charcoal-slate architectural stone tiles
    const tex = _canvasTex(
      256,
      (g, s) => {
        g.fillStyle = "#334155";
        g.fillRect(0, 0, s, s);
        const bg = g.createLinearGradient(0, 0, s, s);
        bg.addColorStop(0, "#647082");
        bg.addColorStop(1, "#525e70");
        g.fillStyle = bg;
        g.fillRect(3, 3, s - 6, s - 6);
        for (let i = 0; i < 360; i++) {
          g.fillStyle = `rgba(15,23,42,${Math.random() * 0.08})`;
          g.fillRect(Math.random() * s, Math.random() * s, 2, 2);
        }
      },
      totalW / 0.8,
      totalD / 0.8,
    );
    const floor = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(totalW, totalD)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          map: tex,
          roughness: 0.32,
          metalness: 0.05,
        }),
      ),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(centerX, 0, centerZ);
    scene.add(floor);
  }

  function _addCeilingTubelights(roomX, roomW, roomZMin, roomZMax) {
    // 4ft LED batten tubelights fixed on the false ceiling, aligned along room depth
    const battenMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf3f4f6,
        metalness: 0.3,
        roughness: 0.4,
      }),
    );
    const tubeMat = _trackMat(new THREE.MeshBasicMaterial({ color: 0xffffff }));
    const capMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x9ca3af,
        metalness: 0.6,
        roughness: 0.3,
      }),
    );
    const glowMat = _trackMat(
      new THREE.MeshBasicMaterial({
        color: 0xe0f2fe,
        transparent: true,
        opacity: 0.28,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      }),
    );
    const battenGeo = _trackGeo(new THREE.BoxGeometry(0.075, 0.045, 1.26));
    const tubeGeo = _trackGeo(
      new THREE.CylinderGeometry(0.014, 0.014, 1.2, 12),
    );
    const capGeo = _trackGeo(new THREE.BoxGeometry(0.05, 0.035, 0.03));
    const glowGeo = _trackGeo(new THREE.PlaneGeometry(0.42, 1.45));

    const span = roomZMax - roomZMin;
    const cols = Math.max(2, Math.round(roomW / 2.4));
    const rows = Math.max(2, Math.round(span / 2.3));
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const g = new THREE.Group();
        g.position.set(
          roomX - roomW / 2 + ((i + 0.5) * roomW) / cols,
          WALL_H - 0.005,
          roomZMin + ((j + 0.5) * span) / rows,
        );
        const batten = new THREE.Mesh(battenGeo, battenMat);
        batten.position.y = -0.0225;
        const tube = new THREE.Mesh(tubeGeo, tubeMat);
        tube.rotation.x = Math.PI / 2;
        tube.position.y = -0.06;
        const c1 = new THREE.Mesh(capGeo, capMat);
        c1.position.set(0, -0.055, 0.6);
        const c2 = new THREE.Mesh(capGeo, capMat);
        c2.position.set(0, -0.055, -0.6);
        const glow = new THREE.Mesh(glowGeo, glowMat);
        glow.rotation.x = Math.PI / 2;
        glow.position.y = -0.085;
        g.add(batten, tube, c1, c2, glow);
        scene.add(g);
        ceilingItems.push(g);
      }
    }
    // Cool-white light pools from the tubelights (kept few for performance)
    const zs =
      rows >= 3
        ? [roomZMin + span * 0.2, roomZMin + span * 0.5, roomZMin + span * 0.8]
        : [roomZMin + span * 0.3, roomZMin + span * 0.7];
    zs.forEach((z) => {
      const p = new THREE.PointLight(0xf1f7ff, 0.42, 8, 1.6);
      p.position.set(roomX, WALL_H - 0.35, z);
      scene.add(p);
    });
  }

  function _buildFalseCeiling(roomX, roomW, roomZMin, roomZMax) {
    const roomD = roomZMax - roomZMin;
    const tex = _canvasTex(
      128,
      (g, s) => {
        g.fillStyle = "#9aa1aa";
        g.fillRect(0, 0, s, s);
        g.fillStyle = "#c9cdd2";
        g.fillRect(3, 3, s - 6, s - 6);
        g.fillStyle = "rgba(0,0,0,0.05)";
        for (let i = 0; i < 160; i++)
          g.fillRect(Math.random() * s, Math.random() * s, 2, 2);
      },
      roomW / 0.6,
      roomD / 0.6,
    );
    // FrontSide facing DOWN: visible from inside, see-through from the Aerial view
    const ceiling = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(roomW, roomD)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          map: tex,
          roughness: 0.9,
          metalness: 0.0,
          side: THREE.FrontSide,
        }),
      ),
    );
    ceiling.rotation.x = Math.PI / 2;
    ceiling.position.set(roomX, WALL_H, (roomZMin + roomZMax) / 2);
    scene.add(ceiling);
  }

  function _buildCentralizedCeilingAC(posFixed, minCoord, maxCoord, alongX) {
    // Centralized (ducted) AC: 4-way square supply diffusers flush in the false ceiling over the aisle + return grille
    const difTex = _canvasTex(128, (g, s) => {
      g.fillStyle = "#eef0f2";
      g.fillRect(0, 0, s, s);
      g.strokeStyle = "#6b7280";
      g.lineWidth = 3;
      for (let k = 8; k < 56; k += 10) g.strokeRect(k, k, s - 2 * k, s - 2 * k);
      g.fillStyle = "#d1d5db";
      g.fillRect(56, 56, s - 112, s - 112);
    });
    const retTex = _canvasTex(128, (g, s) => {
      g.fillStyle = "#e5e7eb";
      g.fillRect(0, 0, s, s);
      g.fillStyle = "#4b5563";
      for (let y = 10; y < s - 6; y += 9) g.fillRect(8, y, s - 16, 4);
    });
    const difMat = _trackMat(
      new THREE.MeshStandardMaterial({
        map: difTex,
        roughness: 0.5,
        side: THREE.DoubleSide,
      }),
    );
    const frameMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        metalness: 0.3,
        roughness: 0.4,
      }),
    );
    const mistMat = _trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x7dd3fc,
        transparent: true,
        opacity: 0.055,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    const span = maxCoord - minCoord;
    const n = Math.max(2, Math.round(span / 2.2));
    for (let i = 0; i < n; i++) {
      const c = minCoord + ((i + 0.5) * span) / n;
      const dx = alongX ? c : posFixed;
      const dz = alongX ? posFixed : c;
      const frame = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.64, 0.03, 0.64)),
        frameMat,
      );
      frame.position.set(dx, WALL_H - 0.015, dz);
      const face = new THREE.Mesh(
        _trackGeo(new THREE.PlaneGeometry(0.6, 0.6)),
        difMat,
      );
      face.rotation.x = Math.PI / 2;
      face.position.set(dx, WALL_H - 0.032, dz);
      const flow = new THREE.Mesh(
        _trackGeo(new THREE.ConeGeometry(0.55, 1.2, 4, 1, true)),
        mistMat,
      );
      flow.position.set(dx, WALL_H - 0.7, dz);
      flow.rotation.y = Math.PI / 4;
      flow.userData = {
        baseY: WALL_H - 0.7,
        phase: i * 1.3,
        axis: "y",
        amp: 0.12,
      };
      scene.add(frame, face, flow);
      ceilingItems.push(frame, face);
      airflowParticles.push(flow);
    }
    const ret = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(1.2, 0.6)),
      _trackMat(
        new THREE.MeshStandardMaterial({ map: retTex, side: THREE.DoubleSide }),
      ),
    );
    ret.rotation.x = Math.PI / 2;
    if (alongX) ret.rotation.z = Math.PI / 2;
    ret.position.set(
      alongX ? maxCoord - 0.45 : posFixed,
      WALL_H - 0.02,
      alongX ? posFixed : maxCoord - 0.7,
    );
    scene.add(ret);
    ceilingItems.push(ret);
  }

  function _buildTowerAC(x, z, rotY, label) {
    // Floor-standing tower AC (front = local +Z)
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY;
    const body = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf1f5f9,
        metalness: 0.15,
        roughness: 0.32,
      }),
    );
    const panel = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        metalness: 0.35,
        roughness: 0.18,
      }),
    );
    const dark = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1f2937,
        metalness: 0.5,
        roughness: 0.45,
      }),
    );
    const slatMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        metalness: 0.4,
        roughness: 0.3,
      }),
    );

    const chassis = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.46, 1.84, 0.36)),
      body,
    );
    chassis.position.y = 0.96;
    const base = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.5, 0.06, 0.4)),
      dark,
    );
    base.position.y = 0.03;
    const front = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.42, 1.0, 0.02)),
      panel,
    );
    front.position.set(0, 0.95, 0.185);
    g.add(chassis, base, front);

    // Upper swing-louver outlet
    const vent = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.32, 0.5, 0.02)),
      dark,
    );
    vent.position.set(0, 1.58, 0.186);
    g.add(vent);
    for (let s = 0; s < 7; s++) {
      const slat = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.016, 0.46, 0.035)),
        slatMat,
      );
      slat.position.set(-0.13 + s * 0.043, 1.58, 0.2);
      slat.rotation.y = 0.35;
      g.add(slat);
    }
    // Lower return-air intake
    const intake = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.36, 0.34, 0.02)),
      dark,
    );
    intake.position.set(0, 0.28, 0.186);
    g.add(intake);
    for (let s = 0; s < 6; s++) {
      const bar = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.34, 0.012, 0.03)),
        slatMat,
      );
      bar.position.set(0, 0.15 + s * 0.052, 0.195);
      g.add(bar);
    }
    // Display + LED strip
    const scr = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(0.3, 0.11)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeAcScreenTexture(label, "18.5°C", "#38bdf8"),
        }),
      ),
    );
    scr.position.set(0, 1.18, 0.197);
    const led = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.3, 0.008, 0.01)),
      _trackMat(new THREE.MeshBasicMaterial({ color: 0x38bdf8 })),
    );
    led.position.set(0, 1.1, 0.198);
    g.add(scr, led);

    const mist = new THREE.Mesh(
      _trackGeo(new THREE.ConeGeometry(0.3, 1.1, 8, 1, true)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          color: 0x7dd3fc,
          transparent: true,
          opacity: 0.07,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      ),
    );
    mist.rotation.x = -Math.PI / 2;
    mist.position.set(0, 1.58, 0.78);
    mist.userData = { baseZ: 0.78, phase: x + z, axis: "z", amp: 0.1 };
    g.add(mist);
    airflowParticles.push(mist);
    scene.add(g);
  }

  function _buildSplitAC(x, y, z, rotY, label) {
    // Wall-mounted split AC indoor unit (front = local +Z) with pipe trunking up to the ceiling
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;
    const shell = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        metalness: 0.12,
        roughness: 0.28,
      }),
    );
    const dark = _trackMat(
      new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.5 }),
    );

    const body = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(1.02, 0.3, 0.22)),
      shell,
    );
    const nose = new THREE.Mesh(
      _trackGeo(
        new THREE.CylinderGeometry(0.1, 0.1, 1.02, 16, 1, false, 0, Math.PI),
      ),
      shell,
    );
    nose.rotation.z = Math.PI / 2;
    nose.position.set(0, -0.05, 0.11);
    const vane = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.92, 0.035, 0.07)),
      dark,
    );
    vane.position.set(0, -0.15, 0.13);
    vane.rotation.x = 0.5;
    g.add(body, nose, vane);

    const scr = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(0.24, 0.09)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeAcScreenTexture(label, "19.0°C", "#10b981"),
        }),
      ),
    );
    scr.position.set(0.3, 0.05, 0.112);
    g.add(scr);

    const trunkH = Math.max(0.05, WALL_H - (y + 0.15));
    const trunk = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.08, trunkH, 0.06)),
      shell,
    );
    trunk.position.set(-0.44, 0.15 + trunkH / 2, -0.07);
    g.add(trunk);

    const mist = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(0.95, 0.85)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          color: 0x7dd3fc,
          transparent: true,
          opacity: 0.055,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      ),
    );
    mist.position.set(0, -0.5, 0.42);
    mist.rotation.x = -0.7;
    mist.userData = { baseY: -0.5, phase: z, axis: "y", amp: 0.05 };
    g.add(mist);
    airflowParticles.push(mist);
    scene.add(g);
  }

  function _wallBox(mat, x0, x1, y0, y1, z0, z1) {
    const m = new THREE.Mesh(
      _trackGeo(
        new THREE.BoxGeometry(
          Math.abs(x1 - x0),
          Math.abs(y1 - y0),
          Math.abs(z1 - z0),
        ),
      ),
      mat,
    );
    m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    scene.add(m);
    return m;
  }

  function _buildRoomProps(roomX, roomW, roomZMin, roomZMax, roomNum, doorCX) {
    const xL = roomX - roomW / 2,
      xR = roomX + roomW / 2;
    const dX = typeof doorCX === "number" ? doorCX : roomX;
    // Fire extinguisher (CO2) beside the door, inside
    const red = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xdc2626,
        metalness: 0.3,
        roughness: 0.35,
      }),
    );
    const blk = _trackMat(new THREE.MeshStandardMaterial({ color: 0x111827 }));
    const ext = new THREE.Mesh(
      _trackGeo(new THREE.CylinderGeometry(0.08, 0.08, 0.6, 16)),
      red,
    );
    ext.position.set(dX + 1.0, 0.42, roomZMax - WALL_T / 2 - 0.12);
    const head = new THREE.Mesh(
      _trackGeo(new THREE.CylinderGeometry(0.03, 0.05, 0.1, 10)),
      blk,
    );
    head.position.set(dX + 1.0, 0.77, roomZMax - WALL_T / 2 - 0.12);
    scene.add(ext, head);

    // EXIT sign above the door (inside)
    const exitTex = _canvasTex(128, (g, s) => {
      g.fillStyle = "#047857";
      g.fillRect(0, 0, s, s);
      g.fillStyle = "#ecfdf5";
      g.font = "bold 46px Arial, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText("EXIT", s / 2, s / 2);
    });
    exitTex.wrapS = exitTex.wrapT = THREE.ClampToEdgeWrapping;
    const exit = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(0.34, 0.14)),
      _trackMat(new THREE.MeshBasicMaterial({ map: exitTex })),
    );
    exit.rotation.y = Math.PI;
    exit.position.set(dX, 2.42, roomZMax - WALL_T / 2 - 0.005);
    exit.scale.set(1, 1, 1);
    scene.add(exit);

    // Electrical distribution board left of the door
    const db = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.55, 0.75, 0.14)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x9ca3af,
          metalness: 0.55,
          roughness: 0.4,
        }),
      ),
    );
    db.position.set(
      Math.max(xL + 0.5, dX - 1.5),
      1.55,
      roomZMax - WALL_T / 2 - 0.07,
    );
    scene.add(db);
    const dbLbl = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(0.4, 0.09)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeAcScreenTexture("DB PANEL", "415V", "#f59e0b"),
        }),
      ),
    );
    dbLbl.rotation.y = Math.PI;
    dbLbl.position.set(db.position.x, 1.82, roomZMax - WALL_T / 2 - 0.145);
    scene.add(dbLbl);

    // Temperature / humidity sensor display on the right wall
    const th = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(0.3, 0.12)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeAcScreenTexture(
            `RM ${roomNum} T/RH`,
            "21°C 48%",
            "#f59e0b",
          ),
        }),
      ),
    );
    th.rotation.y = -Math.PI / 2;
    th.position.set(xR - WALL_T / 2 - 0.01, 1.6, roomZMax - 1.0);
    scene.add(th);

    // CCTV dome in the back corner
    const cam = new THREE.Mesh(
      _trackGeo(
        new THREE.SphereGeometry(
          0.07,
          14,
          10,
          0,
          Math.PI * 2,
          Math.PI / 2,
          Math.PI / 2,
        ),
      ),
      _trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x1f2937,
          metalness: 0.6,
          roughness: 0.2,
        }),
      ),
    );
    cam.position.set(xR - 0.3, WALL_H - 0.01, roomZMin + 0.3);
    scene.add(cam);
  }

  function _buildRoomShell(
    roomX,
    roomW,
    roomZMin,
    roomZMax,
    roomKey,
    subText,
    accentCss,
    layoutCfg,
  ) {
    const roomD = roomZMax - roomZMin;
    const roomCZ = (roomZMin + roomZMax) / 2;
    const roomNum = String(roomKey)
      .replace(/^Room\s+/i, "")
      .trim();
    const xL = roomX - roomW / 2;
    const xR = roomX + roomW / 2;
    const cfg = layoutCfg || {};

    // Raised anti-static floor inside the room
    const rf = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(roomW, roomD)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          map: _tileTex(false, roomW / 0.6, roomD / 0.6),
          roughness: 0.6,
          metalness: 0.2,
        }),
      ),
    );
    rf.rotation.x = -Math.PI / 2;
    rf.position.set(roomX, 0.006, roomCZ);
    scene.add(rf);

    // Walls: crisp architectural light slate-gray with dark anodized skirting & cyan accent trim
    const wallMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xd0d8e4,
        metalness: 0.02,
        roughness: 0.9,
      }),
    );
    const skirtMat = _trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5, metalness: 0.25 }),
    );
    const accentTrimMat = _trackMat(
      new THREE.MeshStandardMaterial({ color: 0x0ea5e9, emissive: 0x0284c7, emissiveIntensity: 0.3, roughness: 0.35 }),
    );
    const frameMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.72,
        roughness: 0.28,
      }),
    );
    const glassMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x7dd3fc,
        transparent: true,
        opacity: 0.22,
        metalness: 0.42,
        roughness: 0.06,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    const t2 = WALL_T / 2;

    _wallBox(
      wallMat,
      xL - t2,
      xL + t2,
      0,
      WALL_H,
      roomZMin - t2,
      roomZMax + t2,
    );
    _wallBox(
      wallMat,
      xR - t2,
      xR + t2,
      0,
      WALL_H,
      roomZMin - t2,
      roomZMax + t2,
    );
    _wallBox(wallMat, xL, xR, 0, WALL_H, roomZMin - t2, roomZMin + t2);
    _wallBox(skirtMat, xL + t2, xL + t2 + 0.014, 0, 0.12, roomZMin, roomZMax);
    _wallBox(skirtMat, xR - t2 - 0.014, xR - t2, 0, 0.12, roomZMin, roomZMax);
    _wallBox(skirtMat, xL, xR, 0, 0.12, roomZMin + t2, roomZMin + t2 + 0.014);
    _wallBox(accentTrimMat, xL + t2, xL + t2 + 0.01, 1.02, 1.045, roomZMin, roomZMax);
    _wallBox(accentTrimMat, xR - t2 - 0.01, xR - t2, 1.02, 1.045, roomZMin, roomZMax);
    _wallBox(accentTrimMat, xL, xR, 1.02, 1.045, roomZMin + t2, roomZMin + t2 + 0.01);

    // Front wall with a double door (entrance) at doorCX and observation window to its right
    const doorCX =
      typeof cfg.corridorDoorX === "number" ? cfg.corridorDoorX : roomX;
    const doorHalf = 0.7,
      doorH = 2.2;
    const fz0 = roomZMax - t2,
      fz1 = roomZMax + t2;
    _wallBox(wallMat, xL, doorCX - doorHalf, 0, WALL_H, fz0, fz1);
    _wallBox(
      wallMat,
      doorCX - doorHalf,
      doorCX + doorHalf,
      doorH,
      WALL_H,
      fz0,
      fz1,
    );
    const winX0 = doorCX + doorHalf + 0.9,
      winX1 = Math.min(xR - 0.4, winX0 + 1.6);
    if (winX1 - winX0 > 0.6) {
      _wallBox(wallMat, doorCX + doorHalf, winX0, 0, WALL_H, fz0, fz1);
      _wallBox(wallMat, winX0, winX1, 0, 1.0, fz0, fz1);
      _wallBox(wallMat, winX0, winX1, 2.1, WALL_H, fz0, fz1);
      _wallBox(wallMat, winX1, xR, 0, WALL_H, fz0, fz1);
      _wallBox(
        glassMat,
        winX0,
        winX1,
        1.0,
        2.1,
        roomZMax - 0.01,
        roomZMax + 0.01,
      );
      _wallBox(frameMat, winX0, winX1, 0.98, 1.02, fz0 - 0.01, fz1 + 0.01);
      _wallBox(frameMat, winX0, winX1, 2.08, 2.12, fz0 - 0.01, fz1 + 0.01);
    } else {
      _wallBox(wallMat, doorCX + doorHalf, xR, 0, WALL_H, fz0, fz1);
    }
    // Door frame + two open steel door leaves (swung inward) with vision panels
    _wallBox(
      frameMat,
      doorCX - doorHalf - 0.05,
      doorCX - doorHalf,
      0,
      doorH,
      fz0 - 0.01,
      fz1 + 0.01,
    );
    _wallBox(
      frameMat,
      doorCX + doorHalf,
      doorCX + doorHalf + 0.05,
      0,
      doorH,
      fz0 - 0.01,
      fz1 + 0.01,
    );
    _wallBox(
      frameMat,
      doorCX - doorHalf - 0.05,
      doorCX + doorHalf + 0.05,
      doorH,
      doorH + 0.05,
      fz0 - 0.01,
      fz1 + 0.01,
    );
    const leafMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x64748b,
        metalness: 0.55,
        roughness: 0.35,
      }),
    );
    [-1, 1].forEach((dir) => {
      const hinge = new THREE.Group();
      hinge.position.set(doorCX + dir * doorHalf, 0, roomZMax - t2);
      hinge.rotation.y = -dir * 1.25;
      const leaf = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(doorHalf - 0.02, doorH - 0.02, 0.045)),
        leafMat,
      );
      leaf.position.set(-dir * (doorHalf / 2), doorH / 2, 0);
      const vis = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.22, 0.6, 0.05)),
        glassMat,
      );
      vis.position.set(-dir * (doorHalf / 2), 1.5, 0);
      const handle = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.03, 0.25, 0.08)),
        frameMat,
      );
      handle.position.set(-dir * (doorHalf - 0.08), 1.05, 0);
      hinge.add(leaf, vis, handle);
      scene.add(hinge);
    });

    // Illuminated room name board above the door (room number only)
    const sign = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(2.1, 0.48, 0.05)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeSignTexture(roomKey.toUpperCase(), "", accentCss),
        }),
      ),
    );
    sign.position.set(doorCX, 2.72, roomZMax + t2 + 0.03);
    scene.add(sign);

    _buildFalseCeiling(roomX, roomW, roomZMin, roomZMax);
    _addCeilingTubelights(roomX, roomW, roomZMin, roomZMax);
    _buildRoomProps(roomX, roomW, roomZMin, roomZMax, roomNum, doorCX);

    // Room-specific HVAC & FULL right-side Glass Partition wall (Room 6233)
    if (roomNum === "6233" && cfg.isSingleLine) {
      // Full floor-to-ceiling, front-to-back Glass Partition on the RIGHT side (along X = cfg.glassX, Z: roomZMin..roomZMax)
      // dividing Entrance Room (left, 4 empty racks) and Inner Server Bay (right, active servers behind glass door)
      if (typeof cfg.glassX === "number") {
        const gx = cfg.glassX;
        const gDoorZ =
          typeof cfg.doorZ === "number" ? cfg.doorZ : roomZMax - 2.3;
        const pt2 = 0.05;
        const partDoorHalf = 0.85;
        const partDoorH = 2.35;
        const mullMat = _trackMat(
          new THREE.MeshStandardMaterial({
            color: 0x64748b,
            metalness: 0.78,
            roughness: 0.25,
          }),
        );
        const kickMat = _trackMat(
          new THREE.MeshStandardMaterial({
            color: 0x334155,
            metalness: 0.5,
            roughness: 0.5,
          }),
        );

        const zA = roomZMin + t2;
        const zB = roomZMax - t2;
        const dS = gDoorZ - partDoorHalf;
        const dE = gDoorZ + partDoorHalf;

        // Full glass partition panels from back wall (zA) to door (dS) and door (dE) to front wall (zB)
        _wallBox(kickMat, gx - pt2, gx + pt2, 0, 0.22, zA, dS);
        _wallBox(kickMat, gx - pt2, gx + pt2, 0, 0.22, dE, zB);
        _wallBox(glassMat, gx - 0.012, gx + 0.012, 0.22, WALL_H - 0.12, zA, dS);
        _wallBox(glassMat, gx - 0.012, gx + 0.012, 0.22, WALL_H - 0.12, dE, zB);
        _wallBox(
          glassMat,
          gx - 0.012,
          gx + 0.012,
          partDoorH,
          WALL_H - 0.12,
          dS,
          dE,
        );
        _wallBox(mullMat, gx - pt2, gx + pt2, WALL_H - 0.12, WALL_H, zA, zB);
        _wallBox(
          mullMat,
          gx - pt2,
          gx + pt2,
          partDoorH,
          partDoorH + 0.06,
          dS - 0.04,
          dE + 0.04,
        );
        for (let mz = zA; mz <= dS; mz += 2.2) {
          _wallBox(
            mullMat,
            gx - pt2,
            gx + pt2,
            0,
            WALL_H,
            mz - 0.035,
            mz + 0.035,
          );
        }
        [dS, dE, zB].forEach((mz) => {
          _wallBox(
            mullMat,
            gx - pt2,
            gx + pt2,
            0,
            WALL_H,
            mz - 0.035,
            mz + 0.035,
          );
        });

        // Open double glass partition doors swinging East (+X) into the inner Server Room
        [-1, 1].forEach((dir) => {
          const ph = new THREE.Group();
          ph.position.set(gx + pt2, 0, gDoorZ + dir * partDoorHalf);
          ph.rotation.y = dir * 1.25;
          const pLeaf = new THREE.Mesh(
            _trackGeo(
              new THREE.BoxGeometry(
                0.035,
                partDoorH - 0.03,
                partDoorHalf - 0.02,
              ),
            ),
            glassMat,
          );
          pLeaf.position.set(0, partDoorH / 2, -dir * (partDoorHalf / 2));
          const pHdl = new THREE.Mesh(
            _trackGeo(new THREE.BoxGeometry(0.07, 0.28, 0.03)),
            mullMat,
          );
          pHdl.position.set(0, 1.05, -dir * (partDoorHalf - 0.09));
          ph.add(pLeaf, pHdl);
          scene.add(ph);
        });

        const pSign = new THREE.Mesh(
          _trackGeo(new THREE.PlaneGeometry(2.0, 0.36)),
          _trackMat(
            new THREE.MeshBasicMaterial({
              map: _makeSignTexture("6233 SERVER BAY", "", "#38bdf8"),
              side: THREE.DoubleSide,
            }),
          ),
        );
        pSign.rotation.y = -Math.PI / 2;
        pSign.position.set(gx - pt2 - 0.02, 2.66, gDoorZ);
        scene.add(pSign);
      }
      if (typeof cfg.aisleZ === "number") {
        _buildCentralizedCeilingAC(
          cfg.aisleZ,
          (cfg.glassX || 0) + 0.8,
          xR - 0.6,
          true,
        );
      } else {
        _buildCentralizedCeilingAC(
          cfg.aisleX || roomX + 4.4,
          roomZMin + 0.4,
          roomZMax - 0.4,
          false,
        );
      }
      (cfg.towers || []).forEach((t) =>
        _buildTowerAC(t.x, t.z, t.rot, t.label),
      );
    } else if (roomNum === "6238") {
      const y = WALL_H - 0.55;
      const off = t2 + 0.12;
      _buildSplitAC(
        xL + off,
        y,
        roomZMin + roomD * 0.28,
        Math.PI / 2,
        "SPLIT AC-1",
      );
      _buildSplitAC(
        xR - off,
        y,
        roomZMin + roomD * 0.28,
        -Math.PI / 2,
        "SPLIT AC-2",
      );
      _buildSplitAC(
        xR - off,
        y,
        roomZMin + roomD * 0.68,
        -Math.PI / 2,
        "SPLIT AC-3",
      );
      _buildSplitAC(
        Math.max(roomX + 1.6, xR - 1.4),
        y,
        roomZMax - off,
        Math.PI,
        "SPLIT AC-4",
      );
    }
  }

  // Empty or 3rd-party cabinets drawn on the floor plan (not managed by ITAM)
  function _buildForeignRack(cfg, x, z, rotY) {
    const isEmpty = cfg.type === "empty";
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY;
    const body = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(RACK_W, RACK_H, RACK_D)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          color: isEmpty ? 0x1f2937 : 0x3f4652,
          metalness: 0.55,
          roughness: 0.45,
          transparent: isEmpty,
          opacity: isEmpty ? 0.6 : 1,
        }),
      ),
    );
    body.position.y = RACK_H / 2;
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 512;
    const k = c.getContext("2d");
    k.fillStyle = isEmpty ? "#0b1120" : "#1e293b";
    k.fillRect(0, 0, 128, 512);
    k.strokeStyle = isEmpty ? "#334155" : "#475569";
    k.lineWidth = 6;
    if (!isEmpty)
      for (let i = -512; i < 512; i += 22) {
        k.beginPath();
        k.moveTo(i, 0);
        k.lineTo(i + 512, 512);
        k.stroke();
      }
    k.setLineDash([10, 8]);
    k.strokeRect(5, 5, 118, 502);
    k.fillStyle = "rgba(15,23,42,0.85)";
    k.fillRect(8, 200, 112, 90);
    k.fillStyle = "#e2e8f0";
    k.font = "bold 34px monospace";
    k.textAlign = "center";
    k.fillText(cfg.name, 64, 240);
    k.fillStyle = "#94a3b8";
    k.font = "bold 16px monospace";
    k.fillText(isEmpty ? "EMPTY" : "3RD-PARTY", 64, 272);
    const tex = _trackTex(new THREE.CanvasTexture(c));
    const front = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(RACK_W - 0.04, RACK_H - 0.1)),
      _trackMat(new THREE.MeshBasicMaterial({ map: tex })),
    );
    front.position.set(0, RACK_H / 2, RACK_D / 2 + 0.004);
    const signMesh = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(RACK_W - 0.04, 0.23, 0.045)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeSignTexture(
            cfg.name || "RACK",
            isEmpty ? "EMPTY CABINET" : "3RD-PARTY",
            isEmpty ? "#64748b" : "#f59e0b",
          ),
        }),
      ),
    );
    signMesh.position.set(0, RACK_H + 0.13, RACK_D / 2 - 0.03);
    g.add(body, front, signMesh);
    scene.add(g);
  }

  function _buildEmptyRackCabinet(x, z, rotY, label) {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY || 0;

    const frameMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        metalness: 0.72,
        roughness: 0.34,
      }),
    );
    const meshMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        metalness: 0.4,
        roughness: 0.6,
        transparent: true,
        opacity: 0.85,
      }),
    );
    const railMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.8,
        roughness: 0.3,
      }),
    );

    const postGeo = _trackGeo(new THREE.BoxGeometry(0.05, RACK_H, 0.05));
    [
      [-RACK_W / 2 + 0.025, -RACK_D / 2 + 0.025],
      [RACK_W / 2 - 0.025, -RACK_D / 2 + 0.025],
      [-RACK_W / 2 + 0.025, RACK_D / 2 - 0.025],
      [RACK_W / 2 - 0.025, RACK_D / 2 - 0.025],
    ].forEach(([px, pz]) => {
      const post = new THREE.Mesh(postGeo, frameMat);
      post.position.set(px, RACK_H / 2, pz);
      g.add(post);
    });

    // Top & bottom cabinet plates
    const plateGeo = _trackGeo(new THREE.BoxGeometry(RACK_W, 0.045, RACK_D));
    const bot = new THREE.Mesh(plateGeo, frameMat);
    bot.position.y = 0.0225;
    const top = new THREE.Mesh(plateGeo, frameMat);
    top.position.y = RACK_H - 0.0225;
    g.add(bot, top);

    // Side perforated panels (front/rear open so user clearly sees empty interior bays!)
    const sideGeo = _trackGeo(
      new THREE.BoxGeometry(0.02, RACK_H - 0.1, RACK_D - 0.08),
    );
    [-RACK_W / 2 + 0.015, RACK_W / 2 - 0.015].forEach((sx) => {
      const sp = new THREE.Mesh(sideGeo, meshMat);
      sp.position.set(sx, RACK_H / 2, 0);
      g.add(sp);
    });

    // Interior empty horizontal cage nuts/rails every 6U
    const shelfGeo = _trackGeo(
      new THREE.BoxGeometry(RACK_W - 0.12, 0.012, 0.025),
    );
    for (let u = 6; u < MAX_U; u += 6) {
      const sh = new THREE.Mesh(shelfGeo, railMat);
      sh.position.set(0, U_BASE_Y + u * U_HEIGHT, RACK_D / 2 - 0.1);
      g.add(sh);
    }

    const header = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(RACK_W * 0.94, 0.2)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeSignTexture(label, "0/42U · EMPTY RACK", "#64748b"),
        }),
      ),
    );
    header.position.set(0, RACK_H + 0.13, RACK_D / 2 + 0.01);
    g.add(header);
    scene.add(g);
  }

  function _buildButterflyTablePod(x, z, rotY, screenTexs, workerCfgs) {
    // CAD double-Y (>───<) workstation cluster pod matching 6237 layout diagram + active seated users
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY || 0;

    const partMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.65,
        metalness: 0.2,
      }),
    );
    const trimMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        roughness: 0.35,
        metalness: 0.7,
      }),
    );
    const topMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x475569,
        roughness: 0.45,
        metalness: 0.25,
      }),
    );
    const chairMat = _trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.7 }),
    );
    const frameMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        roughness: 0.4,
        metalness: 0.7,
      }),
    );

    const pH = 1.12,
      spineL = 1.5,
      armL = 1.05,
      ang = 0.66; // ~38 deg Y-flare matching CAD drawing

    const addPanel = (cx, cz, len, yawA) => {
      const pg = new THREE.Group();
      pg.position.set(cx, 0, cz);
      pg.rotation.y = yawA;
      const body = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(len, pH, 0.055)),
        partMat,
      );
      body.position.y = pH / 2;
      const cap1 = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(len, 0.03, 0.016)),
        trimMat,
      );
      cap1.position.set(0, pH + 0.015, 0.024);
      const cap2 = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(len, 0.03, 0.016)),
        trimMat,
      );
      cap2.position.set(0, pH + 0.015, -0.024);
      pg.add(body, cap1, cap2);
      g.add(pg);
    };

    // Central horizontal spine + 4 angled Y-wings (>───<)
    addPanel(0, 0, spineL, 0);
    [-1, 1].forEach((sx) => {
      [-1, 1].forEach((sz) => {
        const yawA = -sx * sz * ang;
        const cx = sx * (spineL / 2 + (armL / 2) * Math.cos(ang));
        const cz = sz * (armL / 2) * Math.sin(ang);
        addPanel(cx, cz, armL, yawA);
      });
    });

    const texList =
      Array.isArray(screenTexs) && screenTexs.length ? screenTexs : null;
    const workersList =
      workerCfgs && typeof workerCfgs === "object" ? workerCfgs : null; // array or {seatIdx: cfg}
    const slabH = 0.74;
    const ledMat = _trackMat(new THREE.MeshBasicMaterial({ color: 0x22d3ee }));
    const pantsMat = _trackMat(
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.8 }),
    );

    const addDeskBay = (bx, bz, w, d, ry, idx) => {
      const dg = new THREE.Group();
      dg.position.set(bx, 0, bz);
      dg.rotation.y = ry;
      const slab = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(w, 0.035, d)),
        topMat,
      );
      slab.position.y = slabH;
      const leg1 = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.04, slabH, 0.04)),
        trimMat,
      );
      leg1.position.set(-w / 2 + 0.08, slabH / 2, d / 2 - 0.06);
      const leg2 = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.04, slabH, 0.04)),
        trimMat,
      );
      leg2.position.set(w / 2 - 0.08, slabH / 2, d / 2 - 0.06);
      const scrMat = texList
        ? _trackMat(
            new THREE.MeshBasicMaterial({ map: texList[idx % texList.length] }),
          )
        : frameMat;
      const monBezel = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.54, 0.3, 0.024)),
        frameMat,
      );
      monBezel.position.set(0, slabH + 0.22, -d / 2 + 0.14);
      const monScr = new THREE.Mesh(
        _trackGeo(new THREE.PlaneGeometry(0.5, 0.26)),
        scrMat,
      );
      monScr.position.set(0, slabH + 0.22, -d / 2 + 0.155);
      const kb = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.36, 0.015, 0.12)),
        frameMat,
      );
      kb.position.set(0, slabH + 0.025, 0.08);
      const tower = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.16, 0.36, 0.36)),
        frameMat,
      );
      tower.position.set(w / 2 - 0.12, slabH + 0.18, -0.02);
      const led = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.012, 0.07, 0.01)),
        ledMat,
      );
      led.position.set(w / 2 - 0.12, slabH + 0.28, 0.165);

      const chairZ = d / 2 + 0.36;
      const base = new THREE.Mesh(
        _trackGeo(new THREE.CylinderGeometry(0.22, 0.22, 0.025, 10)),
        frameMat,
      );
      base.position.set(0, 0.04, chairZ);
      const stem = new THREE.Mesh(
        _trackGeo(new THREE.CylinderGeometry(0.022, 0.022, 0.4, 8)),
        frameMat,
      );
      stem.position.set(0, 0.24, chairZ);
      const chSeat = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.42, 0.06, 0.4)),
        chairMat,
      );
      chSeat.position.set(0, 0.46, chairZ);
      const chBack = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.4, 0.46, 0.05)),
        chairMat,
      );
      chBack.position.set(0, 0.74, chairZ + 0.18);
      dg.add(
        slab,
        leg1,
        leg2,
        monBezel,
        monScr,
        kb,
        tower,
        led,
        base,
        stem,
        chSeat,
        chBack,
      );

      if (workersList && workersList[idx]) {
        const wc = workersList[idx];
        const shirtMat = _trackMat(
          new THREE.MeshStandardMaterial({
            color: wc.shirt || 0x2563eb,
            roughness: 0.75,
          }),
        );
        const skinMat = _trackMat(
          new THREE.MeshStandardMaterial({
            color: wc.skin || 0xd4a373,
            roughness: 0.65,
          }),
        );
        const hairMat = _trackMat(
          new THREE.MeshStandardMaterial({
            color: wc.hair || 0x171717,
            roughness: 0.8,
          }),
        );
        [-0.09, 0.09].forEach((lx) => {
          const thigh = new THREE.Mesh(
            _trackGeo(new THREE.BoxGeometry(0.13, 0.1, 0.38)),
            pantsMat,
          );
          thigh.position.set(lx, 0.53, chairZ - 0.12);
          const shin = new THREE.Mesh(
            _trackGeo(new THREE.BoxGeometry(0.11, 0.4, 0.11)),
            pantsMat,
          );
          shin.position.set(lx, 0.25, chairZ - 0.27);
          dg.add(thigh, shin);
        });
        const torso = new THREE.Mesh(
          _trackGeo(new THREE.BoxGeometry(0.34, 0.46, 0.19)),
          shirtMat,
        );
        torso.position.set(0, 0.8, chairZ - 0.02);
        torso.rotation.x = -0.1;
        const headGrp = new THREE.Group();
        headGrp.position.set(0, 1.12, chairZ - 0.06);
        const head = new THREE.Mesh(
          _trackGeo(new THREE.SphereGeometry(0.1, 12, 10)),
          skinMat,
        );
        const hair = new THREE.Mesh(
          _trackGeo(
            new THREE.SphereGeometry(
              0.105,
              12,
              8,
              0,
              Math.PI * 2,
              0,
              Math.PI * 0.58,
            ),
          ),
          hairMat,
        );
        hair.position.y = 0.012;
        hair.rotation.x = -0.15;
        headGrp.add(head, hair);
        const makeArm = (sideX) => {
          const armGrp = new THREE.Group();
          armGrp.position.set(sideX * 0.2, 0.96, chairZ - 0.06);
          const upper = new THREE.Mesh(
            _trackGeo(new THREE.BoxGeometry(0.08, 0.22, 0.085)),
            shirtMat,
          );
          upper.position.set(0, -0.09, -0.05);
          upper.rotation.x = 0.38;
          const fore = new THREE.Mesh(
            _trackGeo(new THREE.BoxGeometry(0.07, 0.075, 0.24)),
            skinMat,
          );
          fore.position.set(0, -0.17, -0.19);
          armGrp.add(upper, fore);
          dg.add(armGrp);
          return armGrp;
        };
        const leftArm = makeArm(-1);
        const rightArm = makeArm(1);
        dg.add(torso, headGrp);
        labWorkerAnims.push({
          headGrp,
          leftArm,
          rightArm,
          phase: Number(wc.phase || 0) + idx * 0.85,
        });
      }
      g.add(dg);
    };

    // 6 ergonomic workstation bays around the >───< CAD structure
    addDeskBay(0, -0.34, 1.32, 0.58, Math.PI, 0);
    addDeskBay(0, 0.34, 1.32, 0.58, 0, 1);
    addDeskBay(-1.12, -0.34, 0.92, 0.52, Math.PI - 0.58, 2);
    addDeskBay(1.12, -0.34, 0.92, 0.52, -Math.PI + 0.58, 3);
    addDeskBay(-1.12, 0.34, 0.92, 0.52, 0.58, 4);
    addDeskBay(1.12, 0.34, 0.92, 0.52, -0.58, 5);

    scene.add(g);
  }

  function _makeWorkstationScreenTex(themeIdx) {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 288;
    const g = c.getContext("2d");
    const palettes = [
      {
        bg: "#081224",
        accent: "#22d3ee",
        bar: "#10b981",
        tag: "TERMINAL & TELEMETRY",
      },
      {
        bg: "#091826",
        accent: "#38bdf8",
        bar: "#a855f7",
        tag: "GIS RASTER ANALYSIS",
      },
      {
        bg: "#100c22",
        accent: "#c084fc",
        bar: "#22d3ee",
        tag: "MODEL TRAINING & GPU",
      },
      {
        bg: "#071718",
        accent: "#34d399",
        bar: "#f59e0b",
        tag: "CODE IDE & TOPOLOGY",
      },
    ];
    const p = palettes[themeIdx % palettes.length];
    g.fillStyle = p.bg;
    g.fillRect(0, 0, c.width, c.height);
    // Title bar
    g.fillStyle = "#1e293b";
    g.fillRect(0, 0, c.width, 28);
    g.fillStyle = p.accent;
    g.font = "bold 14px ui-monospace, monospace";
    g.fillText(p.tag, 14, 19);
    // Sidebar + dashboard panels
    g.fillStyle = "rgba(30,41,59,0.75)";
    g.fillRect(14, 42, 118, 232);
    g.fillRect(144, 42, 352, 128);
    g.fillRect(144, 182, 352, 92);
    // Animated-looking metric lines/bars
    for (let i = 0; i < 6; i++) {
      g.fillStyle = i % 2 === 0 ? p.accent : p.bar;
      g.fillRect(24, 58 + i * 32, 48 + ((i * 23 + themeIdx * 17) % 50), 10);
    }
    g.strokeStyle = p.accent;
    g.lineWidth = 3;
    g.beginPath();
    for (let x = 160; x <= 480; x += 24) {
      const y = 135 - Math.abs(Math.sin(x * 0.04 + themeIdx)) * 68;
      if (x === 160) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
    g.fillStyle = "#cbd5e1";
    g.font = "12px ui-monospace, monospace";
    for (let r = 0; r < 3; r++) {
      g.fillText(
        `[OK] worker-node-${r + 1} sync 0.4ms active`,
        158,
        206 + r * 24,
      );
    }
    return _trackTex(new THREE.CanvasTexture(c));
  }

  function _buildLabExitAndCorridor(
    frontCorridorZ,
    labDoorZ,
    corLeftWallX,
    r6233W,
    r6238DoorX,
  ) {
    const t2 = WALL_T / 2;
    const wallMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xb7bec7,
        metalness: 0.0,
        roughness: 0.95,
      }),
    );
    const frameMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.7,
        roughness: 0.3,
      }),
    );
    const glassMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xbae6fd,
        transparent: true,
        opacity: 0.26,
        metalness: 0.4,
        roughness: 0.08,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );

    // 1. North corridor wall extending left from Room 6233 to cover the straight hallway past Room 6238
    const r6233LeftX = -r6233W / 2;
    if (corLeftWallX < r6233LeftX - 0.05) {
      _wallBox(
        wallMat,
        corLeftWallX,
        r6233LeftX,
        0,
        WALL_H,
        frontCorridorZ - t2,
        frontCorridorZ + t2,
      );
    }
    // West corridor end wall closing the left hallway cleanly at corLeftWallX
    _wallBox(
      wallMat,
      corLeftWallX - t2,
      corLeftWallX + t2,
      0,
      WALL_H,
      frontCorridorZ - t2,
      labDoorZ + t2,
    );

    // 2. Spacious LAB 6237 Engineering Bay (in ONE line beside Room 6238 on South +Z side)
    // Layout matching CAD floor plan: 2 horizontal >───< workstation pods on left + 1 vertical >───< pod on right
    const labLeftX = -2.4;
    const labRightX = 9.4; // 11.8m wide engineering workstation lab
    const labBackZ = labDoorZ + 9.6; // 9.6m deep lab
    const labW = labRightX - labLeftX;
    const labCX = (labLeftX + labRightX) / 2;
    const doorHalf = 0.85;
    const doorH = 2.3;
    const fz0 = labDoorZ - t2;
    const fz1 = labDoorZ + t2;
    _wallBox(wallMat, labLeftX, -doorHalf, 0, WALL_H, fz0, fz1);
    _wallBox(wallMat, doorHalf, labRightX, 0, WALL_H, fz0, fz1);
    _wallBox(wallMat, -doorHalf, doorHalf, doorH, WALL_H, fz0, fz1);
    _wallBox(
      wallMat,
      labLeftX - t2,
      labLeftX + t2,
      0,
      WALL_H,
      labDoorZ,
      labBackZ,
    );
    _wallBox(
      wallMat,
      labRightX - t2,
      labRightX + t2,
      0,
      WALL_H,
      labDoorZ,
      labBackZ,
    );
    _wallBox(
      wallMat,
      labLeftX,
      labRightX,
      0,
      WALL_H,
      labBackZ - t2,
      labBackZ + t2,
    );

    // Lab 6237 doorway frame & open double glass doors
    _wallBox(
      frameMat,
      -doorHalf - 0.05,
      -doorHalf,
      0,
      doorH,
      fz0 - 0.01,
      fz1 + 0.01,
    );
    _wallBox(
      frameMat,
      doorHalf,
      doorHalf + 0.05,
      0,
      doorH,
      fz0 - 0.01,
      fz1 + 0.01,
    );
    _wallBox(
      frameMat,
      -doorHalf - 0.05,
      doorHalf + 0.05,
      doorH,
      doorH + 0.05,
      fz0 - 0.01,
      fz1 + 0.01,
    );
    [-1, 1].forEach((dir) => {
      const hinge = new THREE.Group();
      hinge.position.set(dir * doorHalf, 0, labDoorZ + t2);
      hinge.rotation.y = dir * 1.3;
      const leaf = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(doorHalf - 0.02, doorH - 0.02, 0.04)),
        glassMat,
      );
      leaf.position.set(-dir * (doorHalf / 2), doorH / 2, 0);
      hinge.add(leaf);
      scene.add(hinge);
    });

    // Raised bright tech tile floor, false ceiling, tubelights & 2 Split ACs inside Lab 6237
    const labFloor = new THREE.Mesh(
      _trackGeo(
        new THREE.PlaneGeometry(labW - 0.14, labBackZ - labDoorZ - 0.14),
      ),
      _trackMat(
        new THREE.MeshStandardMaterial({
          map: _tileTex(false, labW / 0.6, (labBackZ - labDoorZ) / 0.6),
          color: 0xe2e8f0,
          roughness: 0.52,
          metalness: 0.18,
        }),
      ),
    );
    labFloor.rotation.x = -Math.PI / 2;
    labFloor.position.set(labCX, 0.007, (labDoorZ + labBackZ) / 2);
    scene.add(labFloor);
    _buildFalseCeiling(labCX, labW, labDoorZ, labBackZ);
    _addCeilingTubelights(labCX, labW, labDoorZ, labBackZ);
    _buildSplitAC(
      labRightX - t2 - 0.12,
      WALL_H - 0.55,
      labDoorZ + 2.6,
      -Math.PI / 2,
      "6237 AC-1",
    );
    _buildSplitAC(
      labRightX - t2 - 0.12,
      WALL_H - 0.55,
      labDoorZ + 6.8,
      -Math.PI / 2,
      "6237 AC-2",
    );

    // Large Wall Operations Display + Whiteboard at back of Lab 6237 (facing North -Z toward doorway)
    const wallTv = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(3.4, 1.35, 0.06)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeSignTexture(
            "LAB 6237 WORKSTATIONS",
            "CLUSTER OPS · GIT · AI · MONITORING",
            "#22d3ee",
          ),
        }),
      ),
    );
    wallTv.position.set(labCX, 2.05, labBackZ - t2 - 0.04);
    wallTv.rotation.y = Math.PI;
    scene.add(wallTv);

    // Populate Lab 6237 with the exact 3 CAD (>───<) Workstation Cluster Pods (same tables) + 7 active engineers
    const screenTexs = [0, 1, 2, 3].map((idx) =>
      _makeWorkstationScreenTex(idx),
    );
    const workers = [
      { shirt: 0x2563eb, skin: 0xd4a373, hair: 0x171717, phase: 0.0 },
      { shirt: 0x059669, skin: 0xc68b59, hair: 0x292524, phase: 1.1 },
      { shirt: 0x7c3aed, skin: 0xe0ac69, hair: 0x111827, phase: 2.3 },
      { shirt: 0xd97706, skin: 0xd4a373, hair: 0x3f2316, phase: 3.4 },
      { shirt: 0x0284c7, skin: 0xf1c27d, hair: 0x1f2937, phase: 4.2 },
      { shirt: 0xdb2777, skin: 0xc68b59, hair: 0x09090b, phase: 5.5 },
      { shirt: 0x4f46e5, skin: 0xd4a373, hair: 0x27272a, phase: 0.7 },
    ];
    _buildButterflyTablePod(1.75, labDoorZ + 3.0, 0, screenTexs, {
      0: workers[0],
      5: workers[1],
    });
    _buildButterflyTablePod(1.75, labDoorZ + 6.9, 0, screenTexs, {
      1: workers[2],
      2: workers[3],
    });
    _buildButterflyTablePod(6.45, labDoorZ + 4.95, Math.PI / 2, screenTexs, {
      0: workers[4],
      3: workers[5],
      4: workers[6],
    });

    // Clean room number signboards above Lab 6237 exit ("LAB 6237")
    const labSignTex = _makeSignTexture("LAB 6237", "", "#10b981");
    [labDoorZ - t2 - 0.03, labDoorZ + t2 + 0.03].forEach((sz, idx) => {
      const sign = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(2.1, 0.48, 0.05)),
        _trackMat(new THREE.MeshBasicMaterial({ map: labSignTex })),
      );
      sign.position.set(0, 2.82, sz);
      if (idx === 0) sign.rotation.y = Math.PI;
      scene.add(sign);
    });

    // Subtle corridor directional sign visible on exit from Lab 6237
    const corSign = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(2.4, 0.44, 0.05)),
      _trackMat(
        new THREE.MeshBasicMaterial({
          map: _makeSignTexture("← ROOM 6238", "↑ ROOM 6233", "#38bdf8"),
        }),
      ),
    );
    corSign.position.set(-2.3, 2.78, frontCorridorZ + 0.45);
    corSign.rotation.y = 0.25;
    scene.add(corSign);
    ceilingItems.push(corSign);

    // Glowing corridor path guides: Lab 6237 -> Room 6233 (ahead) & 5-10 steps left -> Room 6238
    const pathMat = _trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.16,
        side: THREE.DoubleSide,
      }),
    );
    const straightPath = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(1.15, labDoorZ - frontCorridorZ + 0.6)),
      pathMat,
    );
    straightPath.rotation.x = -Math.PI / 2;
    straightPath.position.set(0, 0.01, (frontCorridorZ + labDoorZ) / 2);
    scene.add(straightPath);

    const corZ = (frontCorridorZ + labDoorZ) / 2;
    const targetX = typeof r6238DoorX === "number" ? r6238DoorX : -7.8;
    const leftWalkLen = Math.abs(targetX);
    const leftPath = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(leftWalkLen, 1.05)),
      pathMat,
    );
    leftPath.rotation.x = -Math.PI / 2;
    leftPath.position.set(targetX / 2, 0.011, corZ);
    scene.add(leftPath);

    // Entry spur turning left-back into Room 6238's door on the same side as Lab 6237
    const entrySpur = new THREE.Mesh(
      _trackGeo(new THREE.PlaneGeometry(1.15, labDoorZ - corZ + 0.6)),
      pathMat,
    );
    entrySpur.rotation.x = -Math.PI / 2;
    entrySpur.position.set(targetX, 0.011, (corZ + labDoorZ) / 2);
    scene.add(entrySpur);

    // Step markers (~0.85m/step) along the corridor walk to Room 6238
    const stepMat = _trackMat(
      new THREE.MeshBasicMaterial({
        color: 0x22d3ee,
        transparent: true,
        opacity: 0.55,
        side: THREE.DoubleSide,
      }),
    );
    const stepsCount = Math.max(
      5,
      Math.min(10, Math.round(leftWalkLen / 0.85)),
    );
    for (let s = 1; s < stepsCount; s++) {
      const sx = -(s / stepsCount) * leftWalkLen;
      const tick = new THREE.Mesh(
        _trackGeo(new THREE.PlaneGeometry(0.14, 0.46)),
        stepMat,
      );
      tick.rotation.x = -Math.PI / 2;
      tick.position.set(sx, 0.013, corZ);
      scene.add(tick);
    }
  }

  function _cableTray(x, z, lenX, lenZ) {
    // Galvanized ladder-style overhead cable tray
    const mat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xa8b0ba,
        metalness: 0.8,
        roughness: 0.3,
      }),
    );
    const w = 0.3;
    const alongX = lenX > lenZ;
    const L = Math.max(lenX, lenZ);
    const y = RACK_H + 0.2;
    [-1, 1].forEach((s) => {
      const rail = new THREE.Mesh(
        _trackGeo(
          alongX
            ? new THREE.BoxGeometry(L, 0.06, 0.015)
            : new THREE.BoxGeometry(0.015, 0.06, L),
        ),
        mat,
      );
      rail.position.set(
        x + (alongX ? 0 : (s * w) / 2),
        y,
        z + (alongX ? (s * w) / 2 : 0),
      );
      scene.add(rail);
    });
    const rungs = Math.max(2, Math.floor(L / 0.3));
    const rungGeo = _trackGeo(
      alongX
        ? new THREE.BoxGeometry(0.02, 0.012, w)
        : new THREE.BoxGeometry(w, 0.012, 0.02),
    );
    for (let i = 0; i <= rungs; i++) {
      const r = new THREE.Mesh(rungGeo, mat);
      const o = -L / 2 + (i * L) / rungs;
      r.position.set(x + (alongX ? o : 0), y - 0.025, z + (alongX ? 0 : o));
      scene.add(r);
    }
    // ceiling drop rods
    [-L / 2 + 0.1, L / 2 - 0.1].forEach((o) => {
      const rod = new THREE.Mesh(
        _trackGeo(new THREE.CylinderGeometry(0.006, 0.006, WALL_H - y, 6)),
        mat,
      );
      rod.position.set(
        x + (alongX ? o : 0),
        (WALL_H + y) / 2,
        z + (alongX ? 0 : o),
      );
      scene.add(rod);
    });
  }

  function _placeAssetsInRack(rackAssets, coolerU) {
    // Matches ITAM DigitalTwinManager._allocateRackSlots:
    // - Filter to Deployed assets
    // - Reserve bottom coolerU slots (8U in Room 6233) and auto-offset <= coolerU positions upward
    // - Place explicit U slots first, then NETWORK top-down from U42, others bottom-up from coolerU+1
    const cU = Number(coolerU || 0);
    const active = (rackAssets || []).filter(_isDeployedAsset);
    const occupied = new Set();
    for (let u = 1; u <= cU; u++) occupied.add(u);

    const rawStarts = active
      .map((a) => parseInt(a.start_u_position ?? a.rack_u_position, 10))
      .filter((n) => !isNaN(n) && n >= 1);
    const needsCoolerOffset =
      cU > 0 && rawStarts.length > 0 && Math.min(...rawStarts) <= cU;

    const placed = [];
    const unplaced = [];

    active.forEach((a) => {
      const uH = _inferUHeight(a);
      const rawU = parseInt(a.start_u_position ?? a.rack_u_position, 10);
      if (!isNaN(rawU) && rawU >= 1) {
        let uStart = rawU + (needsCoolerOffset ? cU : 0);
        if (uStart + uH - 1 > MAX_U) uStart = MAX_U - uH + 1;
        if (uStart > cU && uStart + uH - 1 <= MAX_U) {
          let collides = false;
          for (let u = uStart; u < uStart + uH; u++) {
            if (occupied.has(u)) {
              collides = true;
              break;
            }
          }
          if (!collides) {
            for (let u = uStart; u < uStart + uH; u++) occupied.add(u);
            placed.push({ asset: a, uStart, uHeight: uH, autoPlaced: false });
            return;
          }
        }
      }
      unplaced.push({ asset: a, uHeight: uH });
    });

    const switches = unplaced.filter((x) =>
      String(x.asset.asset_type || "")
        .toLowerCase()
        .includes("network"),
    );
    const others = unplaced.filter(
      (x) =>
        !String(x.asset.asset_type || "")
          .toLowerCase()
          .includes("network"),
    );

    let topCursor = MAX_U;
    switches.forEach((item) => {
      while (topCursor - item.uHeight + 1 > cU) {
        const uStart = topCursor - item.uHeight + 1;
        let fits = true;
        for (let u = uStart; u <= topCursor; u++) {
          if (occupied.has(u)) {
            fits = false;
            break;
          }
        }
        if (fits) {
          for (let u = uStart; u <= topCursor; u++) occupied.add(u);
          placed.push({
            asset: item.asset,
            uStart,
            uHeight: item.uHeight,
            autoPlaced: true,
          });
          topCursor = uStart - 1;
          return;
        }
        topCursor--;
      }
      others.push(item);
    });

    let botCursor = cU + 1;
    others.forEach((item) => {
      while (botCursor + item.uHeight - 1 <= MAX_U) {
        const topU = botCursor + item.uHeight - 1;
        let fits = true;
        for (let u = botCursor; u <= topU; u++) {
          if (occupied.has(u)) {
            fits = false;
            break;
          }
        }
        if (fits) {
          for (let u = botCursor; u <= topU; u++) occupied.add(u);
          placed.push({
            asset: item.asset,
            uStart: botCursor,
            uHeight: item.uHeight,
            autoPlaced: true,
          });
          botCursor = topU + 1;
          return;
        }
        botCursor++;
      }
    });

    return { placed, usedU: Math.max(0, occupied.size - cU) };
  }

  function _buildRackCabinet(
    rackObj,
    posX,
    posZ,
    facingRotY,
    ctx,
    assetAnchorMap,
    coolerU = 0,
  ) {
    const rackName = String(rackObj.rack || "Rack");
    const rackGroup = new THREE.Group();
    rackGroup.position.set(posX, 0, posZ);
    rackGroup.rotation.y = facingRotY;

    const bodyMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x111a2e,
        metalness: 0.78,
        roughness: 0.28,
      }),
    );
    const railBezelMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.85,
        roughness: 0.24,
      }),
    );
    [-1, 1].forEach((side) => {
      const bezel = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.016, RACK_H - 0.12, 0.022)),
        railBezelMat,
      );
      bezel.position.set(side * (RACK_W / 2 - 0.008), RACK_H / 2, RACK_D / 2 + 0.004);
      rackGroup.add(bezel);
    });
    // Open rear frame pillars + crossbars instead of solid back slab so rear cables & ports stay visible
    [-1, 1].forEach((side) => {
      const rearPost = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.045, RACK_H, 0.045)),
        bodyMat,
      );
      rearPost.position.set(
        side * (RACK_W / 2 - 0.025),
        RACK_H / 2,
        -RACK_D / 2 + 0.025,
      );
      rackGroup.add(rearPost);
    });

    [-1, 1].forEach((side) => {
      const sp = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.035, RACK_H, RACK_D)),
        bodyMat,
      );
      sp.position.set(side * (RACK_W / 2 - 0.0175), RACK_H / 2, 0);
      rackGroup.add(sp);
    });

    const topCap = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(RACK_W, 0.09, RACK_D)),
      bodyMat,
    );
    topCap.position.set(0, RACK_H - 0.045, 0);
    rackGroup.add(topCap);

    const plinth = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(RACK_W, 0.12, RACK_D)),
      bodyMat,
    );
    plinth.position.set(0, 0.06, 0);
    rackGroup.add(plinth);

    const edges = new THREE.LineSegments(
      _trackGeo(
        new THREE.EdgesGeometry(
          new THREE.BoxGeometry(RACK_W + 0.01, RACK_H + 0.01, RACK_D + 0.01),
        ),
      ),
      _trackMat(
        new THREE.LineBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.65,
        }),
      ),
    );
    edges.position.set(0, RACK_H / 2, 0);
    rackGroup.add(edges);

    // Vertical U-ruler strips (WIDE, crisp U01..U42 numbers on front left/right & rear!)
    const rulerTex = _makeURulerTexture();
    const rulerMat = _trackMat(new THREE.MeshBasicMaterial({ map: rulerTex }));
    const rulerGeo = _trackGeo(
      new THREE.PlaneGeometry(0.068, MAX_U * U_HEIGHT),
    );
    const frontRulerL = new THREE.Mesh(rulerGeo, rulerMat);
    frontRulerL.position.set(
      -RACK_W / 2 + 0.038,
      U_BASE_Y + (MAX_U * U_HEIGHT) / 2,
      RACK_D / 2 + 0.004,
    );
    const frontRulerR = new THREE.Mesh(rulerGeo, rulerMat);
    frontRulerR.position.set(
      RACK_W / 2 - 0.038,
      U_BASE_Y + (MAX_U * U_HEIGHT) / 2,
      RACK_D / 2 + 0.004,
    );
    const rearRuler = new THREE.Mesh(rulerGeo, rulerMat);
    rearRuler.rotation.y = Math.PI;
    rearRuler.position.set(
      RACK_W / 2 - 0.038,
      U_BASE_Y + (MAX_U * U_HEIGHT) / 2,
      -RACK_D / 2 - 0.004,
    );
    rackGroup.add(frontRulerL, frontRulerR, rearRuler);

    // Vertical 0U Rear Rack PDU Power Distribution Bars (Blue Feed-A & Red Feed-B)
    const pduA = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.035, MAX_U * U_HEIGHT, 0.035)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x0284c7,
          metalness: 0.6,
          roughness: 0.35,
        }),
      ),
    );
    pduA.position.set(
      -RACK_W / 2 + 0.055,
      U_BASE_Y + (MAX_U * U_HEIGHT) / 2,
      -RACK_D / 2 + 0.04,
    );
    const pduB = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(0.035, MAX_U * U_HEIGHT, 0.035)),
      _trackMat(
        new THREE.MeshStandardMaterial({
          color: 0xdc2626,
          metalness: 0.6,
          roughness: 0.35,
        }),
      ),
    );
    pduB.position.set(
      RACK_W / 2 - 0.055,
      U_BASE_Y + (MAX_U * U_HEIGHT) / 2,
      -RACK_D / 2 + 0.04,
    );
    rackGroup.add(pduA, pduB);

    const assets = Array.isArray(rackObj.assets) ? rackObj.assets : [];
    const alloc = _placeAssetsInRack(assets, coolerU);
    const placed = alloc.placed;

    // Physical 8U In-Rack Bottom Cooler Unit when coolerU > 0 (Room 6233)
    if (coolerU > 0) {
      const cH = coolerU * U_HEIGHT - 0.008;
      const cCenterY = U_BASE_Y + (coolerU / 2) * U_HEIGHT;
      const cFaceMat = _trackMat(
        new THREE.MeshBasicMaterial({ map: _makeCoolerUnitTexture(coolerU) }),
      );
      const cBodyMat = _trackMat(
        new THREE.MeshStandardMaterial({
          color: 0x082f49,
          metalness: 0.65,
          roughness: 0.35,
        }),
      );
      const coolerMesh = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(RACK_W - 0.14, cH, RACK_D - 0.08)),
        [cBodyMat, cBodyMat, cBodyMat, cBodyMat, cFaceMat, cBodyMat],
      );
      coolerMesh.position.set(0, cCenterY, 0.015);
      rackGroup.add(coolerMesh);
    }

    let hasCrit = false,
      hasWarn = false,
      rackTdp = 0,
      rackMaxPower = 0;
    placed.forEach((p) => {
      const ls = _matchLiveServer(p.asset, ctx.liveServers);
      const vis = _assetVisualState(
        p.asset,
        ls,
        ctx.colorMode,
        ctx.healthBucketFn,
      );
      if (vis.bucket === "Critical" || vis.bucket === "Offline") hasCrit = true;
      else if (vis.bucket === "Warning") hasWarn = true;
      const pw = _extractAssetPower(p.asset);
      rackTdp += pw.tdp;
      rackMaxPower += pw.maxPower;
    });

    const accentHex = hasCrit ? 0xef4444 : hasWarn ? 0xf59e0b : 0x10b981;
    const statusBar = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(RACK_W - 0.1, 0.018, 0.014)),
      _trackMat(
        new THREE.MeshBasicMaterial({ color: accentHex }),
      ),
    );
    statusBar.position.set(0, RACK_H - 0.055, RACK_D / 2 + 0.008);
    rackGroup.add(statusBar);

    const uSummary =
      coolerU > 0
        ? `${alloc.usedU}+${coolerU}U/${rackObj.total_u_capacity ?? 42}U`
        : `${alloc.usedU}/${rackObj.total_u_capacity ?? 42}U`;
    const pwrLabel =
      rackMaxPower > 0 && rackTdp > 0
        ? `${_fmtKw(rackMaxPower)} (${_fmtKw(rackTdp)} TDP)`
        : _fmtKw(rackMaxPower || rackTdp);
    const signTex = _makeSignTexture(
      rackName,
      `${placed.length} dev · ${uSummary} · ${pwrLabel}`,
      hasCrit ? "#ef4444" : hasWarn ? "#f59e0b" : "#38bdf8",
    );
    const signMesh = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(RACK_W - 0.04, 0.23, 0.045)),
      _trackMat(new THREE.MeshBasicMaterial({ map: signTex })),
    );
    signMesh.position.set(0, RACK_H + 0.13, RACK_D / 2 - 0.03);

    const fwd = new THREE.Vector3(0, 0, 1).applyAxisAngle(
      new THREE.Vector3(0, 1, 0),
      facingRotY,
    );
    const standPos = new THREE.Vector3(
      posX,
      EYE_HEIGHT - 0.1,
      posZ,
    ).addScaledVector(fwd, 1.85);
    const camYaw = Math.atan2(-(posX - standPos.x), -(posZ - standPos.z));
    signMesh.userData = { standPos, camYaw, camPitch: -0.1, rackName };
    rackGroup.add(signMesh);
    rackHeaderMeshes.push(signMesh);

    const chassisSideMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x111827,
        metalness: 0.7,
        roughness: 0.35,
      }),
    );
    const cordMatA = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0369a1,
        roughness: 0.55,
        metalness: 0.25,
      }),
    );
    const cordMatB = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0xb91c1c,
        roughness: 0.55,
        metalness: 0.25,
      }),
    );
    const plugBodyMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x334155,
        metalness: 0.65,
        roughness: 0.35,
      }),
    );
    const plugGeo = _trackGeo(new THREE.BoxGeometry(0.016, 0.014, 0.02));
    const innerW = RACK_W - 0.14;

    placed.forEach((p, devIdx) => {
      const asset = p.asset;
      const liveSrv = _matchLiveServer(asset, ctx.liveServers);
      const vis = _assetVisualState(
        asset,
        liveSrv,
        ctx.colorMode,
        ctx.healthBucketFn,
      );
      const h = p.uHeight * U_HEIGHT - 0.006;
      const centerY = U_BASE_Y + (p.uStart - 1 + p.uHeight / 2) * U_HEIGHT;

      const sStr =
        `${asset.asset_tag || ""} ${asset.hostname || ""} ${asset.ip_addresses || ""} ${asset.model || ""} ${asset.asset_type || ""} ${asset.room || ""} ${rackName}`.toLowerCase();
      const isMatched = Boolean(ctx.searchQ && sStr.includes(ctx.searchQ));
      const isDimmed = Boolean(ctx.searchQ && !isMatched);
      const isSelected =
        _selectedAssetId != null &&
        String(asset.id) === String(_selectedAssetId);

      const faceTex = _makeDeviceFaceTexture(
        asset,
        liveSrv,
        p.uHeight,
        p.uStart,
        vis,
        p.autoPlaced,
        isDimmed,
        isMatched || isSelected,
      );
      const faceMat = _trackMat(new THREE.MeshBasicMaterial({ map: faceTex }));
      const rearTex = _makeDeviceRearTexture(asset, p.uHeight, p.uStart, vis);
      const rearMat = _trackMat(new THREE.MeshBasicMaterial({ map: rearTex }));
      const mats = [
        chassisSideMat,
        chassisSideMat,
        chassisSideMat,
        chassisSideMat,
        faceMat,
        rearMat,
      ];

      const mesh = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(innerW, h, RACK_D - 0.08)),
        mats,
      );
      mesh.position.set(0, centerY, 0.015);
      mesh.userData = {
        asset,
        liveSrv,
        vis,
        uStart: p.uStart,
        uHeight: p.uHeight,
        autoPlaced: p.autoPlaced,
        rackName,
      };
      rackGroup.add(mesh);
      assetMeshes.push(mesh);

      // Rear PSU AC power cords connecting PSU1 -> PDU-A (blue) & PSU2 -> PDU-B (red)
      const hwSpec = _extractChassisHardware(asset, p.uHeight);
      const isDualPsu = hwSpec.psuCount >= 2;
      const rearZ = -RACK_D / 2 + 0.02;
      const psu1In = new THREE.Vector3(
        -innerW / 2 + 0.09,
        centerY,
        rearZ - 0.01,
      );
      const pdu1Out = new THREE.Vector3(
        -RACK_W / 2 + 0.06,
        centerY - 0.02,
        rearZ + 0.015,
      );
      const c1 = new THREE.CatmullRomCurve3([
        psu1In,
        new THREE.Vector3(
          -innerW / 2 + 0.02,
          centerY - 0.02,
          rearZ - 0.07 - (devIdx % 3) * 0.015,
        ),
        pdu1Out,
      ]);
      rackGroup.add(
        new THREE.Mesh(
          _trackGeo(new THREE.TubeGeometry(c1, 7, 0.0045, 5, false)),
          cordMatA,
        ),
      );
      const plug1 = new THREE.Mesh(plugGeo, plugBodyMat);
      plug1.position.copy(psu1In);
      rackGroup.add(plug1);

      if (isDualPsu) {
        const psu2In = new THREE.Vector3(
          innerW / 2 - 0.06,
          centerY,
          rearZ - 0.01,
        );
        const pdu2Out = new THREE.Vector3(
          RACK_W / 2 - 0.06,
          centerY - 0.02,
          rearZ + 0.015,
        );
        const c2 = new THREE.CatmullRomCurve3([
          psu2In,
          new THREE.Vector3(
            innerW / 2 + 0.02,
            centerY - 0.02,
            rearZ - 0.07 - (devIdx % 3) * 0.015,
          ),
          pdu2Out,
        ]);
        rackGroup.add(
          new THREE.Mesh(
            _trackGeo(new THREE.TubeGeometry(c2, 7, 0.0045, 5, false)),
            cordMatB,
          ),
        );
        const plug2 = new THREE.Mesh(plugGeo, plugBodyMat);
        plug2.position.copy(psu2In);
        rackGroup.add(plug2);
      }

      // Compute world coordinate strictly on the REAR (back side) of each server/switch/storage unit
      const rearDir = new THREE.Vector3(0, 0, -1).applyAxisAngle(
        new THREE.Vector3(0, 1, 0),
        facingRotY,
      );
      const sideDir = new THREE.Vector3(1, 0, 0).applyAxisAngle(
        new THREE.Vector3(0, 1, 0),
        facingRotY,
      );
      const localRear = new THREE.Vector3(0.02, centerY, -RACK_D / 2 - 0.025);
      localRear
        .applyAxisAngle(new THREE.Vector3(0, 1, 0), facingRotY)
        .add(new THREE.Vector3(posX, 0, posZ));
      assetAnchorMap.set(String(asset.id), {
        pos: localRear,
        rearDir,
        sideDir,
        rackTopY: RACK_H + 0.24,
        rackX: posX,
        rackZ: posZ,
      });

      // Glowing status LED bead on device ear
      const led = new THREE.Mesh(
        _trackGeo(new THREE.SphereGeometry(0.011, 8, 8)),
        _trackMat(new THREE.MeshBasicMaterial({ color: vis.hex })),
      );
      led.position.set(0.02 - innerW / 2 + 0.02, centerY, RACK_D / 2 - 0.015);
      led.userData = { critical: vis.bucket === "Critical" };
      rackGroup.add(led);
      pulseLeds.push(led);
    });

    scene.add(rackGroup);
  }

  function _buildWorkbenchTable(
    rackObj,
    posX,
    posZ,
    rotY,
    ctx,
    assetAnchorMap,
  ) {
    // Physical 3D Workbench Table inside Room 6233 for rack === "Table"
    const tg = new THREE.Group();
    tg.position.set(posX, 0, posZ);
    tg.rotation.y = rotY || 0;

    const topW = 1.9,
      topD = 0.85,
      legH = 0.76;
    const topMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.45,
        roughness: 0.45,
      }),
    );
    const legMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        metalness: 0.75,
        roughness: 0.3,
      }),
    );

    const tableTop = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(topW, 0.05, topD)),
      topMat,
    );
    tableTop.position.y = legH;
    tg.add(tableTop);

    [
      [-topW / 2 + 0.08, -topD / 2 + 0.08],
      [topW / 2 - 0.08, -topD / 2 + 0.08],
      [-topW / 2 + 0.08, topD / 2 - 0.08],
      [topW / 2 - 0.08, topD / 2 - 0.08],
    ].forEach(([lx, lz]) => {
      const leg = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.05, legH, 0.05)),
        legMat,
      );
      leg.position.set(lx, legH / 2, lz);
      tg.add(leg);
    });

    const assets = Array.isArray(rackObj.assets) ? rackObj.assets : [];
    const signTex = _makeSignTexture(
      "WORKBENCH TABLE",
      `${assets.length} Bench Assets`,
      "#38bdf8",
    );
    const sign = new THREE.Mesh(
      _trackGeo(new THREE.BoxGeometry(1.1, 0.22, 0.03)),
      _trackMat(new THREE.MeshBasicMaterial({ map: signTex })),
    );
    sign.position.set(0, legH + 0.85, 0);
    tg.add(sign);

    const sideMat = _trackMat(
      new THREE.MeshStandardMaterial({
        color: 0x0f172a,
        metalness: 0.65,
        roughness: 0.35,
      }),
    );
    const rearDir = new THREE.Vector3(0, 0, -1).applyAxisAngle(
      new THREE.Vector3(0, 1, 0),
      rotY || 0,
    );
    assets.forEach((asset, idx) => {
      const liveSrv = _matchLiveServer(asset, ctx.liveServers);
      const vis = _assetVisualState(
        asset,
        liveSrv,
        ctx.colorMode,
        ctx.healthBucketFn,
      );
      const uH = _inferUHeight(asset);
      const boxH = Math.max(0.08, uH * 0.052);
      const yPos = legH + 0.025 + boxH / 2 + Math.floor(idx / 2) * 0.14;
      const xPos = idx % 2 === 0 ? -0.45 : 0.45;
      const isMatched = Boolean(
        ctx.searchQ &&
        `${asset.asset_tag || ""} ${asset.ip_addresses || ""}`
          .toLowerCase()
          .includes(ctx.searchQ),
      );
      const faceTex = _makeDeviceFaceTexture(
        asset,
        liveSrv,
        uH,
        idx + 1,
        vis,
        false,
        Boolean(ctx.searchQ && !isMatched),
        isMatched,
      );
      const rearTex = _makeDeviceRearTexture(asset, uH, idx + 1, vis);
      const mats = [
        sideMat,
        sideMat,
        sideMat,
        sideMat,
        _trackMat(new THREE.MeshBasicMaterial({ map: faceTex })),
        _trackMat(new THREE.MeshBasicMaterial({ map: rearTex })),
      ];
      const box = new THREE.Mesh(
        _trackGeo(new THREE.BoxGeometry(0.76, boxH, 0.56)),
        mats,
      );
      box.position.set(xPos, yPos, 0);
      box.userData = {
        asset,
        liveSrv,
        vis,
        uStart: idx + 1,
        uHeight: uH,
        autoPlaced: false,
        rackName: "Table",
      };
      tg.add(box);
      assetMeshes.push(box);

      const worldAnchor = new THREE.Vector3(xPos, yPos, -0.3)
        .applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY || 0)
        .add(new THREE.Vector3(posX, 0, posZ));
      assetAnchorMap.set(String(asset.id), {
        pos: worldAnchor,
        rearDir: rearDir.clone(),
        rackTopY: RACK_H + 0.22,
        rackX: posX,
        rackZ: posZ,
      });
    });

    scene.add(tg);
  }

  function _buildTopologyCables(topologyList, assetAnchorMap) {
    if (!Array.isArray(topologyList) || !topologyList.length) return;
    cableGroup = new THREE.Group();
    cableGroup.visible = _showCables;

    const bootGeo = _trackGeo(new THREE.BoxGeometry(0.018, 0.016, 0.036));
    const pulseGeo = _trackGeo(new THREE.SphereGeometry(0.013, 6, 6));
    const portHitCounts = new Map();

    const nextPortOffset = (assetId) => {
      const k = String(assetId);
      const c = portHitCounts.get(k) || 0;
      portHitCounts.set(k, c + 1);
      // Spread multiple patch ports neatly across the center rear NIC/SFP bay (-0.16m .. +0.16m)
      return ((c % 7) - 3) * 0.048;
    };

    topologyList.forEach((link, idx) => {
      const a = assetAnchorMap.get(String(link.source_asset_id));
      const b = assetAnchorMap.get(String(link.dest_asset_id));
      if (!a || !b) return;

      const rearA = a.rearDir || new THREE.Vector3(0, 0, -1);
      const rearB = b.rearDir || new THREE.Vector3(0, 0, -1);
      const sideA = a.sideDir || new THREE.Vector3(1, 0, 0);
      const sideB = b.sideDir || new THREE.Vector3(1, 0, 0);

      const startPort = a.pos
        .clone()
        .addScaledVector(sideA, nextPortOffset(link.source_asset_id));
      const endPort = b.pos
        .clone()
        .addScaledVector(sideB, nextPortOffset(link.dest_asset_id));

      const sameRack =
        Math.abs(a.rackX - b.rackX) < 0.05 &&
        Math.abs(a.rackZ - b.rackZ) < 0.05;
      const isSelectedLink =
        _selectedAssetId != null &&
        (String(link.source_asset_id) === String(_selectedAssetId) ||
          String(link.dest_asset_id) === String(_selectedAssetId));

      // Color-code by link type: Storage OM4 Cyan (#06b6d4), Cross-rack Switch Violet (#a78bfa), Compute Teal (#34d399)
      const sType = String(link.source_asset_type || "").toUpperCase();
      const dType = String(link.dest_asset_type || "").toUpperCase();
      let baseColor = 0x22d3ee; // OM4 fiber cyan default
      if (!sameRack) baseColor = 0xa78bfa;
      else if (sType === "SERVER" || dType === "SERVER") baseColor = 0x34d399;
      const cableColor = isSelectedLink ? 0xfbbf24 : baseColor;

      // Structured cable-manager routing (exit horizontally -> vertical side channel -> smooth sweep)
      const laneSide = idx % 2 === 0 ? 1 : -1;
      const depthLane = 0.09 + (idx % 5) * 0.028;
      let curve;
      if (sameRack) {
        const chX = laneSide * 0.3;
        const pOutA = startPort.clone().addScaledVector(rearA, 0.06);
        const pChanA = startPort
          .clone()
          .addScaledVector(rearA, depthLane)
          .addScaledVector(
            sideA,
            chX - startPort.dot(sideA) + a.pos.dot(sideA),
          );
        const pChanB = endPort
          .clone()
          .addScaledVector(rearB, depthLane)
          .addScaledVector(sideB, chX - endPort.dot(sideB) + b.pos.dot(sideB));
        const pOutB = endPort.clone().addScaledVector(rearB, 0.06);
        curve = new THREE.CatmullRomCurve3(
          [startPort, pOutA, pChanA, pChanB, pOutB, endPort],
          false,
          "catmullrom",
          0.32,
        );
      } else {
        const trayY = RACK_H + 0.25 + (idx % 4) * 0.025;
        const pOutA = startPort
          .clone()
          .addScaledVector(rearA, depthLane + 0.06);
        const pTopA = new THREE.Vector3(
          a.rackX + rearA.x * (RACK_D / 2 + 0.32) + sideA.x * (laneSide * 0.16),
          trayY,
          a.rackZ + rearA.z * (RACK_D / 2 + 0.32) + sideA.z * (laneSide * 0.16),
        );
        const pTopB = new THREE.Vector3(
          b.rackX + rearB.x * (RACK_D / 2 + 0.32) + sideB.x * (laneSide * 0.16),
          trayY,
          b.rackZ + rearB.z * (RACK_D / 2 + 0.32) + sideB.z * (laneSide * 0.16),
        );
        const pOutB = endPort.clone().addScaledVector(rearB, depthLane + 0.06);
        curve = new THREE.CatmullRomCurve3(
          [startPort, pOutA, pTopA, pTopB, pOutB, endPort],
          false,
          "catmullrom",
          0.35,
        );
      }

      const tubeGeo = _trackGeo(
        new THREE.TubeGeometry(
          curve,
          sameRack ? 24 : 36,
          isSelectedLink ? 0.01 : 0.0068,
          7,
          false,
        ),
      );
      const tubeMat = _trackMat(
        new THREE.MeshStandardMaterial({
          color: cableColor,
          emissive: cableColor,
          emissiveIntensity: isSelectedLink ? 0.7 : 0.28,
          roughness: 0.32,
          metalness: 0.2,
          transparent: true,
          opacity: isSelectedLink ? 0.98 : 0.85,
        }),
      );
      const mesh = new THREE.Mesh(tubeGeo, tubeMat);
      mesh.userData = { link, baseColor };
      cableGroup.add(mesh);
      cableMeshes.push(mesh);

      // Glowing SFP28 / RJ45 connector boots at both cable ends
      const bootMat = _trackMat(
        new THREE.MeshBasicMaterial({ color: cableColor }),
      );
      const bootA = new THREE.Mesh(bootGeo, bootMat);
      bootA.position.copy(startPort).addScaledVector(rearA, 0.015);
      bootA.lookAt(startPort.clone().add(rearA));
      const bootB = new THREE.Mesh(bootGeo, bootMat);
      bootB.position.copy(endPort).addScaledVector(rearB, 0.015);
      bootB.lookAt(endPort.clone().add(rearB));
      cableGroup.add(bootA, bootB);

      // Flowing optical light-pulse bead gliding smoothly along the cable
      const pulseMat = _trackMat(
        new THREE.MeshBasicMaterial({ color: 0xffffff }),
      );
      const pulse = new THREE.Mesh(pulseGeo, pulseMat);
      pulse.userData = {
        curve,
        speed: sameRack ? 0.28 : 0.18,
        phase: (idx * 0.17) % 1,
      };
      cableGroup.add(pulse);
      cablePulses.push(pulse);
    });

    scene.add(cableGroup);
  }


  /* ───────── Visual upgrade layer (no positions are changed anywhere) ───────── */
  let _aoTex = null;
  let _aoMat = null;

  // Procedural studio-style environment -> PBR reflections on metal, glass, glossy floor and rack doors
  function _setupEnvironment() {
    if (!THREE.PMREMGenerator || !renderer || !scene) return;
    try {
      const env = new THREE.Scene();
      env.add(new THREE.Mesh(new THREE.BoxGeometry(24, 8, 24), new THREE.MeshBasicMaterial({ color: 0x2b3648, side: THREE.BackSide })));
      const panel = new THREE.MeshBasicMaterial({ color: 0xffffff });
      for (let i = -3; i <= 3; i++) {
        for (let j = -2; j <= 2; j++) {
          const p = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 0.22), panel);
          p.rotation.x = Math.PI / 2;
          p.position.set(i * 3, 3.9, j * 4);
          env.add(p);
        }
      }
      const cool = new THREE.Mesh(new THREE.PlaneGeometry(10, 3), new THREE.MeshBasicMaterial({ color: 0x38bdf8 }));
      cool.position.set(0, 1.5, -11.9);
      env.add(cool);
      const pm = new THREE.PMREMGenerator(renderer);
      const rt = pm.fromScene(env, 0.04);
      scene.environment = rt.texture;
      pm.dispose();
    } catch (e) {
      console.warn("[Rack3D] environment map unavailable:", e);
    }
  }

  // Soft ambient-occlusion contact shadow under any freestanding object (rack, AC, table, pod)
  function _addContactAO(obj, parent, pad) {
    if (!obj || !parent) return;
    if (!_aoTex) {
      const c = document.createElement("canvas");
      c.width = c.height = 128;
      const g = c.getContext("2d");
      const grd = g.createRadialGradient(64, 64, 6, 64, 64, 62);
      grd.addColorStop(0, "rgba(0,0,0,0.78)");
      grd.addColorStop(0.55, "rgba(0,0,0,0.38)");
      grd.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = grd;
      g.fillRect(0, 0, 128, 128);
      _aoTex = _trackTex(new THREE.CanvasTexture(c));
      _aoMat = _trackMat(new THREE.MeshBasicMaterial({ map: _aoTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }));
    }
    parent.updateMatrixWorld(true);
    obj.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(obj);
    if (!isFinite(box.min.x) || box.isEmpty()) return;
    const size = new THREE.Vector3();
    const ctr = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(ctr);
    const w = Math.max(0.3, size.x) * pad + 0.25;
    const d = Math.max(0.3, size.z) * pad + 0.25;
    const m = new THREE.Mesh(_trackGeo(new THREE.PlaneGeometry(w, d)), _aoMat);
    m.rotation.order = "YXZ";
    m.rotation.x = -Math.PI / 2;
    m.rotation.y = -parent.rotation.y; // keep the decal world-axis aligned inside rotated room groups
    const local = parent.worldToLocal(new THREE.Vector3(ctr.x, 0.017, ctr.z));
    m.position.set(local.x, 0.017, local.z);
    m.renderOrder = 2;
    parent.add(m);
  }

  function _wrapWithAO(fn, pad) {
    return function () {
      const parent = scene;
      const before = new Set(parent.children);
      const res = fn.apply(this, arguments);
      parent.children.slice().forEach((ch) => {
        if (!before.has(ch) && ch.isGroup) _addContactAO(ch, parent, pad);
      });
      return res;
    };
  }
  _buildRackCabinet = _wrapWithAO(_buildRackCabinet, 1.18);
  _buildEmptyRackCabinet = _wrapWithAO(_buildEmptyRackCabinet, 1.18);
  _buildForeignRack = _wrapWithAO(_buildForeignRack, 1.18);
  _buildTowerAC = _wrapWithAO(_buildTowerAC, 1.35);
  _buildWorkbenchTable = _wrapWithAO(_buildWorkbenchTable, 1.12);
  _buildButterflyTablePod = _wrapWithAO(_buildButterflyTablePod, 1.08);

  // Final pass once the whole scene exists: sharper textures + PBR reflection tuning
  function _finalizeVisuals() {
    const maxAniso = renderer ? Math.min(16, renderer.capabilities.getMaxAnisotropy()) : 4;
    scene.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      mats.forEach((mt) => {
        if (mt.map) mt.map.anisotropy = maxAniso;
        if (mt.isMeshStandardMaterial) {
          if (mt.transparent && mt.opacity < 0.6) mt.envMapIntensity = 1.6; // glass catches highlights
          else if (mt.metalness >= 0.5) mt.envMapIntensity = 1.25;
          else mt.envMapIntensity = 0.55;
        }
      });
    });
  }

  function buildScene(bundle, options) {
    if (!scene || !bundle) return;
    _clearSceneResources();
    while (scene.children.length > 0) scene.remove(scene.children[0]);

    // Bright clean architectural lighting
    scene.add(new THREE.AmbientLight(0xeef4ff, 0.2));
    const hemi = new THREE.HemisphereLight(0xf8fbff, 0x2b3240, 0.2);
    scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xffffff, 0.25);
    sun.position.set(10, 18, 12);
    scene.add(sun);

    const opts = options || {};
    const dtRooms = (bundle.digital_twin && bundle.digital_twin.rooms) || {};
    const assetsById = bundle.assets_by_id || {};
    const allRoomKeys = Object.keys(dtRooms).sort(_natCmp);
    if (!allRoomKeys.length) return;

    // Enrich rack assets from full /api/assets catalog (purposes, interfaces, psu_configuration, tdp_watts)
    allRoomKeys.forEach((rk) => {
      const rList = Array.isArray(dtRooms[rk]) ? dtRooms[rk] : [];
      rList.forEach((rackObj) => {
        if (!Array.isArray(rackObj.assets)) return;
        rackObj.assets = rackObj.assets.map((a) => {
          const full = assetsById[String(a.id)];
          return full ? Object.assign({}, full, a) : a;
        });
      });
    });

    const roomMetas = allRoomKeys.map((rk) => {
      const rackList = Array.isArray(dtRooms[rk]) ? dtRooms[rk] : [];
      const physRacks = rackList.filter(
        (r) => String(r.rack || "").toLowerCase() !== "table",
      );
      const tables = rackList.filter(
        (r) => String(r.rack || "").toLowerCase() === "table",
      );
      const isSingleLine = String(rk).trim() === "6233";
      if (isSingleLine) {
        const lineStep = Math.max(1.26, RACK_W + 0.36);
        const nR = Math.max(1, physRacks.length);
        const roomW = Math.max(16.0, 9.6 + Math.max(0, nR - 4) * lineStep); // Left half: Entrance Bay (4 empty racks) | Right half: Full Glass Partition + Server Bay
        const roomD = 13.8;
        return {
          roomKey: rk,
          physRacks,
          tables,
          isSingleLine: true,
          lineStep,
          rowsPerSide: nR,
          roomW,
          roomD,
        };
      }
      const nBack = Math.max(1, physRacks.length - 1);
      const nBackAll = Math.max(5, nBack + 2);
      const roomW = Math.max(12.2, 3.6 + nBackAll * (RACK_W + 0.24) + 2.4);
      const roomD = Math.max(11.0, 1.25 + RACK_D + 3.4 + RACK_W + 3.8);
      return {
        roomKey: rk,
        physRacks,
        tables,
        isSingleLine: false,
        rowsPerSide: nBackAll,
        roomW,
        roomD,
      };
    });

    // Architectural layout anchored to LAB 6237 exit at (0, +labDoorZ):
    // - Room 6233 is directly in front across the 4.2m hallway corridor (door at x=0, z=frontCorridorZ, facing +Z)
    // - Room 6238 sits in ONE line beside Lab 6237 on the South (+Z) side (~7.8m / 8-9 steps left), door facing -Z into corridor
    const frontCorridorZ = -0.8;
    const labDoorZ = frontCorridorZ + 4.2; // +3.4
    const labLeftX = -2.4;
    const meta6233 = roomMetas.find((m) => String(m.roomKey).trim() === "6233");
    const r6233W = meta6233 ? meta6233.roomW : 16.0;
    const r6233CenterX = 4.2; // Offsets Room 6233 so Entrance Bay door (local -4.2) sits at world X=0 directly opposite Lab 6237!
    let r6238LeftEdgeX = -r6233W / 2 - 2.0;
    let r6238DoorX = -7.8;

    let extraRightX = r6233CenterX + r6233W / 2 + ROOM_GAP_X;
    let bMinX = -4.0,
      bMaxX = 12.6,
      bMinZ = -17.0,
      bMaxZ = labDoorZ + 10.6;
    const placedMetas = roomMetas.map((m) => {
      const k = String(m.roomKey).trim();
      let roomCenterX, roomCenterZ, roomRotY;
      if (k === "6233") {
        roomCenterX = r6233CenterX;
        roomCenterZ = frontCorridorZ - m.roomD / 2;
        roomRotY = 0;
      } else if (k === "6238") {
        // In ONE straight line beside Lab 6237 (to the left along the same South +Z corridor wall, facing -Z)
        roomCenterX = labLeftX - m.roomW / 2;
        roomCenterZ = labDoorZ + m.roomD / 2;
        roomRotY = Math.PI;
        r6238DoorX = roomCenterX;
        r6238LeftEdgeX = roomCenterX - m.roomW / 2;
      } else {
        roomCenterX = extraRightX + m.roomW / 2;
        roomCenterZ = frontCorridorZ - m.roomD / 2;
        roomRotY = 0;
        extraRightX += m.roomW + ROOM_GAP_X;
      }
      const rot90 = Math.abs(Math.abs(roomRotY) - Math.PI / 2) < 0.01;
      const spanX = rot90 ? m.roomD : m.roomW;
      const spanZ = rot90 ? m.roomW : m.roomD;
      bMinX = Math.min(bMinX, roomCenterX - spanX / 2);
      bMaxX = Math.max(bMaxX, roomCenterX + spanX / 2);
      bMinZ = Math.min(bMinZ, roomCenterZ - spanZ / 2);
      bMaxZ = Math.max(bMaxZ, roomCenterZ + spanZ / 2);
      return { ...m, roomCenterX, roomCenterZ, roomRotY };
    });
    const corLeftWallX = Math.min(r6238LeftEdgeX, r6233CenterX - r6233W / 2);

    const floorMinX = bMinX - 3.8;
    const floorMaxX = bMaxX + 3.8;
    const floorMinZ = bMinZ - 3.8;
    const floorMaxZ = bMaxZ + 3.8;
    _buildRaisedFloor(
      floorMaxX - floorMinX,
      floorMaxZ - floorMinZ,
      (floorMinX + floorMaxX) / 2,
      (floorMinZ + floorMaxZ) / 2,
    );

    worldBounds = {
      minX: floorMinX + 0.8,
      maxX: floorMaxX - 0.8,
      minZ: floorMinZ + 0.8,
      maxZ: floorMaxZ - 0.8,
    };
    roomAnchors = [];
    extraAnchors = [];
    const assetAnchorMap = new Map();

    placedMetas.forEach((m) => {
      const { roomCenterX, roomCenterZ, roomRotY } = m;
      const cosR = Math.cos(roomRotY);
      const sinR = Math.sin(roomRotY);
      const toWorld = (lx, lz) => ({
        x: roomCenterX + lx * cosR + lz * sinR,
        z: roomCenterZ - lx * sinR + lz * cosR,
      });

      const sortedRacks = m.physRacks
        .slice()
        .sort((a, b) => _natCmp(a.rack, b.rack));
      const totalAssets =
        m.physRacks.reduce((s, r) => s + (r.assets?.length || 0), 0) +
        m.tables.reduce((s, r) => s + (r.assets?.length || 0), 0);

      const shellGroup = new THREE.Group();
      shellGroup.position.set(roomCenterX, 0, roomCenterZ);
      shellGroup.rotation.y = roomRotY;
      const _rootScene = scene;
      scene = shellGroup;

      try {
        if (m.isSingleLine) {
          const nR = Math.max(1, sortedRacks.length);
          const corridorDoorX = -4.2; // World X=0 (directly in front of Lab 6237 exit) into Entrance Bay (X: -8.0..-0.4)
          const glassX = -0.4; // Full front-to-back glass partition on the RIGHT side of Entrance Bay
          // Stepping through the 6233 SERVER BAY glass entrance (facing +X East):
          // ALL active racks stand in ONE horizontal row along the LEFT side (-Z wall side, facing +Z South into the aisle)
          const rackLineZ = -4.85;
          const acTableZ = 0.95; // Opposite right side (+Z): TOWER AC-1, Workbench Table, TOWER AC-2 facing -Z onto server fronts
          const doorZ = -1.35; // Glass double door centered on the East-West aisle just right of the rack row
          const innerRowCX = (glassX + m.roomW / 2) / 2;
          const rowSpanX = (nR - 1) * m.lineStep;
          const firstX = innerRowCX - rowSpanX / 2;
          const lastX = innerRowCX + rowSpanX / 2;
          const aisleZ = -1.95;
          const layoutCfg = {
            isSingleLine: true,
            corridorDoorX,
            glassX,
            doorZ,
            aisleX: innerRowCX,
            aisleZ,
            towers: [
              // TOWER AC-1 opposite/at Rack-1 end, TOWER AC-2 opposite/at last rack end, both facing -Z onto server fronts
              {
                x: Math.max(glassX + 1.05, firstX - 0.75),
                z: acTableZ,
                rot: Math.PI,
                label: "TOWER AC-1",
              },
              {
                x: Math.min(m.roomW / 2 - 0.8, lastX + 0.75),
                z: acTableZ,
                rot: Math.PI,
                label: "TOWER AC-2",
              },
            ],
          };

          _buildRoomShell(
            0,
            m.roomW,
            -m.roomD / 2,
            m.roomD / 2,
            `Room ${m.roomKey}`,
            "",
            "#38bdf8",
            layoutCfg,
          );

          // Left Entrance Bay: 4 Empty 42U Racks facing right toward the full glass partition wall
          for (let ei = 0; ei < 4; ei++) {
            const ez = 4.2 - ei * 1.45;
            _buildEmptyRackCabinet(
              -7.15,
              ez,
              Math.PI / 2,
              `EMPTY RACK-${ei + 1}`,
            );
          }

          const trayXSpan = Math.max(2.8, rowSpanX + RACK_W + 0.8);
          _cableTray(innerRowCX, rackLineZ - RACK_D / 2 - 0.34, trayXSpan, 0);
          _perfTiles(
            innerRowCX,
            rackLineZ + RACK_D / 2 + 0.75,
            trayXSpan,
            1.4,
          );

          scene = _rootScene;
          _rootScene.add(shellGroup);

          sortedRacks.forEach((rk, i) => {
            const wp = toWorld(firstX + i * m.lineStep, rackLineZ);
            _buildRackCabinet(
              rk,
              wp.x,
              wp.z,
              roomRotY,
              opts,
              assetAnchorMap,
              8,
            );
          });

          m.tables.forEach((tbl, ti) => {
            const tx = innerRowCX + (ti - (m.tables.length - 1) / 2) * 2.1;
            const wp = toWorld(tx, acTableZ);
            _buildWorkbenchTable(
              tbl,
              wp.x,
              wp.z,
              Math.PI + roomRotY,
              opts,
              assetAnchorMap,
            );
          });

          const bayPx = 0.75;
          const bayPz = doorZ; // Just inside 6233 SERVER BAY glass entrance looking East-Northeast: ALL racks on LEFT!
          const innerWp = toWorld(bayPx, bayPz);
          const bayYaw = Math.atan2(-(innerRowCX - bayPx), -(-4.4 - bayPz));
          extraAnchors.push({
            label: `${m.roomKey} Glass Server Bay`,
            pos: new THREE.Vector3(innerWp.x, EYE_HEIGHT, innerWp.z),
            yaw: bayYaw + roomRotY,
            pitch: -0.05,
          });
          const rearWp = toWorld(innerRowCX, rackLineZ - RACK_D / 2 - 0.85);
          extraAnchors.push({
            label: `${m.roomKey} Rear PSUs & Cables`,
            pos: new THREE.Vector3(rearWp.x, EYE_HEIGHT, rearWp.z),
            yaw: Math.PI + roomRotY,
            pitch: -0.05,
          });
        } else {
          _buildRoomShell(
            0,
            m.roomW,
            -m.roomD / 2,
            m.roomD / 2,
            `Room ${m.roomKey}`,
            `${m.physRacks.length} Racks · ${totalAssets} Assets`,
            "#38bdf8",
            { isSingleLine: false },
          );

          const xL = -m.roomW / 2;
          const xR = m.roomW / 2;
          // In Room 6238: Left side = Rack-3; directly in front of entrance (left->right) = Rack-1, Rack-4, Rack-2
          const pickByNum = (num) =>
            sortedRacks.find((r) =>
              new RegExp(`rack[\\s_-]*0*${num}$`, "i").test(
                String(r.rack || ""),
              ),
            );
          const leftRack = pickByNum(3) || sortedRacks[0];
          const preferredOrder = [
            pickByNum(1),
            pickByNum(4),
            pickByNum(2),
          ].filter((r) => r && r !== leftRack);
          const usedSet = new Set(
            [leftRack, ...preferredOrder].filter(Boolean),
          );
          const backRacks = preferredOrder.concat(
            sortedRacks.filter((r) => !usedSet.has(r)),
          );
          const backZ = -m.roomD / 2 + 1.25 + RACK_D / 2;
          const rack1X = xL + 1.25 + RACK_D / 2;
          const rack1Z = backZ + RACK_D / 2 + 3.0 + RACK_W / 2;

          const step = RACK_W + 0.24;
          const zoneL = xL + 4.4;
          const zoneR = xR - 1.8;
          const rowCX = (zoneL + zoneR) / 2;
          const startX = rowCX - ((backRacks.length - 1) * step) / 2 + step * 0.7;

          const rowSpan = Math.max(1.4, backRacks.length * step + 0.4);
          const backTrayZ = backZ - RACK_D / 2 - 0.34;
          const r1TrayX = rack1X - RACK_D / 2 - 0.34;
          _cableTray(rowCX, backTrayZ, rowSpan, 0);
          _cableTray(
            r1TrayX,
            (backTrayZ + rack1Z + RACK_W / 2) / 2,
            0,
            rack1Z + RACK_W / 2 - backTrayZ,
          );
          _cableTray(
            (r1TrayX + rowCX - rowSpan / 2) / 2,
            backTrayZ,
            rowCX - rowSpan / 2 - r1TrayX,
            0,
          );

          _perfTiles(rowCX, backZ + RACK_D / 2 + 0.75, rowSpan, 1.4);
          _perfTiles(rack1X + RACK_D / 2 + 0.75, rack1Z, 1.4, RACK_W + 0.4);

          scene = _rootScene;
          _rootScene.add(shellGroup);

          if (leftRack) {
            const wp1 = toWorld(rack1X, rack1Z);
            _buildRackCabinet(
              leftRack,
              wp1.x,
              wp1.z,
              Math.PI / 2 + roomRotY,
              opts,
              assetAnchorMap,
            );
          }

          backRacks.forEach((rk, i) => {
            const wp = toWorld(startX + i * step, backZ);
            _buildRackCabinet(rk, wp.x, wp.z, roomRotY, opts, assetAnchorMap);
          });

          // Cabinets that are on the real floor plan but not managed by ITAM
          const fx1 = startX - step;
          if (fx1 > xL + 3.0) {
            const w1 = toWorld(fx1, backZ);
            _buildForeignRack(
              { type: "third-party", name: "Ry" },
              w1.x,
              w1.z,
              roomRotY,
            );
            const fx0 = fx1 - step;
            if (fx0 > xL + 2.6) {
              const w0 = toWorld(fx0, backZ);
              _buildForeignRack(
                { type: "empty", name: "Rx" },
                w0.x,
                w0.z,
                roomRotY,
              );
            }
          }
          const wz = toWorld(xR - 0.9, m.roomD / 2 - 1.5);
          _buildForeignRack(
            { type: "third-party", name: "Rz" },
            wz.x,
            wz.z,
            -Math.PI / 2 + roomRotY,
          );

          m.tables.forEach((tbl, ti) => {
            const wp = toWorld(xR - 1.3, backZ + 3.2 + ti * 2.1);
            _buildWorkbenchTable(
              tbl,
              wp.x,
              wp.z,
              -Math.PI / 2 + roomRotY,
              opts,
              assetAnchorMap,
            );
          });

          const rowWp = toWorld(rowCX, backZ + 3.6);
          extraAnchors.push({
            label: `${m.roomKey} Rack Row`,
            pos: new THREE.Vector3(rowWp.x, EYE_HEIGHT, rowWp.z),
            yaw: roomRotY,
            pitch: -0.12,
          });
        }
      } finally {
        scene = _rootScene;
      }

      const entWp = toWorld(m.isSingleLine ? -4.2 : 0, m.roomD / 2 - 0.85);
      roomAnchors.push({
        key: `Room ${m.roomKey}`,
        pos: new THREE.Vector3(entWp.x, EYE_HEIGHT, entWp.z),
        yaw: (m.isSingleLine ? -0.15 : 0) + roomRotY,
        pitch: -0.05,
      });
    });

    // Fiber topology cables from /api/topology
    _buildTopologyCables(bundle.topology || [], assetAnchorMap);

    // Architectural LAB 6237 exit + corridor leading straight to 6233 and in-line left to 6238
    _buildLabExitAndCorridor(
      frontCorridorZ,
      labDoorZ,
      corLeftWallX,
      -(r6233CenterX - r6233W / 2) * 2,
      r6238DoorX,
    );
    extraAnchors.push({
      label: "Lab 6237 Workstations",
      pos: new THREE.Vector3(-0.9, EYE_HEIGHT, labDoorZ + 0.95),
      yaw: Math.PI - 0.42,
      pitch: -0.1,
    });

    const firstRoomAnchor = roomAnchors[0];
    entranceAnchor = {
      pos: new THREE.Vector3(0, EYE_HEIGHT, labDoorZ + 0.65),
      yaw: 0,
      pitch: -0.04,
    };
    overviewAnchor = {
      pos: new THREE.Vector3(
        (floorMinX + floorMaxX) / 2,
        18.2,
        (floorMinZ + floorMaxZ) / 2 + 11.5,
      ),
      yaw: 0,
      pitch: -0.66,
    };

    _finalizeVisuals();
    _renderHudButtons();
    if (!opts.preserveCamera) {
      // Spawn right at LAB 6237 exit: Room 6233 directly in front, Room 6238 beside Lab 6237 on the left (5-10 steps)
      const startAnchor = entranceAnchor || firstRoomAnchor;
      camPos.copy(startAnchor.pos);
      yaw = startAnchor.yaw;
      pitch = startAnchor.pitch;
      flyAnim = null;
    }
  }

  function _renderHudButtons() {
    if (!hudTopEl) return;
    hudTopEl.innerHTML =
      `<button type="button" class="rt3d-hud-btn" onclick="Rack3DTopology.goEntrance()"><i class="fas fa-door-open"></i> Lab 6237 Exit</button>` +
      roomAnchors
        .map(
          (r) =>
            `<button type="button" class="rt3d-hud-btn accent" onclick="Rack3DTopology.flyToRoom('${_esc(r.key)}')"><i class="fas fa-walking"></i> Enter ${_esc(r.key)}</button>`,
        )
        .join("") +
      extraAnchors
        .map(
          (ea, idx) =>
            `<button type="button" class="rt3d-hud-btn" onclick="Rack3DTopology.flyExtra(${idx})"><i class="fas fa-network-wired"></i> ${_esc(ea.label)}</button>`,
        )
        .join("") +
      `<button type="button" class="rt3d-hud-btn" onclick="Rack3DTopology.goAerial()"><i class="fas fa-eye"></i> Aerial View</button>` +
      `<button type="button" class="rt3d-hud-btn ${_showCables ? "accent" : ""}" id="rt3d-cables-btn" onclick="Rack3DTopology.toggleCables()"><i class="fas fa-project-diagram"></i> Cables: ${_showCables ? "ON" : "OFF"}</button>`;
  }

  function _highlightSelectedCables() {
    for (let i = 0; i < cableMeshes.length; i++) {
      const cm = cableMeshes[i];
      const lk = cm.userData.link;
      const hit =
        hoveredCable === cm ||
        (_selectedAssetId != null &&
          (String(lk.source_asset_id) === String(_selectedAssetId) ||
            String(lk.dest_asset_id) === String(_selectedAssetId)));
      const col = hit ? 0xfbbf24 : cm.userData.baseColor;
      cm.material.color.setHex(col);
      if (cm.material.emissive) {
        cm.material.emissive.setHex(col);
        cm.material.emissiveIntensity = hit ? 0.85 : 0.28;
      }
      cm.material.opacity = hit ? 1.0 : _selectedAssetId != null ? 0.24 : 0.85;
    }
  }

  function _openAssetInspector(userData) {
    if (!inspectorEl || !userData?.asset) return;
    const a = userData.asset;
    const live = userData.liveSrv;
    const vis = userData.vis;
    _selectedAssetId = a.id;
    _highlightSelectedCables();

    // Connected topology cables for this asset
    const links = (_dtCache?.topology || []).filter(
      (l) =>
        String(l.source_asset_id) === String(a.id) ||
        String(l.dest_asset_id) === String(a.id),
    );
    const linksHtml = links.length
      ? links
          .map(
            (l) =>
              `<div class="rt3d-insp-link"><i class="fas fa-plug" style="color:#38bdf8"></i> ${_esc(l.cable_label || `${l.source_asset_tag}:${l.source_port} <-> ${l.dest_asset_tag}:${l.dest_port}`)}</div>`,
          )
          .join("")
      : `<div class="dim" style="font-size:11px">No topology cables mapped.</div>`;

    const ifaces = (a.network_interfaces || []).slice(0, 6);
    const ifacesHtml = ifaces.length
      ? ifaces
          .map(
            (nf) =>
              `<span class="rt3d-nic-pill ${nf.status === "up" ? "up" : ""}">${_esc(nf.port_name)}${nf.ips?.length ? ` (${_esc(nf.ips[0])})` : ""}</span>`,
          )
          .join("")
      : "";

    const purposes = _getAssetPurposes(a);
    const pw = _extractAssetPower(a);
    const specsRows = [];
    if (purposes.length)
      specsRows.push(
        `<div><span>Purposes:</span> <b style="color:#a5b4fc">${_esc(purposes.join(", "))}</b></div>`,
      );
    if (a.make || a.model)
      specsRows.push(
        `<div><span>Model:</span> <b>${_esc([a.make, a.model].filter(Boolean).join(" "))}</b></div>`,
      );
    if (a.node_role)
      specsRows.push(
        `<div><span>Role:</span> <b>${_esc(a.node_role)}</b></div>`,
      );
    if (a.cpu_model || a.cpu_cores_total)
      specsRows.push(
        `<div><span>CPU:</span> <b>${a.cpu_cores_total ? a.cpu_cores_total + " cores" : ""} ${_esc(a.cpu_model || "")}</b></div>`,
      );
    if (a.total_ram_gb)
      specsRows.push(
        `<div><span>RAM:</span> <b>${a.total_ram_gb} GB</b></div>`,
      );
    if (a.local_storage_total_tb || a.raw_capacity_tb) {
      specsRows.push(
        `<div><span>Storage:</span> <b>${a.raw_capacity_tb ? a.raw_capacity_tb + " TB Raw" : a.local_storage_total_tb + " TB"}</b></div>`,
      );
    }
    if (a.port_count_fiber || a.port_count_copper) {
      specsRows.push(
        `<div><span>Ports:</span> <b>${a.port_count_fiber || 0} Fiber / ${a.port_count_copper || 0} Copper (${a.base_speed_gbps || 0}G/${a.uplink_speed_gbps || 0}G)</b></div>`,
      );
    }
    if (pw.maxPower || pw.tdp || a.psu_configuration) {
      specsRows.push(
        `<div><span>Power / TDP:</span> <b style="color:#fbbf24">${_formatWatts(pw.maxPower)} Max</b> · <b style="color:#fca5a5">${_formatWatts(pw.tdp)} TDP</b>${a.psu_configuration ? ` (${_esc(a.psu_configuration)})` : ""}</div>`,
      );
    }
    if (a.serial_number)
      specsRows.push(
        `<div><span>Serial:</span> <b class="mono">${_esc(a.serial_number)}</b></div>`,
      );

    const liveHtml = live
      ? `<div class="rt3d-insp-live">
          <div><b>Live Telemetry (${_esc(vis.bucket)})</b></div>
          <div style="margin-top:4px">CPU: <b>${typeof live.cpu === "number" ? live.cpu.toFixed(1) + "%" : "—"}</b> · RAM: <b>${typeof live.memory?.percent === "number" ? live.memory.percent.toFixed(1) + "%" : "—"}</b> · Disk /: <b>${typeof live.root_disk_percent === "number" ? live.root_disk_percent.toFixed(1) + "%" : "—"}</b></div>
          <button type="button" class="btn-primary btn-xs" style="margin-top:8px;width:100%" onclick="openModal('${_esc(live.agent_id)}','${vis.bucket === "Healthy" ? "overview" : "alerts"}')">
            <i class="fas fa-external-link-alt"></i> Open Full Monitor Details
          </button>
        </div>`
      : "";

    inspectorEl.innerHTML = `
      <div class="rt3d-insp-head">
        <div>
          <strong style="font-size:14px">${_esc(a.asset_tag || a.vid || a.hostname)}</strong>
          <span class="rt-mini-tag" style="margin-left:6px;background:rgba(56,189,248,.18);color:${vis.css}">${_esc(vis.aType)}</span>
        </div>
        <button type="button" class="rt3d-insp-close" title="Close Inspector" onclick="Rack3DTopology.closeInspector()"><i class="fas fa-times"></i></button>
      </div>
      <div class="dim" style="font-size:11px;margin-bottom:8px">
        Room ${_esc(a.room || "—")} · ${_esc(userData.rackName)} · U${userData.uStart}${userData.uHeight > 1 ? `–U${userData.uStart + userData.uHeight - 1}` : ""} (${userData.uHeight}U)${userData.autoPlaced ? " (auto-slot)" : ""} · Status: <b>${_esc(a.status || "—")}</b>
      </div>
      ${liveHtml}
      <div class="rt3d-insp-specs">${specsRows.join("")}</div>
      ${ifacesHtml ? `<div class="rt3d-insp-sec"><div class="rt3d-insp-lbl">Interfaces</div><div class="rt3d-nic-wrap">${ifacesHtml}</div></div>` : ""}
      <div class="rt3d-insp-sec"><div class="rt3d-insp-lbl">Topology Cables (${links.length})</div>${linksHtml}</div>`;
    inspectorEl.style.display = "block";
  }

  function _updateMovement(dt) {
    const t = performance.now();
    if (flyAnim) {
      const p = Math.min(1, (t - flyAnim.t0) / flyAnim.dur);
      const ease = 1 - Math.pow(1 - p, 3);
      camPos.lerpVectors(flyAnim.startPos, flyAnim.endPos, ease);
      yaw =
        flyAnim.startYaw +
        (_normalizeAngleDiff(flyAnim.startYaw, flyAnim.endYaw) -
          flyAnim.startYaw) *
          ease;
      pitch =
        flyAnim.startPitch + (flyAnim.endPitch - flyAnim.startPitch) * ease;
      if (p >= 1) flyAnim = null;
      return;
    }

    let moveF = 0,
      moveR = 0;
    if (keys["KeyW"] || keys["ArrowUp"]) moveF += 1;
    if (keys["KeyS"] || keys["ArrowDown"]) moveF -= 1;
    if (keys["KeyD"] || keys["ArrowRight"]) moveR += 1;
    if (keys["KeyA"] || keys["ArrowLeft"]) moveR -= 1;

    if (moveF !== 0 || moveR !== 0) {
      const speed = (keys["ShiftLeft"] || keys["ShiftRight"] ? 7.0 : 3.6) * dt;
      const fwdX = -Math.sin(yaw),
        fwdZ = -Math.cos(yaw);
      const rightX = Math.cos(yaw),
        rightZ = -Math.sin(yaw);
      camPos.x = Math.max(
        worldBounds.minX,
        Math.min(
          worldBounds.maxX,
          camPos.x + (fwdX * moveF + rightX * moveR) * speed,
        ),
      );
      camPos.z = Math.max(
        worldBounds.minZ,
        Math.min(
          worldBounds.maxZ,
          camPos.z + (fwdZ * moveF + rightZ * moveR) * speed,
        ),
      );
    }
  }

  function _updateHover(clientX, clientY) {
    if (!renderer || !camera || !tooltipEl) return;
    const rect = renderer.domElement.getBoundingClientRect();
    ndcMouse.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndcMouse.y = -((clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(ndcMouse, camera);
    const hits = raycaster.intersectObjects(assetMeshes, false);
    if (hits.length) {
      renderer.domElement.style.cursor = "pointer";
      const d = hits[0].object.userData;
      const a = d.asset;
      const live = d.liveSrv;
      const uTxt = `U${d.uStart}${d.uHeight > 1 ? `–U${d.uStart + d.uHeight - 1}` : ""} (${d.uHeight}U)`;
      const ip = (a.ip_list && a.ip_list[0]) || a.ip_addresses || "—";
      const purposes = _getAssetPurposes(a);
      const pw = _extractAssetPower(a);
      tooltipEl.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:3px">
          <strong>${_esc(a.asset_tag || a.vid || a.hostname)}</strong>
          <span style="color:${d.vis.css};font-weight:700;font-size:11px">${_esc(d.vis.aType)} · ${_esc(d.vis.bucket)}</span>
        </div>
        <div style="color:#94a3b8;font-size:11px">${_esc(ip)} · Room ${_esc(a.room || "—")} · ${_esc(d.rackName)} [${_esc(uTxt)}]</div>
        ${purposes.length ? `<div style="font-size:10.5px;color:#a5b4fc;margin-top:2px;font-weight:600">&#127919; ${_esc(purposes.join(", "))}</div>` : ""}
        ${a.model ? `<div style="font-size:11px;color:#cbd5e1;margin-top:2px">${_esc([a.make, a.model].filter(Boolean).join(" "))} · ${pw.tdp ? _formatWatts(pw.tdp) + " TDP" : ""}</div>` : ""}
        ${live ? `<div style="margin-top:4px;font-size:11.5px">CPU: <b>${typeof live.cpu === "number" ? live.cpu.toFixed(1) + "%" : "—"}</b> · RAM: <b>${typeof live.memory?.percent === "number" ? live.memory.percent.toFixed(1) + "%" : "—"}</b></div>` : ""}
        <div style="margin-top:4px;font-size:10px;color:#7dd3fc">Click hardware for specs, cables &amp; live monitor</div>`;
      tooltipEl.style.display = "block";
      tooltipEl.style.left = `${Math.min(window.innerWidth - 280, clientX + 14)}px`;
      tooltipEl.style.top = `${Math.max(10, clientY - 12)}px`;
      return;
    }

    const rackHits = raycaster.intersectObjects(rackHeaderMeshes, false);
    if (rackHits.length) {
      if (hoveredCable) {
        hoveredCable = null;
        _highlightSelectedCables();
      }
      renderer.domElement.style.cursor = "pointer";
      const rd = rackHits[0].object.userData;
      tooltipEl.innerHTML = `<b>${_esc(rd.rackName)}</b><div style="font-size:11px;color:#7dd3fc">Click rack signboard to step directly in front</div>`;
      tooltipEl.style.display = "block";
      tooltipEl.style.left = `${Math.min(window.innerWidth - 240, clientX + 14)}px`;
      tooltipEl.style.top = `${Math.max(10, clientY - 12)}px`;
      return;
    }

    if (_showCables && cableMeshes.length) {
      const cableHits = raycaster.intersectObjects(cableMeshes, false);
      if (cableHits.length) {
        const cm = cableHits[0].object;
        if (hoveredCable !== cm) {
          hoveredCable = cm;
          _highlightSelectedCables();
        }
        const lk = cm.userData.link;
        renderer.domElement.style.cursor = "pointer";
        tooltipEl.innerHTML = `
          <div style="color:#fbbf24;font-weight:700;font-size:11.5px;margin-bottom:2px"><i class="fas fa-plug"></i> ${_esc(lk.cable_label || "Patch Link")}</div>
          <div style="font-size:11px;color:#e2e8f0"><b>${_esc(lk.source_asset_tag)}</b>:${_esc(lk.source_port || "—")} &harr; <b>${_esc(lk.dest_asset_tag)}</b>:${_esc(lk.dest_port || "—")}</div>
          <div style="font-size:10.5px;color:#94a3b8;margin-top:2px">Rm ${_esc(lk.source_room || "—")} ${_esc(lk.source_rack || "")} &harr; Rm ${_esc(lk.dest_room || "—")} ${_esc(lk.dest_rack || "")}</div>`;
        tooltipEl.style.display = "block";
        tooltipEl.style.left = `${Math.min(window.innerWidth - 280, clientX + 14)}px`;
        tooltipEl.style.top = `${Math.max(10, clientY - 12)}px`;
        return;
      }
    }
    if (hoveredCable) {
      hoveredCable = null;
      _highlightSelectedCables();
    }

    renderer.domElement.style.cursor = isDragging ? "grabbing" : "grab";
    tooltipEl.style.display = "none";
  }

  function _initRenderer(container) {
    mountedEl = container;
    container.innerHTML = `
      <div class="rt3d-stage">
        <canvas id="rt3d-canvas"></canvas>
        <div class="rt3d-vignette" style="position:absolute;inset:0;pointer-events:none;background:radial-gradient(ellipse at center,rgba(0,0,0,0) 58%,rgba(2,6,16,0.42) 100%)"></div>
        <div class="rt3d-hud-top" id="rt3d-room-nav"></div>
        <div class="rt3d-inspector" id="rt3d-inspector" style="display:none"></div>
        <div class="rt3d-hud-bottom">
          <div class="rt3d-dpad">
            <span class="rt3d-dpad-spacer"></span>
            <button type="button" class="rt3d-step-btn" title="Walk Forward (W)" onmousedown="Rack3DTopology.stepHold('KeyW',true)" onmouseup="Rack3DTopology.stepHold('KeyW',false)" onmouseleave="Rack3DTopology.stepHold('KeyW',false)"><i class="fas fa-arrow-up"></i></button>
            <span class="rt3d-dpad-spacer"></span>
            <button type="button" class="rt3d-step-btn" title="Strafe Left (A)" onmousedown="Rack3DTopology.stepHold('KeyA',true)" onmouseup="Rack3DTopology.stepHold('KeyA',false)" onmouseleave="Rack3DTopology.stepHold('KeyA',false)"><i class="fas fa-arrow-left"></i></button>
            <button type="button" class="rt3d-step-btn" title="Walk Back (S)" onmousedown="Rack3DTopology.stepHold('KeyS',true)" onmouseup="Rack3DTopology.stepHold('KeyS',false)" onmouseleave="Rack3DTopology.stepHold('KeyS',false)"><i class="fas fa-arrow-down"></i></button>
            <button type="button" class="rt3d-step-btn" title="Strafe Right (D)" onmousedown="Rack3DTopology.stepHold('KeyD',true)" onmouseup="Rack3DTopology.stepHold('KeyD',false)" onmouseleave="Rack3DTopology.stepHold('KeyD',false)"><i class="fas fa-arrow-right"></i></button>
          </div>
          <span class="rt3d-hint"><i class="fas fa-hand-pointer"></i> Drag: Look · <kbd>Scroll</kbd> / <kbd>WASD</kbd>: Walk · Click <b>Rack Sign</b>: Step Up · Click <b>Device</b>: Inspect</span>
        </div>
        <div id="rt3d-tooltip" class="rt3d-tooltip" style="display:none"></div>
      </div>`;

    const canvas = container.querySelector("#rt3d-canvas");
    tooltipEl = container.querySelector("#rt3d-tooltip");
    inspectorEl = container.querySelector("#rt3d-inspector");
    hudTopEl = container.querySelector("#rt3d-room-nav");

    const w = container.clientWidth || 960;
    const h = container.clientHeight || 560;

    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h);
    if (THREE.ACESFilmicToneMapping) {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.06;
    }
    renderer.setClearColor(0x070e1c, 1);

    scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x070e1c, 0.011);
    _setupEnvironment();

    camera = new THREE.PerspectiveCamera(62, w / h, 0.08, 100);
    camera.rotation.order = "YXZ";

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());
    canvas.addEventListener("mousedown", (e) => {
      isDragging = true;
      isStrafeDrag = e.button === 2 || e.button === 1;
      dragMoved = false;
      flyAnim = null;
      lastPointer = { x: e.clientX, y: e.clientY };
    });
    window.addEventListener("mousemove", (e) => {
      if (!renderer || !mountedEl || mountedEl.offsetParent === null) return;
      if (isDragging) {
        const dx = e.clientX - lastPointer.x;
        const dy = e.clientY - lastPointer.y;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) dragMoved = true;
        lastPointer = { x: e.clientX, y: e.clientY };
        if (isStrafeDrag) {
          const rightX = Math.cos(yaw),
            rightZ = -Math.sin(yaw);
          camPos.x -= rightX * dx * 0.015;
          camPos.z -= rightZ * dx * 0.015;
          camPos.y = Math.max(0.7, Math.min(10.0, camPos.y + dy * 0.012));
        } else {
          yaw += dx * 0.0045;
          pitch = Math.max(-1.25, Math.min(0.85, pitch + dy * 0.004));
        }
      } else if (e.target === canvas) {
        _updateHover(e.clientX, e.clientY);
      }
    });
    window.addEventListener("mouseup", () => {
      isDragging = false;
      isStrafeDrag = false;
    });

    canvas.addEventListener("click", (e) => {
      if (dragMoved || !renderer || !camera) return;
      const rect = canvas.getBoundingClientRect();
      ndcMouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      ndcMouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndcMouse, camera);

      const hits = raycaster.intersectObjects(assetMeshes, false);
      if (hits.length) {
        _openAssetInspector(hits[0].object.userData);
        return;
      }
      const rackHits = raycaster.intersectObjects(rackHeaderMeshes, false);
      if (rackHits.length) {
        const rd = rackHits[0].object.userData;
        if (rd?.standPos) _flyTo(rd.standPos, rd.camYaw, rd.camPitch, 680);
      }
    });

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        flyAnim = null;
        const step = -Math.sign(e.deltaY) * 0.9;
        const fwdX = -Math.sin(yaw),
          fwdZ = -Math.cos(yaw);
        camPos.x = Math.max(
          worldBounds.minX,
          Math.min(worldBounds.maxX, camPos.x + fwdX * step),
        );
        camPos.z = Math.max(
          worldBounds.minZ,
          Math.min(worldBounds.maxZ, camPos.z + fwdZ * step),
        );
      },
      { passive: false },
    );

    window.addEventListener("keydown", (e) => {
      if (!mountedEl || mountedEl.offsetParent === null) return;
      if (
        document.activeElement &&
        ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)
      )
        return;
      keys[e.code] = true;
    });
    window.addEventListener("keyup", (e) => {
      keys[e.code] = false;
    });
    window.addEventListener("resize", () => _resize());
  }

  function _resize() {
    if (!renderer || !camera || !mountedEl) return;
    const w = mountedEl.clientWidth;
    const h = mountedEl.clientHeight;
    if (w > 10 && h > 10) {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    }
  }

  let lastFrameTs = 0;
  function _startLoop() {
    if (animId) return;
    lastFrameTs = performance.now();
    const tick = (now) => {
      animId = requestAnimationFrame(tick);
      if (
        !mountedEl ||
        mountedEl.offsetParent === null ||
        !renderer ||
        !scene ||
        !camera
      )
        return;
      const dt = Math.min(0.05, (now - lastFrameTs) / 1000);
      lastFrameTs = now;
      _updateMovement(dt);
      camera.position.copy(camPos);
      camera.rotation.y = yaw;
      camera.rotation.x = pitch;

      const showCeil = camPos.y < WALL_H - 0.05;
      for (let i = 0; i < ceilingItems.length; i++)
        ceilingItems[i].visible = showCeil;
      const pulse = 0.78 + 0.42 * Math.sin(now * 0.008);
      for (let i = 0; i < pulseLeds.length; i++) {
        if (pulseLeds[i].userData.critical) pulseLeds[i].scale.setScalar(pulse);
      }
      for (let i = 0; i < airflowParticles.length; i++) {
        const p = airflowParticles[i];
        const ud = p.userData;
        if (ud.axis === "y")
          p.position.y = ud.baseY + Math.sin(now * 0.003 + ud.phase) * ud.amp;
        else if (ud.axis === "z")
          p.position.z = ud.baseZ + Math.sin(now * 0.003 + ud.phase) * ud.amp;
      }
      if (_showCables && cablePulses.length) {
        const tSec = now * 0.001;
        for (let i = 0; i < cablePulses.length; i++) {
          const cp = cablePulses[i];
          const u = (tSec * cp.userData.speed + cp.userData.phase) % 1;
          cp.userData.curve.getPointAt(u, cp.position);
        }
      }
      for (let i = 0; i < labWorkerAnims.length; i++) {
        const w = labWorkerAnims[i];
        const ph = now * 0.007 + w.phase;
        w.leftArm.rotation.x = Math.sin(ph) * 0.09;
        w.rightArm.rotation.x = Math.sin(ph + 1.9) * 0.09;
        w.headGrp.rotation.y = Math.sin(now * 0.0012 + w.phase) * 0.24;
      }

      renderer.render(scene, camera);
    };
    animId = requestAnimationFrame(tick);
  }

  function _stopLoop() {
    if (animId) {
      cancelAnimationFrame(animId);
      animId = null;
    }
    Object.keys(keys).forEach((k) => {
      keys[k] = false;
    });
  }

  window.Rack3DTopology = {
    async mount(container, liveServers, options) {
      if (!renderer || !container.querySelector("#rt3d-canvas")) {
        _initRenderer(container);
      }
      _resize();
      _startLoop();
      requestAnimationFrame(_resize);

      const opts = Object.assign(
        { liveServers: liveServers || [] },
        options || {},
      );
      if (!_dtLoading) {
        _dtLoading = true;
        if (!_dtCache && hudTopEl) {
          hudTopEl.innerHTML = `<span class="rt3d-hud-btn"><i class="fas fa-spinner fa-spin"></i> Loading Digital Twin (${_esc(DT_BASE)})…</span>`;
        }
        let bundle = null;
        try {
          bundle = await _fetchDigitalTwinBundle(Boolean(opts.forceRefresh));
        } catch (err) {
          console.error("[rack3d] Failed to load digital twin API:", err);
          if (hudTopEl) {
            hudTopEl.innerHTML = `<span class="rt3d-hud-btn" style="border-color:#ef4444;color:#fca5a5"><i class="fas fa-exclamation-triangle"></i> Digital Twin API unreachable (${_esc(DT_BASE)})</span>`;
          }
          _dtLoading = false;
          return;
        }
        try {
          buildScene(bundle, opts);
        } catch (err) {
          console.error("[rack3d] Scene render error:", err);
          if (hudTopEl) {
            hudTopEl.innerHTML = `<span class="rt3d-hud-btn" style="border-color:#ef4444;color:#fca5a5"><i class="fas fa-exclamation-triangle"></i> 3D Render Error: ${_esc(err.message || err)}</span>`;
          }
        } finally {
          _dtLoading = false;
        }
      } else if (_dtCache) {
        buildScene(_dtCache, opts);
      }
    },
    flyToRoom(roomKey) {
      const target = roomAnchors.find(
        (r) => r.key === roomKey || r.key.endsWith(String(roomKey)),
      );
      if (target) _flyTo(target.pos, target.yaw, target.pitch, 750);
    },
    flyExtra(idx) {
      const target = extraAnchors[idx];
      if (target) _flyTo(target.pos, target.yaw, target.pitch, 800);
    },
    goEntrance() {
      _flyTo(entranceAnchor.pos, entranceAnchor.yaw, entranceAnchor.pitch, 750);
    },
    goAerial() {
      _flyTo(overviewAnchor.pos, overviewAnchor.yaw, overviewAnchor.pitch, 800);
    },
    toggleCables() {
      _showCables = !_showCables;
      if (cableGroup) cableGroup.visible = _showCables;
      _renderHudButtons();
    },
    closeInspector() {
      _selectedAssetId = null;
      _highlightSelectedCables();
      if (inspectorEl) inspectorEl.style.display = "none";
    },
    stepHold(code, active) {
      flyAnim = null;
      keys[code] = active;
    },
    pause() {
      _stopLoop();
    },
    resize() {
      _resize();
    },
  };
})();