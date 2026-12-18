"""
agent_routes.py — Unified Flask Blueprint for Agent-Based Server Monitoring,
Mounts Analysis Portal, Crash Post-Mortem, Alerts/Analytics, Network Mesh, and Archives.
"""
import hashlib
import json
import os
import re
import secrets
import shlex
import socket
import subprocess
import threading
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from functools import wraps
from urllib.parse import urlparse

from flask import (
    Blueprint,
    Response,
    current_app,
    g,
    jsonify,
    render_template_string,
    request,
    send_file,
    stream_with_context,
)
from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from werkzeug.security import check_password_hash, generate_password_hash
from extensions import db, db_write_lock, get_archive_dir
from models import (
    Agent,
    AgentCommandResult,
    AgentMetric,
    AgentScheduleChange,
    AlertEvent,
    CrashEvent,
    OperationLog,
    ProcessSnapshot,
    SystemConfig,
    UserSessionTrack,
    ViewPreset,
)
from archive_manager import (
    archive_old_records,
    build_export_csv_or_zip,
    compact_sqlite_database,
    get_archive_summary,
    get_archive_view,
    iter_archive_chunks,
    slim_metric_payload_dict,
)
from mount_portal import (
    _format_fstab_entry,
    get_mounts_portal_state,
    log_operation,
    upsert_mount_analysis,
)
from alert_socket import dispatch_alert_async, dispatch_periodic_alerts
from service_inventory import (
    build_fleet_service_inventory,
    classify_server_stacks,
    clear_app_baseline_entry,
    compact_stack_tags,
    evaluate_ridam_geoentity_alerts,
)

_install_logs = {}
_install_done = {}
_install_lock = threading.Lock()
_DB_WRITE_LOCK = db_write_lock
_LATEST_METRICS_MEM = {}
_LATEST_METRICS_LOCK = threading.Lock()
_STATUS_CACHE = {"ts": 0.0, "data": None}
_ALERTS_CACHE = {"ts": 0.0, "data": None}
_HEALTH_SCORE_CACHE = {}
_ALERT_TRENDS_CACHE = {}
_DIGITAL_TWIN_CACHE = {"ts": 0.0, "data": None}
_SERVICE_STACKS_CACHE = {"ts": 0.0, "data": None}
_FAST_CACHE_TTL_SEC = 4.0
_ANALYTICS_CACHE_TTL_SEC = 45.0
_DIGITAL_TWIN_BASE = os.environ.get("DIGITAL_TWIN_API_BASE", "http://192.168.2.137:8080/vedas_itam").rstrip("/")

agent_bp = Blueprint("agents", __name__)


def _latest_payload_for_agent(a):
    """Return latest metric dict from RAM fast-path, falling back once to O(1) MAX(id) covering-index lookup."""
    aid = a.id if hasattr(a, "id") else str(a)
    with _LATEST_METRICS_LOCK:
        cached = _LATEST_METRICS_MEM.get(aid)
    if cached is not None:
        return cached
    raw_payload = None
    succeeded = False
    for attempt in range(3):
        try:
            row = db.session.execute(
                text(
                    "SELECT payload FROM agent_metrics "
                    "WHERE id = (SELECT MAX(id) FROM agent_metrics WHERE agent_id = :aid)"
                ),
                {"aid": aid},
            ).first()
            raw_payload = row[0] if row else None
            succeeded = True
            break
        except OperationalError:
            db.session.rollback()
            time.sleep(0.1 * (attempt + 1))
    if not succeeded:
        return {}
    m = {}
    if raw_payload:
        try:
            m = json.loads(raw_payload)
            if not isinstance(m, dict):
                m = {}
        except Exception:
            m = {}
    if "storage_scan_results" in m:
        m = {k: v for k, v in m.items() if k != "storage_scan_results"}
    with _LATEST_METRICS_LOCK:
        _LATEST_METRICS_MEM[aid] = m
    return m


def _run_sqlite_write(fn, retries=4):
    """Serialize SQLite write transactions and acquire BEGIN IMMEDIATE upfront to avoid read->write lock deadlocks."""
    last_err = None
    for attempt in range(retries):
        with _DB_WRITE_LOCK:
            try:
                # End any open DEFERRED read snapshot cleanly before acquiring write lock
                try:
                    db.session.commit()
                except Exception:
                    db.session.rollback()
                try:
                    db.session.execute(text("BEGIN IMMEDIATE"))
                except Exception:
                    pass
                return fn()
            except OperationalError as exc:
                db.session.rollback()
                last_err = exc
                if "locked" not in str(exc).lower() or attempt == retries - 1:
                    raise
            except Exception:
                db.session.rollback()
                raise
        time.sleep(0.08 * (attempt + 1))
    if last_err:
        raise last_err


def _agent_script_path():
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent.py")


def _agent_script_sha256():
    try:
        with open(_agent_script_path(), "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    except Exception:
        return None


def _utcnow():
    return datetime.now(timezone.utc)


def _as_utc(dt):
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _iso(dt):
    d = _as_utc(dt)
    return d.isoformat() if d else None


def _is_agent_online(agent: Agent, now=None):
    if not agent.last_seen:
        return False
    now = now or _utcnow()
    age = (now - _as_utc(agent.last_seen)).total_seconds()
    return age < max(45, (agent.poll_interval or 30) * 3)


def _find_agent(identifier):
    """Find an Agent by id, name (case-insensitive), or host_alias."""
    if not identifier:
        return None
    ident = str(identifier).strip()
    a = Agent.query.get(ident)
    if a:
        return a
    return Agent.query.filter(db.func.lower(db.func.trim(Agent.name)) == ident.lower()).first()


# ═══════════════════════════════════════════════════════════
#  AUTH HELPERS
# ═══════════════════════════════════════════════════════════

def _bearer():
    auth = request.headers.get("Authorization", "")
    return auth[7:].strip() if auth.startswith("Bearer ") else None


def require_agent_token(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        tok = _bearer()
        agent_id = kwargs.get("agent_id")
        agent = Agent.query.filter_by(id=agent_id, token=tok, enabled=True).first()
        if not agent:
            return jsonify({"error": "Unauthorized"}), 401
        g.agent = agent
        return f(*args, **kwargs)
    return decorated


# ═══════════════════════════════════════════════════════════
#  COMMAND QUEUE & SYNC WAIT HELPERS
# ═══════════════════════════════════════════════════════════

def _queue_command(agent: Agent, action: str, params=None, track_result=True):
    cmd_id = secrets.token_hex(8)
    payload = {"cmd_id": cmd_id, "action": action, "at": _utcnow().isoformat()}
    if params:
        payload.update(params)

    try:
        pending = json.loads(agent.pending_commands or "[]")
    except Exception:
        pending = []

    if action == "du_scan":
        mp = (params or {}).get("mountpoint", "/")
        pending = [p for p in pending if not (p.get("action") == "du_scan" and p.get("mountpoint") == mp)]
    elif action == "du_debug":
        pending = [p for p in pending if p.get("action") != "du_debug"]

    pending.append(payload)
    agent.pending_commands = json.dumps(pending)

    if track_result:
        db.session.add(AgentCommandResult(
            cmd_id=cmd_id,
            agent_id=agent.id,
            action=action,
            status="pending",
            created_at=_utcnow(),
        ))
    db.session.commit()
    return cmd_id


def _dispatch_and_wait(agent: Agent, action: str, params=None, timeout: float = 18.0):
    """Queue a command and wait briefly for the agent (5s poll loop) to push back result."""
    if not agent.registered:
        return None, "Agent has not registered yet", 400
    if not _is_agent_online(agent):
        return None, f"Agent '{agent.name}' is currently offline", 503

    cmd_id = _queue_command(agent, action, params=params, track_result=True)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        db.session.expire_all()
        rec = AgentCommandResult.query.filter_by(cmd_id=cmd_id).first()
        if rec and rec.status in ("completed", "error"):
            try:
                res_obj = json.loads(rec.result_json or "{}")
            except Exception:
                res_obj = {}
            return {"cmd_id": cmd_id, "status": rec.status, "result": res_obj}, None, 200
        time.sleep(0.4)

    return {"cmd_id": cmd_id, "status": "pending", "pending": True}, None, 202


# ═══════════════════════════════════════════════════════════
#  ① SSH TEST & PROVISIONING
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/ssh-test", methods=["POST"])
def test_ssh():
    data = request.get_json(force=True) or {}
    ssh_user = (data.get("ssh_user") or "").strip()
    server_ip = (data.get("server_ip") or "").strip()
    ssh_password = (data.get("ssh_password") or "").strip()

    if not all([ssh_user, server_ip, ssh_password]):
        return jsonify({"ok": False, "message": "ssh_user, server_ip and ssh_password are required"}), 400

    if subprocess.call(["which", "sshpass"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) != 0:
        return jsonify({"ok": False, "message": "sshpass not installed on central server. Run: sudo apt-get install sshpass"}), 500

    env = os.environ.copy()
    env["SSHPASS"] = ssh_password

    base_ssh = [
        "sshpass", "-e", "ssh",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=8",
        "-o", "BatchMode=no",
        "-o", "PreferredAuthentications=password,keyboard-interactive",
        f"{ssh_user}@{server_ip}",
    ]

    try:
        result = subprocess.run(base_ssh + ["echo connected"], capture_output=True, text=True, timeout=12, env=env)
        if "connected" in result.stdout:
            safe_pw = shlex.quote(ssh_password)
            sudo_result = subprocess.run(
                base_ssh + [f"printf '%s\\n' {safe_pw} | sudo -S -p '' echo sudo_ok 2>/dev/null"],
                capture_output=True, text=True, timeout=12, env=env,
            )
            sudo_ok = "sudo_ok" in sudo_result.stdout
            return jsonify({
                "ok": True,
                "sudo_ok": sudo_ok,
                "message": "SSH OK" + (" | sudo OK" if sudo_ok else " | sudo FAILED — check password is the sudo password"),
            })

        stderr = result.stderr.strip()
        if "Permission denied" in stderr or "Permission denied" in result.stdout:
            msg = f"Wrong username or password for {ssh_user}@{server_ip}"
        elif "Connection refused" in stderr:
            msg = f"SSH not running on {server_ip} (port 22 refused)"
        elif "No route to host" in stderr or "timed out" in stderr.lower():
            msg = f"Cannot reach {server_ip} — check IP and firewall"
        else:
            msg = stderr or "SSH connection failed"
        return jsonify({"ok": False, "message": msg})
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "message": f"Connection timed out — {server_ip} unreachable or firewall blocking port 22"})
    except Exception as e:
        return jsonify({"ok": False, "message": str(e)})


def _lan_ip_for_target(target_ip=None):
    """Best-effort local IP reachable from target_ip (works offline on LAN)."""
    probes = []
    if target_ip and target_ip not in ("127.0.0.1", "localhost", "::1"):
        probes.append((target_ip, 22))
    probes.append(("8.8.8.8", 80))
    for host, port in probes:
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect((host, port))
            ip = s.getsockname()[0]
            s.close()
            if ip and not ip.startswith("127."):
                return ip
        except Exception:
            pass
    try:
        ip = socket.gethostbyname(socket.gethostname())
        if ip and not ip.startswith("127."):
            return ip
    except Exception:
        pass
    return None


def _resolve_central_urls(req, target_ip=None, explicit_client_url=None):
    """Resolve primary central_url + fallback_urls reachable by remote agents."""
    candidates = []

    def _add(url):
        if not url:
            return
        u = str(url).strip().rstrip("/")
        if u and u not in candidates:
            candidates.append(u)

    env_url = os.environ.get("CENTRAL_URL", "").strip()
    if env_url:
        _add(env_url)

    browser_url = (explicit_client_url or "").strip().rstrip("/")
    if not browser_url:
        host_base = req.host_url.rstrip("/")
        prefix = (req.headers.get("X-Forwarded-Prefix") or req.headers.get("X-Script-Name") or "").strip().rstrip("/")
        if not prefix:
            ref = req.headers.get("Referer") or ""
            try:
                ref_path = urlparse(ref).path or ""
                if ref_path.startswith("/server_monitor"):
                    prefix = "/server_monitor"
            except Exception:
                pass
        if prefix and not host_base.endswith(prefix):
            browser_url = host_base + prefix
        else:
            browser_url = host_base

    lan_ip = _lan_ip_for_target(target_ip)
    flask_port = str(req.environ.get("SERVER_PORT") or os.environ.get("PORT") or "1212")
    direct_lan_url = f"http://{lan_ip}:{flask_port}" if lan_ip else ""

    browser_host = ""
    try:
        browser_host = (urlparse(browser_url).hostname or "").lower()
    except Exception:
        pass

    target_is_local = (target_ip or "").strip().lower() in ("127.0.0.1", "localhost", "::1")
    if browser_host in ("127.0.0.1", "localhost") and not target_is_local and direct_lan_url:
        # Remote servers cannot call back to 127.0.0.1 — use LAN IP first
        _add(direct_lan_url)
        _add(browser_url)
    else:
        _add(browser_url)
        _add(direct_lan_url)

    # Include /server_monitor and root variants in case reverse proxy maps one or the other
    for base in list(candidates):
        if base.endswith("/server_monitor"):
            _add(base[: -len("/server_monitor")])
        else:
            _add(base + "/server_monitor")

    if not candidates:
        candidates.append(req.host_url.rstrip("/"))
    return candidates[0], candidates[1:]


@agent_bp.route("/api/agents/provision", methods=["POST"])
def provision_agent():
    data = request.get_json(force=True) or {}
    name = (data.get("name") or "").strip()
    server_ip = (data.get("server_ip") or "").strip()
    ssh_user = (data.get("ssh_user") or "ubuntu").strip()
    ssh_password = (data.get("ssh_password") or "").strip()
    group = (data.get("group") or "default").strip()
    room_number = (data.get("room_number") or "").strip()
    rack_number = (data.get("rack_number") or "").strip()
    asset_id = (data.get("asset_id") or "").strip()
    poll_interval = max(5, int(data.get("poll_interval") or 30))
    client_base_url = (data.get("client_base_url") or "").strip()

    if not name:
        return jsonify({"error": "Server name is required"}), 400
    if not server_ip:
        return jsonify({"error": "Server IP is required"}), 400
    if not ssh_password:
        return jsonify({"error": "SSH password is required for auto-install"}), 400

    token = secrets.token_hex(32)
    agent_id = secrets.token_hex(8)

    agent = Agent(
        id=agent_id,
        name=name,
        ip=server_ip,
        hostname="",
        ssh_user=ssh_user,
        token=token,
        group=group,
        room_number=room_number,
        rack_number=rack_number,
        asset_id=asset_id,
        poll_interval=poll_interval,
        enabled=True,
        provisioned=True,
        registered=False,
        last_error=None,
    )
    db.session.add(agent)
    db.session.commit()

    base_url, fallback_urls = _resolve_central_urls(request, target_ip=server_ip, explicit_client_url=client_base_url)
    install_cmd = f"./install.sh {ssh_user} {server_ip} {base_url} {token} {poll_interval}"

    with _install_lock:
        _install_logs[agent_id] = []
        _install_done[agent_id] = None

    install_sh = os.path.join(os.path.dirname(__file__), "agent", "install.sh")
    app = current_app._get_current_object()
    threading.Thread(
        target=_run_install,
        args=(app, agent_id, install_sh, ssh_user, server_ip, base_url, token, poll_interval, ssh_password, fallback_urls),
        daemon=True,
    ).start()

    return jsonify({
        "agent_id": agent_id,
        "token": token,
        "install_cmd": install_cmd,
        "name": name,
        "group": group,
        "server_ip": server_ip,
        "ssh_user": ssh_user,
        "auto_install": True,
    }), 201


def _run_install(app, agent_id, install_sh, ssh_user, host, base_url, token, interval, ssh_password, fallback_urls=None):
    def _log(line):
        with _install_lock:
            _install_logs.setdefault(agent_id, []).append(line)

    def _strip_ansi(t):
        return re.sub(r"\x1b\[[0-9;]*[mK]", "", t)

    def _set_agent_error(err_msg):
        try:
            with app.app_context():
                ag = Agent.query.get(agent_id)
                if ag:
                    ag.last_error = err_msg
                    db.session.commit()
        except Exception:
            pass

    _log(f">>> Starting install on {ssh_user}@{host} (central: {base_url})")
    _set_agent_error(None)
    if not os.path.isfile(install_sh):
        msg = f"ERROR: install.sh not found at {install_sh}"
        _log(msg)
        _set_agent_error(msg)
        with _install_lock:
            _install_done[agent_id] = False
        return

    if subprocess.call(["which", "sshpass"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) != 0:
        msg = "ERROR: sshpass not installed on central server. Run: sudo apt-get install -y sshpass"
        _log(msg)
        _set_agent_error(msg)
        with _install_lock:
            _install_done[agent_id] = False
        return
    _log(">>> sshpass OK")

    env = os.environ.copy()
    env["SSHPASS"] = ssh_password
    env["SUDO_PASS"] = ssh_password
    if fallback_urls:
        env["FALLBACK_URLS"] = ",".join(fallback_urls)
    cmd = ["bash", install_sh, ssh_user, host, base_url, token, str(interval)]

    last_err = None
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, text=True, bufsize=1)
        for raw in proc.stdout:
            clean = _strip_ansi(raw.rstrip())
            if clean:
                _log(clean)
                if "ERROR" in clean or "FAILED" in clean or "Temporary failure" in clean or "No route to host" in clean or "Permission denied" in clean:
                    last_err = clean[:240]
        proc.wait()
        success = proc.returncode == 0
        _set_agent_error(None if success else (last_err or f"Install exited with code {proc.returncode}"))
        with _install_lock:
            _install_done[agent_id] = success
        _log(">>> Install completed successfully ✓" if success else f">>> Install FAILED (exit code {proc.returncode})")
    except Exception as e:
        _set_agent_error(str(e)[:240])
        _log(f">>> ERROR running install: {e}")
        with _install_lock:
            _install_done[agent_id] = False


@agent_bp.route("/api/agents/<agent_id>/install-stream", methods=["GET"])
def install_stream(agent_id):
    def generate():
        sent = 0
        while True:
            with _install_lock:
                logs = _install_logs.get(agent_id, [])
                done = _install_done.get(agent_id)
                lines = logs[sent:]

            for line in lines:
                yield f"data: {json.dumps(line)}\n\n"
            sent += len(lines)

            if done is not None:
                status = "success" if done else "failed"
                yield f"event: done\ndata: {json.dumps(status)}\n\n"
                threading.Timer(30, _cleanup_install_logs, args=[agent_id]).start()
                return
            time.sleep(0.4)

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _cleanup_install_logs(agent_id):
    with _install_lock:
        _install_logs.pop(agent_id, None)
        _install_done.pop(agent_id, None)


# ═══════════════════════════════════════════════════════════
#  ② REGISTER, METRICS PUSH, CONFIG, HEARTBEAT, COMMANDS
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/agents/register", methods=["POST"])
def register_agent():
    tok = _bearer()
    if not tok:
        return jsonify({"error": "Missing token"}), 401

    agent = Agent.query.filter_by(token=tok).first()
    if not agent:
        return jsonify({"error": "Unknown token — provision this server in the app first"}), 403

    data = request.get_json(force=True) or {}
    agent.ip = data.get("ip") or agent.ip or request.remote_addr
    agent.hostname = data.get("hostname") or agent.name
    if data.get("agent_version"):
        agent.agent_version = str(data["agent_version"])[:32]
    if data.get("agent_hash"):
        agent.agent_hash = str(data["agent_hash"])[:64]
    agent.registered = True
    agent.last_error = None
    agent.last_seen = _utcnow()
    db.session.commit()

    return jsonify({
        "agent_id": agent.id,
        "token": agent.token,
        "poll_interval": agent.poll_interval,
    })


_FLEET_OVERVIEW_CACHE = {}
_FLEET_OVERVIEW_LOCK = threading.Lock()
_FLEET_OVERVIEW_TTL_SEC = 20.0
_ROOM_TEMP_CACHE = {}
_ROOM_TEMP_LOCK = threading.Lock()
_ROOM_TEMP_TTL_SEC = 20.0
_ARCHIVE_THERMAL_CACHE = {"dir": None, "sig": None, "data": None}
_ARCHIVE_THERMAL_LOCK = threading.Lock()
_SHARED_SPACE_COOLDOWN_SEC = 600


def _normalize_mount_source_key(mt: dict) -> tuple[str, str]:
    """Return (canonical_key, display_source) for a mount dict so shared NAS/NFS/SMB mounts group across hosts."""
    raw = (mt.get("active_device") or mt.get("expected_device") or "").strip()
    if not raw:
        mp = (mt.get("mount_point") or "unknown").strip()
        return f"mp:{mp}", mp
    norm = raw.replace("\\", "/").rstrip("/")
    if ":" in norm and not norm.startswith("/"):
        host, rest = norm.split(":", 1)
        norm = f"{host.lower()}:{rest}"
    elif norm.startswith("//"):
        norm = "//" + norm[2:].lower()
    return f"src:{norm}", raw


_MOUNT_SOCKET_TYPES = {
    "STALE": "mount_stale",
    "UNMOUNTED": "mount_unmounted",
    "DEGRADED_RO": "mount_ro",
}


def _evaluate_and_store_alerts(agent: Agent, m: dict, now: datetime):
    """Evaluate thresholds from payload, persist AlertEvent rows, and build socket alert specs."""
    generated = []
    socket_items = []
    base_meta = {"agent_id": agent.id, "ip": agent.ip, "group": agent.group or "default"}

    def _add(atype, sev, msg, val, sock_type, dedupe_key, extra_meta=None):
        generated.append((atype, sev, msg, val))
        meta = dict(base_meta)
        meta["severity"] = sev
        meta["resource_category"] = atype
        if val is not None:
            meta["value"] = val
        if extra_meta:
            meta.update(extra_meta)
        socket_items.append({
            "category": "server",
            "alert_type": sock_type,
            "message": msg,
            "severity": sev,
            "dedupe_key": dedupe_key,
            "metadata": meta,
        })

    cpu = m.get("cpu")
    if isinstance(cpu, (int, float)):
        if cpu >= 95:
            _add("cpu", "critical", f"CPU usage is CRITICAL ({cpu:.1f}%)", cpu, "cpu_critical", "cpu", {"metric": "cpu"})
        elif cpu >= 75:
            _add("cpu", "warning", f"CPU usage is HIGH ({cpu:.1f}%)", cpu, "cpu_high", "cpu", {"metric": "cpu"})

    mem_pct = (m.get("memory") or {}).get("percent")
    if isinstance(mem_pct, (int, float)):
        if mem_pct >= 95:
            _add("memory", "critical", f"Memory usage is CRITICAL ({mem_pct:.1f}%)", mem_pct, "memory_critical", "memory", {"metric": "memory"})
        elif mem_pct >= 75:
            _add("memory", "warning", f"Memory usage is HIGH ({mem_pct:.1f}%)", mem_pct, "memory_high", "memory", {"metric": "memory"})

    root_pct = m.get("root_disk_percent")
    if root_pct is None:
        root = next((s for s in (m.get("storage") or []) if s.get("mountpoint") == "/"), None)
        root_pct = root.get("percent") if root else None
    if isinstance(root_pct, (int, float)):
        if root_pct >= 95:
            _add("storage", "critical", f"Root storage is CRITICAL ({root_pct:.1f}%)", root_pct, "storage_critical", "storage:/", {"metric": "root_disk_percent", "mount_point": "/"})
        elif root_pct >= 80:
            _add("storage", "warning", f"Root storage is HIGH ({root_pct:.1f}%)", root_pct, "storage_high", "storage:/", {"metric": "root_disk_percent", "mount_point": "/"})

    inlet_temp = (m.get("additional_params") or {}).get("inlet_temp_c")
    if isinstance(inlet_temp, (int, float)):
        if inlet_temp >= 35:
            _add("temperature", "critical", f"Inlet Temperature is CRITICAL ({inlet_temp}°C)", inlet_temp, "temperature_critical", "temperature", {"metric": "inlet_temp_c"})
        elif inlet_temp >= 28:
            _add("temperature", "warning", f"Inlet Temperature is HIGH ({inlet_temp}°C)", inlet_temp, "temperature_high", "temperature", {"metric": "inlet_temp_c"})

    ma = m.get("mounts_analysis") or {}
    exp_mounts = ma.get("expected_mounts")
    fstab_mps = {os.path.normpath(str(em.get("mount_point"))) for em in exp_mounts if em.get("mount_point")} if isinstance(exp_mounts, list) else None
    for mt in ma.get("mounts", []):
        st = mt.get("status")
        mp = mt.get("mount_point")
        in_fstab = mt.get("in_fstab")
        if in_fstab is False or st == "UNTRACKED_TEMP":
            continue
        if fstab_mps is not None and os.path.normpath(str(mp or "")) not in fstab_mps:
            continue
        if st in _MOUNT_SOCKET_TYPES:
            sev = "critical" if st in ("STALE", "UNMOUNTED") else "warning"
            val = mt.get("usage_pct") if st == "DEGRADED_RO" else None
            _add(
                "mount",
                sev,
                f"Mount '{mp}' is {st}: {mt.get('status_reason', '')}",
                val,
                _MOUNT_SOCKET_TYPES[st],
                f"mount:{mp}",
                {
                    "mount_point": mp,
                    "mount_status": st,
                    "device": mt.get("expected_device"),
                },
            )

    for aa in evaluate_ridam_geoentity_alerts(agent.id, agent.name, m, update_baseline=True):
        _add(
            f"{aa['app']}_service",
            aa["severity"],
            aa["message"],
            None,
            f"{aa['app']}_{aa['alert_type']}",
            aa["dedupe_key"],
            {
                "app": aa["app"],
                "unit": aa["unit"],
                "ports": aa["ports"],
                "reason": aa["reason"],
                "baseline_key": aa["baseline_key"],
            },
        )

    for atype, sev, msg, val in generated:
        db.session.add(AlertEvent(
            agent_id=agent.id,
            server_name=agent.name,
            group=agent.group or "default",
            alert_type=atype,
            severity=sev,
            message=msg,
            value=val,
            timestamp=now,
        ))
    return generated, socket_items


def _maybe_store_process_snapshot(agent: Agent, metric_id: int, m: dict, has_alert: bool, now: datetime):
    """Store process/service snapshot on first poll, every 10 min, or max 1/2min during active alert."""
    svcs = m.get("services") or []
    failed = m.get("failed_services") or [s for s in svcs if s.get("active") == "failed"]
    top_cpu = m.get("top_cpu_processes") or m.get("processes") or []
    top_mem = m.get("top_mem_processes") or []
    if not (svcs or top_cpu or top_mem):
        return

    last_snap = ProcessSnapshot.query.filter_by(agent_id=agent.id).order_by(ProcessSnapshot.timestamp.desc()).first()
    reason = None
    if not last_snap:
        reason = "first"
    else:
        age = (now - _as_utc(last_snap.timestamp)).total_seconds()
        if has_alert and age >= 120:
            reason = "alert"
        elif age >= 600:
            reason = "periodic"

    if reason:
        db.session.add(ProcessSnapshot(
            agent_id=agent.id,
            server_name=agent.name,
            metric_id=metric_id,
            trigger_reason=reason,
            services_json=json.dumps(svcs),
            failed_services_json=json.dumps(failed),
            top_cpu_processes_json=json.dumps(top_cpu[:15]),
            top_mem_processes_json=json.dumps(top_mem[:15]),
            timestamp=now,
        ))


def _sync_ssh_user_tracking(agent: Agent, m: dict, now: datetime):
    """Persist SSH client IP sessions per server (mirrors Project 1's track_ssh_users)."""
    active_sessions = (m.get("sessions") or {}).get("active") or []
    all_agent_ips = {a.ip for a in Agent.query.all() if a.ip}
    active_ips = set()

    for sess in active_sessions:
        uip = (sess.get("from") or "").strip()
        uname = (sess.get("user") or "").strip()
        if not uip or uip == "local" or uip.startswith(":") or uip in all_agent_ips:
            continue
        active_ips.add(uip)

        track = UserSessionTrack.query.filter_by(agent_id=agent.id, user_ip=uip).first()
        login_iso = now.isoformat()
        if sess.get("login_at"):
            try:
                login_iso = datetime.strptime(sess["login_at"], "%Y-%m-%d %H:%M").replace(tzinfo=timezone.utc).isoformat()
            except Exception:
                pass

        if not track:
            hist = [{
                "login_time": login_iso,
                "logout_time": None,
                "duration": None,
                "terminal": sess.get("tty"),
                "last_updated": now.isoformat(),
            }]
            db.session.add(UserSessionTrack(
                agent_id=agent.id,
                server_name=agent.name,
                server_ip=agent.ip,
                user_ip=uip,
                user_name=uname or "unknown",
                first_seen=now,
                last_seen=now,
                total_sessions=1,
                session_history_json=json.dumps(hist),
            ))
        else:
            track.server_name = agent.name
            track.server_ip = agent.ip
            track.user_name = uname or track.user_name
            track.last_seen = now
            try:
                hist = json.loads(track.session_history_json or "[]")
            except Exception:
                hist = []
            if hist and hist[-1].get("logout_time") is None:
                hist[-1]["last_updated"] = now.isoformat()
            else:
                track.total_sessions = (track.total_sessions or 0) + 1
                hist.append({
                    "login_time": login_iso,
                    "logout_time": None,
                    "duration": None,
                    "terminal": sess.get("tty"),
                    "last_updated": now.isoformat(),
                })
            track.session_history_json = json.dumps(hist[-50:])

    # Mark inactive sessions logged out
    for track in UserSessionTrack.query.filter_by(agent_id=agent.id).all():
        if track.user_ip in active_ips:
            continue
        try:
            hist = json.loads(track.session_history_json or "[]")
        except Exception:
            hist = []
        changed = False
        for h in hist:
            if h.get("logout_time") is None:
                h["logout_time"] = now.isoformat()
                try:
                    lt = datetime.fromisoformat(h["login_time"].replace("Z", "+00:00"))
                    if lt.tzinfo is None:
                        lt = lt.replace(tzinfo=timezone.utc)
                    h["duration"] = round(max(0.0, (now - lt).total_seconds()), 2)
                except Exception:
                    pass
                changed = True
        if changed:
            track.session_history_json = json.dumps(hist[-50:])


def _handle_crash_recovery_or_reboot(agent: Agent, m: dict, now: datetime):
    """Detect recovery from offline crash or unexpected boot_time change -> queue crash_analysis."""
    boot_time = m.get("boot_time") or (m.get("uptime") or {}).get("boot_time")
    open_crash = CrashEvent.query.filter_by(agent_id=agent.id, status="open").order_by(CrashEvent.id.desc()).first()

    reboot_alert = None
    if open_crash:
        open_crash.came_back_at = now
        if open_crash.went_down_at:
            open_crash.downtime_seconds = round(max(0.0, (now - _as_utc(open_crash.went_down_at)).total_seconds()), 1)
        open_crash.status = "analyzing"
        _queue_command(agent, "crash_analysis", track_result=True)
    elif boot_time and agent.last_boot_time and boot_time != agent.last_boot_time:
        # Server rebooted between two polls!
        svcs = {"running": m.get("services") or [], "failed": m.get("failed_services") or []}
        procs = {"top_cpu": m.get("top_cpu_processes") or [], "top_mem": m.get("top_mem_processes") or []}
        summary_msg = f"Reboot detected (boot_time changed {agent.last_boot_time} -> {boot_time})"
        db.session.add(CrashEvent(
            agent_id=agent.id,
            server_name=agent.name,
            crash_type="reboot",
            cause="unknown",
            status="analyzing",
            went_down_at=agent.last_seen or now,
            came_back_at=now,
            downtime_seconds=0.0,
            pre_crash_services_json=json.dumps(svcs),
            pre_crash_processes_json=json.dumps(procs),
            summary=summary_msg,
        ))
        _queue_command(agent, "crash_analysis", track_result=True)
        reboot_alert = {
            "category": "server",
            "alert_type": "reboot",
            "message": f"Server '{agent.name}' unexpected reboot detected ({agent.last_boot_time} -> {boot_time})",
            "server_name": agent.name,
            "metadata": {
                "severity": "critical",
                "agent_id": agent.id,
                "ip": agent.ip,
                "group": agent.group or "default",
                "prev_boot_time": agent.last_boot_time,
                "new_boot_time": str(boot_time),
            },
        }

    if boot_time:
        agent.last_boot_time = str(boot_time)[:64]
    return reboot_alert


@agent_bp.route("/api/agents/<agent_id>/metrics", methods=["POST"])
@require_agent_token
def receive_metrics(agent_id):
    data = request.get_json(force=True) or {}
    m = data.get("metrics", {}) or {}
    now = _utcnow()
    has_mounts = isinstance(m.get("mounts_analysis"), dict)

    def _ingest():
        ag = db.session.get(Agent, agent_id)
        if not ag:
            return False
        metric_row = AgentMetric(
            agent_id=agent_id,
            timestamp=now,
            payload=json.dumps(m),
        )
        db.session.add(metric_row)
        db.session.flush()  # populate metric_row.id

        # Slim the previous row for this agent so historical SQLite rows stay ~500B instead of ~200KB
        prev_row = (
            AgentMetric.query.filter(AgentMetric.agent_id == agent_id, AgentMetric.id < metric_row.id)
            .order_by(AgentMetric.id.desc())
            .first()
        )
        if prev_row and prev_row.payload and len(prev_row.payload) > 2048:
            try:
                prev_dict = json.loads(prev_row.payload)
                if not prev_dict.get("_compacted"):
                    prev_row.payload = json.dumps(slim_metric_payload_dict(prev_dict))
            except Exception:
                pass

        ag.last_seen = now
        ag.registered = True
        if m.get("agent_version"):
            ag.agent_version = str(m["agent_version"])[:32]
        if m.get("agent_hash"):
            ag.agent_hash = str(m["agent_hash"])[:64]
        hw_serial = (m.get("hardware") or {}).get("serial_number") or (m.get("system") or {}).get("serial_number")
        if hw_serial:
            ag.serial_number = str(hw_serial)[:128]
        ag.last_error = None

        alerts, socket_items = _evaluate_and_store_alerts(ag, m, now)
        _maybe_store_process_snapshot(ag, metric_row.id, m, bool(alerts), now)
        _sync_ssh_user_tracking(ag, m, now)
        reboot_alert = _handle_crash_recovery_or_reboot(ag, m, now)

        if has_mounts:
            upsert_mount_analysis(ag, m["mounts_analysis"], export_json=False)
        else:
            db.session.commit()
        return {
            "agent_id": ag.id,
            "server_name": ag.name,
            "socket_items": socket_items,
            "reboot_alert": reboot_alert,
        }

    ingest_res = _run_sqlite_write(_ingest)

    m_slim = {k: v for k, v in m.items() if k != "storage_scan_results"} if "storage_scan_results" in m else m
    with _LATEST_METRICS_LOCK:
        _LATEST_METRICS_MEM[agent_id] = m_slim
    _STATUS_CACHE["ts"] = 0.0
    _ALERTS_CACHE["ts"] = 0.0
    _SERVICE_STACKS_CACHE["ts"] = 0.0
    if has_mounts:
        from mount_portal import export_central_json
        export_central_json(force=False)

    if isinstance(ingest_res, dict):
        s_items = ingest_res.get("socket_items") or []
        active_keys = {it["dedupe_key"] for it in s_items}
        dispatch_periodic_alerts(
            ingest_res["agent_id"],
            ingest_res["server_name"],
            s_items,
            active_keys=active_keys,
        )
        r_alert = ingest_res.get("reboot_alert")
        if r_alert:
            dispatch_alert_async(
                r_alert["category"],
                r_alert["alert_type"],
                r_alert["message"],
                r_alert["server_name"],
                r_alert["metadata"],
            )

    return jsonify({"ok": True})


@agent_bp.route("/api/agents/<agent_id>/config", methods=["GET"])
@require_agent_token
def get_config(agent_id):
    return jsonify({
        "agent_id": g.agent.id,
        "poll_interval": g.agent.poll_interval,
        "enabled": g.agent.enabled,
        "auto_update": True,
        "script_sha256": _agent_script_sha256(),
        "script_url": "/api/agents/script",
    })


@agent_bp.route("/api/agents/script", methods=["GET"])
def download_agent_script():
    tok = _bearer()
    if not tok or not Agent.query.filter_by(token=tok, enabled=True).first():
        return jsonify({"error": "Unauthorized"}), 401
    path = _agent_script_path()
    if not os.path.isfile(path):
        return jsonify({"error": "agent.py not found"}), 404
    with open(path, "rb") as f:
        content = f.read()
    sha = hashlib.sha256(content).hexdigest()
    return Response(content, mimetype="text/x-python", headers={"X-Script-Sha256": sha})


@agent_bp.route("/api/agents/push-update-all", methods=["POST"])
def push_agent_update_all():
    target_sha = _agent_script_sha256()
    now = _utcnow()
    agents = Agent.query.filter_by(registered=True, enabled=True).all()
    queued = []
    for a in agents:
        if _is_agent_online(a, now) and a.agent_hash != target_sha:
            _queue_command(a, "update_agent", {"script_sha256": target_sha}, track_result=True)
            queued.append(a.name)
    return jsonify({"success": True, "script_sha256": target_sha, "queued_agents": queued, "count": len(queued)})


@agent_bp.route("/api/agents/<agent_id>/heartbeat", methods=["POST"])
@require_agent_token
def heartbeat(agent_id):
    g.agent.last_seen = _utcnow()
    db.session.commit()
    return jsonify({"ok": True})


@agent_bp.route("/api/agents/<agent_id>/pending-commands", methods=["GET"])
@require_agent_token
def get_pending_commands(agent_id):
    agent = g.agent
    raw = agent.pending_commands
    try:
        cmds = json.loads(raw or "[]")
        if not isinstance(cmds, list):
            cmds = []
    except Exception:
        cmds = []
    # Only acquire a write lock when there are commands to pop (or invalid payload to reset)
    if cmds or (raw is not None and raw != "[]"):
        agent.pending_commands = "[]"
        db.session.commit()
    return jsonify({"commands": cmds})


@agent_bp.route("/api/agents/<agent_id>/command-result", methods=["POST"])
@require_agent_token
def receive_command_result(agent_id):
    data = request.get_json(force=True) or {}
    cmd_id = data.get("cmd_id")
    action = data.get("action")
    status = data.get("status", "completed")
    result = data.get("result") or {}
    now = _utcnow()

    has_mount_sync = action in ("fstab_scan", "mount_sync", "mount_repair", "auto_mount")

    auto_mount_alert = None

    def _save_cmd_result():
        nonlocal auto_mount_alert
        ag = db.session.get(Agent, agent_id)
        if not ag:
            return False
        if cmd_id:
            rec = AgentCommandResult.query.filter_by(cmd_id=cmd_id, agent_id=agent_id).first()
            if not rec:
                rec = AgentCommandResult(cmd_id=cmd_id, agent_id=agent_id, action=action or "unknown", created_at=now)
                db.session.add(rec)
            rec.status = status
            rec.result_json = json.dumps(result)
            rec.completed_at = now

        if has_mount_sync:
            ma = result.get("mounts_analysis")
            if isinstance(ma, dict):
                upsert_mount_analysis(ag, ma, export_json=False)
            for bkp in (result.get("tmp_backups") or []):
                if isinstance(bkp, dict) and bkp.get("tmp_path"):
                    log_operation(
                        ag.id,
                        ag.name,
                        "TMP_MOUNT_BIND",
                        bkp.get("mount_point", "/"),
                        "SUCCESS" if bkp.get("mounted", True) else "WARNING",
                        bkp.get("description") or f"Non-empty mount point mounted at tmp location {bkp.get('tmp_path')}",
                    )
            if action == "auto_mount":
                st_lbl = result.get("status", status.upper())
                am_summary = result.get("summary") or f"Mounted {result.get('mounted_count', 0)}, Failed {result.get('failed_count', 0)}"
                log_operation(
                    ag.id,
                    ag.name,
                    f"AUTO_MOUNT ({result.get('attempts_limit', 5)}x @ {int(result.get('retry_delay_sec', 60))}s)",
                    "ALL",
                    st_lbl,
                    am_summary,
                )
                if st_lbl == "FAILED":
                    auto_mount_alert = {
                        "category": "server",
                        "alert_type": "mount_automount_failed",
                        "message": f"Auto-Mount failed on '{ag.name}': {am_summary}",
                        "server_name": ag.name,
                        "metadata": {
                            "severity": "critical",
                            "agent_id": ag.id,
                            "ip": ag.ip,
                            "group": ag.group or "default",
                            "mounted_count": result.get("mounted_count", 0),
                            "failed_count": result.get("failed_count", 0),
                        },
                    }
        elif action == "crash_analysis":
            latest_crash = (
                CrashEvent.query.filter_by(agent_id=agent_id)
                .filter(CrashEvent.status.in_(["analyzing", "open"]))
                .order_by(CrashEvent.id.desc())
                .first()
            )
            if latest_crash:
                latest_crash.status = "analyzed"
                latest_crash.cause = result.get("cause", "unknown")
                latest_crash.culprit = result.get("culprit")
                latest_crash.summary = result.get("summary") or latest_crash.summary
                latest_crash.evidence_json = json.dumps(result.get("evidence", {}))
        elif action == "du_scan":
            latest_m = ag.metrics.order_by(AgentMetric.timestamp.desc()).first()
            if latest_m:
                try:
                    p = json.loads(latest_m.payload or "{}")
                    scans = p.get("storage_scan_results") or {}
                    mp = result.get("mountpoint") or "/"
                    scans[mp] = result
                    p["storage_scan_results"] = scans
                    latest_m.payload = json.dumps(p)
                except Exception:
                    pass
        elif action == "service_stack_scan":
            stacks_res = result.get("service_stacks")
            if isinstance(stacks_res, list):
                latest_m = ag.metrics.order_by(AgentMetric.timestamp.desc()).first()
                if latest_m:
                    try:
                        p = json.loads(latest_m.payload or "{}")
                        p["service_stacks"] = stacks_res
                        if result.get("agent_version"):
                            p["agent_version"] = result["agent_version"]
                        latest_m.payload = json.dumps(p)
                    except Exception:
                        pass

        db.session.commit()
        return True

    _run_sqlite_write(_save_cmd_result)
    if auto_mount_alert:
        dispatch_alert_async(
            auto_mount_alert["category"],
            auto_mount_alert["alert_type"],
            auto_mount_alert["message"],
            auto_mount_alert["server_name"],
            auto_mount_alert["metadata"],
        )
    if has_mount_sync:
        ma = result.get("mounts_analysis")
        if isinstance(ma, dict):
            with _LATEST_METRICS_LOCK:
                cur_m = _LATEST_METRICS_MEM.get(agent_id)
                if isinstance(cur_m, dict):
                    cur_m = dict(cur_m)
                    cur_m["mounts_analysis"] = ma
                    _LATEST_METRICS_MEM[agent_id] = cur_m
            _STATUS_CACHE["ts"] = 0.0
            _ALERTS_CACHE["ts"] = 0.0
        from mount_portal import export_central_json
        export_central_json(force=False)
    if action == "service_stack_scan" and isinstance(result.get("service_stacks"), list):
        with _LATEST_METRICS_LOCK:
            cur_m = _LATEST_METRICS_MEM.get(agent_id)
            if isinstance(cur_m, dict):
                cur_m = dict(cur_m)
                cur_m["service_stacks"] = result["service_stacks"]
                _LATEST_METRICS_MEM[agent_id] = cur_m
        _STATUS_CACHE["ts"] = 0.0
        _SERVICE_STACKS_CACHE["ts"] = 0.0
    return jsonify({"ok": True})


@agent_bp.route("/api/commands/<cmd_id>", methods=["GET"])
def get_command_status(cmd_id):
    rec = AgentCommandResult.query.filter_by(cmd_id=cmd_id).first_or_404()
    res_obj = None
    if rec.result_json:
        try:
            res_obj = json.loads(rec.result_json)
        except Exception:
            res_obj = {}
    return jsonify({
        "cmd_id": rec.cmd_id,
        "agent_id": rec.agent_id,
        "action": rec.action,
        "status": rec.status,
        "result": res_obj,
        "completed_at": _iso(rec.completed_at),
    })


# ═══════════════════════════════════════════════════════════
#  UI — AGENT LIST, DETAIL, HISTORY, SCHEDULE, UPDATE, HIDE, DELETE
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/agents", methods=["GET"])
def list_agents():
    include_hidden = request.args.get("include_hidden", "").lower() in ("1", "true", "yes")
    q = Agent.query if include_hidden else Agent.query.filter_by(hidden=False)
    agents = q.order_by(Agent.created_at.desc()).all()
    now = _utcnow()
    server_sha = _agent_script_sha256()
    result = []
    for a in agents:
        d = a.to_dict()
        d["ota_up_to_date"] = bool(server_sha and a.agent_hash == server_sha)
        d["server_agent_hash"] = server_sha
        if a.last_seen:
            age = (now - _as_utc(a.last_seen)).total_seconds()
            d["online"] = age < max(45, (a.poll_interval or 30) * 3)
            d["age_seconds"] = int(age)
        else:
            d["online"] = False
            d["age_seconds"] = None

        latest = a.metrics.order_by(AgentMetric.timestamp.desc()).first()
        if latest:
            d["latest_metrics"] = json.loads(latest.payload)
            d["latest_at"] = _iso(latest.timestamp)
        else:
            d["latest_metrics"] = None
            d["latest_at"] = None

        history = (
            AgentScheduleChange.query.filter_by(agent_id=a.id)
            .order_by(AgentScheduleChange.changed_at.desc())
            .limit(5)
            .all()
        )
        d["schedule_history"] = [
            {"old": h.old_interval, "new": h.new_interval, "by": h.changed_by, "at": _iso(h.changed_at)}
            for h in history
        ]
        result.append(d)
    return jsonify({"agents": result})


@agent_bp.route("/api/servers/list", methods=["GET"])
def compat_list_servers():
    agents = Agent.query.order_by(Agent.name.asc()).all()
    return jsonify({
        "servers": [
            {
                "id": a.id,
                "name": a.name,
                "ip": a.ip,
                "username": a.ssh_user or "",
                "group": a.group or "default",
                "hidden": bool(a.hidden),
            }
            for a in agents
        ],
        "total": len(agents),
    })


@agent_bp.route("/api/servers/toggle-hide", methods=["POST"])
def compat_toggle_hide():
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    agent = _find_agent(name)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404
    agent.hidden = bool(data.get("hidden", not agent.hidden))
    db.session.commit()
    return jsonify({"success": True, "hidden": agent.hidden, "name": agent.name})


@agent_bp.route("/api/agents/<agent_id>/latest", methods=["GET"])
def agent_latest(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    latest = agent.metrics.order_by(AgentMetric.timestamp.desc()).first()
    if not latest:
        return jsonify({"error": "No metrics yet"}), 404
    return jsonify({
        "agent_id": agent_id,
        "name": agent.name,
        "ip": agent.ip,
        "timestamp": _iso(latest.timestamp),
        "metrics": json.loads(latest.payload),
    })


def _base_rack_name(rack_str: str) -> str:
    s = str(rack_str or "").strip()
    if not s:
        return "Unassigned"
    return re.sub(r"\s*\[[^\]]*\]\s*$", "", s).strip() or s


def _extract_thermal_metrics(p: dict) -> dict:
    """Extract normalized sensor, ambient inlet, and GPU telemetry from a metric payload."""
    if not isinstance(p, dict):
        p = {}
    add = p.get("additional_params") if isinstance(p.get("additional_params"), dict) else {}
    inlet_raw = add.get("inlet_temp_c")
    inlet_c = round(float(inlet_raw), 1) if isinstance(inlet_raw, (int, float)) else None

    sensor_vals = []
    hottest_val = None
    hottest_label = ""
    cpu_vals = []
    nvme_vals = []
    if isinstance(add.get("sensor_temps"), list):
        for t in add["sensor_temps"]:
            if not isinstance(t, dict):
                continue
            cur = t.get("current")
            if not isinstance(cur, (int, float)) or not (0 < float(cur) < 150):
                continue
            val = float(cur)
            lbl = str(t.get("label") or t.get("chip") or "sensor").strip()
            chip = str(t.get("chip") or "").strip().lower()
            sensor_vals.append(val)
            if hottest_val is None or val > hottest_val:
                hottest_val = val
                hottest_label = lbl
            low_lbl = lbl.lower()
            if (
                "tctl" in low_lbl
                or "tccd" in low_lbl
                or "package" in low_lbl
                or "core " in low_lbl
                or "k10temp" in chip
                or "coretemp" in chip
            ):
                cpu_vals.append(val)
            elif "nvme" in chip or "composite" in low_lbl or "sensor " in low_lbl:
                nvme_vals.append(val)

    sensor_avg_c = round(sum(sensor_vals) / len(sensor_vals), 1) if sensor_vals else None
    sensor_peak_c = round(hottest_val, 1) if hottest_val is not None else None
    cpu_peak_c = round(max(cpu_vals), 1) if cpu_vals else None
    nvme_peak_c = round(max(nvme_vals), 1) if nvme_vals else None

    raw_gpu = p.get("gpu")
    gpu_list = raw_gpu.get("gpus") if isinstance(raw_gpu, dict) else (raw_gpu if isinstance(raw_gpu, list) else [])
    gpu_temps = []
    gpu_utils = []
    gpu_vram_pcts = []
    gpu_powers = []
    for g_item in (gpu_list or []):
        if not isinstance(g_item, dict):
            continue
        gt = g_item.get("temperature")
        if isinstance(gt, (int, float)) and 0 < float(gt) < 150:
            gpu_temps.append(float(gt))
        gu = g_item.get("utilization_gpu")
        if gu is None:
            gu = g_item.get("utilization")
        if gu is None:
            gu = g_item.get("gpu_util")
        if isinstance(gu, (int, float)):
            gpu_utils.append(float(gu))
        mtot = g_item.get("memory_total")
        musd = g_item.get("memory_used")
        if isinstance(mtot, (int, float)) and mtot > 0 and isinstance(musd, (int, float)):
            gpu_vram_pcts.append((float(musd) / float(mtot)) * 100.0)
        pw = g_item.get("power_draw_w")
        if isinstance(pw, (int, float)):
            gpu_powers.append(float(pw))

    gpu_peak_c = round(max(gpu_temps), 1) if gpu_temps else None
    gpu_avg_c = round(sum(gpu_temps) / len(gpu_temps), 1) if gpu_temps else None
    gpu_util = round(sum(gpu_utils) / len(gpu_utils), 1) if gpu_utils else None
    gpu_vram_pct = round(sum(gpu_vram_pcts) / len(gpu_vram_pcts), 1) if gpu_vram_pcts else None
    gpu_power_w = round(sum(gpu_powers), 1) if gpu_powers else None

    peak_candidates = [x for x in (sensor_peak_c, gpu_peak_c) if x is not None]
    peak_temp_c = round(max(peak_candidates), 1) if peak_candidates else inlet_c

    return {
        "inlet_temp_c": inlet_c,
        "sensor_avg_c": sensor_avg_c,
        "sensor_peak_c": sensor_peak_c,
        "hottest_sensor": hottest_label,
        "cpu_temp_c": cpu_peak_c,
        "nvme_temp_c": nvme_peak_c,
        "gpu_temp_c": gpu_peak_c,
        "gpu_avg_c": gpu_avg_c,
        "gpu_util": gpu_util,
        "gpu_vram_pct": gpu_vram_pct,
        "gpu_power_w": gpu_power_w,
        "peak_temp_c": peak_temp_c,
    }


def _extract_history_point(ts, p: dict) -> dict:
    """Build a compact analytics history point including load, net/disk I/O, temp, and GPU."""
    add = p.get("additional_params") if isinstance(p.get("additional_params"), dict) else {}

    load_raw = p.get("load_average") if p.get("load_average") is not None else p.get("load_avg")
    load_1m = None
    if isinstance(load_raw, dict):
        v = load_raw.get("load_1min")
        if v is None:
            v = load_raw.get("1m")
        if isinstance(v, (int, float)):
            load_1m = round(float(v), 2)
    elif isinstance(load_raw, (list, tuple)) and load_raw and isinstance(load_raw[0], (int, float)):
        load_1m = round(float(load_raw[0]), 2)

    net_io = add.get("net_io") if isinstance(add.get("net_io"), dict) else {}
    rx_bps = net_io.get("rx_rate_bytes_sec")
    tx_bps = net_io.get("tx_rate_bytes_sec")
    net_rx_mbs = round(float(rx_bps) / 1048576.0, 2) if isinstance(rx_bps, (int, float)) else None
    net_tx_mbs = round(float(tx_bps) / 1048576.0, 2) if isinstance(tx_bps, (int, float)) else None
    net_total_mbs = (
        round((net_rx_mbs or 0.0) + (net_tx_mbs or 0.0), 2)
        if (net_rx_mbs is not None or net_tx_mbs is not None)
        else None
    )

    disk_io = add.get("disk_io") if isinstance(add.get("disk_io"), dict) else {}
    r_sec = disk_io.get("read_rate_sectors_sec")
    w_sec = disk_io.get("write_rate_sectors_sec")
    disk_io_mbs = (
        round(((float(r_sec or 0.0) + float(w_sec or 0.0)) * 512.0) / 1048576.0, 2)
        if (isinstance(r_sec, (int, float)) or isinstance(w_sec, (int, float)))
        else None
    )

    thm = _extract_thermal_metrics(p)
    nfs_lat = add.get("max_nfs_latency_ms")

    return {
        "timestamp": _iso(ts),
        "cpu": p.get("cpu"),
        "memory": (p.get("memory") or {}).get("percent"),
        "storage": (
            p.get("root_disk_percent")
            if isinstance(p.get("root_disk_percent"), (int, float))
            else next((s.get("percent") for s in (p.get("storage") or []) if isinstance(s, dict) and s.get("mountpoint") == "/"), None)
        ),
        "inlet_temp_c": thm["inlet_temp_c"],
        "sensor_avg_c": thm["sensor_avg_c"],
        "sensor_peak_c": thm["sensor_peak_c"],
        "cpu_temp_c": thm["cpu_temp_c"],
        "gpu_temp_c": thm["gpu_temp_c"],
        "max_temp_c": thm["peak_temp_c"],
        "load_1m": load_1m,
        "net_rx_mbs": net_rx_mbs,
        "net_tx_mbs": net_tx_mbs,
        "net_total_mbs": net_total_mbs,
        "disk_io_mbs": disk_io_mbs,
        "nfs_latency_ms": round(float(nfs_lat), 2) if isinstance(nfs_lat, (int, float)) else None,
        "gpu_util": thm["gpu_util"],
        "gpu_vram_pct": thm["gpu_vram_pct"],
        "gpu_power_w": thm["gpu_power_w"],
    }


@agent_bp.route("/api/agents/<agent_id>/history", methods=["GET"])
def agent_history(agent_id):
    days_arg = request.args.get("days")
    raw_hours = str(request.args.get("hours", "24") or "24").strip().lower()
    if days_arg:
        hours = max(1, min(int(days_arg) * 24, 8760))
        full_history = False
    elif raw_hours in ("all", "full", "0", "-1"):
        hours = 0
        full_history = True
    else:
        hours = max(1, min(int(raw_hours), 8760))
        full_history = False
    max_points = int(request.args.get("max_points", 600))
    now = _utcnow()
    since = None if full_history else (now - timedelta(hours=hours))

    q_ids = db.session.query(AgentMetric.id).filter(AgentMetric.agent_id == agent_id)
    if since is not None:
        q_ids = q_ids.filter(AgentMetric.timestamp >= since)
    id_rows = q_ids.order_by(AgentMetric.timestamp.asc(), AgentMetric.id.asc()).all()

    live_min_ts = db.session.query(db.func.min(AgentMetric.timestamp)).filter(AgentMetric.agent_id == agent_id).scalar()
    live_min_epoch = int(_as_utc(live_min_ts).timestamp()) if live_min_ts else None

    out = []
    need_archive = full_history or live_min_epoch is None or (since is not None and int(since.timestamp()) < live_min_epoch)
    if need_archive:
        arch_idx = _get_archive_thermal_and_history_index()
        ag_hist_map = (arch_idx.get("history_by_agent") or {}).get(agent_id, {})
        since_epoch = int(since.timestamp()) if since is not None else 0
        for b30 in sorted(ag_hist_map.keys()):
            if b30 < since_epoch:
                continue
            if live_min_epoch is not None and b30 >= (live_min_epoch // 1800) * 1800:
                continue
            h = ag_hist_map[b30]
            s_avg = round(h["s_sum"] / h["s_cnt"], 1) if h["s_cnt"] else None
            i_avg = round(h["i_sum"] / h["i_cnt"], 1) if h["i_cnt"] else None
            p_max = round(h["p_max"], 1) if h["p_max"] is not None else i_avg
            rx_v = round(h["rx_sum"] / h["io_cnt"], 2) if h["io_cnt"] else None
            tx_v = round(h["tx_sum"] / h["io_cnt"], 2) if h["io_cnt"] else None
            out.append({
                "timestamp": datetime.fromtimestamp(b30, tz=timezone.utc).isoformat(),
                "cpu": round(h["cpu_sum"] / h["cpu_cnt"], 1) if h["cpu_cnt"] else None,
                "memory": round(h["mem_sum"] / h["mem_cnt"], 1) if h["mem_cnt"] else None,
                "storage": round(h["sto_sum"] / h["sto_cnt"], 1) if h["sto_cnt"] else None,
                "inlet_temp_c": i_avg,
                "sensor_avg_c": s_avg,
                "sensor_peak_c": p_max,
                "cpu_temp_c": None,
                "gpu_temp_c": None,
                "max_temp_c": p_max,
                "load_1m": round(h["load_sum"] / h["load_cnt"], 2) if h["load_cnt"] else None,
                "net_rx_mbs": rx_v,
                "net_tx_mbs": tx_v,
                "net_total_mbs": round((rx_v or 0.0) + (tx_v or 0.0), 2) if (rx_v is not None or tx_v is not None) else None,
                "disk_io_mbs": None,
                "nfs_latency_ms": round(h["nfs_max"], 2) if h["nfs_max"] is not None else None,
                "gpu_util": None,
                "gpu_vram_pct": None,
                "gpu_power_w": None,
            })

    if id_rows:
        ids = [r[0] for r in id_rows]
        live_cap = max_points if not out else max(200, max_points // 2)
        if live_cap > 0 and len(ids) > live_cap:
            step = -(-len(ids) // live_cap)
            ids = ids[::step]
        records = (
            db.session.query(AgentMetric.timestamp, AgentMetric.payload)
            .filter(AgentMetric.id.in_(ids))
            .order_by(AgentMetric.timestamp.asc(), AgentMetric.id.asc())
            .all()
        )
        for ts, payload in records:
            try:
                p = json.loads(payload or "{}")
                if not isinstance(p, dict):
                    p = {}
            except Exception:
                p = {}
            out.append(_extract_history_point(ts, p))

    if max_points > 0 and len(out) > max_points:
        step = -(-len(out) // max_points)
        out = out[::step]
    return jsonify({"history": out})


@agent_bp.route("/api/agents/<agent_id>/schedule", methods=["POST"])
def update_schedule(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    data = request.get_json(force=True) or {}
    new_interval = int(data.get("poll_interval", agent.poll_interval))
    if new_interval < 5:
        return jsonify({"error": "Minimum interval is 5 seconds"}), 400

    db.session.add(AgentScheduleChange(
        agent_id=agent_id,
        old_interval=agent.poll_interval,
        new_interval=new_interval,
        changed_by=data.get("changed_by", "ui"),
    ))
    agent.poll_interval = new_interval
    db.session.commit()
    return jsonify({
        "ok": True,
        "poll_interval": new_interval,
        "message": f"Schedule updated to {new_interval}s. Agent will apply on next config poll.",
    })


@agent_bp.route("/api/agents/<agent_id>/update", methods=["POST"])
def update_agent(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    data = request.get_json(force=True) or {}
    if "name" in data and data["name"].strip():
        agent.name = data["name"].strip()
    if "group" in data and data["group"].strip():
        agent.group = data["group"].strip()
    if "ssh_user" in data and data["ssh_user"].strip():
        agent.ssh_user = data["ssh_user"].strip()
    if "room_number" in data:
        agent.room_number = str(data["room_number"] or "").strip()
    if "rack_number" in data:
        agent.rack_number = str(data["rack_number"] or "").strip()
    if "asset_id" in data:
        agent.asset_id = str(data["asset_id"] or "").strip()
    db.session.commit()
    return jsonify({
        "ok": True,
        "name": agent.name,
        "group": agent.group,
        "room_number": agent.room_number or "",
        "rack_number": agent.rack_number or "",
        "asset_id": agent.asset_id or "",
    })


@agent_bp.route("/api/agents/<agent_id>/regenerate-token", methods=["POST"])
def regenerate_token(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    agent.token = secrets.token_hex(32)
    agent.registered = False
    agent.last_error = None
    db.session.commit()
    base_url, _ = _resolve_central_urls(request, target_ip=agent.ip)
    host = agent.ip or "<host>"
    install_cmd = f"./install.sh {agent.ssh_user or 'ubuntu'} {host} {base_url} {agent.token} {agent.poll_interval}"
    return jsonify({"ok": True, "token": agent.token, "install_cmd": install_cmd})


@agent_bp.route("/api/agents/<agent_id>/reinstall", methods=["POST"])
def reinstall_agent(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    data = request.get_json(force=True) or {}
    ssh_password = data.get("ssh_password", "")
    if not ssh_password:
        return jsonify({"error": "ssh_password required"}), 400

    install_sh = os.path.join(os.path.dirname(__file__), "agent", "install.sh")
    client_base_url = (data.get("client_base_url") or "").strip()
    base_url, fallback_urls = _resolve_central_urls(request, target_ip=agent.ip, explicit_client_url=client_base_url)

    with _install_lock:
        _install_logs[agent_id] = []
        _install_done[agent_id] = None

    ssh_user = (data.get("ssh_user") or agent.ssh_user or "ubuntu").strip()
    if data.get("ssh_user"):
        agent.ssh_user = ssh_user
    agent.last_error = None
    db.session.commit()

    app = current_app._get_current_object()
    threading.Thread(
        target=_run_install,
        args=(app, agent_id, install_sh, ssh_user, agent.ip, base_url, agent.token, agent.poll_interval, ssh_password, fallback_urls),
        daemon=True,
    ).start()
    return jsonify({"ok": True, "agent_id": agent_id})


@agent_bp.route("/api/agents/<agent_id>/hide", methods=["POST"])
def toggle_hide(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    data = request.get_json(force=True) or {}
    agent.hidden = bool(data.get("hidden", not agent.hidden))
    db.session.commit()
    return jsonify({"ok": True, "hidden": agent.hidden})


@agent_bp.route("/api/agents/<agent_id>", methods=["DELETE"])
def delete_agent(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    db.session.delete(agent)
    db.session.commit()
    return jsonify({"ok": True})


# ═══════════════════════════════════════════════════════════
#  DASHBOARD — /api/status, /api/alerts, /api/time
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/status", methods=["GET"])
def status():
    now_mono = time.monotonic()
    if _STATUS_CACHE["data"] is not None and (now_mono - _STATUS_CACHE["ts"]) < _FAST_CACHE_TTL_SEC:
        return jsonify(_STATUS_CACHE["data"])

    try:
        agents = Agent.query.filter_by(hidden=False).all()
        now = _utcnow()
        agent_snaps = [
            {
                "id": a.id,
                "name": a.name,
                "ip": a.ip,
                "group": a.group or "default",
                "room_number": a.room_number or "",
                "rack_number": a.rack_number or "",
                "asset_id": a.asset_id or "",
                "registered": bool(a.registered),
                "online": _is_agent_online(a, now),
                "serial_number": a.serial_number,
                "agent_hash": a.agent_hash,
                "poll_interval": a.poll_interval,
                "last_seen": _iso(a.last_seen),
                "last_error": a.last_error or "",
            }
            for a in agents
        ]
        servers = []
        for ag in agent_snaps:
            m = _latest_payload_for_agent(ag["id"])
            mem = m.get("memory") or {}
            ma = m.get("mounts_analysis") or {}
            exp_mounts = ma.get("expected_mounts")
            fstab_by_mp = {
                os.path.normpath(str(em.get("mount_point"))): em
                for em in exp_mounts if isinstance(em, dict) and em.get("mount_point")
            } if isinstance(exp_mounts, list) else None
            fstab_mps = set(fstab_by_mp.keys()) if fstab_by_mp is not None else None
            raw_mounts = [mt for mt in (ma.get("mounts") or []) if isinstance(mt, dict)]
            effective_mounts = []
            for mt in raw_mounts:
                mp_norm = os.path.normpath(str(mt.get("mount_point") or ""))
                if mt.get("status") == "UNMOUNTED" and (
                    mt.get("in_fstab") is False
                    or (fstab_mps is not None and mp_norm not in fstab_mps)
                ):
                    continue
                mt_item = dict(mt)
                in_fstab_flag = (
                    mt_item.get("in_fstab") is not False
                    and mt_item.get("status") != "UNTRACKED_TEMP"
                    and (fstab_mps is None or mp_norm in fstab_mps)
                )
                mt_item["in_fstab"] = bool(in_fstab_flag)
                if in_fstab_flag and not mt_item.get("fstab_entry"):
                    exp_row = (fstab_by_mp or {}).get(mp_norm) or {}
                    mt_item["fstab_entry"] = _format_fstab_entry(
                        mt_item.get("expected_device") or exp_row.get("device"),
                        mt_item.get("mount_point"),
                        mt_item.get("expected_fs_type") or exp_row.get("fs_type"),
                        mt_item.get("expected_options") or exp_row.get("options"),
                        exp_row.get("fstab_entry"),
                    )
                effective_mounts.append(mt_item)
            if fstab_mps is not None:
                unmounted_cnt = sum(
                    1 for mt in effective_mounts
                    if mt.get("status") == "UNMOUNTED" and mt.get("in_fstab") is not False and os.path.normpath(str(mt.get("mount_point") or "")) in fstab_mps
                )
                stale_cnt = sum(
                    1 for mt in effective_mounts
                    if mt.get("status") == "STALE" and mt.get("in_fstab") is not False and os.path.normpath(str(mt.get("mount_point") or "")) in fstab_mps
                )
                warn_cnt = sum(
                    1 for mt in effective_mounts
                    if mt.get("status") in ("DEGRADED_RO", "ERROR")
                    and mt.get("in_fstab") is not False
                    and os.path.normpath(str(mt.get("mount_point") or "")) in fstab_mps
                )
                healthy_cnt = sum(1 for mt in effective_mounts if mt.get("status") == "HEALTHY")
                total_cnt = len(effective_mounts)
            else:
                total_cnt = ma.get("total_mounts", 0)
                healthy_cnt = ma.get("healthy_count", 0)
                unmounted_cnt = ma.get("unmounted_count", 0)
                stale_cnt = ma.get("stale_count", 0)
                warn_cnt = ma.get("warning_count", 0)
            servers.append({
                "name": ag["name"],
                "ip": ag["ip"],
                "group": ag["group"],
                "room_number": ag["room_number"],
                "rack_number": ag["rack_number"],
                "asset_id": ag["asset_id"],
                "status": "online" if ag["online"] else ("pending" if not ag["registered"] else "offline"),
                "registered": ag["registered"],
                "cpu": m.get("cpu"),
                "memory": {
                    "total": mem.get("total", 0),
                    "used": mem.get("used", 0),
                    "free": mem.get("free", 0),
                    "percent": mem.get("percent", 0),
                    "usage_percent": mem.get("percent", 0),
                } if isinstance(mem, dict) and mem else None,
                "storage": [
                    {
                        "mountpoint": s.get("mountpoint"),
                        "device": s.get("device", ""),
                        "fstype": s.get("fstype", ""),
                        "total": s.get("total", 0),
                        "used": s.get("used", 0),
                        "free": s.get("free", 0),
                        "percent": s.get("percent") or 0,
                        "status": _sto_status(s.get("percent") or 0),
                    }
                    for s in (m.get("storage") or []) if isinstance(s, dict)
                ],
                "root_disk_percent": m.get("root_disk_percent"),
                "load_average": {
                    "load_1min": (m.get("load_avg") or {}).get("1m"),
                    "load_5min": (m.get("load_avg") or {}).get("5m"),
                    "load_15min": (m.get("load_avg") or {}).get("15m"),
                    "running_processes": 0,
                    "total_processes": 0,
                } if isinstance(m.get("load_avg"), dict) and m.get("load_avg") else None,
                "uptime": {
                    "uptime_seconds": m.get("uptime_seconds"),
                    "uptime_human": _fmt_uptime(m.get("uptime_seconds")),
                    "boot_time": m.get("boot_time"),
                } if m.get("uptime_seconds") else None,
                "network_stats": m.get("network_interfaces") or [],
                "network_mounts": effective_mounts,
                "mounts_summary": {
                    "total": total_cnt,
                    "healthy": healthy_cnt,
                    "unmounted": unmounted_cnt,
                    "stale": stale_cnt,
                    "warning": warn_cnt,
                },
                "additional_params": m.get("additional_params") or {},
                "hardware": m.get("hardware") or {},
                "serial_number": ag["serial_number"] or (m.get("hardware") or {}).get("serial_number"),
                "listening_ports": m.get("listening_ports") or [],
                "network_connections": m.get("network_connections") or {},
                "gpu": m.get("gpu"),
                "failed_services": m.get("failed_services") or [],
                "app_service_alerts": evaluate_ridam_geoentity_alerts(ag["id"], ag["name"], m, update_baseline=False) if ag["online"] else [],
                "service_stack_summary": compact_stack_tags(m),
                "agent_id": ag["id"],
                "agent_hash": ag["agent_hash"],
                "poll_interval": ag["poll_interval"],
                "last_seen": ag["last_seen"],
                "last_error": ag["last_error"],
                "latest_metrics": m,
            })
        payload = {"servers": servers, "timestamp": now.isoformat()}
        _STATUS_CACHE["ts"] = now_mono
        _STATUS_CACHE["data"] = payload
        return jsonify(payload)
    except Exception as exc:
        import traceback
        traceback.print_exc()
        db.session.rollback()
        if _STATUS_CACHE["data"] is not None:
            return jsonify(_STATUS_CACHE["data"])
        return jsonify({"error": str(exc), "servers": []}), 500


@agent_bp.route("/api/alerts", methods=["GET"])
def get_alerts():
    now_mono = time.monotonic()
    if _ALERTS_CACHE["data"] is not None and (now_mono - _ALERTS_CACHE["ts"]) < _FAST_CACHE_TTL_SEC:
        return jsonify(_ALERTS_CACHE["data"])

    try:
        agents = Agent.query.filter_by(hidden=False).all()
        now = _utcnow()
        agent_snaps = [
            {
                "id": a.id,
                "name": a.name,
                "registered": bool(a.registered),
                "online": _is_agent_online(a, now),
                "last_error": a.last_error or "",
            }
            for a in agents
        ]
        alerts = []
        alert_servers = 0
        registered_cnt = sum(1 for ag in agent_snaps if ag["registered"])

        for ag in agent_snaps:
            if not ag["registered"]:
                continue
            m = _latest_payload_for_agent(ag["id"])
            if not ag["online"]:
                alerts.append({"server": ag["name"], "agent_id": ag["id"], "type": "Offline", "severity": "critical", "message": ag["last_error"] or "Server is offline"})
                alert_servers += 1
                continue

            has_alert = False
            cpu = m.get("cpu")
            if isinstance(cpu, (int, float)) and cpu >= 75:
                sev = "critical" if cpu >= 90 else "warning"
                alerts.append({"server": ag["name"], "agent_id": ag["id"], "type": "CPU", "severity": sev, "message": f"CPU at {cpu:.1f}%"})
                has_alert = True

            mem_pct = (m.get("memory") or {}).get("percent", 0)
            if isinstance(mem_pct, (int, float)) and mem_pct >= 75:
                sev = "critical" if mem_pct >= 90 else "warning"
                alerts.append({"server": ag["name"], "agent_id": ag["id"], "type": "Memory", "severity": sev, "message": f"Memory at {mem_pct:.1f}%"})
                has_alert = True

            # Storage alert triggers ONLY for the server's root '/' filesystem (not remote/mount point storage)
            root_pct = m.get("root_disk_percent")
            if root_pct is None:
                root = next((s for s in (m.get("storage") or []) if isinstance(s, dict) and s.get("mountpoint") == "/"), None)
                root_pct = root.get("percent", 0) if root else 0
            if isinstance(root_pct, (int, float)) and root_pct >= 80:
                sev = "critical" if root_pct >= 95 else "warning"
                alerts.append({"server": ag["name"], "agent_id": ag["id"], "type": "Storage", "severity": sev, "message": f"Root disk at {root_pct:.1f}%"})
                has_alert = True

            # Temperature
            inlet_temp = (m.get("additional_params") or {}).get("inlet_temp_c")
            if isinstance(inlet_temp, (int, float)) and inlet_temp >= 28:
                sev = "critical" if inlet_temp >= 35 else "warning"
                alerts.append({
                    "server": ag["name"],
                    "agent_id": ag["id"],
                    "type": "Temperature",
                    "severity": sev,
                    "message": f"Inlet temp at {inlet_temp}°C",
                })
                has_alert = True

            # Unhealthy mounts (availability / RO only; mount disk capacity does NOT generate alerts)
            ma = m.get("mounts_analysis") or {}
            exp_mounts = ma.get("expected_mounts")
            fstab_mps = {os.path.normpath(str(em.get("mount_point"))) for em in exp_mounts if isinstance(em, dict) and em.get("mount_point")} if isinstance(exp_mounts, list) else None
            for mt in ma.get("mounts", []):
                if not isinstance(mt, dict):
                    continue
                st = mt.get("status")
                mp = mt.get("mount_point")
                if mt.get("in_fstab") is False or st == "UNTRACKED_TEMP":
                    continue
                if fstab_mps is not None and os.path.normpath(str(mp or "")) not in fstab_mps:
                    continue
                if st in ("STALE", "UNMOUNTED", "DEGRADED_RO"):
                    sev = "critical" if st in ("STALE", "UNMOUNTED") else "warning"
                    alerts.append({
                        "server": ag["name"],
                        "agent_id": ag["id"],
                        "type": "Mount",
                        "severity": sev,
                        "message": f"Mount {mp} {st}",
                    })
                    has_alert = True

            for aa in evaluate_ridam_geoentity_alerts(ag["id"], ag["name"], m, update_baseline=False):
                alerts.append({
                    "server": ag["name"],
                    "agent_id": ag["id"],
                    "type": aa["ui_type"],
                    "severity": aa["severity"],
                    "message": aa["message"],
                    "app": aa["app"],
                    "unit": aa["unit"],
                    "ports": aa["ports"],
                    "reason": aa["reason"],
                    "baseline_key": aa["baseline_key"],
                    "can_restart": aa["can_restart"],
                    "dismissible": aa["dismissible"],
                })
                has_alert = True

            if has_alert:
                alert_servers += 1

        payload = {
            "alerts": alerts,
            "total_servers": registered_cnt,
            "alert_servers": alert_servers,
        }
        _ALERTS_CACHE["ts"] = now_mono
        _ALERTS_CACHE["data"] = payload
        return jsonify(payload)
    except Exception as exc:
        import traceback
        traceback.print_exc()
        db.session.rollback()
        if _ALERTS_CACHE["data"] is not None:
            return jsonify(_ALERTS_CACHE["data"])
        return jsonify({"error": str(exc), "alerts": []}), 500


@agent_bp.route("/api/time", methods=["GET"])
def get_time():
    return jsonify({"timestamp": _utcnow().strftime("%Y-%m-%d %H:%M:%S"), "timezone": "UTC"})


@agent_bp.route("/api/fleet/overview", methods=["GET"])
def fleet_overview():
    """Time-series fleet average & per-server CPU/Memory/Storage data for Overview charts."""
    hours = max(1, min(int(request.args.get("hours", 24) or 24), 168))
    ids_param = request.args.getlist("agent_ids")
    if not ids_param and request.args.get("agent_ids"):
        ids_param = [x.strip() for x in request.args.get("agent_ids", "").split(",") if x.strip()]

    cache_key = (hours, tuple(sorted(set(ids_param))))
    now_mono = time.monotonic()
    with _FLEET_OVERVIEW_LOCK:
        cached = _FLEET_OVERVIEW_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < _FLEET_OVERVIEW_TTL_SEC:
            return jsonify(cached[1])

    q = Agent.query.filter_by(hidden=False)
    if ids_param:
        q = q.filter(Agent.id.in_(ids_param))
    agents = q.all()

    since = _utcnow() - timedelta(hours=hours)
    bucket_sec = 300 if hours <= 24 else 1800  # 5m buckets for <=24h, 30m for >24h
    buckets = defaultdict(lambda: {"cpus": [], "mems": [], "stos": []})
    per_server_series = {}

    for a in agents:
        # Two-step query: fetch lightweight IDs first, stride to <=120 samples, then load payloads
        id_rows = (
            db.session.query(AgentMetric.id)
            .filter(AgentMetric.agent_id == a.id, AgentMetric.timestamp >= since)
            .order_by(AgentMetric.timestamp.asc())
            .all()
        )
        if len(id_rows) > 120:
            step = -(-len(id_rows) // 120)
            id_rows = id_rows[::step]
        selected_ids = [r[0] for r in id_rows]
        rows = (
            AgentMetric.query.filter(AgentMetric.id.in_(selected_ids))
            .order_by(AgentMetric.timestamp.asc())
            .all()
            if selected_ids else []
        )
        pts = []
        for r in rows:
            p = json.loads(r.payload or "{}")
            dt = _as_utc(r.timestamp)
            ts_epoch = int(dt.timestamp())
            b_epoch = (ts_epoch // bucket_sec) * bucket_sec
            cpu = p.get("cpu")
            mem_pct = (p.get("memory") or {}).get("percent")
            root_pct = p.get("root_disk_percent")
            if root_pct is None:
                root_pct = next((s.get("percent") for s in (p.get("storage") or []) if s.get("mountpoint") == "/"), None)

            if isinstance(cpu, (int, float)):
                buckets[b_epoch]["cpus"].append(cpu)
            if isinstance(mem_pct, (int, float)):
                buckets[b_epoch]["mems"].append(mem_pct)
            if isinstance(root_pct, (int, float)):
                buckets[b_epoch]["stos"].append(root_pct)

            pts.append({
                "ts": b_epoch * 1000,
                "cpu": round(cpu, 1) if isinstance(cpu, (int, float)) else None,
                "memory": round(mem_pct, 1) if isinstance(mem_pct, (int, float)) else None,
            })
        per_server_series[a.name] = pts

    fleet_series = []
    for b_epoch in sorted(buckets.keys()):
        b = buckets[b_epoch]
        fleet_series.append({
            "ts": b_epoch * 1000,
            "cpu": round(sum(b["cpus"]) / len(b["cpus"]), 1) if b["cpus"] else None,
            "memory": round(sum(b["mems"]) / len(b["mems"]), 1) if b["mems"] else None,
            "storage": round(sum(b["stos"]) / len(b["stos"]), 1) if b["stos"] else None,
        })

    result = {
        "hours": hours,
        "fleet_series": fleet_series,
        "per_server_series": per_server_series,
    }
    with _FLEET_OVERVIEW_LOCK:
        _FLEET_OVERVIEW_CACHE[cache_key] = (time.monotonic(), result)
    return jsonify(result)


# ═══════════════════════════════════════════════════════════
#  ANALYTICS, COMPARISON, HEALTH SCORE, ALERT HISTORY/TRENDS, TEMPS, PROCESSES
# ═══════════════════════════════════════════════════════════

def _parse_days(default=7, minimum=1, maximum=3650):
    raw = request.args.get("days", default)
    try:
        d = int(raw)
    except (TypeError, ValueError):
        return None, (jsonify({"success": False, "error": "The days parameter must be an integer."}), 400)
    return max(minimum, min(d, maximum)), None


@agent_bp.route("/api/server_metrics_history", methods=["GET"])
def server_metrics_history():
    srv_name = request.args.get("server")
    days, err = _parse_days(7)
    if err:
        return err
    if not srv_name:
        return jsonify({"error": "Server name required"}), 400
    agent = _find_agent(srv_name)
    if not agent:
        return jsonify({"metrics": []})

    since = _utcnow() - timedelta(days=days)
    rows = AgentMetric.query.filter(AgentMetric.agent_id == agent.id, AgentMetric.timestamp >= since).order_by(AgentMetric.timestamp.asc()).all()
    if len(rows) > 1500:
        step = -(-len(rows) // 1500)
        rows = rows[::step]

    metrics = []
    for r in rows:
        p = json.loads(r.payload or "{}")
        cpu = p.get("cpu")
        mem_pct = (p.get("memory") or {}).get("percent")
        root_pct = p.get("root_disk_percent")
        if root_pct is None:
            root_pct = next((s.get("percent") for s in (p.get("storage") or []) if s.get("mountpoint") == "/"), None)
        metrics.append({
            "timestamp": _iso(r.timestamp),
            "cpu": cpu,
            "cpu_status": "critical" if (cpu or 0) >= 95 else ("warning" if (cpu or 0) >= 75 else "normal"),
            "memory": mem_pct,
            "memory_status": "critical" if (mem_pct or 0) >= 95 else ("warning" if (mem_pct or 0) >= 75 else "normal"),
            "root_storage": root_pct,
            "storage_status": _sto_status(root_pct or 0),
        })
    return jsonify({"metrics": metrics})


@agent_bp.route("/api/server_comparison", methods=["GET"])
def server_comparison():
    server_names = request.args.getlist("servers")
    days, err = _parse_days(1)
    if err:
        return err
    if not server_names:
        return jsonify({"error": "At least one server name required"}), 400

    since = _utcnow() - timedelta(days=days)
    agents = [a for a in Agent.query.all() if a.name in server_names or a.id in server_names]
    by_ts = defaultdict(dict)
    for a in agents:
        rows = AgentMetric.query.filter(AgentMetric.agent_id == a.id, AgentMetric.timestamp >= since).order_by(AgentMetric.timestamp.asc()).all()
        if len(rows) > 300:
            rows = rows[:: -(-len(rows) // 300)]
        for r in rows:
            p = json.loads(r.payload or "{}")
            bucket = _as_utc(r.timestamp).replace(second=0, microsecond=0).isoformat()
            root_pct = p.get("root_disk_percent")
            if root_pct is None:
                root_pct = next((s.get("percent") for s in (p.get("storage") or []) if s.get("mountpoint") == "/"), None)
            by_ts[bucket][a.name] = {
                "cpu": p.get("cpu"),
                "memory": (p.get("memory") or {}).get("percent"),
                "root_storage": root_pct,
                "status": "online",
            }
    comparison = [{"timestamp": ts, "servers": srvs} for ts, srvs in sorted(by_ts.items())]
    return jsonify({"comparison": comparison})


@agent_bp.route("/api/server_health_score", methods=["GET"])
def server_health_score():
    days, err = _parse_days(7)
    if err:
        return err

    now_mono = time.monotonic()
    cached = _HEALTH_SCORE_CACHE.get(days)
    if cached and (now_mono - cached["ts"]) < _ANALYTICS_CACHE_TTL_SEC:
        return jsonify(cached["data"])

    since = _utcnow() - timedelta(days=days)
    agents = Agent.query.filter_by(hidden=False, registered=True).all()

    # Aggregate alert counts in ONE indexed SQL GROUP BY instead of hydrating ~800k ORM rows
    alert_agg = (
        db.session.query(
            AlertEvent.agent_id,
            AlertEvent.severity,
            AlertEvent.alert_type,
            db.func.count(AlertEvent.id),
        )
        .filter(AlertEvent.timestamp >= since)
        .group_by(AlertEvent.agent_id, AlertEvent.severity, AlertEvent.alert_type)
        .all()
    )
    alert_stats = defaultdict(lambda: {"critical": 0, "warning": 0, "offline": 0})
    for aid, sev, atype, cnt in alert_agg:
        if sev == "critical":
            alert_stats[aid]["critical"] += cnt
        elif sev == "warning":
            alert_stats[aid]["warning"] += cnt
        if atype == "offline":
            alert_stats[aid]["offline"] += cnt

    # Total sample count per agent via SQL GROUP BY
    metric_counts = dict(
        db.session.query(AgentMetric.agent_id, db.func.count(AgentMetric.id))
        .filter(AgentMetric.timestamp >= since)
        .group_by(AgentMetric.agent_id)
        .all()
    )

    scores = []
    for a in agents:
        total_metric_rows = int(metric_counts.get(a.id, 0) or 0)
        # Fetch up to 120 evenly-spaced metric IDs per agent so 7d averages compute in milliseconds
        id_rows = (
            db.session.query(AgentMetric.id)
            .filter(AgentMetric.agent_id == a.id, AgentMetric.timestamp >= since)
            .order_by(AgentMetric.timestamp.asc(), AgentMetric.id.asc())
            .all()
        )
        sample_ids = [r[0] for r in id_rows]
        if len(sample_ids) > 120:
            step = -(-len(sample_ids) // 120)
            sample_ids = sample_ids[::step]

        payloads = (
            [r[0] for r in db.session.query(AgentMetric.payload).filter(AgentMetric.id.in_(sample_ids)).all()]
            if sample_ids
            else []
        )

        cpus, mems, stos = [], [], []
        for raw_pl in payloads:
            try:
                p = json.loads(raw_pl or "{}")
            except Exception:
                continue
            if not isinstance(p, dict):
                continue
            if isinstance(p.get("cpu"), (int, float)):
                cpus.append(p["cpu"])
            mp = (p.get("memory") or {}).get("percent")
            if isinstance(mp, (int, float)):
                mems.append(mp)
            rp = p.get("root_disk_percent")
            if rp is None:
                rp = next((s.get("percent") for s in (p.get("storage") or []) if isinstance(s, dict) and s.get("mountpoint") == "/"), None)
            if isinstance(rp, (int, float)):
                stos.append(rp)

        avg_cpu = sum(cpus) / len(cpus) if cpus else 0.0
        avg_mem = sum(mems) / len(mems) if mems else 0.0
        avg_sto = sum(stos) / len(stos) if stos else 0.0

        st = alert_stats[a.id]
        crit_cnt = st["critical"]
        warn_cnt = st["warning"]
        offline_cnt = st["offline"]

        total_samples = max(1, total_metric_rows + offline_cnt)
        uptime_pct = (total_metric_rows / total_samples) * 100.0 if total_metric_rows else (100.0 if _is_agent_online(a) else 0.0)
        resource_score = max(0.0, 100.0 - ((avg_cpu + avg_mem + avg_sto) / 3.0))
        penalty = min(40.0, (crit_cnt * 2.5 + warn_cnt * 0.8))
        score = max(0.0, min(100.0, (uptime_pct * 0.5 + resource_score * 0.5) - penalty))

        scores.append({
            "agent_id": a.id,
            "server": a.name,
            "ip": a.ip or "",
            "group": a.group or "default",
            "online": _is_agent_online(a),
            "health_score": round(score, 1),
            "uptime_percent": round(uptime_pct, 1),
            "avg_cpu": round(avg_cpu, 1),
            "avg_memory": round(avg_mem, 1),
            "avg_storage": round(avg_sto, 1),
            "critical_alerts": crit_cnt,
            "warning_alerts": warn_cnt,
            "samples": total_metric_rows,
        })

    scores.sort(key=lambda x: x["health_score"], reverse=True)
    result = {"health_scores": scores}
    _HEALTH_SCORE_CACHE[days] = {"ts": now_mono, "data": result}
    return jsonify(result)


@agent_bp.route("/api/alert_history", methods=["GET"])
def alert_history():
    server_name = request.args.get("server")
    alert_type = request.args.get("type")
    severity = request.args.get("severity")
    days, err = _parse_days(7)
    if err:
        return err

    since = _utcnow() - timedelta(days=days)
    q = AlertEvent.query.filter(AlertEvent.timestamp >= since)
    if server_name:
        q = q.filter(db.func.lower(AlertEvent.server_name) == server_name.strip().lower())
    if alert_type:
        q = q.filter(AlertEvent.alert_type == alert_type.strip())
    if severity:
        q = q.filter(AlertEvent.severity == severity.strip())

    rows = q.order_by(AlertEvent.timestamp.desc()).limit(500).all()
    by_srv, by_type, by_sev = defaultdict(int), defaultdict(int), defaultdict(int)
    alerts = []
    for r in rows:
        alerts.append({
            "timestamp": _iso(r.timestamp),
            "server": r.server_name,
            "group": r.group,
            "type": r.alert_type,
            "severity": r.severity,
            "message": r.message,
            "value": r.value,
        })
        by_srv[r.server_name] += 1
        by_type[r.alert_type] += 1
        by_sev[r.severity] += 1

    return jsonify({
        "alerts": alerts,
        "summary": {
            "total_alerts": len(alerts),
            "by_server": dict(by_srv),
            "by_type": dict(by_type),
            "by_severity": dict(by_sev),
            "date_range": {"from": since.isoformat(), "to": _utcnow().isoformat()},
        },
    })


@agent_bp.route("/api/alert_trends", methods=["GET"])
def alert_trends():
    days, err = _parse_days(30)
    if err:
        return err

    now_mono = time.monotonic()
    cached = _ALERT_TRENDS_CACHE.get(days)
    if cached and (now_mono - cached["ts"]) < _ANALYTICS_CACHE_TTL_SEC:
        return jsonify(cached["data"])

    since = _utcnow() - timedelta(days=days)
    day_col = db.func.strftime("%Y-%m-%d", AlertEvent.timestamp)
    agg_rows = (
        db.session.query(
            day_col,
            AlertEvent.severity,
            AlertEvent.alert_type,
            db.func.count(AlertEvent.id),
        )
        .filter(AlertEvent.timestamp >= since)
        .group_by(day_col, AlertEvent.severity, AlertEvent.alert_type)
        .all()
    )
    daily = defaultdict(lambda: {"total": 0, "critical": 0, "warning": 0, "by_type": defaultdict(int)})
    for dkey, sev, atype, cnt in agg_rows:
        if not dkey:
            continue
        daily[dkey]["total"] += cnt
        if sev == "critical":
            daily[dkey]["critical"] += cnt
        elif sev == "warning":
            daily[dkey]["warning"] += cnt
        daily[dkey]["by_type"][atype or "other"] += cnt

    trends = [
        {"date": d, "total": v["total"], "critical": v["critical"], "warning": v["warning"], "by_type": dict(v["by_type"])}
        for d, v in sorted(daily.items())
    ]
    result = {"trends": trends}
    _ALERT_TRENDS_CACHE[days] = {"ts": now_mono, "data": result}
    return jsonify(result)


@agent_bp.route("/api/analytics", methods=["GET"])
def get_analytics_legacy():
    since = _utcnow() - timedelta(hours=24)
    agents = {a.id: a.name for a in Agent.query.filter_by(hidden=False).all()}
    rows = AgentMetric.query.filter(AgentMetric.timestamp >= since).order_by(AgentMetric.timestamp.asc()).limit(1000).all()
    out = []
    for r in rows:
        if r.agent_id not in agents:
            continue
        p = json.loads(r.payload or "{}")
        out.append({
            "timestamp": _iso(r.timestamp),
            "server": agents[r.agent_id],
            "cpu": p.get("cpu"),
            "memory_percent": (p.get("memory") or {}).get("percent"),
        })
    return jsonify(out)


@agent_bp.route("/api/server/temperatures", methods=["GET"])
def get_servers_temperature():
    srv_filter = request.args.get("server")
    agents = Agent.query.filter_by(hidden=False).all()
    now = _utcnow()
    temps = []
    for a in agents:
        if srv_filter and a.name.lower() != srv_filter.strip().lower():
            continue
        m = _latest_payload_for_agent(a.id)
        add_p = m.get("additional_params") or {}
        thm = _extract_thermal_metrics(m)
        temps.append({
            "agent_id": a.id,
            "name": a.name,
            "ip": a.ip,
            "room_number": (a.room_number or "").strip(),
            "rack_number": (a.rack_number or "").strip(),
            "status": "online" if _is_agent_online(a, now) else "offline",
            "inlet_temp_c": thm["inlet_temp_c"],
            "sensor_avg_c": thm["sensor_avg_c"],
            "sensor_peak_c": thm["sensor_peak_c"],
            "hottest_sensor": thm["hottest_sensor"],
            "gpu_temp_c": thm["gpu_temp_c"],
            "peak_temp_c": thm["peak_temp_c"],
            "temperature_raw": add_p.get("ipmi_inlet_temp_raw"),
            "sensor_temps": add_p.get("sensor_temps") or [],
        })
    return jsonify({"success": True, "count": len(temps), "temperatures": temps, "fetched_at": now.isoformat()})


def _get_archive_thermal_and_history_index():
    """
    Build and cache 30-minute per-agent thermal & metric summaries across all binary
    archive chunks so multi-week / Full History Room Temperature and host queries
    serve in milliseconds after initial warm-up.
    """
    from archive_manager import iter_archive_chunks

    arch_dir = get_archive_dir()
    sig = []
    if os.path.isdir(arch_dir):
        for fn in sorted(os.listdir(arch_dir)):
            if fn.startswith("server_monitoring_archive_") and fn.endswith(".bin"):
                fp = os.path.join(arch_dir, fn)
                try:
                    st = os.stat(fp)
                    sig.append((fn, st.st_mtime_ns, st.st_size))
                except OSError:
                    pass
    sig_t = tuple(sig)

    with _ARCHIVE_THERMAL_LOCK:
        if (
            _ARCHIVE_THERMAL_CACHE["data"] is not None
            and _ARCHIVE_THERMAL_CACHE["dir"] == arch_dir
            and _ARCHIVE_THERMAL_CACHE["sig"] == sig_t
        ):
            return _ARCHIVE_THERMAL_CACHE["data"]

    thermal_by_agent = defaultdict(dict)
    history_by_agent = defaultdict(dict)
    earliest_epoch = None
    latest_epoch = None
    total_rows = 0

    for _, cols, rows in iter_archive_chunks("server_metrics"):
        if "timestamp" not in cols or "agent_id" not in cols:
            continue
        ts_i = cols.index("timestamp")
        ag_i = cols.index("agent_id")
        in_i = cols.index("inlet_temp_c") if "inlet_temp_c" in cols else -1
        add_i = cols.index("additional_params_json") if "additional_params_json" in cols else -1
        cpu_i = cols.index("cpu_value") if "cpu_value" in cols else -1
        mem_i = cols.index("memory_percent") if "memory_percent" in cols else -1
        sto_i = cols.index("root_storage_percent") if "root_storage_percent" in cols else -1

        for r in rows:
            if len(r) <= max(ts_i, ag_i):
                continue
            aid = r[ag_i]
            ts_raw = r[ts_i]
            if not aid or not ts_raw:
                continue
            ts_s = str(ts_raw).strip()
            if ts_s.endswith("Z"):
                ts_s = ts_s[:-1] + "+00:00"
            try:
                dt = datetime.fromisoformat(ts_s)
            except ValueError:
                try:
                    dt = datetime.fromisoformat(ts_s.split(".")[0])
                except ValueError:
                    continue
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ep = int(dt.timestamp())
            b30 = (ep // 1800) * 1800
            total_rows += 1
            if earliest_epoch is None or ep < earliest_epoch:
                earliest_epoch = ep
            if latest_epoch is None or ep > latest_epoch:
                latest_epoch = ep

            inlet_v = r[in_i] if (in_i != -1 and len(r) > in_i and isinstance(r[in_i], (int, float))) else None
            ap = {}
            if add_i != -1 and len(r) > add_i and r[add_i]:
                try:
                    parsed_ap = json.loads(r[add_i])
                    if isinstance(parsed_ap, dict):
                        ap = parsed_ap
                except Exception:
                    ap = {}
            if inlet_v is None and isinstance(ap.get("inlet_temp_c"), (int, float)):
                inlet_v = ap.get("inlet_temp_c")

            s_sum = 0.0
            s_cnt = 0
            p_max = None
            sensors = ap.get("sensor_temps")
            if isinstance(sensors, list):
                for s_item in sensors:
                    if isinstance(s_item, dict):
                        cur = s_item.get("current")
                        if isinstance(cur, (int, float)) and 0 < float(cur) < 150:
                            fv = float(cur)
                            s_sum += fv
                            s_cnt += 1
                            if p_max is None or fv > p_max:
                                p_max = fv

            s_avg_row = (s_sum / s_cnt) if s_cnt else None
            row_peak = p_max if p_max is not None else (float(inlet_v) if inlet_v is not None else None)

            tb = thermal_by_agent[aid].get(b30)
            if tb is None:
                tb = {"s_sum": 0.0, "s_cnt": 0, "p_max": None, "p_min": None, "i_sum": 0.0, "i_cnt": 0}
                thermal_by_agent[aid][b30] = tb
            if s_avg_row is not None:
                tb["s_sum"] += s_avg_row
                tb["s_cnt"] += 1
            if row_peak is not None:
                tb["p_max"] = row_peak if tb["p_max"] is None or row_peak > tb["p_max"] else tb["p_max"]
                low_ref = s_avg_row if s_avg_row is not None else row_peak
                tb["p_min"] = low_ref if tb["p_min"] is None or low_ref < tb["p_min"] else tb["p_min"]
            if inlet_v is not None:
                tb["i_sum"] += float(inlet_v)
                tb["i_cnt"] += 1

            hb = history_by_agent[aid].get(b30)
            if hb is None:
                hb = {
                    "cpu_sum": 0.0, "cpu_cnt": 0, "mem_sum": 0.0, "mem_cnt": 0,
                    "sto_sum": 0.0, "sto_cnt": 0, "s_sum": 0.0, "s_cnt": 0,
                    "p_max": None, "i_sum": 0.0, "i_cnt": 0,
                    "rx_sum": 0.0, "tx_sum": 0.0, "io_cnt": 0,
                    "load_sum": 0.0, "load_cnt": 0, "nfs_max": None,
                }
                history_by_agent[aid][b30] = hb
            cpu_v = r[cpu_i] if (cpu_i != -1 and len(r) > cpu_i and isinstance(r[cpu_i], (int, float))) else None
            mem_v = r[mem_i] if (mem_i != -1 and len(r) > mem_i and isinstance(r[mem_i], (int, float))) else None
            sto_v = r[sto_i] if (sto_i != -1 and len(r) > sto_i and isinstance(r[sto_i], (int, float))) else None
            if cpu_v is not None:
                hb["cpu_sum"] += float(cpu_v); hb["cpu_cnt"] += 1
            if mem_v is not None:
                hb["mem_sum"] += float(mem_v); hb["mem_cnt"] += 1
            if sto_v is not None:
                hb["sto_sum"] += float(sto_v); hb["sto_cnt"] += 1
            if s_avg_row is not None:
                hb["s_sum"] += s_avg_row; hb["s_cnt"] += 1
            if row_peak is not None:
                hb["p_max"] = row_peak if hb["p_max"] is None or row_peak > hb["p_max"] else hb["p_max"]
            if inlet_v is not None:
                hb["i_sum"] += float(inlet_v); hb["i_cnt"] += 1
            nio = ap.get("net_io") if isinstance(ap.get("net_io"), dict) else {}
            if isinstance(nio.get("rx_rate_bytes_sec"), (int, float)) or isinstance(nio.get("tx_rate_bytes_sec"), (int, float)):
                hb["rx_sum"] += float(nio.get("rx_rate_bytes_sec") or 0.0) / 1048576.0
                hb["tx_sum"] += float(nio.get("tx_rate_bytes_sec") or 0.0) / 1048576.0
                hb["io_cnt"] += 1
            nfs_v = ap.get("max_nfs_latency_ms")
            if isinstance(nfs_v, (int, float)):
                fnfs = float(nfs_v)
                hb["nfs_max"] = fnfs if hb["nfs_max"] is None or fnfs > hb["nfs_max"] else hb["nfs_max"]

    data = {
        "thermal_by_agent": dict(thermal_by_agent),
        "history_by_agent": dict(history_by_agent),
        "earliest_epoch": earliest_epoch,
        "latest_epoch": latest_epoch,
        "total_rows": total_rows,
    }
    with _ARCHIVE_THERMAL_LOCK:
        _ARCHIVE_THERMAL_CACHE["dir"] = arch_dir
        _ARCHIVE_THERMAL_CACHE["sig"] = sig_t
        _ARCHIVE_THERMAL_CACHE["data"] = data
    return data


@agent_bp.route("/api/analytics/room_temperatures", methods=["GET"])
def get_room_temperatures_analytics():
    """Aggregate live & full historical (archive + live DB) thermal telemetry grouped by Room and Rack."""
    raw_hours = str(request.args.get("hours", "24") or "24").strip().lower()
    if raw_hours in ("all", "full", "0", "-1"):
        full_history = True
        hours = 0
    else:
        try:
            hours = max(1, min(int(raw_hours), 8760))
        except ValueError:
            hours = 24
        full_history = False

    ids_param = request.args.getlist("agent_ids")
    if not ids_param and request.args.get("agent_ids"):
        ids_param = [x.strip() for x in request.args.get("agent_ids", "").split(",") if x.strip()]

    cache_key = (hours, full_history, tuple(sorted(set(ids_param))))
    now_mono = time.monotonic()
    with _ROOM_TEMP_LOCK:
        cached = _ROOM_TEMP_CACHE.get(cache_key)
        if cached and (now_mono - cached[0]) < _ROOM_TEMP_TTL_SEC:
            return jsonify(cached[1])

    q = Agent.query.filter_by(hidden=False, registered=True)
    if ids_param:
        q = q.filter(Agent.id.in_(ids_param))
    agents = q.all()
    now = _utcnow()
    since = None if full_history else (now - timedelta(hours=hours))

    # Determine if requested horizon spans past live DB retention -> load cached archive index
    live_min_global = db.session.query(db.func.min(AgentMetric.timestamp)).scalar()
    live_min_global_dt = _as_utc(live_min_global) if live_min_global else None
    need_archive = full_history or live_min_global_dt is None or (since is not None and since < live_min_global_dt)
    arch_idx = _get_archive_thermal_and_history_index() if need_archive else None

    if full_history:
        earliest_ep = arch_idx.get("earliest_epoch") if arch_idx else None
        if live_min_global_dt:
            lep = int(live_min_global_dt.timestamp())
            earliest_ep = lep if earliest_ep is None or lep < earliest_ep else earliest_ep
        span_hrs = ((int(now.timestamp()) - earliest_ep) / 3600.0) if earliest_ep else 24.0
        bucket_sec = 600 if span_hrs <= 48 else (1800 if span_hrs <= 240 else (3600 if span_hrs <= 900 else 7200))
    elif hours <= 24:
        bucket_sec = 300
    elif hours <= 168:
        bucket_sec = 1800
    elif hours <= 720:
        bucket_sec = 3600
    else:
        bucket_sec = 7200

    sample_cap = 80 if (not full_history and hours <= 24) else 160

    room_buckets = defaultdict(lambda: defaultdict(lambda: {
        "s_sum": 0.0, "s_cnt": 0, "p_max": None, "p_min": None,
        "i_sum": 0.0, "i_cnt": 0, "g_sum": 0.0, "g_cnt": 0,
    }))
    room_live = {}
    live_samples_used = 0
    archive_samples_used = 0
    ts_bounds = {"min": None, "max": None}

    def _note_epoch(ep):
        if ts_bounds["min"] is None or ep < ts_bounds["min"]:
            ts_bounds["min"] = ep
        if ts_bounds["max"] is None or ep > ts_bounds["max"]:
            ts_bounds["max"] = ep

    def _rack_sort_key(rk):
        m_num = re.search(r"(\d+)", str(rk))
        return (1 if rk == "Unassigned" else 0, int(m_num.group(1)) if m_num else 999, str(rk))

    since_epoch = int(since.timestamp()) if since is not None else 0

    for a in agents:
        room = (a.room_number or "").strip() or "Unassigned"
        rack_full = (a.rack_number or "").strip()
        rack = _base_rack_name(rack_full)
        online = _is_agent_online(a, now)

        if room not in room_live:
            room_live[room] = {
                "room": room,
                "server_count": 0,
                "online_count": 0,
                "sensor_avgs": [],
                "peaks": [],
                "inlets": [],
                "gpus": [],
                "gpu_power_total": 0.0,
                "gpu_nodes": 0,
                "hot_servers": 0,
                "critical_servers": 0,
                "servers": [],
                "racks_map": {},
            }

        rl = room_live[room]
        rl["server_count"] += 1
        if online:
            rl["online_count"] += 1

        m_now = _latest_payload_for_agent(a.id)
        thm_now = _extract_thermal_metrics(m_now) if m_now else {
            "inlet_temp_c": None, "sensor_avg_c": None, "sensor_peak_c": None,
            "hottest_sensor": "", "cpu_temp_c": None, "nvme_temp_c": None,
            "gpu_temp_c": None, "gpu_avg_c": None, "gpu_power_w": None, "peak_temp_c": None,
        }

        if online:
            if thm_now["sensor_avg_c"] is not None:
                rl["sensor_avgs"].append(thm_now["sensor_avg_c"])
            if thm_now["peak_temp_c"] is not None:
                rl["peaks"].append(thm_now["peak_temp_c"])
            if thm_now["inlet_temp_c"] is not None:
                rl["inlets"].append(thm_now["inlet_temp_c"])
            if thm_now["gpu_temp_c"] is not None:
                rl["gpus"].append(thm_now["gpu_temp_c"])
            if thm_now["gpu_power_w"] is not None:
                rl["gpu_power_total"] += thm_now["gpu_power_w"]
                rl["gpu_nodes"] += 1
            if (thm_now["inlet_temp_c"] is not None and thm_now["inlet_temp_c"] >= 35) or (thm_now["peak_temp_c"] is not None and thm_now["peak_temp_c"] >= 85):
                rl["critical_servers"] += 1
            elif (thm_now["inlet_temp_c"] is not None and thm_now["inlet_temp_c"] >= 28) or (thm_now["peak_temp_c"] is not None and thm_now["peak_temp_c"] >= 75):
                rl["hot_servers"] += 1

        srv_entry = {
            "agent_id": a.id,
            "name": a.name,
            "ip": a.ip,
            "status": "online" if online else "offline",
            "room": room,
            "rack": rack,
            "rack_full": rack_full or "—",
            "inlet_temp_c": thm_now["inlet_temp_c"],
            "sensor_avg_c": thm_now["sensor_avg_c"],
            "sensor_peak_c": thm_now["sensor_peak_c"],
            "cpu_temp_c": thm_now["cpu_temp_c"],
            "nvme_temp_c": thm_now["nvme_temp_c"],
            "gpu_temp_c": thm_now["gpu_temp_c"],
            "gpu_power_w": thm_now["gpu_power_w"],
            "peak_temp_c": thm_now["peak_temp_c"],
            "hottest_sensor": thm_now["hottest_sensor"],
        }
        rl["servers"].append(srv_entry)

        rk = rl["racks_map"].setdefault(rack, {
            "rack": rack,
            "room": room,
            "server_count": 0,
            "online_count": 0,
            "sensor_avgs": [],
            "peaks": [],
            "inlets": [],
            "gpus": [],
            "gpu_power_w": 0.0,
            "servers": [],
        })
        rk["server_count"] += 1
        if online:
            rk["online_count"] += 1
            if thm_now["sensor_avg_c"] is not None:
                rk["sensor_avgs"].append(thm_now["sensor_avg_c"])
            if thm_now["peak_temp_c"] is not None:
                rk["peaks"].append(thm_now["peak_temp_c"])
            if thm_now["inlet_temp_c"] is not None:
                rk["inlets"].append(thm_now["inlet_temp_c"])
            if thm_now["gpu_temp_c"] is not None:
                rk["gpus"].append(thm_now["gpu_temp_c"])
            if thm_now["gpu_power_w"] is not None:
                rk["gpu_power_w"] += thm_now["gpu_power_w"]
        rk["servers"].append(srv_entry)

        # Two-step strided live DB lookup
        q_ids = db.session.query(AgentMetric.id).filter(AgentMetric.agent_id == a.id)
        if since is not None:
            q_ids = q_ids.filter(AgentMetric.timestamp >= since)
        id_rows = q_ids.order_by(AgentMetric.timestamp.asc()).all()

        agent_live_min_b30 = None
        if id_rows:
            if len(id_rows) > sample_cap:
                step = -(-len(id_rows) // sample_cap)
                id_rows = id_rows[::step]
            selected_ids = [r[0] for r in id_rows]
            hist_rows = (
                db.session.query(AgentMetric.timestamp, AgentMetric.payload)
                .filter(AgentMetric.id.in_(selected_ids))
                .order_by(AgentMetric.timestamp.asc())
                .all()
            )
            for ts_val, raw_pl in hist_rows:
                try:
                    hp = json.loads(raw_pl or "{}")
                except Exception:
                    continue
                hthm = _extract_thermal_metrics(hp)
                dt = _as_utc(ts_val)
                ep = int(dt.timestamp())
                _note_epoch(ep)
                live_samples_used += 1
                b30_ep = (ep // 1800) * 1800
                if agent_live_min_b30 is None or b30_ep < agent_live_min_b30:
                    agent_live_min_b30 = b30_ep
                b_epoch = (ep // bucket_sec) * bucket_sec
                rb = room_buckets[room][b_epoch]
                if hthm["sensor_avg_c"] is not None:
                    rb["s_sum"] += hthm["sensor_avg_c"]
                    rb["s_cnt"] += 1
                    rb["p_min"] = hthm["sensor_avg_c"] if rb["p_min"] is None or hthm["sensor_avg_c"] < rb["p_min"] else rb["p_min"]
                if hthm["peak_temp_c"] is not None:
                    rb["p_max"] = hthm["peak_temp_c"] if rb["p_max"] is None or hthm["peak_temp_c"] > rb["p_max"] else rb["p_max"]
                if hthm["inlet_temp_c"] is not None:
                    rb["i_sum"] += hthm["inlet_temp_c"]
                    rb["i_cnt"] += 1
                if hthm["gpu_temp_c"] is not None:
                    rb["g_sum"] += hthm["gpu_temp_c"]
                    rb["g_cnt"] += 1

        # Merge binary archive buckets older than agent_live_min_b30
        if arch_idx:
            ag_arch = (arch_idx.get("thermal_by_agent") or {}).get(a.id, {})
            for b30_ep, tb in ag_arch.items():
                if not full_history and b30_ep < since_epoch:
                    continue
                if agent_live_min_b30 is not None and b30_ep >= agent_live_min_b30:
                    continue
                _note_epoch(b30_ep)
                archive_samples_used += tb["s_cnt"] or tb["i_cnt"] or 1
                b_epoch = (b30_ep // bucket_sec) * bucket_sec
                rb = room_buckets[room][b_epoch]
                if tb["s_cnt"]:
                    rb["s_sum"] += tb["s_sum"]
                    rb["s_cnt"] += tb["s_cnt"]
                if tb["p_min"] is not None:
                    rb["p_min"] = tb["p_min"] if rb["p_min"] is None or tb["p_min"] < rb["p_min"] else rb["p_min"]
                if tb["p_max"] is not None:
                    rb["p_max"] = tb["p_max"] if rb["p_max"] is None or tb["p_max"] > rb["p_max"] else rb["p_max"]
                if tb["i_cnt"]:
                    rb["i_sum"] += tb["i_sum"]
                    rb["i_cnt"] += tb["i_cnt"]

    rooms_out = []
    for room in sorted(room_live.keys(), key=lambda x: (1 if x == "Unassigned" else 0, str(x))):
        rl = room_live[room]
        racks_out = []
        for rk_name in sorted(rl["racks_map"].keys(), key=_rack_sort_key):
            rk = rl["racks_map"][rk_name]
            rk["servers"].sort(key=lambda s: (-(s["peak_temp_c"] or 0), s["name"]))
            racks_out.append({
                "rack": rk_name,
                "room": room,
                "server_count": rk["server_count"],
                "online_count": rk["online_count"],
                "avg_sensor_c": round(sum(rk["sensor_avgs"]) / len(rk["sensor_avgs"]), 1) if rk["sensor_avgs"] else None,
                "min_sensor_c": round(min(rk["sensor_avgs"]), 1) if rk["sensor_avgs"] else None,
                "max_peak_c": round(max(rk["peaks"]), 1) if rk["peaks"] else None,
                "avg_inlet_c": round(sum(rk["inlets"]) / len(rk["inlets"]), 1) if rk["inlets"] else None,
                "max_gpu_c": round(max(rk["gpus"]), 1) if rk["gpus"] else None,
                "gpu_power_w": round(rk["gpu_power_w"], 1) if rk["gpu_power_w"] else 0.0,
                "servers": rk["servers"],
            })

        online_with_peak = [s for s in rl["servers"] if s["status"] == "online" and s["peak_temp_c"] is not None]
        online_with_avg = [s for s in rl["servers"] if s["status"] == "online" and s["sensor_avg_c"] is not None]
        hottest = max(online_with_peak, key=lambda s: s["peak_temp_c"]) if online_with_peak else None
        coolest = min(online_with_avg, key=lambda s: s["sensor_avg_c"]) if online_with_avg else None
        max_inlet = max(rl["inlets"]) if rl["inlets"] else None
        max_peak = max(rl["peaks"]) if rl["peaks"] else None

        status_lbl = "OPTIMAL"
        if rl["critical_servers"] > 0 or (max_inlet is not None and max_inlet >= 35) or (max_peak is not None and max_peak >= 85):
            status_lbl = "CRITICAL"
        elif rl["hot_servers"] > 0 or (max_inlet is not None and max_inlet >= 28) or (max_peak is not None and max_peak >= 75):
            status_lbl = "WARM"

        rl["servers"].sort(key=lambda s: (-(s["peak_temp_c"] or 0), s["name"]))
        rooms_out.append({
            "room": room,
            "status": status_lbl,
            "server_count": rl["server_count"],
            "online_count": rl["online_count"],
            "rack_count": len(racks_out),
            "avg_sensor_c": round(sum(rl["sensor_avgs"]) / len(rl["sensor_avgs"]), 1) if rl["sensor_avgs"] else None,
            "min_sensor_c": round(min(rl["sensor_avgs"]), 1) if rl["sensor_avgs"] else None,
            "max_sensor_c": round(max(rl["peaks"]), 1) if rl["peaks"] else None,
            "avg_inlet_c": round(sum(rl["inlets"]) / len(rl["inlets"]), 1) if rl["inlets"] else None,
            "max_inlet_c": round(max_inlet, 1) if max_inlet is not None else None,
            "inlet_probe_count": len(rl["inlets"]),
            "avg_gpu_c": round(sum(rl["gpus"]) / len(rl["gpus"]), 1) if rl["gpus"] else None,
            "max_gpu_c": round(max(rl["gpus"]), 1) if rl["gpus"] else None,
            "total_gpu_power_w": round(rl["gpu_power_total"], 1),
            "gpu_nodes": rl["gpu_nodes"],
            "hot_servers": rl["hot_servers"],
            "critical_servers": rl["critical_servers"],
            "hottest_server": hottest,
            "coolest_server": coolest,
            "racks": racks_out,
            "servers": rl["servers"],
        })

    time_series_by_room = {}
    period_summary_by_room = {}
    for room in [r["room"] for r in rooms_out]:
        pts = []
        avgs_all, peaks_all, mins_all, inlets_all = [], [], [], []
        for b_epoch in sorted(room_buckets.get(room, {}).keys()):
            rb = room_buckets[room][b_epoch]
            avg_s = round(rb["s_sum"] / rb["s_cnt"], 1) if rb["s_cnt"] else None
            pk_t = round(rb["p_max"], 1) if rb["p_max"] is not None else None
            mn_t = round(rb["p_min"], 1) if rb["p_min"] is not None else None
            avg_i = round(rb["i_sum"] / rb["i_cnt"], 1) if rb["i_cnt"] else None
            avg_g = round(rb["g_sum"] / rb["g_cnt"], 1) if rb["g_cnt"] else None
            if avg_s is not None: avgs_all.append(avg_s)
            if pk_t is not None: peaks_all.append(pk_t)
            if mn_t is not None: mins_all.append(mn_t)
            if avg_i is not None: inlets_all.append(avg_i)
            pts.append({
                "ts": b_epoch * 1000,
                "avg_sensor_c": avg_s,
                "min_temp_c": mn_t,
                "peak_temp_c": pk_t,
                "avg_inlet_c": avg_i,
                "avg_gpu_c": avg_g,
            })
        time_series_by_room[room] = pts
        period_summary_by_room[room] = {
            "avg_sensor_c": round(sum(avgs_all) / len(avgs_all), 1) if avgs_all else None,
            "min_temp_c": round(min(mins_all), 1) if mins_all else None,
            "max_peak_c": round(max(peaks_all), 1) if peaks_all else None,
            "avg_inlet_c": round(sum(inlets_all) / len(inlets_all), 1) if inlets_all else None,
            "buckets": len(pts),
        }

    sources = []
    if archive_samples_used > 0:
        sources.append("archive")
    if live_samples_used > 0:
        sources.append("live_db")
    earliest_iso = datetime.fromtimestamp(ts_bounds["min"], tz=timezone.utc).isoformat() if ts_bounds["min"] else None
    latest_iso = datetime.fromtimestamp(ts_bounds["max"], tz=timezone.utc).isoformat() if ts_bounds["max"] else None
    days_covered = round((ts_bounds["max"] - ts_bounds["min"]) / 86400.0, 2) if (ts_bounds["min"] and ts_bounds["max"]) else 0.0

    result = {
        "success": True,
        "hours": hours,
        "full_history": full_history,
        "bucket_sec": bucket_sec,
        "days_covered": days_covered,
        "earliest_date": earliest_iso,
        "latest_date": latest_iso,
        "archive_samples": archive_samples_used,
        "live_samples": live_samples_used,
        "sources": sources,
        "fetched_at": now.isoformat(),
        "rooms": rooms_out,
        "time_series_by_room": time_series_by_room,
        "period_summary_by_room": period_summary_by_room,
    }
    with _ROOM_TEMP_LOCK:
        _ROOM_TEMP_CACHE[cache_key] = (time.monotonic(), result)
    return jsonify(result)


@agent_bp.route("/api/server/temperature_history", methods=["GET"])
def get_server_temperature_history():
    srv_filter = request.args.get("server")
    days, err = _parse_days(7)
    if err:
        return err
    since = _utcnow() - timedelta(days=days)
    records = []

    q = db.session.query(AgentMetric, Agent.name).join(Agent, Agent.id == AgentMetric.agent_id).filter(AgentMetric.timestamp >= since)
    if srv_filter:
        q = q.filter(db.func.lower(db.func.trim(Agent.name)) == srv_filter.strip().lower())
    for row, srv_name in q.order_by(AgentMetric.timestamp.asc()).all():
        p = json.loads(row.payload or "{}")
        add_p = p.get("additional_params") or {}
        inlet = add_p.get("inlet_temp_c")
        raw = add_p.get("ipmi_inlet_temp_raw")
        if inlet is not None or raw is not None:
            records.append({
                "timestamp": _iso(row.timestamp),
                "server_name": srv_name,
                "inlet_temp_c": inlet,
                "ipmi_inlet_temp_raw": raw,
                "source": "live_db",
            })

    # Also check binary archives
    for _, cols, rows in iter_archive_chunks("server_metrics"):
        if "timestamp" not in cols:
            continue
        ts_i = cols.index("timestamp")
        srv_i = cols.index("server_name") if "server_name" in cols else -1
        in_i = cols.index("inlet_temp_c") if "inlet_temp_c" in cols else -1
        for r in rows:
            if len(r) <= ts_i:
                continue
            try:
                dt = datetime.fromisoformat(str(r[ts_i]).replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                if dt < since:
                    continue
            except Exception:
                continue
            sname = r[srv_i] if srv_i != -1 else "unknown"
            if srv_filter and str(sname).lower() != srv_filter.strip().lower():
                continue
            inlet = r[in_i] if in_i != -1 else None
            if inlet is not None:
                records.append({"timestamp": r[ts_i], "server_name": sname, "inlet_temp_c": inlet, "source": "archive"})

    records.sort(key=lambda x: str(x.get("timestamp", "")))
    return jsonify({"success": True, "server": srv_filter or "all", "days": days, "count": len(records), "history": records})


@agent_bp.route("/api/server/processes", methods=["GET"])
def get_server_processes():
    srv_name = request.args.get("server")
    if not srv_name:
        return jsonify({"error": "server parameter required"}), 400
    agent = _find_agent(srv_name)
    if not agent:
        return jsonify({"error": "Server not found"}), 404

    limit = request.args.get("limit", type=int)
    if limit:
        hours = request.args.get("hours", 24, type=int)
        trigger = request.args.get("trigger")
        since = _utcnow() - timedelta(hours=hours)
        q = ProcessSnapshot.query.filter(ProcessSnapshot.agent_id == agent.id, ProcessSnapshot.timestamp >= since)
        if trigger:
            q = q.filter(ProcessSnapshot.trigger_reason == trigger)
        snaps = q.order_by(ProcessSnapshot.timestamp.desc()).limit(min(limit, 200)).all()
        return jsonify({
            "server": agent.name,
            "count": len(snaps),
            "snapshots": [
                {
                    "id": s.id,
                    "timestamp": _iso(s.timestamp),
                    "trigger": s.trigger_reason,
                    "services": json.loads(s.services_json or "[]"),
                    "failed_services": json.loads(s.failed_services_json or "[]"),
                    "top_cpu_processes": json.loads(s.top_cpu_processes_json or "[]"),
                    "top_mem_processes": json.loads(s.top_mem_processes_json or "[]"),
                }
                for s in snaps
            ],
        })

    snap = ProcessSnapshot.query.filter_by(agent_id=agent.id).order_by(ProcessSnapshot.timestamp.desc()).first()
    if not snap:
        return jsonify({"server": agent.name, "services": [], "failed_services": [], "top_cpu_processes": [], "top_mem_processes": []})
    return jsonify({
        "server": agent.name,
        "timestamp": _iso(snap.timestamp),
        "trigger": snap.trigger_reason,
        "services": json.loads(snap.services_json or "[]"),
        "failed_services": json.loads(snap.failed_services_json or "[]"),
        "top_cpu_processes": json.loads(snap.top_cpu_processes_json or "[]"),
        "top_mem_processes": json.loads(snap.top_mem_processes_json or "[]"),
    })


# ═══════════════════════════════════════════════════════════
#  STORAGE ANALYSIS, LOGS, GPU, CRASH TRACKING
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/agents/<agent_id>/storage-scan", methods=["POST"])
def storage_scan(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    data = request.get_json(force=True) or {}
    mountpoint = data.get("mountpoint", "/")
    cmd_id = _queue_command(agent, "du_scan", {"mountpoint": mountpoint}, track_result=True)
    return jsonify({"ok": True, "queued": mountpoint, "cmd_id": cmd_id})


@agent_bp.route("/api/agents/<agent_id>/storage-result", methods=["GET"])
def storage_result(agent_id):
    mountpoint = request.args.get("mountpoint", "/")
    agent = Agent.query.get_or_404(agent_id)
    latest = agent.metrics.order_by(AgentMetric.timestamp.desc()).first()
    if not latest:
        return jsonify({"ok": False, "error": "No metrics yet"}), 404

    payload = json.loads(latest.payload)
    results = payload.get("storage_scan_results", {})
    result = results.get(mountpoint)

    if result is None:
        return jsonify({"ok": False, "pending": True, "message": "Scan queued — waiting for agent to run it"})

    if mountpoint == "__debug__":
        return jsonify({"ok": True, "debug": True, "scanned_at": result.get("scanned_at"), "data": result})

    entries = result.get("entries", [])
    error = result.get("error")
    if error and not entries:
        return jsonify({"ok": False, "error": error, "scanned_at": result.get("scanned_at")})

    return jsonify({
        "ok": True,
        "mountpoint": mountpoint,
        "scanned_at": result.get("scanned_at"),
        "entries": entries,
        "count": result.get("count", len(entries)),
        "top_directories": result.get("top_directories", []),
        "top_files": result.get("top_files", []),
        "file_types": result.get("file_types", []),
        "total_files_scanned": result.get("total_files_scanned", 0),
        "total_bytes_scanned": result.get("total_bytes_scanned", 0),
        "partial": result.get("partial", False),
        "warnings": result.get("warnings", []),
    })


@agent_bp.route("/api/agents/<agent_id>/du-debug", methods=["POST"])
def du_debug(agent_id):
    agent = Agent.query.get_or_404(agent_id)
    data = request.get_json(force=True) or {}
    mountpoint = data.get("mountpoint", "/")
    cmd_id = _queue_command(agent, "du_debug", {"mountpoint": mountpoint}, track_result=True)
    return jsonify({"ok": True, "queued": "du_debug", "cmd_id": cmd_id})


@agent_bp.route("/api/analyze_storage", methods=["POST"])
def analyze_storage_compat():
    """Project 1-compatible synchronous storage analysis endpoint via agent command."""
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    mountpoint = (data.get("mountpoint") or "/").strip()
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": f"Server not found: {srv_ident}"}), 404

    resp, err, code = _dispatch_and_wait(agent, "du_scan", {"mountpoint": mountpoint}, timeout=55.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Scan still running on agent; poll /api/commands/" + resp["cmd_id"]}), 202
    r = resp.get("result") or {}
    if r.get("error") and not r.get("entries"):
        return jsonify({"success": False, "error": r["error"]}), 500
    return jsonify({
        "success": True,
        "server": agent.name,
        "mountpoint": mountpoint,
        "partial": r.get("partial", False),
        "warnings": r.get("warnings", []),
        "analysis": {
            "top_directories": r.get("top_directories", []),
            "top_files": r.get("top_files", []),
            "file_types": r.get("file_types", []),
            "directory_summary": r.get("top_directories", []),
            "total_files_scanned": r.get("total_files_scanned", 0),
            "total_bytes_scanned": r.get("total_bytes_scanned", 0),
        },
    })


@agent_bp.route("/api/server_logs", methods=["POST"])
def get_server_logs():
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    lines = max(1, min(int(data.get("lines", 200) or 200), 1000))
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": f"Server '{srv_ident}' not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "server_logs", {"lines": lines}, timeout=15.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Timed out waiting for agent logs"}), 202
    r = resp.get("result") or {}
    return jsonify({"success": True, "server": agent.name, "logs": r.get("logs", []), "count": r.get("count", 0)})


@agent_bp.route("/api/journalctl", methods=["POST"])
def run_journalctl_query():
    """Run advanced journalctl query with user-selected options via agent."""
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    options = data.get("options") or {}
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": f"Server '{srv_ident}' not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "journalctl_query", {"options": options}, timeout=22.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Timed out waiting for journalctl"}), 202
    r = resp.get("result") or {}
    return jsonify({
        "success": r.get("error") is None,
        "server": agent.name,
        "command": r.get("command", ""),
        "mode": r.get("mode", "logs"),
        "logs": r.get("logs", []),
        "units": r.get("units", []),
        "count": r.get("count", 0),
        "error": r.get("error"),
    })


@agent_bp.route("/api/dmesg", methods=["POST"])
def run_dmesg_query():
    """Run advanced dmesg query with user-selected options via agent."""
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    options = data.get("options") or {}
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": f"Server '{srv_ident}' not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "dmesg_query", {"options": options}, timeout=18.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Timed out waiting for dmesg"}), 202
    r = resp.get("result") or {}
    return jsonify({
        "success": r.get("error") is None,
        "server": agent.name,
        "command": r.get("command", ""),
        "logs": r.get("logs", []),
        "count": r.get("count", 0),
        "total_matched": r.get("total_matched", r.get("count", 0)),
        "error": r.get("error"),
    })


# ═══════════════════════════════════════════════════════════
#  VIEW PRESETS (Per-user scoped: selected servers, sections, landing page)
# ═══════════════════════════════════════════════════════════

def _get_preset_owner() -> str:
    raw = (
        request.headers.get("X-Preset-Owner")
        or request.cookies.get("sm_owner")
        or request.args.get("owner")
        or ""
    ).strip()
    return raw[:64] if raw else "__anonymous__"


@agent_bp.route("/api/presets", methods=["GET"])
def list_presets():
    owner = _get_preset_owner()
    presets = (
        ViewPreset.query.filter_by(owner_key=owner)
        .order_by(ViewPreset.is_default.desc(), ViewPreset.name.asc())
        .all()
    )
    default_p = next((p.id for p in presets if p.is_default), None)
    return jsonify({"presets": [p.to_dict() for p in presets], "default_preset_id": default_p})


@agent_bp.route("/api/presets", methods=["POST"])
def create_preset():
    owner = _get_preset_owner()
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"success": False, "error": "Preset name is required"}), 400
    server_ids = [str(x) for x in (data.get("server_ids") or []) if str(x).strip()]
    sections = data.get("sections") or ["dashboard", "mounts", "analytics", "diagnostics"]
    landing = (data.get("landing_page") or "dashboard").strip()
    is_default = bool(data.get("is_default", False))

    if is_default:
        ViewPreset.query.filter_by(owner_key=owner).update({"is_default": False})

    preset = ViewPreset(
        owner_key=owner,
        name=name,
        server_ids_json=json.dumps(server_ids),
        sections_json=json.dumps(sections),
        landing_page=landing,
        is_default=is_default,
    )
    db.session.add(preset)
    db.session.commit()
    return jsonify({"success": True, "preset": preset.to_dict()}), 201


@agent_bp.route("/api/presets/<preset_id>", methods=["PUT", "POST"])
def update_preset(preset_id):
    owner = _get_preset_owner()
    preset = ViewPreset.query.get_or_404(preset_id)
    if (preset.owner_key or "__anonymous__") != owner:
        return jsonify({"success": False, "error": "Forbidden: preset belongs to another user"}), 403
    data = request.get_json(silent=True) or {}
    if "name" in data and (data["name"] or "").strip():
        preset.name = data["name"].strip()
    if "server_ids" in data:
        preset.server_ids_json = json.dumps([str(x) for x in (data["server_ids"] or []) if str(x).strip()])
    if "sections" in data:
        preset.sections_json = json.dumps(data["sections"] or [])
    if "landing_page" in data and data["landing_page"]:
        preset.landing_page = str(data["landing_page"]).strip()
    if "is_default" in data:
        flag = bool(data["is_default"])
        if flag:
            ViewPreset.query.filter_by(owner_key=owner).update({"is_default": False})
        preset.is_default = flag
    db.session.commit()
    return jsonify({"success": True, "preset": preset.to_dict()})


@agent_bp.route("/api/presets/<preset_id>/default", methods=["POST"])
def set_default_preset(preset_id):
    owner = _get_preset_owner()
    if preset_id != "none":
        preset = ViewPreset.query.get_or_404(preset_id)
        if (preset.owner_key or "__anonymous__") != owner:
            return jsonify({"success": False, "error": "Forbidden: preset belongs to another user"}), 403
        ViewPreset.query.filter_by(owner_key=owner).update({"is_default": False})
        preset.is_default = True
    else:
        ViewPreset.query.filter_by(owner_key=owner).update({"is_default": False})
    db.session.commit()
    return jsonify({"success": True, "default_preset_id": None if preset_id == "none" else preset_id})


@agent_bp.route("/api/presets/<preset_id>", methods=["DELETE"])
def delete_preset(preset_id):
    owner = _get_preset_owner()
    preset = ViewPreset.query.get_or_404(preset_id)
    if (preset.owner_key or "__anonymous__") != owner:
        return jsonify({"success": False, "error": "Forbidden: preset belongs to another user"}), 403
    db.session.delete(preset)
    db.session.commit()
    return jsonify({"success": True})


# ═══════════════════════════════════════════════════════════
#  POWER CONTROL (Reboot / Shutdown w/ Admin ID + Password)
# ═══════════════════════════════════════════════════════════

def _verify_power_credentials(admin_id: str, admin_password: str) -> bool:
    cfg_id = SystemConfig.query.get("power_admin_id")
    cfg_pw = SystemConfig.query.get("power_admin_password_hash")
    expected_id = cfg_id.value if cfg_id else os.environ.get("POWER_ADMIN_ID", "admin")
    pw_hash = cfg_pw.value if cfg_pw else generate_password_hash(os.environ.get("POWER_ADMIN_PASS", "9898123@Vedas"))
    if not admin_id or not admin_password:
        return False
    return admin_id.strip() == expected_id and check_password_hash(pw_hash, admin_password)


@agent_bp.route("/api/power/config", methods=["GET"])
def get_power_config():
    cfg_id = SystemConfig.query.get("power_admin_id")
    return jsonify({"admin_id": cfg_id.value if cfg_id else "admin"})


@agent_bp.route("/api/power/credentials", methods=["POST"])
def update_power_credentials():
    data = request.get_json(silent=True) or {}
    cur_id = (data.get("current_admin_id") or "").strip()
    cur_pw = data.get("current_password") or ""
    new_id = (data.get("new_admin_id") or "").strip()
    new_pw = data.get("new_password") or ""

    if not _verify_power_credentials(cur_id, cur_pw):
        return jsonify({"success": False, "error": "Current Admin ID or Password is incorrect"}), 403
    if not new_id and not new_pw:
        return jsonify({"success": False, "error": "Provide a new Admin ID or Password"}), 400
    if new_pw and len(new_pw) < 4:
        return jsonify({"success": False, "error": "New password must be at least 4 characters"}), 400

    now = _utcnow()
    if new_id:
        row = SystemConfig.query.get("power_admin_id")
        if not row:
            row = SystemConfig(key="power_admin_id", value=new_id, updated_at=now)
            db.session.add(row)
        else:
            row.value = new_id
            row.updated_at = now
    if new_pw:
        row = SystemConfig.query.get("power_admin_password_hash")
        hashed = generate_password_hash(new_pw)
        if not row:
            row = SystemConfig(key="power_admin_password_hash", value=hashed, updated_at=now)
            db.session.add(row)
        else:
            row.value = hashed
            row.updated_at = now
    db.session.commit()
    return jsonify({"success": True, "message": "Power control credentials updated"})


@agent_bp.route("/api/power/execute", methods=["POST"])
def execute_power_control():
    data = request.get_json(silent=True) or {}
    admin_id = (data.get("admin_id") or "").strip()
    admin_password = data.get("admin_password") or ""
    action = (data.get("action") or "").strip().lower()
    agent_ids = data.get("agent_ids") or []
    if not agent_ids and (data.get("agent_id") or data.get("server")):
        ag = _find_agent(data.get("agent_id") or data.get("server"))
        if ag:
            agent_ids = [ag.id]

    if action not in ("reboot", "shutdown"):
        return jsonify({"success": False, "error": "Action must be 'reboot' or 'shutdown'"}), 400
    if not agent_ids:
        return jsonify({"success": False, "error": "Select at least one server"}), 400

    if not _verify_power_credentials(admin_id, admin_password):
        log_operation(None, "CENTRAL", f"POWER_{action.upper()}_DENIED", f"{len(agent_ids)} server(s)", "DENIED", f"Invalid credentials for id='{admin_id}'")
        return jsonify({"success": False, "error": "Invalid Admin ID or Password — action denied"}), 403

    results = []
    now = _utcnow()
    for aid in agent_ids:
        ag = _find_agent(aid)
        if not ag:
            results.append({"agent_id": aid, "name": str(aid), "status": "NOT_FOUND"})
            continue
        if not _is_agent_online(ag, now):
            results.append({"agent_id": ag.id, "name": ag.name, "status": "OFFLINE"})
            continue
        cmd_id = _queue_command(ag, "power_action", {"action_type": action}, track_result=True)
        log_operation(ag.id, ag.name, f"POWER_{action.upper()}", ag.ip or ag.name, "SCHEDULED", f"Authorized by '{admin_id}' (cmd={cmd_id})")
        results.append({"agent_id": ag.id, "name": ag.name, "status": "SCHEDULED", "cmd_id": cmd_id})

    return jsonify({"success": True, "action": action, "results": results})


# ═══════════════════════════════════════════════════════════
#  SYSTEMD SERVICE CONTROL, PROCESS KILL & AUDIT LOGS
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/services/control", methods=["POST"])
def service_control():
    data = request.get_json(silent=True) or {}
    ident = data.get("server") or data.get("agent_id")
    unit = (data.get("unit") or "").strip()
    sub_action = (data.get("action") or "").strip().lower()
    agent = _find_agent(ident)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404
    if not unit or sub_action not in ("start", "stop", "restart", "reload", "enable", "disable", "status"):
        return jsonify({"success": False, "error": "Valid unit and action required"}), 400

    resp, err, code = _dispatch_and_wait(agent, "service_control", {"unit": unit, "sub_action": sub_action}, timeout=20.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"]}), 202
    r = resp.get("result") or {}
    if sub_action != "status":
        log_operation(agent.id, agent.name, f"SERVICE_{sub_action.upper()}", unit, "SUCCESS" if r.get("ok") else "FAILED", r.get("output") or r.get("error") or "")
    return jsonify({"success": bool(r.get("ok")), **r})


@agent_bp.route("/api/processes/kill", methods=["POST"])
def kill_process_endpoint():
    data = request.get_json(silent=True) or {}
    ident = data.get("server") or data.get("agent_id")
    pid = data.get("pid")
    sig = data.get("signal", "SIGTERM")
    agent = _find_agent(ident)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404
    if not pid:
        return jsonify({"success": False, "error": "pid required"}), 400

    resp, err, code = _dispatch_and_wait(agent, "kill_process", {"pid": pid, "signal": sig}, timeout=12.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"]}), 202
    r = resp.get("result") or {}
    log_operation(agent.id, agent.name, f"KILL_PROCESS ({sig})", f"PID {pid}", "SUCCESS" if r.get("ok") else "FAILED", r.get("error") or "Signal sent")
    return jsonify({"success": bool(r.get("ok")), **r})


@agent_bp.route("/api/audit_logs", methods=["GET"])
def get_audit_logs():
    limit = min(500, request.args.get("limit", 100, type=int))
    srv = request.args.get("server")
    q = OperationLog.query
    if srv:
        q = q.filter(db.func.lower(OperationLog.server_name) == srv.strip().lower())
    rows = q.order_by(OperationLog.id.desc()).limit(limit).all()
    return jsonify({
        "success": True,
        "logs": [
            {
                "id": r.id,
                "timestamp": _iso(r.timestamp),
                "agent_id": r.agent_id,
                "server_name": r.server_name,
                "action": r.action,
                "target": r.target,
                "status": r.status,
                "details": r.details,
            }
            for r in rows
        ],
    })


@agent_bp.route("/api/gpu_smi_live", methods=["POST"])
def gpu_smi_live():
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": f"Server not found: {srv_ident}"}), 404

    resp, err, code = _dispatch_and_wait(agent, "gpu_smi", timeout=12.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Timed out waiting for nvidia-smi"}), 202
    r = resp.get("result") or {}
    if not r.get("available"):
        return jsonify({
            "success": False,
            "no_gpu": bool(r.get("no_gpu", True)),
            "pci_gpus": r.get("pci_gpus", []),
            "gpu_count": 0,
            "server": agent.name,
            "server_ip": agent.ip,
            "error": r.get("error", "nvidia-smi not available"),
        }), 200
    gpus = r.get("gpus") or []
    return jsonify({
        "success": True,
        "server": agent.name,
        "server_ip": agent.ip,
        "gpu_count": r.get("gpu_count", len(gpus)),
        "output": r.get("output", ""),
        "gpus": gpus,
        "processes": r.get("processes", []),
        "timestamp": _utcnow().isoformat(),
    })


@agent_bp.route("/api/gpu/overview", methods=["GET"])
def gpu_overview():
    agents = Agent.query.filter_by(hidden=False, registered=True).all()
    now = _utcnow()
    gpu_servers = []
    total_gpus = 0
    total_vram = 0
    used_vram = 0
    utils = []

    for a in agents:
        latest = a.metrics.order_by(AgentMetric.timestamp.desc()).first()
        m = json.loads(latest.payload) if latest else {}
        gpu = m.get("gpu") or {}
        gpus = gpu.get("gpus") or []
        if not gpus:
            continue
        online = _is_agent_online(a, now)
        srv_vram_total = sum(int(g.get("memory_total") or 0) for g in gpus)
        srv_vram_used = sum(int(g.get("memory_used") or 0) for g in gpus)
        srv_utils = [float(g.get("utilization_gpu") or 0) for g in gpus]
        srv_temps = [float(g.get("temperature") or 0) for g in gpus]
        total_gpus += len(gpus)
        total_vram += srv_vram_total
        used_vram += srv_vram_used
        utils.extend(srv_utils)
        gpu_servers.append({
            "agent_id": a.id,
            "name": a.name,
            "ip": a.ip,
            "status": "online" if online else "offline",
            "gpu_count": len(gpus),
            "gpus": gpus,
            "processes": gpu.get("processes") or [],
            "avg_util": round(sum(srv_utils) / len(srv_utils), 1) if srv_utils else 0.0,
            "total_vram_mb": srv_vram_total,
            "used_vram_mb": srv_vram_used,
            "max_temp": round(max(srv_temps), 1) if srv_temps else 0.0,
        })

    return jsonify({
        "success": True,
        "total_gpu_servers": len(gpu_servers),
        "total_gpus": total_gpus,
        "total_vram_mb": total_vram,
        "used_vram_mb": used_vram,
        "avg_util": round(sum(utils) / len(utils), 1) if utils else 0.0,
        "gpu_servers": gpu_servers,
    })


@agent_bp.route("/api/crashes", methods=["GET"])
def list_crashes():
    crash_id = request.args.get("id", type=int)
    if crash_id:
        c = CrashEvent.query.get_or_404(crash_id)
        return jsonify({
            "success": True,
            "crash": _crash_to_dict(c, include_evidence=True),
        })

    srv_name = request.args.get("server")
    days, err = _parse_days(30)
    if err:
        return err
    since = _utcnow() - timedelta(days=days)
    q = CrashEvent.query.filter(CrashEvent.went_down_at >= since)
    if srv_name:
        q = q.filter(db.func.lower(CrashEvent.server_name) == srv_name.strip().lower())
    crashes = q.order_by(CrashEvent.id.desc()).limit(200).all()
    return jsonify({
        "success": True,
        "count": len(crashes),
        "crashes": [_crash_to_dict(c, include_evidence=False) for c in crashes],
    })


@agent_bp.route("/api/server_crash_analysis", methods=["GET", "POST"])
def server_crash_analysis():
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id") or request.args.get("server") or request.args.get("agent_id")
    live_flag = str(data.get("live", request.args.get("live", ""))).lower() in ("1", "true", "yes")

    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404

    if not live_flag:
        latest = CrashEvent.query.filter_by(agent_id=agent.id).order_by(CrashEvent.id.desc()).first()
        if latest:
            return jsonify({"success": True, "source": "recorded", "crash": _crash_to_dict(latest, include_evidence=True)})

    # Live scan via agent command
    resp, err, code = _dispatch_and_wait(agent, "crash_analysis", timeout=18.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Crash scan queued on agent"}), 202
    r = resp.get("result") or {}
    return jsonify({
        "success": True,
        "source": "live",
        "server": agent.name,
        "crash": {
            "server_name": agent.name,
            "cause": r.get("cause", "unknown"),
            "culprit": r.get("culprit"),
            "summary": r.get("summary"),
            "evidence": r.get("evidence", {}),
            "scanned_at": r.get("scanned_at"),
        },
    })


def _crash_to_dict(c: CrashEvent, include_evidence=False):
    d = {
        "id": c.id,
        "agent_id": c.agent_id,
        "server_name": c.server_name,
        "crash_type": c.crash_type,
        "cause": c.cause,
        "culprit": c.culprit,
        "status": c.status,
        "went_down_at": _iso(c.went_down_at),
        "came_back_at": _iso(c.came_back_at),
        "downtime_seconds": c.downtime_seconds,
        "summary": c.summary,
    }
    if include_evidence:
        d["pre_crash_services"] = json.loads(c.pre_crash_services_json or "{}")
        d["pre_crash_processes"] = json.loads(c.pre_crash_processes_json or "{}")
        d["evidence"] = json.loads(c.evidence_json or "{}")
    return d


# ═══════════════════════════════════════════════════════════
#  SSH SESSIONS, USER PROCESSES, KICK, USER TRACKING
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/agents/<agent_id>/kick-session", methods=["POST"])
def kick_session(agent_id):
    data = request.get_json(force=True) or {}
    pid = data.get("pid")
    tty = data.get("tty", "")
    user = data.get("user", "")
    ip = data.get("ip")
    if not pid and not tty and not ip:
        return jsonify({"error": "pid, tty, or ip required"}), 400

    agent = Agent.query.get_or_404(agent_id)
    _queue_command(agent, "kick", {"pid": pid, "tty": tty, "user": user, "ip": ip}, track_result=True)
    log_operation(agent.id, agent.name, "KICK_SSH", f"user={user} tty={tty} pid={pid} ip={ip}", "QUEUED", "Queued kick command for agent")
    return jsonify({"ok": True, "message": f"Kick queued for pid={pid} tty={tty}"})


@agent_bp.route("/api/kick_ssh", methods=["POST"])
def kick_ssh_compat():
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    ip = (data.get("ip") or "").strip()
    if not srv_ident or not ip:
        return jsonify({"success": False, "error": "Missing parameters (server, ip)"}), 400
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "kick", {"ip": ip}, timeout=12.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    log_operation(agent.id, agent.name, "KICK_SSH", ip, "SUCCESS", f"Kick executed for IP {ip}")
    return jsonify({"success": True, "result": resp})


@agent_bp.route("/api/process_detail", methods=["POST"])
def process_detail():
    data = request.get_json(silent=True) or {}
    srv_ident = data.get("server") or data.get("agent_id")
    pid = data.get("pid")
    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404
    if not pid:
        return jsonify({"success": False, "error": "pid required"}), 400

    resp, err, code = _dispatch_and_wait(agent, "process_detail", {"pid": pid}, timeout=10.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "error": "Timed out waiting for process details"}), 202
    r = resp.get("result") or {}
    return jsonify({"success": bool(r.get("ok")), "server": agent.name, "server_ip": agent.ip, **r})


@agent_bp.route("/api/user_services", methods=["POST"])
def user_services():
    data = request.get_json(silent=True) or {}
    srv_ident = (data.get("server") or data.get("agent_id") or "").strip()

    if not srv_ident or srv_ident.upper() == "ALL":
        now = _utcnow()
        online_agents = [a for a in Agent.query.filter_by(hidden=False, registered=True).all() if _is_agent_online(a, now)]
        if not online_agents:
            return jsonify({"success": True, "server": "ALL", "processes": []})

        dispatched = []
        for ag in online_agents:
            cid = _queue_command(ag, "user_services", track_result=True)
            dispatched.append((ag, cid))

        deadline = time.monotonic() + 10.0
        pending_ids = {cid for _, cid in dispatched}
        results_by_cid = {}
        while pending_ids and time.monotonic() < deadline:
            db.session.expire_all()
            recs = AgentCommandResult.query.filter(AgentCommandResult.cmd_id.in_(list(pending_ids))).all()
            for rec in recs:
                if rec.status in ("completed", "error"):
                    pending_ids.discard(rec.cmd_id)
                    results_by_cid[rec.cmd_id] = rec
            if pending_ids:
                time.sleep(0.4)

        all_procs = []
        for ag, cid in dispatched:
            rec = results_by_cid.get(cid)
            if rec and rec.result_json:
                try:
                    res_obj = json.loads(rec.result_json)
                    for p in res_obj.get("processes", []):
                        p["server_name"] = ag.name
                        p["server_ip"] = ag.ip
                        all_procs.append(p)
                except Exception:
                    pass
        return jsonify({"success": True, "server": "ALL", "processes": all_procs})

    agent = _find_agent(srv_ident)
    if not agent:
        return jsonify({"success": False, "error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "user_services", timeout=12.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "processes": []}), 202
    procs = (resp.get("result") or {}).get("processes", [])
    for p in procs:
        p["server_name"] = agent.name
        p["server_ip"] = agent.ip
    return jsonify({"success": True, "server": agent.name, "processes": procs})


@agent_bp.route("/api/user_tracking", methods=["GET"])
def get_user_tracking():
    tracks = UserSessionTrack.query.all()
    all_agents = {a.id: a for a in Agent.query.all()}
    agent_ips = {a.ip for a in all_agents.values() if a.ip}

    # Preload latest telemetry per agent so we can enrich user-wise server + running process details
    latest_payloads = {}
    for aid, ag in all_agents.items():
        lm = ag.metrics.order_by(AgentMetric.timestamp.desc()).first()
        if lm and lm.payload:
            try:
                latest_payloads[aid] = json.loads(lm.payload)
            except Exception:
                latest_payloads[aid] = {}
        else:
            latest_payloads[aid] = {}

    by_ip = defaultdict(list)
    by_user = defaultdict(list)
    for t in tracks:
        if t.user_ip in agent_ips or t.user_ip.startswith(":"):
            continue
        by_ip[t.user_ip].append(t)
        uname = (t.user_name or "").strip() or "unknown"
        by_user[uname].append(t)

    now = _utcnow()
    users = []
    for uip, items in by_ip.items():
        total_sec = 0.0
        servers = []
        for s in items:
            fs = _as_utc(s.first_seen)
            ls = _as_utc(s.last_seen)
            dur = max(0.0, (ls - fs).total_seconds()) if (fs and ls) else 0.0
            is_active = bool(ls and ((now - ls).total_seconds() <= 300))
            total_sec += dur
            servers.append({
                "agent_id": s.agent_id,
                "server_name": s.server_name,
                "server_ip": s.server_ip,
                "first_seen": _iso(fs),
                "last_seen": _iso(ls),
                "session_count": s.total_sessions,
                "time_spent_seconds": round(dur, 2),
                "time_spent_minutes": round(dur / 60.0, 2),
                "time_spent_hours": round(dur / 3600.0, 2),
                "is_active": is_active,
            })
        users.append({
            "user_ip": uip,
            "username": items[0].user_name,
            "servers": servers,
            "total_servers": len(servers),
            "total_time_seconds": round(total_sec, 2),
            "total_time_hours": round(total_sec / 3600.0, 2),
        })

    # User-wise aggregation (which user is using which servers + their running processes)
    user_summary = []
    for uname, items in sorted(by_user.items(), key=lambda kv: kv[0].lower()):
        total_sec = 0.0
        client_ips = sorted({t.user_ip for t in items if t.user_ip})
        per_srv = {}
        for s in items:
            fs = _as_utc(s.first_seen)
            ls = _as_utc(s.last_seen)
            dur = max(0.0, (ls - fs).total_seconds()) if (fs and ls) else 0.0
            is_active = bool(ls and ((now - ls).total_seconds() <= 300))
            total_sec += dur
            key = s.agent_id
            if key not in per_srv:
                m = latest_payloads.get(s.agent_id, {})
                procs = [
                    {
                        "pid": p.get("pid"),
                        "name": p.get("name"),
                        "cpu": p.get("cpu", 0),
                        "mem": p.get("mem", 0),
                        "cmd": p.get("cmd") or p.get("command") or p.get("name"),
                    }
                    for p in (m.get("processes") or [])
                    if str(p.get("user") or "").strip() == uname
                ][:20]
                active_ttys = [
                    sess
                    for sess in ((m.get("sessions") or {}).get("active") or [])
                    if str(sess.get("user") or "").strip() == uname
                ]
                per_srv[key] = {
                    "agent_id": s.agent_id,
                    "server_name": s.server_name,
                    "server_ip": s.server_ip,
                    "client_ips": [s.user_ip],
                    "session_count": s.total_sessions or 0,
                    "time_spent_hours": round(dur / 3600.0, 2),
                    "is_active": is_active or bool(active_ttys),
                    "last_seen": _iso(ls),
                    "active_ttys": active_ttys,
                    "processes": procs,
                }
            else:
                ent = per_srv[key]
                if s.user_ip not in ent["client_ips"]:
                    ent["client_ips"].append(s.user_ip)
                ent["session_count"] += s.total_sessions or 0
                ent["time_spent_hours"] = round(ent["time_spent_hours"] + (dur / 3600.0), 2)
                if is_active:
                    ent["is_active"] = True
                if ls and (not ent["last_seen"] or _iso(ls) > ent["last_seen"]):
                    ent["last_seen"] = _iso(ls)

        srv_list = sorted(per_srv.values(), key=lambda x: (0 if x["is_active"] else 1, -x["session_count"], x["server_name"]))
        user_summary.append({
            "username": uname,
            "client_ips": client_ips,
            "servers": srv_list,
            "total_servers": len(srv_list),
            "active_servers": sum(1 for x in srv_list if x["is_active"]),
            "total_processes": sum(len(x["processes"]) for x in srv_list),
            "total_time_hours": round(total_sec / 3600.0, 2),
        })

    return jsonify({"users": users, "user_summary": user_summary})


@agent_bp.route("/api/debug/tracking", methods=["GET"])
def debug_tracking():
    tracks = UserSessionTrack.query.all()
    data = {
        f"{t.user_ip}_{t.server_name}": {
            "user_ip": t.user_ip,
            "user_name": t.user_name,
            "server_name": t.server_name,
            "first_seen": _iso(t.first_seen),
            "last_seen": _iso(t.last_seen),
            "total_sessions": t.total_sessions,
            "session_history": json.loads(t.session_history_json or "[]"),
        }
        for t in tracks
    }
    return jsonify({"tracking_data": data, "total_entries": len(data)})


# ═══════════════════════════════════════════════════════════
#  MOUNTS ANALYSIS PORTAL (Project 2 + Project 1) & NETWORK SPEED TESTS
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/mounts/state", methods=["GET"])
@agent_bp.route("/api/state", methods=["GET"])
def mounts_portal_state():
    return jsonify(get_mounts_portal_state())


@agent_bp.route("/api/fstab/scan", methods=["POST"])
def fstab_scan_single():
    data = request.get_json(silent=True) or {}
    ident = data.get("agent_id") or data.get("host_alias") or data.get("server")
    agent = _find_agent(ident)
    if not agent:
        return jsonify({"error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "fstab_scan", timeout=15.0)
    if err:
        log_operation(agent.id, agent.name, "FSTAB_SCAN", "/etc/fstab", "FAILED", err)
        return jsonify({"error": err}), code
    if resp.get("pending"):
        log_operation(agent.id, agent.name, "FSTAB_SCAN", "/etc/fstab", "QUEUED", "Waiting for agent")
        return jsonify({"status": "pending", "cmd_id": resp["cmd_id"], "state": get_mounts_portal_state()}), 202

    r = resp.get("result") or {}
    scanned_cnt = len((r.get("fstab") or {}).get("mounts", []))
    log_operation(agent.id, agent.name, "FSTAB_SCAN", "/etc/fstab", "SUCCESS", f"Scanned {scanned_cnt} mounts")
    return jsonify({"status": "ok", "scanned_mounts": scanned_cnt, "state": get_mounts_portal_state()})


@agent_bp.route("/api/fstab/scan-all", methods=["POST"])
def fstab_scan_all():
    agents = Agent.query.filter_by(hidden=False, registered=True).all()
    results = {}
    for a in agents:
        if _is_agent_online(a):
            cid = _queue_command(a, "fstab_scan", track_result=True)
            results[a.name] = f"QUEUED ({cid})"
            log_operation(a.id, a.name, "FSTAB_SCAN", "/etc/fstab", "QUEUED", "Batch fstab scan queued")
        else:
            results[a.name] = "OFFLINE"
    return jsonify({"status": "ok", "results": results, "state": get_mounts_portal_state()})


@agent_bp.route("/api/telemetry/sync", methods=["POST"])
def mount_telemetry_sync():
    data = request.get_json(silent=True) or {}
    ident = data.get("agent_id") or data.get("host_alias") or data.get("server")
    agent = _find_agent(ident)
    if not agent:
        return jsonify({"error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(agent, "mount_sync", timeout=15.0)
    if err:
        return jsonify({"error": err}), code
    if resp.get("pending"):
        return jsonify({"status": "pending", "cmd_id": resp["cmd_id"], "state": get_mounts_portal_state()}), 202
    return jsonify({"status": "ok", "state": get_mounts_portal_state()})


@agent_bp.route("/api/telemetry/sync-all", methods=["POST"])
def mount_telemetry_sync_all():
    agents = Agent.query.filter_by(hidden=False, registered=True).all()
    queued = {}
    for a in agents:
        if _is_agent_online(a):
            queued[a.name] = _queue_command(a, "mount_sync", track_result=True)
    return jsonify({"status": "ok", "queued": queued, "state": get_mounts_portal_state()})


@agent_bp.route("/api/live_mounts", methods=["GET", "POST"])
def live_mounts():
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        names = data.get("servers") or ([] if not data.get("server") else [data.get("server")])
    else:
        names = request.args.getlist("servers")
        if not names and request.args.get("server"):
            names = [request.args.get("server")]

    state = get_mounts_portal_state()
    servers = state["servers"]
    if names:
        wanted = {n.strip().lower() for n in names if n.strip()}
        servers = [s for s in servers if s["host_alias"].lower() in wanted or s["agent_id"] in wanted]

    return jsonify({
        "success": True,
        "total_servers": len(servers),
        "summary": state["analytics"],
        "servers": servers,
        "checked_at": state["generated_at"],
    })


@agent_bp.route("/api/mount/repair", methods=["POST"])
def repair_mount_endpoint():
    data = request.get_json(silent=True) or {}
    ident = data.get("agent_id") or data.get("host_alias") or data.get("server")
    mount_point = data.get("mount_point")
    strategy = data.get("strategy", "standard_mount")
    if not ident or not mount_point:
        return jsonify({"error": "host_alias/agent_id and mount_point are required"}), 400

    agent = _find_agent(ident)
    if not agent:
        return jsonify({"error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(
        agent, "mount_repair", {"mount_point": mount_point, "strategy": strategy}, timeout=25.0
    )
    if err:
        log_operation(agent.id, agent.name, f"REPAIR ({strategy.upper()})", mount_point, "FAILED", err)
        return jsonify({"error": err}), code
    if resp.get("pending"):
        log_operation(agent.id, agent.name, f"REPAIR ({strategy.upper()})", mount_point, "QUEUED", "Repair queued")
        return jsonify({"status": "pending", "cmd_id": resp["cmd_id"], "state": get_mounts_portal_state()}), 202

    r = resp.get("result") or {}
    for bkp in (r.get("tmp_backups") or []):
        if isinstance(bkp, dict) and bkp.get("tmp_path"):
            log_operation(
                agent.id,
                agent.name,
                "TMP_MOUNT_BIND",
                bkp.get("mount_point", mount_point),
                "SUCCESS" if bkp.get("mounted", True) else "WARNING",
                bkp.get("description") or f"Non-empty mount point mounted at tmp location {bkp.get('tmp_path')}",
            )
    log_operation(
        agent.id, agent.name, f"REPAIR ({strategy.upper()})", mount_point,
        r.get("repair_status", "UNKNOWN"), r.get("command_output", ""),
    )
    return jsonify({"status": "ok", "result": r, "state": get_mounts_portal_state()})


@agent_bp.route("/api/mount/automount-schedule", methods=["GET", "POST"])
def automount_schedule_endpoint():
    """Read or toggle the daily 5-attempt (1-minute interval) automatic mount watchdog."""
    if request.method == "POST":
        data = request.get_json(silent=True) or {}
        enabled = bool(data.get("enabled", True))
        cfg_en = SystemConfig.query.get("auto_mount_daily_enabled")
        if not cfg_en:
            cfg_en = SystemConfig(key="auto_mount_daily_enabled", value="true" if enabled else "false")
            db.session.add(cfg_en)
        else:
            cfg_en.value = "true" if enabled else "false"
        db.session.commit()

    cfg_en = SystemConfig.query.get("auto_mount_daily_enabled")
    cfg_last = SystemConfig.query.get("auto_mount_last_run")
    enabled_bool = True if not cfg_en else (cfg_en.value or "true").strip().lower() != "false"
    return jsonify({
        "enabled": enabled_bool,
        "max_attempts": 5,
        "retry_delay_sec": 60,
        "cadence": "daily",
        "last_run": cfg_last.value if cfg_last else "",
    })


@agent_bp.route("/api/mount/automount", methods=["POST"])
def automount_endpoint():
    """
    Queue 5-attempt automount (default 60s / 1-minute retry interval) across all online
    servers (or selected agent_id / agent_ids). Bind-mounts non-empty unmounted directories
    to /tmp before mounting, runs full mount diagnostics on persistent failures, and
    optionally schedules a reboot if authenticated Power Admin credentials are provided.
    """
    data = request.get_json(silent=True) or {}
    raw_ident = data.get("agent_id") or data.get("host_alias") or data.get("server")
    agent_ids = data.get("agent_ids")
    scope = (data.get("scope") or "").strip().lower()
    mount_point = (data.get("mount_point") or "ALL").strip() or "ALL"
    try:
        max_attempts = max(1, min(int(data.get("max_attempts", 5)), 10))
    except (TypeError, ValueError):
        max_attempts = 5
    try:
        retry_delay = max(1.0, min(float(data.get("retry_delay", 60.0)), 300.0))
    except (TypeError, ValueError):
        retry_delay = 60.0
    auto_reboot = bool(data.get("auto_reboot", False))

    if auto_reboot:
        admin_id = (data.get("admin_id") or "").strip()
        admin_password = data.get("admin_password") or ""
        if not _verify_power_credentials(admin_id, admin_password):
            return jsonify({"error": "Invalid Power Control admin credentials for auto-reboot option"}), 403

    target_agents = []
    if scope == "all" or (isinstance(raw_ident, str) and raw_ident.strip().upper() == "ALL"):
        target_agents = Agent.query.filter_by(hidden=False, registered=True).order_by(Agent.name.asc()).all()
    elif isinstance(agent_ids, list) and agent_ids:
        for aid in agent_ids:
            ag = _find_agent(str(aid))
            if ag and ag not in target_agents:
                target_agents.append(ag)
    elif raw_ident:
        ag = _find_agent(raw_ident)
        if not ag:
            return jsonify({"error": "Server not found"}), 404
        target_agents = [ag]
    else:
        target_agents = Agent.query.filter_by(hidden=False, registered=True).order_by(Agent.name.asc()).all()

    queued = []
    offline = []
    params = {
        "mount_point": mount_point,
        "max_attempts": max_attempts,
        "retry_delay": retry_delay,
        "auto_reboot": auto_reboot,
    }
    for ag in target_agents:
        if _is_agent_online(ag):
            cid = _queue_command(ag, "auto_mount", params=params, track_result=True)
            queued.append({
                "agent_id": ag.id,
                "server_name": ag.name,
                "ip_address": ag.ip or "",
                "cmd_id": cid,
            })
            log_operation(
                ag.id,
                ag.name,
                f"AUTO_MOUNT ({max_attempts}x @ {int(retry_delay)}s)",
                mount_point,
                "QUEUED",
                f"Queued {max_attempts}-attempt automount ({int(retry_delay)}s interval, auto_reboot={auto_reboot})",
            )
        else:
            offline.append({
                "agent_id": ag.id,
                "server_name": ag.name,
                "ip_address": ag.ip or "",
                "error": "Agent is currently offline",
            })

    return jsonify({
        "status": "ok",
        "queued": queued,
        "offline": offline,
        "max_attempts": max_attempts,
        "retry_delay_sec": retry_delay,
        "auto_reboot": auto_reboot,
        "state": get_mounts_portal_state(),
    })


@agent_bp.route("/api/mount/diagnose", methods=["POST"])
def diagnose_mount_endpoint():
    data = request.get_json(silent=True) or {}
    ident = data.get("agent_id") or data.get("host_alias") or data.get("server")
    mount_point = data.get("mount_point")
    expected_device = data.get("expected_device", "")
    if not ident or not mount_point:
        return jsonify({"error": "host_alias/agent_id and mount_point are required"}), 400

    agent = _find_agent(ident)
    if not agent:
        return jsonify({"error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(
        agent, "mount_diagnose", {"mount_point": mount_point, "expected_device": expected_device}, timeout=18.0
    )
    if err:
        return jsonify({"error": err}), code
    if resp.get("pending"):
        return jsonify({"status": "pending", "cmd_id": resp["cmd_id"]}), 202
    return jsonify({"status": "ok", "diagnostics": resp.get("result") or {}})


@agent_bp.route("/api/mount/inspect-hidden", methods=["POST"])
def inspect_hidden_mounts_endpoint():
    """Inspect /etc/fstab mount directories via read-only bind mount to detect data hidden under active mounts."""
    data = request.get_json(silent=True) or {}
    ident = data.get("agent_id") or data.get("host_alias") or data.get("server")
    mount_point = data.get("mount_point")
    include_local = bool(data.get("include_local", False))
    if not ident:
        return jsonify({"error": "host_alias/agent_id is required"}), 400

    agent = _find_agent(ident)
    if not agent:
        return jsonify({"error": "Server not found"}), 404

    resp, err, code = _dispatch_and_wait(
        agent,
        "inspect_hidden_mounts",
        {"mount_point": mount_point, "include_local": include_local},
        timeout=40.0,
    )
    if err:
        return jsonify({"error": err}), code
    if resp.get("pending"):
        return jsonify({"status": "pending", "cmd_id": resp["cmd_id"]}), 202
    return jsonify({"status": "ok", "inspection": resp.get("result") or {}})


@agent_bp.route("/api/mount_speed_test", methods=["POST"])
def mount_speed_test():
    data = request.get_json(silent=True) or {}
    ident = data.get("server") or data.get("agent_id") or data.get("host_alias")
    mountpoint = data.get("mountpoint") or data.get("mount_point")
    try:
        count_mb = max(16, min(int(data.get("count_mb", 256)), 2048))
    except (TypeError, ValueError):
        count_mb = 256

    if not ident or not mountpoint:
        return jsonify({"success": False, "error": "server and mountpoint are required"}), 400
    agent = _find_agent(ident)
    if not agent:
        return jsonify({"success": False, "error": f"Unknown server '{ident}'"}), 404

    resp, err, code = _dispatch_and_wait(
        agent, "mount_speed_test", {"mountpoint": mountpoint, "count_mb": count_mb}, timeout=35.0
    )
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "server": agent.name, "mountpoint": mountpoint}), 202
    r = resp.get("result") or {}
    r["success"] = r.get("error") is None
    r["server"] = agent.name
    r["mountpoint"] = mountpoint
    r["count_mb"] = count_mb
    r["tested_at"] = _utcnow().isoformat()
    return jsonify(r)


@agent_bp.route("/api/network_speed_test", methods=["POST"])
def network_speed_test():
    data = request.get_json(silent=True) or {}
    ident = data.get("server") or data.get("agent_id")
    if not ident:
        return jsonify({"success": False, "error": "server is required"}), 400
    src = _find_agent(ident)
    if not src:
        return jsonify({"success": False, "error": f"Unknown server '{ident}'"}), 404

    targets = [{"name": a.name, "ip": a.ip} for a in Agent.query.filter_by(hidden=False).all() if a.id != src.id and a.ip]
    resp, err, code = _dispatch_and_wait(src, "network_mesh_ping", {"targets": targets}, timeout=25.0)
    if err:
        return jsonify({"success": False, "error": err}), code
    if resp.get("pending"):
        return jsonify({"success": False, "pending": True, "cmd_id": resp["cmd_id"], "source": src.name}), 202
    r = resp.get("result") or {}
    return jsonify({
        "success": True,
        "source": src.name,
        "tested_at": r.get("tested_at") or _utcnow().isoformat(),
        "results": r.get("results", []),
    })


# ═══════════════════════════════════════════════════════════
#  ARCHIVES & EXPORTS
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/archive/summary", methods=["GET"])
def archive_summary():
    return jsonify(get_archive_summary())


@agent_bp.route("/api/archive/run", methods=["POST"])
def archive_run_now():
    """Manually run bounded archival + recent payload compaction + WAL checkpoint."""
    data = request.get_json(silent=True) or {}
    try:
        metric_days = max(1, min(int(data.get("metric_days", 3)), 365))
        alert_days = max(1, min(int(data.get("alert_days", 30)), 3650))
        snapshot_days = max(1, min(int(data.get("snapshot_days", 3)), 365))
    except (TypeError, ValueError):
        return jsonify({"success": False, "error": "Invalid retention parameters"}), 400
    try:
        counts = archive_old_records(
            metric_days=metric_days,
            alert_days=alert_days,
            snapshot_days=snapshot_days,
            command_days=3,
            max_batches=4,
            batch_size=500,
        )
        return jsonify({"success": True, "archived": counts, "summary": get_archive_summary()})
    except Exception as exc:
        import traceback
        traceback.print_exc()
        db.session.rollback()
        return jsonify({"success": False, "error": str(exc)}), 500


@agent_bp.route("/api/archive/compact", methods=["POST"])
def archive_compact_db():
    """Run WAL checkpoint + SQLite VACUUM to reclaim freed disk pages back to the OS."""
    try:
        with _DB_WRITE_LOCK:
            res = compact_sqlite_database()
        return jsonify({"success": True, **res, "summary": get_archive_summary()})
    except Exception as exc:
        import traceback
        traceback.print_exc()
        return jsonify({"success": False, "error": str(exc)}), 500


@agent_bp.route("/api/archive/view", methods=["GET"])
def archive_view():
    days_param = request.args.get("days")
    if not days_param:
        return jsonify({"error": "Please provide a days parameter (e.g., ?days=7)"}), 400
    try:
        days = int(days_param)
    except ValueError:
        return jsonify({"error": "The days parameter must be an integer"}), 400
    return jsonify(get_archive_view(days))
    try:
        limit = int(request.args.get("limit", 300) or 300)
    except ValueError:
        limit = 300
    return jsonify(get_archive_view(days, limit=limit))


@agent_bp.route("/api/archive/export/csv", methods=["GET"])
def archive_export_csv():
    days_param = request.args.get("days")
    days = None
    if days_param:
        try:
            days = int(days_param)
        except ValueError:
            return jsonify({"success": False, "error": "The days parameter must be an integer."}), 400

    target_server = request.args.get("server") or request.args.get("name") or request.args.get("hostname")
    target_table = request.args.get("table", "server_metrics")
    as_zip = request.args.get("format", "").lower() == "zip"
    include_proc = request.args.get("include_processes", "1").lower() not in ("0", "false", "no")
    only_snap = request.args.get("only_snapshots", "").lower() in ("1", "true", "yes")

    res, err_json, code = build_export_csv_or_zip(
        target_table=target_table,
        days=days,
        target_server=target_server,
        as_zip=as_zip,
        include_proc=include_proc,
        only_snap=only_snap,
    )
    if err_json:
        return jsonify(err_json), code

    kind, payload, filename = res
    if kind == "zip":
        return send_file(payload, mimetype="application/zip", as_attachment=True, download_name=filename)
    return Response(payload, mimetype="text/csv", headers={"Content-Disposition": f"attachment; filename={filename}"})


# ═══════════════════════════════════════════════════════════
#  API DOCUMENTATION EXPLORER (/api/endpoints_info)
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/endpoints_info", methods=["GET"])
def endpoints_info():
    fmt = request.args.get("format", "html")
    base_url = request.host_url.rstrip("/")
    agents = Agent.query.order_by(Agent.name.asc()).all()
    endpoints = [
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/status", "description": "All visible agents with latest metrics, mounts summary, temperature, GPU, room/rack/ID, and failed services."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/fleet/overview?hours=24", "description": "Aggregated fleet average & per-server CPU/memory/storage time-series."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/agents", "description": "List all registered and provisioned agents with schedule history & OTA status."},
        {"category": "Agents & Status", "method": "POST", "url": "/server_monitor/api/agents/<agent_id>/update", "description": "Update server metadata (name, group, room_number, rack_number, asset_id, poll_interval)."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/alerts", "description": "Active alerts across CPU, Memory, Root Storage, Temperature, Mounts, RIDAM/GeoEntity services, and Offline hosts."},
        {"category": "Service Stacks", "method": "POST", "url": "/server_monitor/api/app-service-alerts/clear", "description": "Clear an intentionally stopped/retired RIDAM or GeoEntity baseline entry so vanished-service alerts stop firing."},
        {"category": "View Presets", "method": "GET", "url": "/server_monitor/api/presets", "description": "List view presets belonging to the current user (X-Preset-Owner / sm_owner)."},
        {"category": "View Presets", "method": "POST", "url": "/server_monitor/api/presets", "description": "Create a user-scoped view preset with selected servers, sections, and landing view."},
        {"category": "Power Control & Audit", "method": "GET", "url": "/server_monitor/api/power/config", "description": "Get configured Power Control admin ID."},
        {"category": "Power Control & Audit", "method": "POST", "url": "/server_monitor/api/power/execute", "description": "Authenticated single/multi-server reboot or shutdown (requires admin_id + admin_password)."},
        {"category": "Power Control & Audit", "method": "GET", "url": "/server_monitor/api/audit_logs?limit=50", "description": "Inspect portal audit trail (power actions, agent OTA, mounts, settings)."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server_metrics_history?server=<name>&days=7", "description": "Time-series CPU/Memory/Storage metrics."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server_comparison?servers=<name1>&servers=<name2>&days=1", "description": "Side-by-side comparison across agents."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server_health_score?days=7", "description": "0-100 composite health score per server."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/alert_history?days=7", "description": "Historical alert log with filtering and summary."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/alert_trends?days=30", "description": "Daily aggregated alert trends."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server/temperatures", "description": "Current IPMI inlet & sensor temperatures with room and rack metadata."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/analytics/room_temperatures?hours=0", "description": "Room-wise & rack-wise live and full-history (binary archive + live DB) thermal analytics."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server/processes?server=<name>", "description": "Latest or historical process & service snapshots."},
        {"category": "Mounts Portal", "method": "GET", "url": "/server_monitor/api/mounts/state", "description": "Global Mounts Analysis Portal KPIs, per-server mounts, and operation logs."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/fstab/scan", "description": "Scan /etc/fstab on a server via agent."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/telemetry/sync", "description": "Run immediate mount analysis on a server via agent."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/repair", "description": "1-Click mount repair (standard_mount, force_remount, remount_rw, mount_all) with /tmp data backup."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/automount", "description": "5-attempt automount on all or selected hosts with /tmp data relocation, diagnostics, and optional reboot."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/diagnose", "description": "On-demand mount diagnostics (ping, port check, fstab, /proc/mounts, dmesg, journalctl)."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount_speed_test", "description": "On-demand dd write/read throughput test on a mountpoint."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/network_speed_test", "description": "Agent-to-agent ping mesh (latency, jitter, packet loss, hops)."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitorapi/analyze_storage", "description": "Deep storage scan: top dirs, largest files, file types."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/server_logs", "description": "Fetch live journalctl/syslog lines via agent."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/gpu_smi_live", "description": "Fetch live nvidia-smi output via agent."},
        {"category": "Network & Diagnostics", "method": "GET", "url": "/server_monitor/api/crashes", "description": "Detected outages & unexpected reboots with post-mortem cause/culprit."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/server_crash_analysis", "description": "Recorded or live crash analysis via agent."},
        {"category": "Users & Security", "method": "GET", "url": "/server_monitor/api/user_tracking", "description": "Cross-server SSH user login tracking by client IP."},
        {"category": "Users & Security", "method": "POST", "url": "/server_monitor/api/user_services", "description": "Active processes spawned by connected SSH users."},
        {"category": "Users & Security", "method": "POST", "url": "/server_monitor/api/kick_ssh", "description": "Terminate SSH sessions for a client IP on a server."},
        {"category": "Service Stacks", "method": "GET", "url": "/server_monitor/api/service-stacks", "description": "Service-wise and server-wise discovery of Web Servers, Databases, NTP, DHCP, DNS, WSGI/ASGI (Gunicorn/Uvicorn/uWSGI), and Flask/Django apps."},
        {"category": "Service Stacks", "method": "GET", "url": "/server_monitor/api/servers/<agent_id>/service-stacks", "description": "Deep server-wise breakdown of detected Web, DB, Infra, WSGI/ASGI, Flask and Django stacks for one server."},
        {"category": "Service Stacks", "method": "POST", "url": "/server_monitor/api/service-stacks/scan", "description": "Trigger live stack inspection (and optional OTA sync) across online servers."},
        {"category": "Archives", "method": "GET", "url": "/server_monitor/api/archive/summary", "description": "Archive + live DB date range & counts."},
        {"category": "Archives", "method": "GET", "url": "/server_monitor/api/archive/view?days=7", "description": "View decoded records across live DB + binary archives."},
        {"category": "Archives", "method": "GET", "url": "/server_monitor/api/archive/export/csv?days=7", "description": "Download CSV or ZIP archive export."},
        {"category": "Digital Twin 3D", "method": "GET", "url": "/server_monitor/api/digital-twin", "description": "Fetch full rooms/racks/assets/topology digital twin inventory ITAM"},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/status", "safe": True, "description": "All visible agents with latest metrics, mounts summary, temperature, GPU, room/rack/ID, RIDAM/GeoEntity alerts, and failed services."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/fleet/overview?hours=24", "safe": True, "description": "Aggregated fleet average & per-server CPU/memory/storage time-series (hours=1..168, optional agent_ids)."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/agents", "safe": True, "description": "List all registered and provisioned agents with schedule history & OTA status (?include_hidden=1)."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/servers/list", "safe": True, "description": "Compact list of registered servers with id, name, IP, online status, and location."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/agents/<agent_id>/latest", "safe": True, "description": "Fetch full raw latest metric payload for a specific agent."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/agents/<agent_id>/history?hours=24", "safe": True, "description": "Per-server historical metrics (supports hours=6..8760 or hours=0 for Full History across Archive + Live DB)."},
        {"category": "Agents & Status", "method": "POST", "url": "/server_monitor/api/agents/<agent_id>/update", "safe": False, "sample_body": {"room_number": "6233", "rack_number": "Rack-1 [U3]", "asset_id": "SRV-101"}, "description": "Update server metadata (name, group, room_number, rack_number, asset_id, poll_interval)."},
        {"category": "Agents & Status", "method": "POST", "url": "/server_monitor/api/agents/<agent_id>/schedule", "safe": False, "sample_body": {"poll_interval": 15, "changed_by": "api"}, "description": "Update agent polling interval in seconds (min 5s)."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/commands/<cmd_id>", "safe": True, "description": "Poll status and result for an asynchronous agent command ID."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/alerts", "safe": True, "description": "Active alerts across CPU, Memory, Root Storage, Temperature, Mounts, RIDAM/GeoEntity services, and Offline hosts."},
        {"category": "Agents & Status", "method": "GET", "url": "/server_monitor/api/time", "safe": True, "description": "Current backend server UTC timestamp."},

        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/analytics/room_temperatures?hours=0", "safe": True, "description": "Room-wise & rack-wise live and full-history (binary archive + live DB) thermal analytics (hours=24|168|720|0)."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server/temperatures", "safe": True, "description": "Current IPMI inlet & hardware sensor temperatures with room, rack, and GPU peak metadata."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server/temperature_history?days=7", "safe": True, "description": "Historical IPMI inlet temperature series across live DB and binary archives."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server_metrics_history?server=<name>&days=7", "safe": True, "description": "Time-series CPU/Memory/Storage metrics for a host."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server_comparison?servers=<name1>&servers=<name2>&days=1", "safe": True, "description": "Side-by-side metric comparison across multiple servers."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server_health_score?days=7", "safe": True, "description": "0-100 composite health score, uptime %, and alert totals per server."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/gpu/overview", "safe": True, "description": "Fleet GPU inventory, VRAM usage, temperatures, utilization %, and GPU processes."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/alert_history?days=7", "safe": True, "description": "Historical alert log with severity/type/host filtering and summary."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/alert_trends?days=30", "safe": True, "description": "Daily aggregated alert trend counts by severity and alert type."},
        {"category": "Analytics & Health", "method": "GET", "url": "/server_monitor/api/server/processes?server=<name>", "safe": True, "description": "Latest or historical process & systemd unit snapshots for a server."},

        {"category": "Mounts Portal", "method": "GET", "url": "/server_monitor/api/mounts/state", "safe": True, "description": "Global Mounts Analysis Portal KPIs, per-server mounts, fstab entries, and operation logs."},
        {"category": "Mounts Portal", "method": "GET", "url": "/server_monitor/api/live_mounts", "safe": True, "description": "Inspect live mount points across registered hosts."},
        {"category": "Mounts Portal", "method": "GET", "url": "/server_monitor/api/mount/automount-schedule", "safe": True, "description": "Inspect or update daily automatic 5-attempt automount schedule settings."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/fstab/scan", "safe": False, "sample_body": {"server": "<name>"}, "description": "Scan /etc/fstab on a server via agent."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/telemetry/sync", "safe": False, "sample_body": {"server": "<name>"}, "description": "Run immediate mount analysis sync on a server via agent."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/repair", "safe": False, "sample_body": {"server": "<name>", "mount_point": "/mnt/share", "mode": "standard_mount"}, "description": "1-Click mount repair (standard_mount, force_remount, remount_rw, mount_all) with /tmp data backup."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/automount", "safe": False, "sample_body": {"server": "ALL", "mount_point": "ALL", "max_attempts": 5, "retry_delay": 60}, "description": "5-attempt automount on all or selected hosts with /tmp data relocation, diagnostics, and optional reboot."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/diagnose", "safe": False, "sample_body": {"server": "<name>", "mount_point": "/mnt/share"}, "description": "On-demand mount diagnostics (ping, port check, fstab, /proc/mounts, dmesg, journalctl)."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount/inspect-hidden", "safe": False, "sample_body": {"server": "<name>"}, "description": "Bind-mount check for hidden files under existing /etc/fstab mountpoints."},
        {"category": "Mounts Portal", "method": "POST", "url": "/server_monitor/api/mount_speed_test", "safe": False, "sample_body": {"server": "<name>", "mount_point": "/mnt/share"}, "description": "On-demand dd write/read throughput test on a mountpoint."},

        {"category": "Service Stacks", "method": "GET", "url": "/server_monitor/api/service-stacks", "safe": True, "description": "Service-wise and server-wise discovery of Web Servers, Databases, NFS, NTP, DHCP, DNS, WSGI/ASGI (Gunicorn/Uvicorn/uWSGI), Flask/Django, GeoEntity, and RIDAM."},
        {"category": "Service Stacks", "method": "GET", "url": "/server_monitor/api/servers/<agent_id>/service-stacks", "safe": True, "description": "Deep server-wise breakdown of detected Web, DB, Infra, WSGI/ASGI, Flask, Django, RIDAM, and GeoEntity stacks."},
        {"category": "Service Stacks", "method": "POST", "url": "/server_monitor/api/service-stacks/scan", "safe": False, "sample_body": {"push_ota": False}, "description": "Trigger live stack inspection (and optional OTA sync) across online servers."},
        {"category": "Service Stacks", "method": "POST", "url": "/server_monitor/api/app-service-alerts/clear", "safe": False, "sample_body": {"agent_id": "<agent_id>", "baseline_key": "ridam|unit:rds_server"}, "description": "Clear an intentionally stopped/retired RIDAM or GeoEntity baseline entry so vanished-service alerts stop firing."},
        {"category": "Service Stacks", "method": "POST", "url": "/server_monitor/api/services/control", "safe": False, "sample_body": {"agent_id": "<agent_id>", "unit": "nginx", "action": "status"}, "description": "Control systemd units on a host (status, start, stop, restart, reload, enable, disable)."},
        {"category": "Service Stacks", "method": "POST", "url": "/server_monitor/api/processes/kill", "safe": False, "sample_body": {"agent_id": "<agent_id>", "pid": 12345, "signal": "SIGTERM"}, "description": "Terminate a process by PID on a remote host via agent."},

        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/network_speed_test", "safe": False, "sample_body": {"sources": ["<name1>"], "targets": ["<name2>"]}, "description": "Agent-to-agent ping mesh (latency, jitter, packet loss, hops)."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/analyze_storage", "safe": False, "sample_body": {"server": "<name>", "mountpoint": "/"}, "description": "Deep storage tree scan: top directories, largest files, and file types."},
        {"category": "Network & Diagnostics", "method": "GET", "url": "/server_monitor/api/agents/<agent_id>/storage-result?mountpoint=/", "safe": True, "description": "Fetch latest cached storage analysis tree result for a host mountpoint."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/server_logs", "safe": False, "sample_body": {"server": "<name>", "lines": 100}, "description": "Fetch live tail logs via agent."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/journalctl", "safe": False, "sample_body": {"server": "<name>", "options": {"lines": 100, "priority": "err"}}, "description": "Run structured journalctl log query via agent."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/dmesg", "safe": False, "sample_body": {"server": "<name>", "options": {"lines": 100}}, "description": "Run kernel dmesg ring-buffer query via agent."},
        {"category": "Network & Diagnostics", "method": "POST", "url": "/server_monitor/api/gpu_smi_live", "safe": False, "sample_body": {"server": "<name>"}, "description": "Fetch live nvidia-smi GPU telemetry & active CUDA processes via agent."},
        {"category": "Network & Diagnostics", "method": "GET", "url": "/server_monitor/api/crashes", "safe": True, "description": "Detected outages & unexpected reboots with post-mortem cause/culprit."},
        {"category": "Network & Diagnostics", "method": "GET", "url": "/server_monitor/api/server_crash_analysis?server=<name>", "safe": True, "description": "Recorded or live crash analysis report for a host."},

        {"category": "Users & Security", "method": "GET", "url": "/server_monitor/api/user_tracking", "safe": True, "description": "Cross-server SSH user login tracking by client IP."},
        {"category": "Users & Security", "method": "POST", "url": "/server_monitor/api/user_services", "safe": False, "sample_body": {"server": "<name>", "username": "sac"}, "description": "Active processes spawned by connected SSH users."},
        {"category": "Users & Security", "method": "POST", "url": "/server_monitor/api/kick_ssh", "safe": False, "sample_body": {"server": "<name>", "client_ip": "192.168.1.10"}, "description": "Terminate SSH sessions for a client IP on a server."},

        {"category": "View Presets", "method": "GET", "url": "/server_monitor/api/presets", "safe": True, "description": "List view presets belonging to the current user (X-Preset-Owner / sm_owner)."},
        {"category": "View Presets", "method": "POST", "url": "/server_monitor/api/presets", "safe": False, "sample_body": {"name": "Production Cluster", "server_ids": ["<agent_id>"], "sections": ["dashboard", "mounts"], "landing_page": "overview"}, "description": "Create a user-scoped view preset with selected servers, sections, and landing view."},

        {"category": "Power Control & Audit", "method": "GET", "url": "/server_monitor/api/power/config", "safe": True, "description": "Get configured Power Control admin ID."},
        {"category": "Power Control & Audit", "method": "POST", "url": "/server_monitor/api/power/execute", "safe": False, "sample_body": {"agent_ids": ["<agent_id>"], "action": "reboot", "admin_id": "admin", "admin_password": ""}, "description": "Authenticated single/multi-server reboot or shutdown (requires admin_id + admin_password)."},
        {"category": "Power Control & Audit", "method": "GET", "url": "/server_monitor/api/audit_logs?limit=50", "safe": True, "description": "Inspect portal audit trail (power actions, agent OTA, mounts, services, settings)."},

        {"category": "Archives", "method": "GET", "url": "/server_monitor/api/archive/summary", "safe": True, "description": "Archive + live DB date range, file count, DB size, and record counts."},
        {"category": "Archives", "method": "GET", "url": "/server_monitor/api/archive/view?days=7", "safe": True, "description": "View decoded records across live DB + binary archives."},
        {"category": "Archives", "method": "POST", "url": "/server_monitor/api/archive/run", "safe": False, "sample_body": {"metric_days": 3, "alert_days": 30}, "description": "Trigger archival run moving older DB records into monthly compressed chunks."},
        {"category": "Archives", "method": "POST", "url": "/server_monitor/api/archive/compact", "safe": False, "sample_body": {}, "description": "Run WAL checkpoint + SQLite VACUUM to reclaim freed disk pages."},
        {"category": "Archives", "method": "GET", "url": "/server_monitor/api/archive/export/csv?days=7", "safe": True, "description": "Download CSV or ZIP archive export across live DB + binary archives."},

        {"category": "Digital Twin 3D", "method": "GET", "url": "/server_monitor/api/digital-twin", "safe": True, "description": "Fetch full rooms/racks/assets/topology digital twin inventory."},
    ]
    payload = {"title": "Agent-Based Server Monitor API", "base_url": base_url, "total_servers": len(agents), "endpoints": endpoints}
    sample_hosts = [
        {
            "id": a.id,
            "name": a.name,
            "ip": a.ip or "",
            "room": a.room_number or "",
            "registered": bool(a.registered),
        }
        for a in agents if not a.hidden
    ]
    payload = {
        "title": "Agent-Based Server Monitor API",
        "base_url": base_url,
        "total_servers": len(agents),
        "total_endpoints": len(endpoints),
        "endpoints": endpoints,
        "hosts": sample_hosts,
    }
    if fmt == "json":
        return jsonify(payload)
    html = """<!doctype html><html><head><meta charset="utf-8"><title>{{d.title}}</title>
    <style>body{font-family:system-ui,sans-serif;background:#0b1120;color:#e2e8f0;padding:32px;max-width:1100px;margin:auto}
    h1{margin-bottom:8px} .sub{color:#94a3b8;margin-bottom:24px} .card{background:#111827;border:1px solid #1f2937;border-radius:10px;padding:14px 18px;margin-bottom:10px}
    .m{display:inline-block;padding:2px 8px;border-radius:5px;font-weight:700;font-size:12px;margin-right:8px}
    .GET{background:#064e3b;color:#6ee7b7}.POST{background:#78350f;color:#fcd34d}
    code{color:#93c5fd;font-size:13px} .cat{font-size:11px;color:#a5b4fc;text-transform:uppercase;margin-bottom:4px}
    p{margin:6px 0 0;color:#94a3b8;font-size:13px}</style></head><body>
    <h1>{{d.title}}</h1><div class="sub">Base URL: <code>{{d.base_url}}</code> · Registered/Provisioned Agents: {{d.total_servers}} · <a href="?format=json" style="color:#67e8f9">JSON</a></div>
    {% for e in d.endpoints %}<div class="card"><div class="cat">{{e.category}}</div><span class="m {{e.method}}">{{e.method}}</span><code>{{e.url}}</code><p>{{e.description}}</p></div>{% endfor %}
    </body></html>"""
    return render_template_string(html, d=payload)


    bootstrap_json = json.dumps(payload).replace("</", "<\\/")
    html = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>API Explorer — Server Monitor</title>
<style>
:root{--bg:#060a14;--bg2:#0d1322;--card:#11192c;--card2:#162038;--border:rgba(148,163,184,.16);--text:#f1f5f9;--muted:#94a3b8;--accent:#667eea;--cyan:#22d3ee;--ok:#10b981;--warn:#f59e0b;--err:#ef4444;--mono:'JetBrains Mono',ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(circle at 12% 0%,rgba(102,126,234,.12),transparent 42%),radial-gradient(circle at 88% 10%,rgba(34,211,238,.09),transparent 38%),var(--bg);color:var(--text);font-family:Inter,system-ui,-apple-system,sans-serif;height:100vh;display:flex;flex-direction:column;overflow:hidden}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:12px 20px;background:rgba(13,19,34,.9);backdrop-filter:blur(12px);border-bottom:1px solid var(--border);flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:12px}
.logo{width:38px;height:38px;border-radius:11px;display:grid;place-items:center;background:linear-gradient(135deg,rgba(102,126,234,.25),rgba(34,211,238,.2));border:1px solid rgba(102,126,234,.45);color:#7dd3fc;font-weight:900;font-size:15px}
.brand h1{margin:0;font-size:17px;font-weight:800;letter-spacing:-.01em}
.sub{font-size:12px;color:var(--muted);display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:2px}
.top-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;background:rgba(148,163,184,.1);border:1px solid var(--border);color:#cbd5e1}
.pill.get{color:#34d399;border-color:rgba(16,185,129,.35);background:rgba(16,185,129,.1)}
.pill.post{color:#fbbf24;border-color:rgba(245,158,11,.35);background:rgba(245,158,11,.1)}
.btn{border:1px solid var(--border);background:var(--card2);color:var(--text);padding:7px 12px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;gap:6px;transition:all .15s}
.btn:hover{border-color:var(--accent);transform:translateY(-1px)}
.btn-primary{background:linear-gradient(135deg,#667eea,#0891b2);border-color:transparent;color:#fff}
.btn-primary:hover{filter:brightness(1.08)}
.btn:disabled{opacity:.55;cursor:not-allowed;transform:none}
.ctx-select{background:var(--bg2);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:6px 10px;font-size:12px;outline:none}
.layout{flex:1;min-height:0;display:grid;grid-template-columns:390px 1fr}
.sidebar{border-right:1px solid var(--border);background:rgba(13,19,34,.7);display:flex;flex-direction:column;min-height:0}
.sb-tools{padding:12px;border-bottom:1px solid var(--border);display:flex;flex-direction:column;gap:8px}
.search{width:100%;padding:8px 11px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:12.5px;outline:none}
.search:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(102,126,234,.18)}
.mfilters{display:flex;gap:5px;flex-wrap:wrap}
.mf{padding:3px 9px;border-radius:6px;font-size:11px;font-weight:700;background:var(--card);border:1px solid var(--border);color:var(--muted);cursor:pointer}
.mf.active{background:rgba(102,126,234,.22);border-color:var(--accent);color:#fff}
.ep-list{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:12px}
.cat-head{display:flex;justify-content:space-between;align-items:center;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.07em;color:#a5b4fc;padding:2px 6px 5px}
.ep-btn{width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:8px;padding:7px 9px;display:flex;align-items:center;gap:8px;color:var(--text);cursor:pointer;transition:all .12s;margin-bottom:2px}
.ep-btn:hover{background:rgba(255,255,255,.04);border-color:rgba(148,163,184,.12)}
.ep-btn.active{background:rgba(102,126,234,.17);border-color:rgba(102,126,234,.55)}
.mb{font-size:9.5px;font-weight:800;padding:2px 6px;border-radius:5px;min-width:44px;text-align:center;flex-shrink:0}
.mb.GET{background:rgba(16,185,129,.18);color:#34d399}
.mb.POST{background:rgba(245,158,11,.18);color:#fbbf24}
.mb.PUT{background:rgba(6,182,212,.18);color:#22d3ee}
.mb.DELETE{background:rgba(239,68,68,.18);color:#f87171}
.ep-path{font-family:var(--mono);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.safe-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
.safe-dot.ok{background:var(--ok)}
.safe-dot.mut{background:var(--warn)}
.main{overflow-y:auto;padding:20px 24px;display:flex;flex-direction:column;gap:14px;min-width:0}
.detail-card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px 18px}
.detail-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.detail-url{font-family:var(--mono);font-size:14px;color:#93c5fd;word-break:break-all;font-weight:700}
.detail-desc{margin:8px 0 0;color:#cbd5e1;font-size:13px;line-height:1.5}
.req-row{display:flex;gap:8px;align-items:center;margin-top:12px}
.req-row select{background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 10px;font-weight:800;font-size:12px}
.req-row input{flex:1;min-width:0;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 12px;font-family:var(--mono);font-size:12.5px}
textarea.body-ed{width:100%;min-height:110px;margin-top:8px;background:var(--bg);color:#e2e8f0;border:1px solid var(--border);border-radius:8px;padding:10px;font-family:var(--mono);font-size:12px;resize:vertical}
.res-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
pre.res-pre{margin:10px 0 0;background:#040710;border:1px solid var(--border);border-radius:10px;padding:14px;font-family:var(--mono);font-size:12px;line-height:1.5;max-height:460px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.jk{color:#93c5fd}.js{color:#86efac}.jn{color:#fcd34d}.jb{color:#c084fc}.jnull{color:#94a3b8}
.hist-strip{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.hchip{font-family:var(--mono);font-size:11px;padding:3px 8px;border-radius:6px;border:1px solid var(--border);background:var(--bg2);color:#cbd5e1;cursor:pointer}
.hchip:hover{border-color:var(--accent)}
.toast{position:fixed;bottom:18px;right:20px;background:#0f172a;border:1px solid rgba(56,189,248,.45);color:#f8fafc;padding:8px 14px;border-radius:9px;font-size:12px;opacity:0;pointer-events:none;transition:opacity .2s}
.toast.show{opacity:1}
@media(max-width:920px){body{height:auto;overflow:auto}.layout{grid-template-columns:1fr}.sidebar{max-height:320px;border-right:none;border-bottom:1px solid var(--border)}}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <div class="logo">&lt;/&gt;</div>
    <div>
      <h1 id="api-title">API Explorer</h1>
      <div class="sub" id="api-sub">Loading…</div>
    </div>
  </div>
  <div class="top-actions">
    <label style="font-size:11.5px;color:var(--muted);display:flex;align-items:center;gap:6px">
      Host Context:
      <select id="ctx-host" class="ctx-select"></select>
    </label>
    <button type="button" class="btn btn-primary" id="run-suite-btn">Run Safe Smoke Suite</button>
    <a class="btn" href="?format=json" target="_blank">Raw JSON</a>
    <a class="btn" href="/server_monitor/">Dashboard</a>
  </div>
</header>
<div class="layout">
  <aside class="sidebar">
    <div class="sb-tools">
      <input type="text" id="q" class="search" placeholder="Filter endpoints, categories, paths..." autocomplete="off">
      <div class="mfilters" id="mfilters">
        <button type="button" class="mf active" data-m="ALL">ALL</button>
        <button type="button" class="mf" data-m="GET">GET</button>
        <button type="button" class="mf" data-m="POST">POST</button>
        <button type="button" class="mf" data-m="PUT">PUT</button>
        <button type="button" class="mf" data-m="DELETE">DELETE</button>
      </div>
    </div>
    <div class="ep-list" id="ep-list"></div>
  </aside>
  <main class="main">
    <section class="detail-card">
      <div class="detail-top">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="pill" id="d-cat">Category</span>
            <span class="mb GET" id="d-method-pill">GET</span>
            <span class="detail-url" id="d-url">/server_monitor/api/status</span>
          </div>
          <p class="detail-desc" id="d-desc"></p>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="btn" id="copy-url-btn">Copy URL</button>
          <button type="button" class="btn" id="copy-curl-btn">Copy cURL</button>
        </div>
      </div>
      <div class="req-row">
        <select id="r-method"><option>GET</option><option>POST</option><option>PUT</option><option>DELETE</option></select>
        <input type="text" id="r-url" spellcheck="false" placeholder="/server_monitor/api/status">
        <button type="button" class="btn btn-primary" id="send-btn" title="Shortcut: Ctrl/Cmd + Enter">Send Request</button>
      </div>
      <div id="body-box" style="display:none;margin-top:10px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span style="font-size:11px;font-weight:700;color:var(--muted);text-transform:uppercase">JSON Request Body</span>
          <button type="button" class="btn" style="padding:3px 8px;font-size:11px" id="fmt-body-btn">Format JSON</button>
        </div>
        <textarea id="r-body" class="body-ed" spellcheck="false"></textarea>
      </div>
      <div class="hist-strip" id="hist-strip"></div>
    </section>
    <section class="detail-card">
      <div class="res-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="font-size:12.5px;text-transform:uppercase;letter-spacing:.05em;color:#cbd5e1">Live Response</strong>
          <span id="res-meta" style="display:inline-flex;gap:6px;align-items:center;font-size:11.5px;color:var(--muted)">Ready</span>
        </div>
        <button type="button" class="btn" id="copy-res-btn">Copy Response</button>
      </div>
      <pre id="res-out" class="res-pre">Select any endpoint on the left and click "Send Request" (or Ctrl/Cmd + Enter).</pre>
    </section>
  </main>
</div>
<div class="toast" id="toast"></div>
<script id="api-bootstrap" type="application/json">__API_BOOTSTRAP_JSON__</script>
<script>
(function(){
  const DATA = JSON.parse(document.getElementById("api-bootstrap").textContent || "{}");
  const EPS = DATA.endpoints || [];
  const HOSTS = DATA.hosts || [];
  const PREFIX = location.pathname.startsWith("/server_monitor") ? "/server_monitor" : "";
  let selIdx = 0, methodFilter = "ALL", lastRaw = "", reqHist = [];

  const $ = id => document.getElementById(id);
  const esc = s => String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  const toast = msg => { const el=$("toast"); el.textContent=msg; el.classList.add("show"); clearTimeout(window._tt); window._tt=setTimeout(()=>el.classList.remove("show"),1800); };
  const routeUrl = u => String(u||"").replace(/^\/server_monitor/, PREFIX);

  function hlJson(str){
    const safe = String(str||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    return safe.replace(/("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g, m => {
      let c = "jn";
      if(/^"/.test(m)) c = /:$/.test(m) ? "jk" : "js";
      else if(/true|false/.test(m)) c = "jb";
      else if(/null/.test(m)) c = "jnull";
      return `<span class="${c}">${m}</span>`;
    });
  }

  function ctx(){
    const idx = parseInt($("ctx-host").value || "0", 10);
    const h1 = HOSTS[idx] || { id: "agent_id", name: "server1" };
    const h2 = HOSTS[idx === 0 ? 1 : 0] || h1;
    return { id: h1.id, name: h1.name, name2: h2.name };
  }

  function fillPlaceholders(s){
    const c = ctx();
    return routeUrl(String(s||"")
      .replace(/<agent_id>/g, encodeURIComponent(c.id))
      .replace(/<name1>/g, encodeURIComponent(c.name))
      .replace(/<name2>/g, encodeURIComponent(c.name2))
      .replace(/<name>/g, encodeURIComponent(c.name)));
  }

  function fillBodyPlaceholders(obj){
    const c = ctx();
    return JSON.stringify(obj, null, 2)
      .replace(/<agent_id>/g, c.id)
      .replace(/<name1>/g, c.name)
      .replace(/<name2>/g, c.name2)
      .replace(/<name>/g, c.name);
  }

  function renderHeader(){
    $("api-title").textContent = DATA.title || "API Explorer";
    const getC = EPS.filter(e=>e.method==="GET").length;
    const postC = EPS.length - getC;
    $("api-sub").innerHTML = `<span>Base: <code>${esc(DATA.base_url)}</code></span><span class="pill">${EPS.length} Endpoints</span><span class="pill get">${getC} GET</span><span class="pill post">${postC} WRITE</span><span class="pill">${DATA.total_servers||0} Hosts</span>`;
    $("ctx-host").innerHTML = HOSTS.length
      ? HOSTS.map((h,i)=>`<option value="${i}">${esc(h.name)} (${esc(h.ip)})</option>`).join("")
      : `<option value="0">Default Context</option>`;
    const dashLink = document.querySelector('a[href="/server_monitor/"]');
    if(dashLink) dashLink.href = (PREFIX || "") + "/";
  }

  function renderList(){
    const q = ($("q").value||"").trim().toLowerCase();
    const groups = {};
    EPS.forEach((e, idx)=>{
      if(methodFilter !== "ALL" && e.method !== methodFilter) return;
      const hay = `${e.category} ${e.method} ${e.url} ${e.description}`.toLowerCase();
      if(q && !hay.includes(q)) return;
      (groups[e.category||"General"] = groups[e.category||"General"] || []).push({e, idx});
    });
    const cats = Object.keys(groups);
    if(!cats.length){ $("ep-list").innerHTML = `<div style="padding:16px;color:var(--muted);font-size:12px">No endpoints match filter.</div>`; return; }
    $("ep-list").innerHTML = cats.map(c=>`
      <div>
        <div class="cat-head"><span>${esc(c)}</span><span>${groups[c].length}</span></div>
        ${groups[c].map(({e, idx})=>`
          <button type="button" class="ep-btn ${idx===selIdx?"active":""}" data-idx="${idx}">
            <span class="mb ${esc(e.method)}">${esc(e.method)}</span>
            <span class="ep-path">${esc(e.url.replace(/^\/server_monitor/,""))}</span>
            <span class="safe-dot ${e.safe!==false?"ok":"mut"}" title="${e.safe!==false?"Safe read/probe":"Mutating action"}"></span>
          </button>`).join("")}
      </div>`).join("");
    $("ep-list").querySelectorAll(".ep-btn").forEach(b=>b.addEventListener("click",()=>selectEp(parseInt(b.dataset.idx,10))));
  }

  function selectEp(idx){
    selIdx = idx;
    const e = EPS[idx]; if(!e) return;
    renderList();
    $("d-cat").textContent = e.category || "API";
    $("d-method-pill").textContent = e.method;
    $("d-method-pill").className = "mb " + e.method;
    const resolved = fillPlaceholders(e.url);
    $("d-url").textContent = resolved;
    $("d-desc").textContent = e.description || "";
    $("r-method").value = e.method;
    $("r-url").value = resolved;
    const showBody = e.method === "POST" || e.method === "PUT";
    $("body-box").style.display = showBody ? "block" : "none";
    $("r-body").value = showBody ? fillBodyPlaceholders(e.sample_body || { server: ctx().name }) : "";
  }

  async function sendReq(){
    const m = $("r-method").value.toUpperCase();
    const u = ($("r-url").value||"").trim();
    if(!u) return;
    const opts = { method: m, cache: "no-store", headers: {} };
    if(m === "POST" || m === "PUT"){
      const raw = ($("r-body").value||"").trim();
      if(raw){
        try { JSON.parse(raw); } catch(err){ $("res-out").textContent = "Invalid JSON body: " + err.message; return; }
        opts.headers["Content-Type"] = "application/json";
        opts.body = raw;
      }
    }
    $("send-btn").disabled = true;
    $("res-meta").innerHTML = `<span class="pill">Sending…</span>`;
    const t0 = performance.now();
    try{
      const r = await fetch(u, opts);
      const ms = Math.round(performance.now() - t0);
      const txt = await r.text();
      lastRaw = txt;
      const kb = (txt.length / 1024).toFixed(1);
      const ok = r.ok;
      $("res-meta").innerHTML = `<span class="pill ${ok?"get":"post"}" style="${ok?"":"color:#f87171;border-color:rgba(239,68,68,.4)"}">HTTP ${r.status}</span><span class="pill">${ms} ms</span><span class="pill">${kb} KB</span>`;
      try{
        const pretty = JSON.stringify(JSON.parse(txt), null, 2);
        lastRaw = pretty;
        $("res-out").innerHTML = hlJson(pretty.slice(0, 80000));
      }catch(_){
        $("res-out").textContent = txt.slice(0, 80000);
      }
      reqHist = [{ m, u, status: r.status, ms }, ...reqHist.filter(x=>x.u!==u||x.m!==m)].slice(0, 8);
      $("hist-strip").innerHTML = reqHist.map((h,i)=>`<button type="button" class="hchip" data-hi="${i}">${esc(h.m)} ${esc(h.u.replace(/^\/server_monitor/,""))} · ${h.status} (${h.ms}ms)</button>`).join("");
      $("hist-strip").querySelectorAll(".hchip").forEach(ch=>ch.addEventListener("click",()=>{
        const item = reqHist[parseInt(ch.dataset.hi,10)];
        if(item){ $("r-method").value=item.m; $("r-url").value=item.u; $("body-box").style.display=(item.m==="POST"||item.m==="PUT")?"block":"none"; }
      }));
    }catch(err){
      $("res-meta").innerHTML = `<span class="pill" style="color:#f87171">ERROR</span>`;
      $("res-out").textContent = String(err);
    }finally{ $("send-btn").disabled = false; }
  }

  $("run-suite-btn").addEventListener("click", async ()=>{
    const safeEps = EPS.filter(e => e.safe && e.method === "GET" && !e.url.includes("<cmd_id>") && !e.url.includes("export/csv") && (HOSTS.length || !e.url.includes("<agent_id>")));
    $("run-suite-btn").disabled = true;
    $("res-meta").innerHTML = `<span class="pill">Running ${safeEps.length} safe GET endpoints…</span>`;
    let pass = 0; const lines = []; const tAll = performance.now();
    for(const e of safeEps){
      const u = fillPlaceholders(e.url);
      const t0 = performance.now();
      try{
        const r = await fetch(u, { cache: "no-store" });
        const ms = Math.round(performance.now() - t0);
        if(r.ok) pass++;
        lines.push(`${r.ok?"[PASS]":"[FAIL]"} HTTP ${r.status} (${ms}ms) GET ${u}`);
      }catch(err){ lines.push(`[FAIL] ERROR GET ${u} — ${err.message}`); }
    }
    const tot = Math.round(performance.now() - tAll);
    lastRaw = lines.join("\n");
    $("res-meta").innerHTML = `<span class="pill ${pass===safeEps.length?"get":"post"}">${pass}/${safeEps.length} PASSED</span><span class="pill">${tot} ms</span>`;
    $("res-out").textContent = `Safe GET Smoke Suite: ${pass}/${safeEps.length} passed in ${tot} ms\n` + "─".repeat(68) + "\n" + lastRaw;
    $("run-suite-btn").disabled = false;
  });

  $("q").addEventListener("input", renderList);
  $("ctx-host").addEventListener("change", ()=>selectEp(selIdx));
  $("r-method").addEventListener("change", ()=>{ $("body-box").style.display = ($("r-method").value==="POST"||$("r-method").value==="PUT")?"block":"none"; });
  $("mfilters").querySelectorAll(".mf").forEach(b=>b.addEventListener("click",()=>{
    methodFilter = b.dataset.m;
    $("mfilters").querySelectorAll(".mf").forEach(x=>x.classList.toggle("active", x===b));
    renderList();
  }));
  $("send-btn").addEventListener("click", sendReq);
  $("r-url").addEventListener("keydown", e=>{ if((e.ctrlKey||e.metaKey)&&e.key==="Enter") sendReq(); });
  $("r-body").addEventListener("keydown", e=>{ if((e.ctrlKey||e.metaKey)&&e.key==="Enter") sendReq(); });
  $("fmt-body-btn").addEventListener("click", ()=>{ try{ $("r-body").value=JSON.stringify(JSON.parse($("r-body").value||"{}"),null,2); toast("JSON formatted"); }catch(e){ toast("Invalid JSON: "+e.message); } });
  $("copy-url-btn").addEventListener("click", ()=>{ navigator.clipboard?.writeText(location.origin + $("r-url").value); toast("Full URL copied"); });
  $("copy-curl-btn").addEventListener("click", ()=>{
    const m = $("r-method").value, u = location.origin + $("r-url").value, b = ($("r-body").value||"").trim();
    const cmd = (m==="POST"||m==="PUT") && b ? `curl -X ${m} -H 'Content-Type: application/json' -d '${b.replace(/'/g,"'\\''")}' '${u}'` : `curl -X ${m} '${u}'`;
    navigator.clipboard?.writeText(cmd); toast("cURL command copied");
  });
  $("copy-res-btn").addEventListener("click", ()=>{ navigator.clipboard?.writeText(lastRaw || $("res-out").textContent); toast("Response copied"); });

  renderHeader();
  renderList();
  if(EPS.length) selectEp(0);
})();
</script>
</body>
</html>"""
    return Response(html.replace("__API_BOOTSTRAP_JSON__", bootstrap_json), mimetype="text/html")


# ═══════════════════════════════════════════════════════════
#  3D DIGITAL TWIN PROXY (Rooms, Racks, Assets & Cable Topology)
# ═══════════════════════════════════════════════════════════

def _fetch_json_url(url, timeout=2.5):
    import urllib.request
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "ServerMonitor-DigitalTwin/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


@agent_bp.route("/api/digital-twin", methods=["GET"])
def get_digital_twin():
    force = str(request.args.get("refresh", "")).lower() in ("1", "true", "yes")
    now_mono = time.monotonic()
    if not force and _DIGITAL_TWIN_CACHE["data"] is not None and (now_mono - _DIGITAL_TWIN_CACHE["ts"]) < 30.0:
        return jsonify(_DIGITAL_TWIN_CACHE["data"])

    from concurrent.futures import ThreadPoolExecutor

    endpoints = {
        "digital_twin": f"{_DIGITAL_TWIN_BASE}/api/locations/digital-twin",
        "locations": f"{_DIGITAL_TWIN_BASE}/api/locations",
        "assets": f"{_DIGITAL_TWIN_BASE}/api/assets?page=1&size=2000",
        "topology": f"{_DIGITAL_TWIN_BASE}/api/topology",
    }
    results = {}
    errors = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        futs = {k: pool.submit(_fetch_json_url, u, 2.5) for k, u in endpoints.items()}
        for k, f in futs.items():
            try:
                results[k] = f.result()
            except Exception as exc:
                errors[k] = str(exc)

    if not results.get("digital_twin") and not results.get("assets"):
        if _DIGITAL_TWIN_CACHE["data"] is not None:
            return jsonify(_DIGITAL_TWIN_CACHE["data"])
        return jsonify({"success": False, "error": "Digital Twin API unreachable", "errors": errors, "source": _DIGITAL_TWIN_BASE}), 502

    assets_payload = results.get("assets") or {}
    assets_list = assets_payload.get("data", []) if isinstance(assets_payload, dict) else (assets_payload if isinstance(assets_payload, list) else [])
    assets_by_id = {}
    for a in assets_list:
        if isinstance(a, dict) and a.get("id") is not None:
            assets_by_id[str(a["id"])] = a

    payload = {
        "success": True,
        "source": _DIGITAL_TWIN_BASE,
        "digital_twin": results.get("digital_twin") or {"rooms": {}},
        "locations": results.get("locations") or [],
        "topology": results.get("topology") or [],
        "assets_total": len(assets_list),
        "assets_by_id": assets_by_id,
        "errors": errors,
    }
    _DIGITAL_TWIN_CACHE["ts"] = now_mono
    _DIGITAL_TWIN_CACHE["data"] = payload
    return jsonify(payload)


# ═══════════════════════════════════════════════════════════
#  SERVICE STACKS & APPLICATION DISCOVERY (Web/DB/Infra/WSGI/Flask/Django)
# ═══════════════════════════════════════════════════════════

@agent_bp.route("/api/service-stacks", methods=["GET"])
def get_service_stacks():
    force = str(request.args.get("refresh", "")).lower() in ("1", "true", "yes")
    now_mono = time.monotonic()
    srv_filter = (request.args.get("server") or "").strip().lower()
    cat_filter = (request.args.get("category") or "").strip().lower()
    svc_filter = (request.args.get("service") or "").strip().lower()

    use_cache = not (force or srv_filter or cat_filter or svc_filter)
    if use_cache and _SERVICE_STACKS_CACHE["data"] is not None and (now_mono - _SERVICE_STACKS_CACHE["ts"]) < _FAST_CACHE_TTL_SEC:
        return jsonify(_SERVICE_STACKS_CACHE["data"])

    try:
        agents = Agent.query.filter_by(hidden=False).all()
        now = _utcnow()
        target_sha = _agent_script_sha256()
        rows = []
        ota_outdated = []

        for a in agents:
            if not a.registered:
                continue
            online = _is_agent_online(a, now)
            if srv_filter and a.id.lower() != srv_filter and (a.name or "").lower() != srv_filter and (a.ip or "").lower() != srv_filter:
                continue
            if online and target_sha and a.agent_hash != target_sha:
                ota_outdated.append(a.name)
            m = _latest_payload_for_agent(a.id)
            rows.append({
                "agent_id": a.id,
                "name": a.name,
                "ip": a.ip,
                "group": a.group or "default",
                "room_number": a.room_number or "",
                "rack_number": a.rack_number or "",
                "status": "online" if online else "offline",
                "agent_version": a.agent_version or "2.0.0",
                "metrics": m,
            })

        inv = build_fleet_service_inventory(rows)
        if cat_filter:
            inv["services_index"] = [s for s in inv["services_index"] if s["category"] == cat_filter]
        if svc_filter:
            inv["services_index"] = [s for s in inv["services_index"] if s["service_key"] == svc_filter or svc_filter in s["service_name"].lower()]

        inv["ota_target_sha"] = target_sha
        inv["ota_outdated_servers"] = sorted(ota_outdated)
        inv["ota_outdated_count"] = len(ota_outdated)
        inv["timestamp"] = now.isoformat()

        if use_cache:
            _SERVICE_STACKS_CACHE["ts"] = now_mono
            _SERVICE_STACKS_CACHE["data"] = inv
        return jsonify(inv)
    except Exception as exc:
        db.session.rollback()
        return jsonify({"error": str(exc), "services_index": [], "servers": []}), 500


@agent_bp.route("/api/servers/<agent_id>/service-stacks", methods=["GET"])
def get_server_service_stacks(agent_id):
    ag = _find_agent(agent_id)
    if not ag:
        return jsonify({"error": "Server not found"}), 404
    m = _latest_payload_for_agent(ag.id)
    stacks, deep = classify_server_stacks(m)
    return jsonify({
        "agent_id": ag.id,
        "server_name": ag.name,
        "ip": ag.ip,
        "status": "online" if _is_agent_online(ag) else "offline",
        "deep_scanned": deep,
        "stacks": stacks,
        "count": len(stacks),
    })


@agent_bp.route("/api/service-stacks/scan", methods=["POST"])
def trigger_service_stack_scan():
    data = request.get_json(silent=True) or {}
    srv = (data.get("server") or "ALL").strip()
    push_ota = bool(data.get("push_ota", True))
    now = _utcnow()
    target_sha = _agent_script_sha256()

    if srv and srv.upper() != "ALL":
        ag = _find_agent(srv)
        if not ag:
            return jsonify({"success": False, "error": f"Server '{srv}' not found"}), 404
        if not _is_agent_online(ag, now):
            return jsonify({"success": False, "error": f"Server '{ag.name}' is offline"}), 503
        if push_ota and target_sha and ag.agent_hash != target_sha:
            _queue_command(ag, "update_agent", {"script_sha256": target_sha}, track_result=True)
            return jsonify({
                "success": True,
                "mode": "ota_queued",
                "message": f"Queued OTA update on {ag.name}; fresh stack scan follows automatically.",
                "scanned": [],
                "ota_queued": [ag.name],
            })
        res, err, code = _dispatch_and_wait(ag, "service_stack_scan", timeout=14.0)
        if err:
            return jsonify({"success": False, "error": err}), code
        cmd_res = (res or {}).get("result") or {}
        if isinstance(cmd_res.get("service_stacks"), list):
            with _LATEST_METRICS_LOCK:
                cur_m = _LATEST_METRICS_MEM.get(ag.id)
                if isinstance(cur_m, dict):
                    cur_m = dict(cur_m)
                    cur_m["service_stacks"] = cmd_res["service_stacks"]
                    _LATEST_METRICS_MEM[ag.id] = cur_m
            _STATUS_CACHE["ts"] = 0.0
            _SERVICE_STACKS_CACHE["ts"] = 0.0
        stacks, deep = classify_server_stacks({"service_stacks": cmd_res.get("service_stacks", [])})
        return jsonify({
            "success": True,
            "mode": "completed",
            "server": ag.name,
            "deep_scanned": deep,
            "stacks": stacks,
            "count": len(stacks),
        })

    agents = Agent.query.filter_by(hidden=False, registered=True, enabled=True).all()
    scanned = []
    ota_queued = []
    for ag in agents:
        if not _is_agent_online(ag, now):
            continue
        if push_ota and target_sha and ag.agent_hash != target_sha:
            _queue_command(ag, "update_agent", {"script_sha256": target_sha}, track_result=True)
            ota_queued.append(ag.name)
        else:
            _queue_command(ag, "service_stack_scan", track_result=False)
            scanned.append(ag.name)

    _SERVICE_STACKS_CACHE["ts"] = 0.0
    _STATUS_CACHE["ts"] = 0.0
    return jsonify({
        "success": True,
        "mode": "fleet_dispatched",
        "scanned": scanned,
        "ota_queued": ota_queued,
        "scanned_count": len(scanned),
        "ota_count": len(ota_queued),
    })


@agent_bp.route("/api/app-service-alerts/clear", methods=["POST"])
def clear_app_service_alert_baseline():
    """Dismiss an unexpected-stop RIDAM/GeoEntity alert when a service was intentionally retired."""
    body = request.get_json(silent=True) or {}
    agent_id = str(body.get("agent_id") or "").strip()
    server_name = str(body.get("server") or "").strip()
    baseline_key = body.get("baseline_key")
    if not agent_id and server_name:
        ag = Agent.query.filter_by(name=server_name).first()
        if ag:
            agent_id = ag.id
    if not agent_id:
        return jsonify({"success": False, "error": "agent_id or server is required"}), 400
    removed = clear_app_baseline_entry(agent_id, baseline_key=baseline_key)
    _STATUS_CACHE["ts"] = 0.0
    _ALERTS_CACHE["ts"] = 0.0
    _SERVICE_STACKS_CACHE["ts"] = 0.0
    return jsonify({
        "success": True,
        "agent_id": agent_id,
        "baseline_key": baseline_key,
        "removed": removed,
    })


# ═══════════════════════════════════════════════════════════
#  HELPERS
# ═══════════════════════════════════════════════════════════

def _sto_status(pct):
    try:
        val = float(pct or 0)
    except (TypeError, ValueError):
        val = 0.0
    if val >= 90:
        return "critical"
    if val >= 75:
        return "warning"
    if val >= 50:
        return "moderate"
    return "normal"


def _fmt_uptime(sec):
    if not sec:
        return "Unknown"
    s = int(sec)
    d, s = divmod(s, 86400)
    h, s = divmod(s, 3600)
    m, s = divmod(s, 60)
    parts = []
    if d:
        parts.append(f"{d}d")
    if h:
        parts.append(f"{h}h")
    if m:
        parts.append(f"{m}m")
    if not parts:
        parts.append(f"{s}s")
    return " ".join(parts)
