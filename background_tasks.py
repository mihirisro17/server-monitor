"""
background_tasks.py — Background monitor & archiver for the Agent-Based Server Monitor.
Detects offline transitions -> opens CrashEvent + AlertEvent,
and periodically archives old metrics/alerts/snapshots to data/archives/*.bin.
"""
import json
import secrets
import threading
import time
from datetime import datetime, timezone

from extensions import db, db_write_lock
from alert_socket import clear_agent_active_alerts, dispatch_alert_async
from models import Agent, AgentCommandResult, AgentMetric, AlertEvent, CrashEvent, MountTelemetry, OperationLog, ProcessSnapshot, SystemConfig
from archive_manager import archive_old_records


_started = False
_start_lock = threading.Lock()


def _utcnow():
    return datetime.now(timezone.utc)


def _as_utc(dt):
    if dt is None:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def check_offline_agents():
    """
    Detect registered agents whose last_seen exceeded 3 * poll_interval.
    Opens a CrashEvent (capturing last-known services/processes) and logs an offline AlertEvent.
    """
    now = _utcnow()
    agents = Agent.query.filter_by(registered=True, enabled=True).all()
    for a in agents:
        if not a.last_seen:
            continue
        last_seen = _as_utc(a.last_seen)
        age = (now - last_seen).total_seconds()
        threshold = max(45, (a.poll_interval or 30) * 3)
        if age < threshold:
            continue

        # Already an open crash for this agent?
        open_crash = CrashEvent.query.filter_by(agent_id=a.id, status="open").first()
        if open_crash:
            continue

        # Capture pre-crash services & processes from latest metric or snapshot
        pre_svcs = []
        pre_procs = {}
        latest = a.metrics.order_by(AgentMetric.timestamp.desc()).first()
        if latest:
            try:
                p = json.loads(latest.payload or "{}")
                pre_svcs = {
                    "running": p.get("services") or [],
                    "failed": p.get("failed_services") or [],
                }
                pre_procs = {
                    "top_cpu": p.get("top_cpu_processes") or p.get("processes", [])[:10],
                    "top_mem": p.get("top_mem_processes") or [],
                }
            except Exception:
                pass

        crash = CrashEvent(
            agent_id=a.id,
            server_name=a.name,
            crash_type="offline",
            cause="unknown",
            culprit=None,
            status="open",
            went_down_at=last_seen,
            pre_crash_services_json=json.dumps(pre_svcs),
            pre_crash_processes_json=json.dumps(pre_procs),
            summary=f"Agent '{a.name}' stopped reporting (last seen {last_seen.isoformat()})",
        )
        db.session.add(crash)

        offline_msg = f"Server '{a.name}' is OFFLINE (agent unreachable)"
        db.session.add(AlertEvent(
            agent_id=a.id,
            server_name=a.name,
            group=a.group or "default",
            alert_type="offline",
            severity="critical",
            message=offline_msg,
            value=round(age, 1),
            timestamp=now,
        ))
        with db_write_lock:
            db.session.commit()
        clear_agent_active_alerts(a.id)
        dispatch_alert_async(
            "server",
            "offline",
            offline_msg,
            a.name,
            metadata={
                "severity": "critical",
                "agent_id": a.id,
                "ip": a.ip,
                "group": a.group or "default",
                "downtime_trigger_age_sec": round(age, 1),
                "last_seen": last_seen.isoformat(),
            },
        )


def run_daily_automount_check():
    """
    Once every 24 hours (when `auto_mount_daily_enabled` is 'true'), check all online
    registered agents for UNMOUNTED / STALE / ERROR mounts and queue `auto_mount`
    (5 attempts at 60-second / 1-minute intervals, with /tmp bind-mount backup & diagnostics).
    """
    cfg_en = SystemConfig.query.get("auto_mount_daily_enabled")
    if cfg_en and (cfg_en.value or "").strip().lower() == "false":
        return

    now = _utcnow()
    cfg_last = SystemConfig.query.get("auto_mount_last_run")
    last_dt = None
    if cfg_last and cfg_last.value:
        try:
            last_dt = datetime.fromisoformat(cfg_last.value)
            if last_dt.tzinfo is None:
                last_dt = last_dt.replace(tzinfo=timezone.utc)
        except Exception:
            last_dt = None

    if last_dt and (now - last_dt).total_seconds() < 86400:
        return

    if not cfg_last:
        cfg_last = SystemConfig(key="auto_mount_last_run", value=now.isoformat())
        db.session.add(cfg_last)
    else:
        cfg_last.value = now.isoformat()

    bad_agent_ids = {
        row.agent_id
        for row in MountTelemetry.query.filter(MountTelemetry.status.in_(["UNMOUNTED", "STALE", "ERROR"])).all()
    }
    if bad_agent_ids:
        agents = Agent.query.filter(
            Agent.id.in_(list(bad_agent_ids)),
            Agent.hidden == False,  # noqa: E712
            Agent.registered == True,  # noqa: E712
        ).all()
        for a in agents:
            if not a.last_seen:
                continue
            age = (now - _as_utc(a.last_seen)).total_seconds()
            if age >= max(45, (a.poll_interval or 30) * 3):
                continue
            try:
                pending = json.loads(a.pending_commands or "[]")
            except Exception:
                pending = []
            if any(p.get("action") == "auto_mount" for p in pending):
                continue
            cmd_id = secrets.token_hex(8)
            pending.append({
                "cmd_id": cmd_id,
                "action": "auto_mount",
                "mount_point": "ALL",
                "max_attempts": 5,
                "retry_delay": 60.0,
                "auto_reboot": False,
            })
            a.pending_commands = json.dumps(pending)
            db.session.add(AgentCommandResult(
                cmd_id=cmd_id,
                agent_id=a.id,
                action="auto_mount",
                status="pending",
                created_at=now,
            ))
            db.session.add(OperationLog(
                agent_id=a.id,
                server_name=a.name,
                action="DAILY_AUTO_MOUNT (5x @ 60s)",
                mount_point="ALL",
                status="QUEUED",
                details="Daily scheduled 5-attempt automount (1-minute interval) triggered for unmounted/stale shares",
                created_at=now,
            ))
    with db_write_lock:
        db.session.commit()


def _warm_archive_thermal_index(app):
    try:
        from agent_routes import _get_archive_thermal_and_history_index
        with app.app_context():
            _get_archive_thermal_and_history_index()
    except Exception as exc:
        print(f"[background] archive index prewarm error: {exc}")


def start_background_tasks(app):
    """Start the single background daemon thread safely."""
    global _started
    with _start_lock:
        if _started:
            return
        _started = True

    def _prewarm():
        time.sleep(2.0)
        _warm_archive_thermal_index(app)

    threading.Thread(target=_prewarm, daemon=True, name="monitor-archive-prewarm").start()

    def _loop():
        # Run first archival catch-up ~2m after boot, then every 10 minutes
        last_archive = time.time() - (600 - 120)
        while True:
            try:
                with app.app_context():
                    check_offline_agents()
                    run_daily_automount_check()
                    if time.time() - last_archive >= 600:
                        arch_res = archive_old_records(metric_days=3, alert_days=30, snapshot_days=3, command_days=3, max_batches=6, batch_size=500)
                        if isinstance(arch_res, dict) and arch_res.get("server_metrics", 0) > 0:
                            _warm_archive_thermal_index(app)
                        last_archive = time.time()
            except Exception as e:
                print(f"[background] loop error: {e}")
                try:
                    with app.app_context():
                        db.session.rollback()
                except Exception:
                    pass
            finally:
                try:
                    with app.app_context():
                        db.session.remove()
                except Exception:
                    pass
            time.sleep(30)

    t = threading.Thread(target=_loop, daemon=True, name="monitor-background")
    t.start()
