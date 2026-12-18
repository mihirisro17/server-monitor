<div align="center">

# VEDAS Server Monitoring Platform

**Centralized real-time Linux & GPU fleet observability, network mount forensics, interactive 3D datacenter digital twin, WinDirStat-style disk treemaps, and remote diagnostics.**

[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?logo=python&logoColor=white)](#quick-start-central-server)
[![Flask](https://img.shields.io/badge/Backend-Flask%20%2B%20SQLAlchemy-000000?logo=flask&logoColor=white)](#system-architecture)
[![Storage](https://img.shields.io/badge/Storage-SQLite%20WAL%20%2B%20zlib%20Archives-003B57?logo=sqlite&logoColor=white)](#background-daemons--long-term-archival)
[![3D](https://img.shields.io/badge/3D%20Twin-Three.js%20WebGL-049EF4?logo=threedotjs&logoColor=white)](#3d-datacenter--rack-digital-twin)
[![Charts](https://img.shields.io/badge/Analytics-Highcharts-78758C)](#telemetry-analytics--room-thermal-history)
[![Agent](https://img.shields.io/badge/Agent-Zero--Dependency%20Python-10B981)](#agent-deployment--lifecycle)

Built for both connected LAN clusters and **air-gapped / no-DNS** datacenter environments.

[UI Showcase](#visual-ui-showcase) · [Architecture](#system-architecture) · [Quick Start](#quick-start-central-server) · [Agent Setup](#agent-deployment--lifecycle) · [API Explorer](#rest-api--interactive-explorer) · [Database](#database-schema-reference)

<br/>

<img src="screenshots/01_overview.png" alt="VEDAS Server Monitor — Fleet Overview & Hex Map" width="100%"/>

*Fleet Overview displaying active health KPIs, interactive Node Hex Map, alert leaderboards, and live attention banners.*

</div>

---

## Key Capabilities

| Area | Highlights |
| :--- | :--- |
| **Fleet & Hex Telemetry** | Live CPU, Memory, Root Disk, Load Average, Swap, Network Throughput (`RX`/`TX`), IPMI Inlet & Hardware Sensor Temperatures, interactive Node Hex Map, and multi-server status filters. |
| **3D Datacenter Digital Twin** | Interactive Three.js walkthrough & 2D Rack Elevation Sheet mapping Rooms (`6233`, `6238`, Lab `6237`), rack cabinets, U-slots (`2U`/`4U`), in-rack cooling, redundant rear PSUs, TDP metadata, and live topology fiber/copper cabling via Digital Twin ITAM integration. |
| **Mounts Analysis Portal** | Automated `/etc/fstab` discovery vs `/proc/mounts` diffing, NFS/CIFS probe latency (`ms`), hidden pre-mount directory detection with safe `/tmp/mount_backup/` bind-mount relocation, **5x @ 1-minute Auto-Mount recovery**, daily scheduled retry daemon, diagnostics (`ping`, port check, `dmesg`, `journalctl`), and optional host reboot. |
| **WinDirStat Disk Treemap** | On-demand remote filesystem scan (`Analyse usage`) rendering size-proportional Cushion Treemaps with color-coded file categories (`Archives`, `Logs`, `Code`, `Models`, `Media`, `DBs`), interactive folder zoom breadcrumbs, Largest Files view, and File Types breakdown. |
| **Room Thermal & GPU Analytics** | Full-history Room-Wise & Rack-Wise temperature telemetry combining compressed binary `.bin` archives with live SQLite records, side-by-side multi-host Highcharts comparison, NVIDIA GPU cluster telemetry (`nvidia-smi` VRAM, util, watts, temperature, PIDs), NFS latency bars, and 0–100 Fleet Health Scores. |
| **Service Stacks Discovery** | Cross-fleet inventory & grouping of Web Servers (`Nginx`, `Apache`), Databases, `NFS`, `NTP`, `DHCP`, `DNS`, WSGI/ASGI workers (`Gunicorn`, `Uvicorn`, `uWSGI`), and Python apps (`Flask`, `Django`, `FastAPI`), with dedicated health alerting for critical **RIDAM** and **GeoEntity** workloads. |
| **Custom View Builder** | Drag-and-drop canvas combining arbitrary host groups, metric entities (`RAM`, `CPU & Load`, `Disks`, `Mounts`, `Services`, `Processes`, `Network`, `Hardware`), and chart types (`Line`, `Column`, `Bar`, `Pie/Donut`, `Side-by-Side Table`), mergeable by card drag-and-drop and persisted via user View Presets. |
| **Long-Term Binary Archival** | Automated migration of aged DB metrics/alerts/snapshots into monthly zlib+pickle `.bin` chunks under persistent storage (`/DATA/monitoring_apps_data/server_monitor`), with seamless unified query playback, SQLite `VACUUM`, and ZIP/CSV export. |
| **Interactive REST Studio** | Built-in **102-endpoint** API Explorer with category/method filtering, host placeholder binding, ready-to-run test assertions, one-click `cURL` export, JSON formatting, and batch safe smoke-test execution. |

---

## Visual UI Showcase

### Interactive 3D Onboarding & Grouped Fleet Inventory

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/00_welcome_3d_modal.png" alt="3D Welcome & Interactive Tour" width="100%"/><br/>
      <b>3D Welcome &amp; Guided Tour</b> — Interactive Three.js cluster visual paired with a dismissible step-by-step workspace walkthrough and tab manual.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/03_servers_grid.png" alt="Grouped Servers Grid" width="100%"/><br/>
      <b>Grouped Server Cards</b> — Live per-host CPU, Memory, Root Disk, Load, Swap, rack elevation tags, and one-click storage scan launchers.
    </td>
  </tr>
</table>

---

### 3D Datacenter & Rack Digital Twin

> Switch seamlessly between an immersive first-person WebGL walkthrough (`WASD` / drag / camera presets) and a filterable **2D Rack Elevation Sheet** synced with the Digital Twin inventory API (`/api/digital-twin`).

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="screenshots/02_rack_topology_3d.png" alt="3D Datacenter Walkway Entrance" width="100%"/><br/>
      <b>Walkable Facility Entrance</b> — Spatial layout connecting Lab 6237 toward Rooms 6233 and 6238 with architectural partitions and live telemetry badges.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/02b_rack_3d_server_bay.png" alt="3D Room 6233 Server Bay" width="100%"/><br/>
      <b>Glass Server Bay &amp; Rack Cabinets</b> — Aligned U-slot chassis front panels, live health/CPU/temp overlays, LEDs, and in-rack cooling units.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/02c_rack_3d_rear_cables.png" alt="3D Rear PSUs & Topology Cables" width="100%"/><br/>
      <b>Rear PSUs &amp; Topology Cabling</b> — Redundant PSU bays (<code>PSU1</code>/<code>PSU2</code>), TDP labels, rack elevation markers, and routed network interconnect cables.
    </td>
  </tr>
</table>

---

### Host Drilldown & WinDirStat Cushion Treemap

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/04_server_detail_gpu.png" alt="Server Detail Modal — H100 Node" width="100%"/><br/>
      <b>Server Drilldown Modal</b> — Real-time CPU core/load telemetry, 2 TB memory breakdown, hardware metadata, top processes (<code>VLLM</code>), and quick Reboot/Shutdown controls.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/05_storage_treemap.png" alt="WinDirStat Cushion Treemap Disk Analyzer" width="100%"/><br/>
      <b>WinDirStat Cushion Treemap</b> — On-demand filesystem analysis colored by category (Archives, Logs, Code, Models, Media, DBs) with breadcrumb zoom &amp; depth tables.
    </td>
  </tr>
</table>

---

### Telemetry Analytics, Room-Wise Thermal History & Custom View

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/07_analytics_metrics.png" alt="Per-Host Telemetry Analytics" width="100%"/><br/>
      <b>Per-Server Multi-Chart Analytics</b> — High-resolution Highcharts curves for CPU, Memory, Root Storage, Network RX/TX throughput, 1m Load, and Thermal Peak.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/08_analytics_room_temperature.png" alt="Room-Wise Full-History Thermal Chart" width="100%"/><br/>
      <b>Room-Wise Full-History Temperature (°C)</b> — Combines compressed binary archives with live DB metrics across rooms (<code>6233</code>, <code>6238</code>) and individual rack cabinets.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/09_analytics_gpu_nfs.png" alt="GPU Cluster, NFS Latency & Health Trends" width="100%"/><br/>
      <b>GPU Cluster, NFS Latency &amp; Health Scores</b> — Multi-node H100/V100 utilization, VRAM, power draw, NFS probe latency bars, 7d health scores, and 30d alert trends.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/12_custom_view.png" alt="Custom View Builder" width="100%"/><br/>
      <b>Custom View Builder</b> — Compose multi-host, multi-entity charts and tables on a configurable grid; drag cards onto each other to merge or save presets.
    </td>
  </tr>
</table>

---

### Mounts Forensics, Service Stacks & Alerting

<table>
  <tr>
    <td colspan="2" align="center">
      <img src="screenshots/10_mounts_portal.png" alt="Mounts Analysis Portal Expanded Row" width="100%"/><br/>
      <b>Mounts Analysis Portal</b> — Displays global mount health, verbatim <code>/etc/fstab</code> entries, hidden pre-mount directory size detection (<code>DU</code>), host ping, probe latency, 1-click Repair, and 5x @ 1m Auto-Mount.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/11_service_stacks.png" alt="Service Stacks Explorer" width="100%"/><br/>
      <b>Service Stacks Explorer</b> — Fleet-wide categorization of Web, DB, NFS, NTP, DHCP, DNS, WSGI/ASGI, and Flask/Django workloads including RIDAM &amp; GeoEntity tags.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/06_alerts_center.png" alt="Alerts Center" width="100%"/><br/>
      <b>Alerts Center</b> — Grouped critical &amp; warning triage across Stale Mounts, Root Disk saturation, Memory pressure, Thermal spikes, Offline hosts, and RIDAM/GeoEntity failures.
    </td>
  </tr>
</table>

---

### Binary Archive Diagnostics & Interactive REST API Explorer

<table>
  <tr>
    <td width="50%" align="center">
      <img src="screenshots/13_diagnostics.png" alt="Archives & Database Health Diagnostics" width="100%"/><br/>
      <b>Diagnostics &amp; Archive Health</b> — Track live DB size vs reclaimed <code>.bin</code> archives, trigger immediate archival or SQLite <code>VACUUM</code>, and export CSV/ZIP archives.
    </td>
    <td width="50%" align="center">
      <img src="screenshots/14_api_explorer.png" alt="REST API Explorer Studio" width="100%"/><br/>
      <b>Interactive API Explorer (102 Endpoints)</b> — Filter by HTTP method, bind server placeholders, run smoke test assertions, copy cURL snippets, and inspect highlighted JSON.
    </td>
  </tr>
</table>

---

## System Architecture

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
├── screenshots/                  # Dashboard screenshots showcased in README.md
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
