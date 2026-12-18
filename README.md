<div align="center">

<img src="assets/hero_banner.svg" alt="VEDAS Server Monitoring Platform Animated Banner" width="100%"/>

<br/>

[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?style=for-the-badge&logo=python&logoColor=white)](#quick-start-central-server)
[![Flask](https://img.shields.io/badge/Flask-SQLAlchemy%20WAL-0f172a?style=for-the-badge&logo=flask&logoColor=white)](#system-architecture)
[![Three.js](https://img.shields.io/badge/3D%20Twin-Three.js%20WebGL-049EF4?style=for-the-badge&logo=threedotjs&logoColor=white)](#3d-datacenter-digital-twin--onboarding)
[![Highcharts](https://img.shields.io/badge/Analytics-Highcharts-78758C?style=for-the-badge)](#telemetry-room-thermal--gpu-analytics)
[![Archives](https://img.shields.io/badge/History-zlib%20.bin%20Archives-10B981?style=for-the-badge)](#background-daemons--long-term-archival)
[![REST Studio](https://img.shields.io/badge/API%20Explorer-102%20Endpoints-6366F1?style=for-the-badge)](#rest-api--interactive-explorer)

<br/>

[Interactive Tour](#live-platform-tour) · [3D Digital Twin](#3d-datacenter-digital-twin--onboarding) · [Architecture](#system-architecture) · [Auto-Mount Pipeline](#self-healing-mounts--service-stacks) · [Quick Start](#quick-start-central-server) · [Agent Setup](#agent-deployment--lifecycle)

</div>

<br/>

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## Live Platform Tour

> Centralized fleet observability engineered for **both LAN clusters and air-gapped / no-DNS datacenters** — combining sub-minute Python telemetry, an interactive 3D walkthrough of physical rooms and rack elevations, WinDirStat-style filesystem treemaps, self-healing mount forensics, and long-term binary archives.

<div align="center">
  <img src="screenshots/demo_platform_tour.gif" alt="VEDAS Server Monitor — End-to-End Platform Walkthrough" width="96%"/>
  <br/>
  <sub><i>Live platform walkthrough: Fleet Health Overview → Grouped Servers → WinDirStat Storage Treemap → Room Thermal Full History → GPU &amp; NFS Analytics → Mounts Portal → Service Stacks → Custom View → 102-Endpoint REST Studio.</i></sub>
</div>

<br/>

| Platform Pillar | Engineering Highlights |
| :--- | :--- |
| **Fleet & Hex Command Center** | Live CPU, Memory, Root Storage, Load, Swap, Network RX/TX, IPMI &amp; hardware sensor temperatures, clickable Node Hex Map, alert leaderboards, and one-click critical host triage. |
| **3D Datacenter Digital Twin** | Interactive Three.js walkthrough + 2D Rack Elevation Sheet mapping Rooms (`6233`, `6238`, Lab `6237`), `2U`/`4U` slot elevations, cooling units, redundant rear PSUs, TDP metadata, and live topology fiber/copper cabling via `/api/digital-twin`. |
| **Self-Healing Mounts Portal** | `/etc/fstab` vs `/proc/mounts` diffing, NFS/CIFS latency probes, pre-mount hidden directory `du`/`ls` audit, safe `/tmp/mount_backup/` bind-mount relocation, **5x @ 1m Auto-Mount recovery**, and daily background retry daemon. |
| **WinDirStat Storage Treemap** | On-demand `Analyse usage` scan rendering size-proportional Cushion Treemaps grouped by category (Archives, Logs, Code, Models, Media, DBs) with breadcrumb folder zoom and top-file tables. |
| **Room Thermal & GPU Analytics** | Unified live DB + monthly compressed `.bin` full-history room/rack thermal charts, multi-server comparison curves, NVIDIA GPU telemetry (`nvidia-smi`), NFS latency rankings, and 0–100 Fleet Health Scores. |
| **Service Stacks & Alert Webhook** | Automatic inventory of Web (`Nginx`, `Apache`), Databases, `NFS`, `NTP`, `DHCP`, `DNS`, WSGI/ASGI (`Gunicorn`, `Uvicorn`, `uWSGI`), and Flask/Django services, plus **RIDAM** &amp; **GeoEntity** failure detection forwarded asynchronously via `alert_socket.py`. |
| **Custom View & Binary Archives** | Drag-to-merge multi-host widget canvas with saved View Presets, paired with rolling `zlib+pickle` binary chunk archival, `RLock` + SQLite WAL (`busy_timeout=30000`), `VACUUM` compaction, and CSV/ZIP export. |

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## 3D Datacenter Digital Twin & Onboarding

<table>
  <tr>
    <td width="58%" align="center">
      <img src="screenshots/demo_rack3d_walkthrough.gif" alt="Live 3D Datacenter Flythrough Animation" width="100%"/><br/>
      <b>Interactive 3D Datacenter Walkthrough (Live WebGL Capture)</b> — Smooth camera transitions from Lab <code>6237</code> entrance into Room <code>6233</code> Glass Server Bay, rear PSU &amp; fiber harness view, Room <code>6238</code> rack row, and full aerial floorplan.
    </td>
    <td width="42%" align="center">
      <img src="screenshots/demo_welcome_3d.gif" alt="Animated 3D Onboarding Cluster" width="100%"/><br/>
      <b>Animated 3D Welcome &amp; Guided Tour</b> — Live spinning Three.js optical cluster hero paired with an interactive spotlight walkthrough and searchable Tab Guide.
    </td>
  </tr>
</table>

<details>
<summary><b>Inspect Full-Resolution 3D Walkthrough Stills &amp; High-DPI Fleet Screens</b></summary>
<br/>
<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/02_rack_topology_3d.png" alt="3D Walkway Entrance" width="100%"/><br/>
      <b>Walkable Facility Entrance</b> — Spatial view from Lab <code>6237</code> exit looking toward Rooms <code>6233</code> and <code>6238</code>.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/02b_rack_3d_server_bay.png" alt="Room 6233 Glass Server Bay" width="100%"/><br/>
      <b>Room 6233 Glass Server Bay</b> — Aligned rack cabinets with U-slot elevation indicators, live telemetry chassis colors, and in-rack coolers.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/02c_rack_3d_rear_cables.png" alt="Rear PSUs and Topology Cables" width="100%"/><br/>
      <b>Rear PSUs &amp; Topology Cabling</b> — Redundant PSU modules (<code>PSU1</code>/<code>PSU2</code>), TDP ratings, and point-to-point network cabling.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/00_welcome_3d_modal.png" alt="Welcome Modal Static High-DPI" width="100%"/><br/>
      <b>3D Welcome Modal &amp; Quick Start Cards</b> — Onboarding entry point with skip/relaunch state stored in browser preferences.
    </td>
  </tr>
</table>
</details>

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## Fleet Command, Host Drilldown & Cushion Treemap

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="screenshots/01_overview.png" alt="Fleet Health Overview and Node Hex Map" width="100%"/><br/>
      <b>Fleet Health Overview</b> — Live status counters (<code>24</code> hosts · <code>108/1033</code> mounts), interactive color-coded Node Hex Map, alert bar breakdown, and attention triage bar.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/03_servers_grid.png" alt="Grouped Servers Grid" width="100%"/><br/>
      <b>Grouped Server Grid</b> — Per-host CPU, RAM, Root Disk, Load Average, Swap, rack metadata, and direct storage analysis triggers.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/04_server_detail_gpu.png" alt="H100 Node Drilldown Modal" width="100%"/><br/>
      <b>Host Detail Inspector (<code>V1G4</code>)</b> — 128-core CPU telemetry, <code>2.0 TB</code> memory distribution, DMI hardware info, active <code>VLLM</code> processes, and Reboot/Shutdown actions.
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="screenshots/05_storage_treemap.png" alt="WinDirStat Cushion Treemap Disk Analyzer" width="100%"/><br/>
      <b>WinDirStat-Style Cushion Treemap</b> — On-demand filesystem breakdown colored by artifact type (Archives, Logs, Code, Models, Media, DBs) with breadcrumb directory zoom and top-consumer depth tables.
    </td>
  </tr>
</table>

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## Telemetry, Room Thermal & GPU Analytics

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/07_analytics_metrics.png" alt="Host Telemetry Charts" width="100%"/><br/>
      <b>Per-Host Multi-Chart Analytics</b> — Interactive Highcharts time-series for CPU, Memory, Root Storage, Network <code>RX/TX</code> Throughput, 1m Load, and Thermal Peak.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/08_analytics_room_temperature.png" alt="Room-Wise Full History Thermal Chart" width="100%"/><br/>
      <b>Room-Wise Full-History Temperature (°C)</b> — Combines compressed binary archives with live DB metrics across rooms (<code>6233</code>, <code>6238</code>) and individual rack cabinets.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/09_analytics_gpu_nfs.png" alt="GPU Cluster and NFS Latency" width="100%"/><br/>
      <b>GPU Cluster, NFS Latency &amp; Health Scores</b> — NVIDIA H100/V100 utilization, VRAM, power wattage, NFS probe latency rankings, 7d health scores, and 30d alert trends.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/12_custom_view.png" alt="Custom View Drag-Merge Builder" width="100%"/><br/>
      <b>Custom View Drag-Merge Canvas</b> — Select arbitrary host groups, metric entities, and chart types; drag widgets onto one another to merge and save user presets.
    </td>
  </tr>
</table>

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## Self-Healing Mounts & Service Stacks

<div align="center">
  <img src="assets/automount_pipeline.svg" alt="Animated 5-Attempt Mount Verification and Safe Backup Pipeline" width="100%"/>
</div>

<br/>

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="screenshots/10_mounts_portal.png" alt="Mounts Analysis Portal Expanded Row" width="100%"/><br/>
      <b>Mounts Analysis Portal</b> — Global mount KPIs paired with verbatim <code>/etc/fstab</code> entries, hidden pre-mount directory detection (<code>DU</code>), host ping, probe latency, 1-click Repair, and 5x @ 60s Auto-Mount.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/11_service_stacks.png" alt="Service Stacks Explorer" width="100%"/><br/>
      <b>Service Stacks &amp; Discovery</b> — Categorized fleet view across Web, DB, NFS, NTP, DHCP, DNS, Gunicorn/Uvicorn/uWSGI, Flask/Django, and critical <code>ridam</code> / <code>geoentity</code> workloads.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/06_alerts_center.png" alt="Alerts Center" width="100%"/><br/>
      <b>Grouped Alerts Center</b> — Consolidated triage across Stale Mounts, Root Storage limits, Memory pressure, Thermal spikes, Offline hosts, and RIDAM/GeoEntity failures.
    </td>
  </tr>
</table>

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## Diagnostics, Archives & REST API Explorer

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/13_diagnostics.png" alt="Archive and Database Health Diagnostics" width="100%"/><br/>
      <b>Binary Archive &amp; DB Diagnostics</b> — Inspect live DB vs compressed <code>.bin</code> archive volume metrics, trigger on-demand archival or SQLite <code>VACUUM</code>, and export CSV/ZIP archives.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/14_api_explorer.png" alt="Interactive REST API Explorer" width="100%"/><br/>
      <b>Interactive API Explorer (102 Endpoints)</b> — Category/method filters, target host context binding, smoke-test assertions (<code>ASSERT PASS</code>), one-click <code>cURL</code> copy, and formatted JSON output.
    </td>
  </tr>
</table>

<div align="center">
  <img src="assets/pulse_divider.svg" alt="" width="100%"/>
</div>

## System Architecture

<div align="center">
  <img src="assets/architecture_flow.svg" alt="Animated System Architecture & Telemetry Dataflow" width="100%"/>
</div>

<details>
<summary><b>View Text Mermaid Source Diagram</b></summary>

```mermaid
flowchart LR
    subgraph ManagedNodes["Managed Servers (24+ Hosts)"]
        A1["agent.py<br/>/opt/server-agent"]
        SYS["System & Hardware<br/>CPU · RAM · Disk · GPU · IPMI<br/>systemd · ss · /etc/fstab · /proc/mounts"]
        SYS --> A1
    end

    subgraph Central["Central Monitoring Server (Flask + SQLAlchemy)"]
        direction TB
        API["agent_routes.py & routes.py<br/>REST API · Dashboard · OTA Push"]
        SI["service_inventory.py<br/>Web/DB/NFS/WSGI/RIDAM/GeoEntity"]
        MP["mount_portal.py<br/>Fstab Diff & Auto-Mount Recovery"]
        BG["background_tasks.py (30s Loop)<br/>Offline Detector · Daily Automount · Archiver"]
        AL["alert_socket.py<br/>Cooldown-Deduplicated Webhook"]
        EXT["extensions.py<br/>RLock + SQLite WAL (30s timeout)"]

        API --> SI
        API --> MP
        API --> AL
        API --> EXT
        BG --> EXT
        BG --> AL
    end

    subgraph Storage["Persistent Storage (/DATA/monitoring_apps_data/server_monitor)"]
        DB[("monitor.db<br/>SQLite WAL (13 Tables)")]
        ARC[("archives/*.bin<br/>Monthly zlib + pickle chunks")]
        CJ["centralized_state.json<br/>Fleet Mount Snapshot"]
    end

    subgraph External["External Integrations & UI"]
        UI["Web UI<br/>Highcharts · Three.js 3D · REST Studio"]
        DT["Digital Twin ITAM API<br/>Rooms · Racks · Assets · Topology"]
        WH["Alert Socket Receiver<br/>http://127.0.0.1:5015/push-alert"]
    end

    A1 -- "POST telemetry / GET pending-commands" --> API
    API -- "Queue remote cmds (mount, scan, OTA, power)" --> A1
    EXT --> DB
    BG -- "archive_manager.py (every 600s)" --> ARC
    MP --> CJ
    UI -- "HTTP/JSON (/server_monitor/api/*)" --> API
    API -- "/api/digital-twin proxy" --> DT
    AL -- "POST /push-alert" --> WH
```

</details>

---

## Project Structure

```text
server-monitor/
├── app.py                        # Flask application factory, WAL pragmas & schema auto-migration
├── extensions.py                 # Persistent data root wiring (/DATA/monitoring_apps_data/server_monitor) & write locks
├── routes.py                     # Main HTML UI route with automatic static asset mtime cache-busting
├── agent_routes.py               # Telemetry ingestion, alert evaluation, analytics, 3D Digital Twin & 102-route REST catalog
├── models.py                     # 13 SQLAlchemy models (Agent, AgentMetric, AlertEvent, CrashEvent, MountTelemetry, ...)
├── mount_portal.py               # Centralized mount telemetry tracking, fstab entry reconstruction & JSON state export
├── service_inventory.py          # Cross-fleet stack classification & RIDAM/GeoEntity service health evaluation
├── archive_manager.py            # Monthly zlib+pickle binary archival, historical query union, VACUUM & CSV/ZIP export
├── background_tasks.py           # 30s daemon loop: offline detection, daily 5x@60s automount & 10m archive compaction
├── alert_socket.py               # Thread-pooled alert forwarder with escalation & cooldown deduplication
├── migrate_db.py                 # Standalone DB column migration helper
├── agent.py                      # Autonomous host agent (psutil/requests with stdlib /proc offline fallback)
├── requirements.txt              # Central server dependencies (Flask, Flask-SQLAlchemy, psutil, requests, Werkzeug)
├── agent/
│   ├── install.sh                # Automated SSH remote installer -> /opt/server-agent & monitor-agent.service
│   └── config.example.json       # Sample agent configuration
├── scripts/
│   └── check_hidden_mount_data.sh# Standalone bind-mount diagnostic helper for hidden files under mount points
├── assets/                       # Custom animated SVG banners, architecture & mount-pipeline visuals
├── screenshots/                  # Captured PNG dashboard frames & animated Three.js / tour GIF reels
├── templates/
│   └── index.html                # Single-page dashboard shell & modal templates
└── static/
    ├── css/
    │   ├── style.css             # Core dark-glass theme, grids, modals & treemap styles
    │   └── all.min.css           # Bundled offline icon stylesheets
    └── js/
        ├── monitor.js            # Core UI controller, overview, host modal, WinDirStat treemap & live polling
        ├── rack3d.js             # Three.js 3D walkable datacenter, rack elevation cabinets, PSUs & cabling
        ├── analytics.js          # Per-host & comparison Highcharts telemetry curves
        ├── service_stacks.js     # Service Stacks explorer & RIDAM/GeoEntity management
        ├── features.js           # Mounts Portal, Analytics extensions, Custom View Builder, Diagnostics & API Explorer
        ├── alerts.js             # Alert grouping, severity filtering & dismissal controls
        ├── agents.js             # Agent provisioning, token copy, OTA push & config modal
        ├── onboarding.js         # 3D Welcome modal, spotlight step tour & interactive Tab Manual
        └── *.min.js / highchart  # Offline-bundled Three.js, Highcharts, Chart.js & Exporting libraries
```

---

## Quick Start (Central Server)

### 1. Create Environment & Install Dependencies

```bash
cd /home/sac/Mihir/server-monitor
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

### 2. Run Directly (Development / LAN)

```bash
export SERVER_MONITOR_DATA_DIR="/DATA/monitoring_apps_data/server_monitor"
python app.py
# Listens on http://0.0.0.0:1212 (override with PORT=<port>)
```

### 3. Production WSGI (Gunicorn Example)

> **Important:** Because background monitoring and archival threads start inside the Flask worker, use a single worker process with multiple threads (`-w 1 --threads 8`) or let the centralized WSGI gateway manage workers cleanly with SQLite WAL enabled.

```bash
gunicorn -w 1 --threads 8 -b 0.0.0.0:1212 "app:create_app()"
```

---

## Configuration & Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `1212` | HTTP port bound when running `python app.py`. |
| `SECRET_KEY` | `dev-secret-change-me` | Flask session secret key. Set a strong random string in production. |
| `SERVER_MONITOR_DATA_DIR` | `/DATA/monitoring_apps_data/server_monitor` | Persistent root directory housing `monitor.db`, `centralized_state.json`, and `archives/`. |
| `SERVER_MONITOR_AUTO_MIGRATE` | Auto for default root | Automatically migrates legacy `./monitor.db` and `./data/` into `SERVER_MONITOR_DATA_DIR`. Set `0` to disable or `1` to force on custom paths. |
| `DATABASE_URL` | `sqlite:///<DATA_DIR>/monitor.db` | Optional custom SQLAlchemy database URI. |
| `CENTRAL_URL` | Request host derived | Base URL advertised in UI agent install commands. |
| `DIGITAL_TWIN_API_BASE` | `http://192.168.2.137:8080/vedas_itam` | Upstream Digital Twin ITAM base URL queried for `/api/locations/digital-twin`, `/api/locations`, `/api/assets`, and `/api/topology`. |
| `ALERT_ENDPOINT` | `http://127.0.0.1:5015/push-alert` | External webhook receiver for async alert notifications. |
| `MONITOR_SOURCE` | `server_monitor_dashboard` | `source` identifier field sent in webhook alert payloads. |
| `ALERT_TIMEOUT` | `3` | Request timeout in seconds when pushing to `ALERT_ENDPOINT`. |
| `ALERT_COOLDOWN_SEC` | `300` | Minimum seconds between repeated webhook notifications for the same unresolved `(agent_id, alert_key)` unless severity escalates. |
| `POWER_ADMIN_ID` | `admin` | Initial Power Control administrator username seeded into `system_config`. |
| `POWER_ADMIN_PASS` | *(seeded default)* | Initial Power Control administrator password (stored hashed via Werkzeug in DB). |

---

## Reverse Proxy Deployment (`/server_monitor/`)

When hosting behind **Nginx** or another reverse proxy under `/server_monitor/`, forward both HTTP traffic and proxy headers:

```nginx
location /server_monitor/ {
    proxy_pass http://127.0.0.1:1212/;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;
}
```

> **Note:** Front-end asset requests resolve dynamically relative to `/server_monitor/` (`static/js/*.js`, `/server_monitor/api/*`) with automatic mtime cache-busting (`routes.py`) and `Cache-Control: no-cache, no-store, must-revalidate` headers (`app.py`).

---

## Agent Deployment & Lifecycle

The host agent (`agent.py`) runs with zero external pip requirements if deployed onto air-gapped / no-DNS nodes (falling back cleanly from `psutil`/`requests` to native Python `urllib` + `/proc` parsing).

### Automated SSH Installation

1. Open **Manage Agents → Add Server** in the dashboard to generate an agent token.
2. Push via `agent/install.sh` (or run the generated one-liner from the UI):

```bash
./agent/install.sh <ssh_user> <host_ip> http://<central_ip>:1212 <agent_token> [poll_interval]
# Optional environment flags:
#   SSHPASS=... SUDO_PASS=... FALLBACK_URLS="http://secondary:1212" ./agent/install.sh ...
```

The installer copies `agent.py` to `/opt/server-agent/agent.py`, writes `/etc/monitor-agent/config.json` (`0600`), and enables systemd unit `monitor-agent.service`:

```bash
sudo systemctl status monitor-agent
sudo journalctl -u monitor-agent -f
```

### Agent Operations Supported Remotely

* **Live Telemetry:** CPU, RAM, swap, disk I/O, network rates, local disks, mount health (`timeout`-guarded stat/df), `/etc/fstab` diffing, temperatures (IPMI / `sensors`), NVIDIA GPUs (`nvidia-smi`), SSH sessions, systemd units, processes, and service stacks.
* **OTA Updates:** Push new `agent.py` versions across single or all hosts directly from **Manage Agents**.
* **Queued Actions:** Asynchronous execution of `mount_repair`, `auto_mount` (5x @ 60s with `/tmp/mount_backup/` bind-mount check), `mount_diagnose`, `inspect_hidden`, `storage_scan`, `network_speed_test`, `service_control`, `kill_process`, `kick_ssh`, `reboot`, and `shutdown`.

---

## Background Daemons & Long-Term Archival

`background_tasks.py` runs continuously in a dedicated daemon thread (`monitor-background`) every **30 seconds**:

1. **Offline & Crash Detection (`check_offline_agents`)**: Flags agents silent longer than `max(45, poll_interval * 3)` seconds, records an open `CrashEvent` with the node's pre-outage service & process snapshot, logs a critical `AlertEvent`, and triggers `alert_socket.py`.
2. **Daily Auto-Mount Check (`run_daily_automount_check`)**: Every `86400` seconds (24 hours), when enabled in the Mounts Portal (`auto_mount_daily_enabled`), queues `auto_mount` (`max_attempts=5`, `retry_delay=60s`) for any online node reporting `UNMOUNTED`, `STALE`, or `ERROR` shares.
3. **Rolling Binary Archival (`archive_old_records`)**: Runs ~2 minutes after server start and every **600 seconds** (10 minutes) thereafter (`metric_days=3`, `alert_days=30`, `snapshot_days=3`, `command_days=3`), compacting aged rows into monthly compressed `.bin` files inside `<DATA_DIR>/archives/` and automatically refreshing the in-memory thermal archive index.
4. **Concurrency Hardening**: Serializes write transactions with `db_write_lock` (`RLock`), SQLite `PRAGMA journal_mode=WAL`, `PRAGMA synchronous=NORMAL`, and `PRAGMA busy_timeout=30000` (`30s` lock wait).

---

## Database Schema Reference

All 13 tables are managed in SQLAlchemy (`models.py`) under `<DATA_DIR>/monitor.db`:

| Table | Purpose |
| :--- | :--- |
| `agents` | Registered/provisioned hosts, tokens, metadata (`group`, `room_number`, `rack_number`, `asset_id`), poll intervals, `agent_version`, and queued `pending_commands`. |
| `agent_metrics` | Time-series JSON telemetry snapshots (rotated into monthly binary `.bin` archives after retention window). |
| `agent_schedule_changes` | Audit log of per-agent polling interval modifications. |
| `alert_events` | Historical record of active and past critical/warning alerts (`mount`, `storage`, `memory`, `cpu`, `temperature`, `ridam`, `geoentity`, `offline`). |
| `process_snapshots` | Stored systemd service lists and top CPU/memory process snapshots. |
| `crash_events` | Tracks agent offline outages & unexpected reboots with culprit & pre-crash context. |
| `expected_mounts` | Discovered `/etc/fstab` share definitions and raw fstab lines per server. |
| `mount_telemetry` | Per-mount health (`HEALTHY`, `UNMOUNTED`, `STALE`, `CRITICAL_SPACE`, `WARNING_SPACE`), latency `ms`, hidden pre-mount directory detections, and backup metadata. |
| `operation_logs` | Mount repair, automount attempt, diagnostics, and portal action logs. |
| `user_session_tracks` | Cross-fleet SSH login activity indexed by username and client source IP. |
| `agent_command_results` | Execution status and JSON outputs for asynchronous queued agent commands. |
| `view_presets` | User-scoped saved layouts & filters for dashboards and Custom View canvases. |
| `system_config` | Portal configuration keys (`power_admin_id`, hashed password, daily automount toggle, RIDAM/GeoEntity baseline entries). |

---

## REST API & Interactive Explorer

All API endpoints are live-documented inside the dashboard via **API Explorer** (`102` registered endpoint entries across 10 categories) as well as standalone JSON/HTML at `/server_monitor/api/endpoints_info?format=json`:

| Category | Example Endpoints |
| :--- | :--- |
| **Agents & Status** | `GET /api/status`, `GET /api/fleet/overview?hours=24`, `GET /api/agents`, `POST /api/agents/<id>/update`, `GET /api/alerts` |
| **Analytics & Thermal** | `GET /api/analytics/room_temperatures?hours=0`, `GET /api/gpu/overview`, `GET /api/server_health_score?days=7`, `GET /api/alert_trends?days=30` |
| **Mounts Portal** | `GET /api/mounts/state`, `POST /api/fstab/scan`, `POST /api/mount/repair`, `POST /api/mount/automount`, `POST /api/mount/inspect-hidden` |
| **Service Stacks** | `GET /api/service-stacks`, `GET /api/servers/<id>/service-stacks`, `POST /api/service-stacks/scan`, `POST /api/app-service-alerts/clear` |
| **Diagnostics & Network** | `POST /api/network_speed_test`, `POST /api/analyze_storage`, `GET /api/crashes`, `GET /api/user_tracking`, `GET /api/audit_logs` |
| **Archives & Digital Twin** | `GET /api/archive/summary`, `POST /api/archive/run`, `POST /api/archive/compact`, `GET /api/archive/export/csv`, `GET /api/digital-twin` |

---

## Troubleshooting

* **`database is locked` on high-frequency agent polls**: Confirm `SERVER_MONITOR_DATA_DIR` points to local/fast POSIX storage (not an unstable lockless network share) and verify WAL mode is active (`monitor.db-wal` alongside `monitor.db`).
* **3D Digital Twin shows "Digital Twin API unreachable"**: Check connectivity from the central host to `DIGITAL_TWIN_API_BASE` (`/api/locations/digital-twin`, `/api/locations`, `/api/assets`, `/api/topology`). The 3D walkthrough degrades gracefully using locally stored room/rack metadata when ITAM is offline.
* **Agent stays offline after provisioning**: Run `sudo systemctl status monitor-agent` and `sudo journalctl -u monitor-agent -n 30 --no-pager` on the target host and confirm outbound TCP access to `central_url` in `/etc/monitor-agent/config.json`.
* **Hidden files detected underneath an active mount**: Run **Inspect Hidden Data** in the Mounts Portal or use the `Auto-Mount (5x @ 1m)` flow to safely bind-mount underlying data to `/tmp/mount_backup/` before remounting the target NFS/CIFS export.

---

## Security Considerations

* Restrict dashboard access to trusted internal subnets or terminate TLS + authentication at the reverse proxy layer (`Nginx` / VPN).
* Agent tokens in `/etc/monitor-agent/config.json` should remain `0600` (`root`-only readable).
* Rotate `SECRET_KEY` and change the default Power Control credentials (`POWER_ADMIN_ID` / `POWER_ADMIN_PASS`) immediately before exposing **Reboot / Shutdown** controls.
* Keep `monitor.db*`, `data/`, and `.env` excluded via `.gitignore` prior to committing or pushing to remote repositories.
