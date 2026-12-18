"""
mount_portal.py — Central Mounts Analysis Portal logic (adapted from Project 2 for Agent-Based Server Monitor).
Maintains ExpectedMount, MountTelemetry, OperationLog, and exports data/centralized_state.json.
"""
import json
import os
import threading
import time
from datetime import datetime, timezone

from extensions import db, get_central_json_path, get_data_root
from models import Agent, ExpectedMount, MountTelemetry, OperationLog

DATA_DIR = get_data_root()
CENTRAL_JSON_PATH = get_central_json_path()
_EXPORT_LOCK = threading.Lock()
_LAST_EXPORT_MONO = 0.0
_EXPORT_MIN_INTERVAL_SEC = 15.0


def _utcnow():
    return datetime.now(timezone.utc)


def _as_utc(dt):
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _parse_iso(val):
    if not val:
        return _utcnow()
    if isinstance(val, datetime):
        return _as_utc(val)
    try:
        s = str(val).replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        return _as_utc(dt)
    except Exception:
        return _utcnow()


def _format_fstab_entry(device, mount_point, fs_type, options, raw_entry=None):
    """Return verbatim /etc/fstab entry when available, or reconstruct from parsed columns."""
    raw = str(raw_entry or "").strip()
    if raw:
        return raw
    dev = str(device or "").strip()
    mp = str(mount_point or "").strip()
    if not dev or not mp:
        return None
    fst = str(fs_type or "auto").strip() or "auto"
    opts = str(options or "defaults").strip() or "defaults"
    return f"{dev} {mp} {fst} {opts} 0 0"


def log_operation(agent_id, server_name, action, target, status, details):
    db.session.add(OperationLog(
        timestamp=_utcnow(),
        agent_id=agent_id,
        server_name=server_name,
        action=action,
        target=target,
        status=status,
        details=str(details or "")[:1000],
    ))
    db.session.commit()


def upsert_mount_analysis(agent: Agent, mounts_report: dict, export_json: bool = False):
    """Persist expected_mounts and mount_telemetry reported by an agent."""
    if not mounts_report or not isinstance(mounts_report, dict):
        return
    now = _utcnow()

    expected_list = mounts_report.get("expected_mounts")
    if isinstance(expected_list, list):
        ExpectedMount.query.filter_by(agent_id=agent.id).delete(synchronize_session=False)
        for m in expected_list:
            mp = m.get("mount_point")
            if not mp:
                continue
            db.session.add(ExpectedMount(
                agent_id=agent.id,
                server_name=agent.name,
                device=m.get("device", ""),
                mount_point=mp,
                fs_type=m.get("fs_type", "unknown"),
                options=m.get("options", "defaults"),
                fstab_entry=_format_fstab_entry(
                    m.get("device"), mp, m.get("fs_type"), m.get("options"), m.get("fstab_entry")
                ),
                is_network=bool(m.get("is_network", True)),
                updated_at=now,
            ))
        agent.last_fstab_scan = now

    mounts_list = mounts_report.get("mounts")
    if isinstance(mounts_list, list):
        # Clear untracked temp mounts before upserting current report
        MountTelemetry.query.filter_by(agent_id=agent.id, status="UNTRACKED_TEMP").delete(synchronize_session=False)
        active_mps = set()
        for m in mounts_list:
            mp = m.get("mount_point")
            if not mp:
                continue
            active_mps.add(mp)
            existing = MountTelemetry.query.filter_by(agent_id=agent.id, mount_point=mp).first()
            if not existing:
                existing = MountTelemetry(agent_id=agent.id, server_name=agent.name, mount_point=mp)
                db.session.add(existing)
            existing.server_name = agent.name
            existing.expected_device = m.get("expected_device")
            existing.expected_fs_type = m.get("expected_fs_type")
            existing.expected_options = m.get("expected_options")
            in_fstab = bool(m.get("in_fstab", m.get("status") != "UNTRACKED_TEMP"))
            existing.fstab_entry = (
                _format_fstab_entry(
                    m.get("expected_device"),
                    mp,
                    m.get("expected_fs_type"),
                    m.get("expected_options"),
                    m.get("fstab_entry"),
                )
                if in_fstab
                else None
            )
            existing.is_mounted = bool(m.get("is_mounted"))
            existing.status = m.get("status", "UNKNOWN")
            existing.status_reason = m.get("status_reason", "")
            existing.active_device = m.get("active_device")
            existing.active_fs_type = m.get("active_fs_type")
            existing.active_mode = m.get("active_mode")
            existing.host_reachable = m.get("host_reachable")
            existing.ping_latency_ms = m.get("ping_latency_ms")
            existing.total_bytes = int(m.get("total_bytes") or 0)
            existing.used_bytes = int(m.get("used_bytes") or 0)
            existing.avail_bytes = int(m.get("avail_bytes") or 0)
            existing.usage_pct = float(m.get("usage_pct") or 0.0)
            existing.inode_pct = float(m.get("inode_pct") or 0.0)
            existing.latency_ms = float(m.get("latency_ms") or 0.0)
            existing.checked_at = _parse_iso(m.get("checked_at"))

        # Remove stale entries no longer in fstab or active mounts
        exp_mps_current = {m.get("mount_point") for m in (expected_list or []) if m.get("mount_point")} if isinstance(expected_list, list) else None
        for stale_row in MountTelemetry.query.filter_by(agent_id=agent.id).all():
            if stale_row.mount_point not in active_mps:
                db.session.delete(stale_row)
            elif exp_mps_current is not None and stale_row.mount_point not in exp_mps_current and stale_row.status == "UNMOUNTED":
                db.session.delete(stale_row)

        agent.last_mount_sync = now
        agent.last_error = None

    db.session.commit()
    if export_json:
        export_central_json()


def get_mounts_portal_state():
    """Return global mount analytics KPIs, per-server mount telemetry, and operation logs."""
    now = _utcnow()
    agents = Agent.query.filter_by(hidden=False).order_by(Agent.name.asc()).all()
    expected_rows = ExpectedMount.query.all()
    tel_rows = MountTelemetry.query.all()
    logs = OperationLog.query.order_by(OperationLog.id.desc()).limit(40).all()

    tel_map = {(t.agent_id, t.mount_point): t for t in tel_rows}
    exp_by_agent = {}
    for e in expected_rows:
        exp_by_agent.setdefault(e.agent_id, []).append(e)

    total_mounts = 0
    healthy_mounts = 0
    unmounted_mounts = 0
    stale_mounts = 0
    warning_mounts = 0
    latencies = []
    servers_out = []
    online_servers = 0

    for a in agents:
        is_online = False
        if a.last_seen:
            age = (now - _as_utc(a.last_seen)).total_seconds()
            is_online = age < max(45, (a.poll_interval or 30) * 3)
        if is_online:
            online_servers += 1

        srv_exp = exp_by_agent.get(a.id, [])
        srv_mounts = []
        exp_mps = set()

        for e in srv_exp:
            exp_mps.add(e.mount_point)
            t = tel_map.get((a.id, e.mount_point))
            if t:
                item = _tel_to_dict(t)
                item["in_fstab"] = True
                item["fstab_entry"] = _format_fstab_entry(
                    t.expected_device or e.device,
                    e.mount_point,
                    t.expected_fs_type or e.fs_type,
                    t.expected_options or e.options,
                    t.fstab_entry or e.fstab_entry,
                )
            else:
                item = {
                    "agent_id": a.id,
                    "host_alias": a.name,
                    "mount_point": e.mount_point,
                    "expected_device": e.device,
                    "expected_fs_type": e.fs_type,
                    "expected_options": e.options,
                    "in_fstab": True,
                    "fstab_entry": _format_fstab_entry(
                        e.device, e.mount_point, e.fs_type, e.options, e.fstab_entry
                    ),
                    "is_mounted": 0,
                    "status": "PENDING",
                    "status_reason": "Awaiting telemetry scan",
                    "active_device": None,
                    "active_fs_type": None,
                    "active_mode": None,
                    "host_reachable": None,
                    "ping_latency_ms": None,
                    "total_bytes": 0,
                    "used_bytes": 0,
                    "avail_bytes": 0,
                    "usage_pct": 0.0,
                    "inode_pct": 0.0,
                    "latency_ms": 0.0,
                    "checked_at": None,
                }
            srv_mounts.append(item)

        # Include only active temporary mounts discovered in /proc/mounts (never UNMOUNTED entries absent from /etc/fstab)
        for t in tel_rows:
            if t.agent_id == a.id and t.mount_point not in exp_mps and t.is_mounted and t.status == "UNTRACKED_TEMP":
                item = _tel_to_dict(t)
                item["in_fstab"] = False
                srv_mounts.append(item)

        for m in srv_mounts:
            if not m.get("in_fstab", True) or m["status"] == "UNTRACKED_TEMP":
                total_mounts += 1
                healthy_mounts += 1
                if (m.get("latency_ms") or 0) > 0:
                    latencies.append(m["latency_ms"])
                continue
            total_mounts += 1
            st = m["status"]
            if st == "HEALTHY":
                healthy_mounts += 1
            elif st == "UNMOUNTED":
                unmounted_mounts += 1
            elif st == "STALE":
                stale_mounts += 1
            elif st in {"DEGRADED_RO", "ERROR"}:
                warning_mounts += 1
            elif st in {"WARNING_SPACE", "CRITICAL_SPACE"}:
                # Mount space usage is informational only (storage alerts apply only to server root /)
                healthy_mounts += 1
            if (m.get("latency_ms") or 0) > 0:
                latencies.append(m["latency_ms"])

        fstab_statuses = {m["status"] for m in srv_mounts if m.get("in_fstab", True) and m["status"] != "UNTRACKED_TEMP"}
        if not a.registered:
            overall = "PENDING"
        elif not is_online:
            overall = "OFFLINE"
        elif "STALE" in fstab_statuses or "UNMOUNTED" in fstab_statuses:
            overall = "CRITICAL"
        elif fstab_statuses & {"DEGRADED_RO", "ERROR"}:
            overall = "WARNING"
        elif not srv_mounts:
            overall = "UNCONFIGURED"
        else:
            overall = "HEALTHY"

        servers_out.append({
            "agent_id": a.id,
            "host_alias": a.name,
            "hostname": a.hostname or a.name,
            "ip_address": a.ip,
            "group": a.group or "default",
            "ssh_status": "ONLINE" if is_online else ("PENDING" if not a.registered else "OFFLINE"),
            "overall_health": overall,
            "last_fstab_scan": _as_utc(a.last_fstab_scan).isoformat() if a.last_fstab_scan else None,
            "last_analysis_sync": _as_utc(a.last_mount_sync).isoformat() if a.last_mount_sync else None,
            "last_error": a.last_error,
            "mounts": srv_mounts,
        })

    avg_latency = round(sum(latencies) / len(latencies), 2) if latencies else 0.0
    health_score = round((healthy_mounts / total_mounts) * 100.0, 1) if total_mounts > 0 else 100.0

    return {
        "generated_at": now.isoformat(),
        "analytics": {
            "total_servers": len(agents),
            "online_servers": online_servers,
            "offline_servers": len(agents) - online_servers,
            "total_mounts": total_mounts,
            "healthy_mounts": healthy_mounts,
            "unmounted_mounts": unmounted_mounts,
            "stale_mounts": stale_mounts,
            "warning_mounts": warning_mounts,
            "avg_latency_ms": avg_latency,
            "global_health_pct": health_score,
        },
        "servers": servers_out,
        "recent_logs": [
            {
                "id": l.id,
                "timestamp": _as_utc(l.timestamp).isoformat() if l.timestamp else None,
                "host_alias": l.server_name,
                "action": l.action,
                "target": l.target,
                "status": l.status,
                "details": l.details,
            }
            for l in logs
        ],
    }


def _tel_to_dict(t: MountTelemetry):
    return {
        "agent_id": t.agent_id,
        "host_alias": t.server_name,
        "mount_point": t.mount_point,
        "expected_device": t.expected_device,
        "expected_fs_type": t.expected_fs_type,
        "expected_options": t.expected_options,
        "fstab_entry": t.fstab_entry,
        "is_mounted": 1 if t.is_mounted else 0,
        "status": t.status,
        "status_reason": t.status_reason,
        "active_device": t.active_device,
        "active_fs_type": t.active_fs_type,
        "active_mode": t.active_mode,
        "host_reachable": t.host_reachable,
        "ping_latency_ms": t.ping_latency_ms,
        "total_bytes": t.total_bytes or 0,
        "used_bytes": t.used_bytes or 0,
        "avail_bytes": t.avail_bytes or 0,
        "usage_pct": t.usage_pct or 0.0,
        "inode_pct": t.inode_pct or 0.0,
        "latency_ms": t.latency_ms or 0.0,
        "checked_at": _as_utc(t.checked_at).isoformat() if t.checked_at else None,
    }


def export_central_json(force: bool = True):
    global _LAST_EXPORT_MONO
    now_mono = time.monotonic()
    if not force and (now_mono - _LAST_EXPORT_MONO) < _EXPORT_MIN_INTERVAL_SEC:
        return
    if not _EXPORT_LOCK.acquire(blocking=force):
        return
    try:
        if not force and (time.monotonic() - _LAST_EXPORT_MONO) < _EXPORT_MIN_INTERVAL_SEC:
            return
        target_path = get_central_json_path()
        os.makedirs(os.path.dirname(target_path), exist_ok=True)
        state = get_mounts_portal_state()
        tmp_path = target_path + ".tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2)
        os.replace(tmp_path, target_path)
        _LAST_EXPORT_MONO = time.monotonic()
    except Exception as e:
        print(f"[mount_portal] export_central_json error: {e}")
    finally:
        _EXPORT_LOCK.release()
