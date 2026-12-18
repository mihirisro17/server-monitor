"""
archive_manager.py — Binary archive storage, decompression, summary, view, and CSV/ZIP export.
Combines live SQLite tables (AgentMetric, AlertEvent, ProcessSnapshot) with monthly
zlib+pickle binary archive chunks in data/archives/ (matching Project 1's archive format).
"""
import csv
import glob
import io
import json
import os
import pickle
import re
import struct
import time
import zipfile
import zlib
from datetime import datetime, timedelta, timezone

from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from extensions import archive_run_lock, db, db_write_lock, get_archive_dir, get_data_root
from models import Agent, AgentCommandResult, AgentMetric, AlertEvent, OperationLog, ProcessSnapshot

ARCHIVE_DIR = get_archive_dir()


def _archive_dir() -> str:
    return get_archive_dir()
_BIN_META_CACHE = {}
SNAPSHOT_JSON_COLS = [
    "services_json",
    "failed_services_json",
    "top_cpu_processes_json",
    "top_mem_processes_json",
]
VALID_TABLES = ("server_metrics", "alerts", "process_snapshots")


def _ensure_archive_dir():
    os.makedirs(_archive_dir(), exist_ok=True)


def _iso(dt):
    if dt is None:
        return None
    if isinstance(dt, str):
        return dt
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc).isoformat()
    return dt.isoformat()


def _parse_dt(val):
    if not val:
        return None
    if isinstance(val, datetime):
        return val if val.tzinfo else val.replace(tzinfo=timezone.utc)
    s = str(val).strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        try:
            dt = datetime.fromisoformat(s.split(".")[0])
            return dt.replace(tzinfo=timezone.utc)
        except ValueError:
            return None


def _write_archive_chunk(month_key, table_name, columns, rows):
    if not rows:
        return
    _ensure_archive_dir()
    path = os.path.join(_archive_dir(), f"server_monitoring_archive_{month_key}.bin")
    payload = pickle.dumps({"table": table_name, "columns": columns, "rows": rows})
    compressed = zlib.compress(payload, level=6)
    with open(path, "ab") as f:
        f.write(struct.pack(">I", len(compressed)))
        f.write(compressed)


def iter_archive_chunks(table=None):
    """Yield (table_name, columns, rows) for archived chunks in data/archives/."""
    archive_dir = _archive_dir()
    if not os.path.isdir(archive_dir):
        return
    pattern = os.path.join(archive_dir, "server_monitoring_archive_*.bin")
    for file_path in sorted(glob.glob(pattern)):
        try:
            with open(file_path, "rb") as f:
                while True:
                    header = f.read(4)
                    if not header or len(header) < 4:
                        break
                    chunk_size = struct.unpack(">I", header)[0]
                    compressed_data = f.read(chunk_size)
                    if len(compressed_data) < chunk_size:
                        break
                    payload = pickle.loads(zlib.decompress(compressed_data))
                    tbl = payload.get("table")
                    if table and tbl != table:
                        continue
                    yield tbl, payload.get("columns", []), payload.get("rows", [])
        except Exception as e:
            print(f"[archive] Error reading {file_path}: {e}")


def slim_metric_payload_dict(p: dict) -> dict:
    """Return compact analytics-only payload for historical AgentMetric rows (~500B instead of ~200KB)."""
    if not isinstance(p, dict):
        return {}
    mem = p.get("memory") or {}
    root_storage = [s for s in (p.get("storage") or []) if s.get("mountpoint") == "/"][:1]
    svcs = p.get("services")
    svc_cnt = len(svcs) if isinstance(svcs, list) else p.get("_services_count", 0)
    failed = p.get("failed_services")
    if failed is None and isinstance(svcs, list):
        failed = [{"name": s.get("name", ""), "active": "failed"} for s in svcs if s.get("active") == "failed"]
    top_cpu = (p.get("top_cpu_processes") or p.get("processes") or [])[:1]
    top_mem = (p.get("top_mem_processes") or [])[:1]
    out = {
        "cpu": p.get("cpu"),
        "memory": {
            "total": mem.get("total", 0),
            "used": mem.get("used", 0),
            "free": mem.get("free", 0),
            "percent": mem.get("percent", 0),
        } if mem else None,
        "root_disk_percent": p.get("root_disk_percent"),
        "storage": root_storage,
        "load_avg": p.get("load_avg"),
        "additional_params": p.get("additional_params"),
        "network": p.get("network"),
        "gpu": p.get("gpu"),
        "boot_time": p.get("boot_time"),
        "agent_version": p.get("agent_version"),
        "agent_hash": p.get("agent_hash"),
        "_services_count": svc_cnt,
        "failed_services": (failed or [])[:10],
        "top_cpu_processes": top_cpu,
        "top_mem_processes": top_mem,
        "_compacted": True,
    }
    return {k: v for k, v in out.items() if v is not None}


def _commit_chunk_safe(fn):
    """Execute a small DB write chunk under shared db_write_lock with lock retry."""
    for attempt in range(4):
        with db_write_lock:
            try:
                res = fn()
                db.session.commit()
                return res
            except OperationalError as exc:
                db.session.rollback()
                if "locked" not in str(exc).lower() or attempt == 3:
                    raise
            except Exception:
                db.session.rollback()
                raise
        time.sleep(0.15 * (attempt + 1))


def compact_old_live_metrics(older_than_hours=2, limit=400):
    """Strip bloated JSON from an indexed recent window (>2h..26h old) without scanning all 18GB."""
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(hours=older_than_hours)
    window_start = now - timedelta(hours=older_than_hours + 24)
    latest_ids = set()
    for ag_id in [r[0] for r in db.session.query(Agent.id).all()]:
        top = db.session.query(AgentMetric.id).filter_by(agent_id=ag_id).order_by(AgentMetric.timestamp.desc(), AgentMetric.id.desc()).first()
        if top:
            latest_ids.add(top[0])
    # Uses ix_agent_metrics_timestamp index strictly within [window_start, cutoff)
    rows = (
        AgentMetric.query.filter(
            AgentMetric.timestamp >= window_start,
            AgentMetric.timestamp < cutoff,
        )
        .order_by(AgentMetric.timestamp.asc())
        .limit(limit)
        .all()
    )
    updates = []
    for r in rows:
        if r.id in latest_ids or not r.payload or len(r.payload) <= 4096:
            continue
        try:
            p = json.loads(r.payload)
            if p.get("_compacted"):
                continue
            updates.append((r.id, json.dumps(slim_metric_payload_dict(p))))
        except Exception:
            pass
    if updates:
        def _apply():
            for rid, new_pl in updates:
                AgentMetric.query.filter_by(id=rid).update({"payload": new_pl}, synchronize_session=False)
            return len(updates)
        return _commit_chunk_safe(_apply) or 0
    return 0


def _checkpoint_wal(mode="PASSIVE"):
    try:
        uri = str(db.engine.url)
        if "sqlite" in uri:
            with db_write_lock:
                db.session.execute(text(f"PRAGMA wal_checkpoint({mode})"))
                db.session.commit()
    except Exception:
        db.session.rollback()


def _sqlite_db_file_path():
    try:
        url = db.engine.url
        if url.drivername.startswith("sqlite") and url.database and url.database != ":memory:":
            return url.database
    except Exception:
        pass
    return None


def compact_sqlite_database():
    """Run WAL checkpoint + SQLite VACUUM in autocommit mode to reclaim freed pages on disk."""
    import sqlite3
    db_path = _sqlite_db_file_path()
    if not db_path or not os.path.exists(db_path):
        return {"before_bytes": 0, "after_bytes": 0, "freed_bytes": 0}
    before_bytes = os.path.getsize(db_path)
    db.session.remove()
    conn = sqlite3.connect(db_path, timeout=30.0, isolation_level=None)
    try:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("VACUUM")
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        conn.close()
    after_bytes = os.path.getsize(db_path) if os.path.exists(db_path) else 0
    return {
        "before_bytes": before_bytes,
        "after_bytes": after_bytes,
        "freed_bytes": max(0, before_bytes - after_bytes),
    }


def archive_old_records(metric_days=3, alert_days=30, snapshot_days=3, command_days=3, max_batches=6, batch_size=500):
    """
    Archive records older than retention windows into monthly .bin files and delete
    the archived rows from SQLite in small chunks so monitor.db stays fast without blocking traffic.
    """
    if not archive_run_lock.acquire(blocking=False):
        return {
            "already_running": True,
            "server_metrics": 0,
            "alerts": 0,
            "process_snapshots": 0,
            "command_results_pruned": 0,
            "operation_logs_pruned": 0,
            "live_rows_compacted": 0,
        }
    try:
        now = datetime.now(timezone.utc)
        archived_counts = {
            "server_metrics": 0,
            "alerts": 0,
            "process_snapshots": 0,
            "command_results_pruned": 0,
            "operation_logs_pruned": 0,
            "live_rows_compacted": 0,
        }
        agent_meta = {a.id: (a.name, a.group or "default") for a in Agent.query.all()}

        # 1. AgentMetric -> server_metrics (small non-blocking chunks)
        m_cutoff = now - timedelta(days=metric_days)
        cols_m = [
            "id", "agent_id", "server_name", "group", "timestamp",
            "cpu_value", "memory_percent", "root_storage_percent",
            "inlet_temp_c", "services_count", "failed_services_count",
            "failed_service_names", "top_cpu_process", "top_cpu_percent",
            "top_mem_process", "top_mem_percent", "additional_params_json",
        ]
        for _ in range(max_batches):
            old_metrics = (
                AgentMetric.query.filter(AgentMetric.timestamp < m_cutoff)
                .order_by(AgentMetric.timestamp.asc())
                .limit(batch_size)
                .all()
            )
            if not old_metrics:
                break
            by_month = {}
            ids_to_delete = []
            for row in old_metrics:
                srv_name, grp = agent_meta.get(row.agent_id, (row.agent_id, "default"))
                p = {}
                try:
                    p = json.loads(row.payload or "{}")
                    if not isinstance(p, dict):
                        p = {}
                except Exception:
                    pass
                mem = p.get("memory") if isinstance(p.get("memory"), dict) else {}
                root_pct = p.get("root_disk_percent")
                if root_pct is None:
                    root_pct = next((s.get("percent") for s in (p.get("storage") or []) if isinstance(s, dict) and s.get("mountpoint") == "/"), None)
                svcs = p.get("services") or []
                svc_cnt = len(svcs) if isinstance(svcs, list) and svcs else p.get("_services_count", 0)
                failed = p.get("failed_services") or [s for s in svcs if isinstance(s, dict) and s.get("active") == "failed"]
                failed_names = ", ".join(
                    (s.get("name", "") if isinstance(s, dict) else str(s))
                    for s in (failed or [])
                    if (s.get("name") if isinstance(s, dict) else s)
                )
                tc_list = p.get("top_cpu_processes") or p.get("processes") or []
                tm_list = p.get("top_mem_processes") or []
                top_cpu = tc_list[0] if (isinstance(tc_list, list) and tc_list and isinstance(tc_list[0], dict)) else {}
                top_mem = tm_list[0] if (isinstance(tm_list, list) and tm_list and isinstance(tm_list[0], dict)) else {}
                add_params = p.get("additional_params") if isinstance(p.get("additional_params"), dict) else {}
                ts = _parse_dt(row.timestamp) or now
                mkey = ts.strftime("%Y_%m")
                by_month.setdefault(mkey, []).append((
                    row.id,
                    row.agent_id,
                    srv_name,
                    grp,
                    _iso(ts),
                    p.get("cpu"),
                    mem.get("percent"),
                    root_pct,
                    add_params.get("inlet_temp_c"),
                    svc_cnt,
                    len(failed) if isinstance(failed, list) else 0,
                    failed_names,
                    top_cpu.get("name") or top_cpu.get("command"),
                    top_cpu.get("cpu"),
                    top_mem.get("name") or top_mem.get("command"),
                    top_mem.get("mem"),
                    json.dumps(add_params) if add_params else None,
                ))
                ids_to_delete.append(row.id)
            for mkey, rows in by_month.items():
                _write_archive_chunk(mkey, "server_metrics", cols_m, rows)
            for idx in range(0, len(ids_to_delete), 250):
                chunk_ids = ids_to_delete[idx:idx + 250]
                _commit_chunk_safe(lambda cids=chunk_ids: AgentMetric.query.filter(AgentMetric.id.in_(cids)).delete(synchronize_session=False))
                time.sleep(0.03)
            archived_counts["server_metrics"] += len(ids_to_delete)
            if len(old_metrics) < batch_size:
                break

        # 2. AlertEvent -> alerts
        a_cutoff = now - timedelta(days=alert_days)
        cols_a = ["id", "agent_id", "server_name", "group", "alert_type", "severity", "message", "value", "timestamp"]
        for _ in range(max_batches):
            old_alerts = (
                AlertEvent.query.filter(AlertEvent.timestamp < a_cutoff)
                .order_by(AlertEvent.timestamp.asc())
                .limit(batch_size)
                .all()
            )
            if not old_alerts:
                break
            by_month = {}
            ids_to_delete = []
            for a in old_alerts:
                ts = _parse_dt(a.timestamp) or now
                mkey = ts.strftime("%Y_%m")
                by_month.setdefault(mkey, []).append((
                    a.id, a.agent_id, a.server_name, a.group, a.alert_type, a.severity, a.message, a.value, _iso(ts)
                ))
                ids_to_delete.append(a.id)
            for mkey, rows in by_month.items():
                _write_archive_chunk(mkey, "alerts", cols_a, rows)
            for idx in range(0, len(ids_to_delete), 250):
                chunk_ids = ids_to_delete[idx:idx + 250]
                _commit_chunk_safe(lambda cids=chunk_ids: AlertEvent.query.filter(AlertEvent.id.in_(cids)).delete(synchronize_session=False))
                time.sleep(0.03)
            archived_counts["alerts"] += len(ids_to_delete)
            if len(old_alerts) < batch_size:
                break

        # 3. ProcessSnapshot -> process_snapshots
        s_cutoff = now - timedelta(days=snapshot_days)
        cols_s = [
            "id", "agent_id", "server_name", "metric_id", "trigger_reason",
            "services_json", "failed_services_json", "top_cpu_processes_json",
            "top_mem_processes_json", "timestamp",
        ]
        for _ in range(max_batches):
            old_snaps = (
                ProcessSnapshot.query.filter(ProcessSnapshot.timestamp < s_cutoff)
                .order_by(ProcessSnapshot.timestamp.asc())
                .limit(batch_size)
                .all()
            )
            if not old_snaps:
                break
            by_month = {}
            ids_to_delete = []
            for s in old_snaps:
                ts = _parse_dt(s.timestamp) or now
                mkey = ts.strftime("%Y_%m")
                by_month.setdefault(mkey, []).append((
                    s.id, s.agent_id, s.server_name, s.metric_id, s.trigger_reason,
                    s.services_json, s.failed_services_json, s.top_cpu_processes_json,
                    s.top_mem_processes_json, _iso(ts)
                ))
                ids_to_delete.append(s.id)
            for mkey, rows in by_month.items():
                _write_archive_chunk(mkey, "process_snapshots", cols_s, rows)
            for idx in range(0, len(ids_to_delete), 250):
                chunk_ids = ids_to_delete[idx:idx + 250]
                _commit_chunk_safe(lambda cids=chunk_ids: ProcessSnapshot.query.filter(ProcessSnapshot.id.in_(cids)).delete(synchronize_session=False))
                time.sleep(0.03)
            archived_counts["process_snapshots"] += len(ids_to_delete)
            if len(old_snaps) < batch_size:
                break

        # 4. Prune old AgentCommandResult & OperationLog rows
        cmd_cutoff = now - timedelta(days=command_days)
        old_cmd_ids = [
            r[0] for r in db.session.query(AgentCommandResult.id)
            .filter(AgentCommandResult.created_at < cmd_cutoff)
            .limit(2000).all()
        ]
        for idx in range(0, len(old_cmd_ids), 250):
            chunk_ids = old_cmd_ids[idx:idx + 250]
            _commit_chunk_safe(lambda cids=chunk_ids: AgentCommandResult.query.filter(AgentCommandResult.id.in_(cids)).delete(synchronize_session=False))
        archived_counts["command_results_pruned"] = len(old_cmd_ids)

        log_cutoff = now - timedelta(days=14)
        old_log_ids = [
            r[0] for r in db.session.query(OperationLog.id)
            .filter(OperationLog.timestamp < log_cutoff)
            .limit(2000).all()
        ]
        for idx in range(0, len(old_log_ids), 250):
            chunk_ids = old_log_ids[idx:idx + 250]
            _commit_chunk_safe(lambda cids=chunk_ids: OperationLog.query.filter(OperationLog.id.in_(cids)).delete(synchronize_session=False))
        archived_counts["operation_logs_pruned"] = len(old_log_ids)

        # 5. Compact bloated historical live AgentMetric rows in bounded recent window
        archived_counts["live_rows_compacted"] = compact_old_live_metrics(older_than_hours=2, limit=400)

        if any(archived_counts.values()):
            _checkpoint_wal("PASSIVE")

        return archived_counts
    finally:
        archive_run_lock.release()


def _live_metric_rows(cutoff_dt=None, target_server=None, limit=None):
    """Convert live AgentMetric rows into Project 1-compatible flat dicts."""
    q = db.session.query(AgentMetric, Agent.name, Agent.group).join(Agent, Agent.id == AgentMetric.agent_id)
    if cutoff_dt is not None:
        q = q.filter(AgentMetric.timestamp >= cutoff_dt)
    if target_server:
        q = q.filter(db.func.lower(db.func.trim(Agent.name)) == target_server.strip().lower())
    if limit:
        q = q.order_by(AgentMetric.timestamp.desc(), AgentMetric.id.desc()).limit(limit)
    else:
        q = q.order_by(AgentMetric.timestamp.asc())

    records = []
    for row, srv_name, grp in q.all():
        try:
            p = json.loads(row.payload or "{}")
        except Exception:
            p = {}
        mem = p.get("memory") or {}
        root_pct = p.get("root_disk_percent")
        if root_pct is None:
            root_pct = next((s.get("percent") for s in (p.get("storage") or []) if s.get("mountpoint") == "/"), None)
        svcs = p.get("services") or []
        failed = p.get("failed_services") or [s for s in svcs if s.get("active") == "failed"]
        failed_names = ", ".join(s.get("name", "") for s in failed if s.get("name"))
        top_cpu_list = p.get("top_cpu_processes") or p.get("processes") or []
        top_mem_list = p.get("top_mem_processes") or []
        top_cpu = top_cpu_list[0] if top_cpu_list else {}
        top_mem = top_mem_list[0] if top_mem_list else {}
        add_params = p.get("additional_params") or {}
        records.append({
            "id": row.id,
            "agent_id": row.agent_id,
            "server_name": srv_name,
            "group": grp or "default",
            "timestamp": _iso(_parse_dt(row.timestamp)),
            "cpu_value": p.get("cpu"),
            "memory_percent": mem.get("percent"),
            "root_storage_percent": root_pct,
            "inlet_temp_c": add_params.get("inlet_temp_c"),
            "services_count": len(svcs),
            "failed_services_count": len(failed),
            "failed_service_names": failed_names,
            "top_cpu_process": top_cpu.get("name") or top_cpu.get("command"),
            "top_cpu_percent": top_cpu.get("cpu"),
            "top_mem_process": top_mem.get("name") or top_mem.get("command"),
            "top_mem_percent": top_mem.get("mem"),
            "additional_params_json": json.dumps(add_params) if add_params else None,
        })
    return records


def _live_alert_rows(cutoff_dt=None, target_server=None, limit=None):
    q = AlertEvent.query
    if cutoff_dt is not None:
        q = q.filter(AlertEvent.timestamp >= cutoff_dt)
    if target_server:
        q = q.filter(db.func.lower(db.func.trim(AlertEvent.server_name)) == target_server.strip().lower())
    if limit:
        q = q.order_by(AlertEvent.timestamp.desc(), AlertEvent.id.desc()).limit(limit)
    else:
        q = q.order_by(AlertEvent.timestamp.asc())
    return [
        {
            "id": a.id,
            "agent_id": a.agent_id,
            "server_name": a.server_name,
            "group": a.group,
            "alert_type": a.alert_type,
            "severity": a.severity,
            "message": a.message,
            "value": a.value,
            "timestamp": _iso(_parse_dt(a.timestamp)),
        }
        for a in q.all()
    ]


def _live_snapshot_rows(cutoff_dt=None, target_server=None, limit=None):
    q = ProcessSnapshot.query
    if cutoff_dt is not None:
        q = q.filter(ProcessSnapshot.timestamp >= cutoff_dt)
    if target_server:
        q = q.filter(db.func.lower(db.func.trim(ProcessSnapshot.server_name)) == target_server.strip().lower())
    if limit:
        q = q.order_by(ProcessSnapshot.timestamp.desc(), ProcessSnapshot.id.desc()).limit(limit)
    else:
        q = q.order_by(ProcessSnapshot.timestamp.asc())
    return [
        {
            "id": s.id,
            "agent_id": s.agent_id,
            "server_name": s.server_name,
            "metric_id": s.metric_id,
            "trigger_reason": s.trigger_reason,
            "services_json": s.services_json,
            "failed_services_json": s.failed_services_json,
            "top_cpu_processes_json": s.top_cpu_processes_json,
            "top_mem_processes_json": s.top_mem_processes_json,
            "timestamp": _iso(_parse_dt(s.timestamp)),
        }
        for s in q.all()
    ]


def get_archive_summary():
    """Return summary across both binary archives and live DB records + DB size/freelist stats."""
    archive_dir = _archive_dir()
    archive_files = sorted(glob.glob(os.path.join(archive_dir, "server_monitoring_archive_*.bin"))) if os.path.isdir(archive_dir) else []
    earliest_ts = None
    latest_ts = None
    archive_records = 0
    archive_size_bytes = 0

    for fp in archive_files:
        try:
            st = os.stat(fp)
            archive_size_bytes += st.st_size
            cache_k = (st.st_mtime_ns, st.st_size)
        except OSError:
            continue
        meta = _BIN_META_CACHE.get(fp)
        if meta and meta["key"] == cache_k:
            archive_records += meta["count"]
            f_min, f_max = meta["min_dt"], meta["max_dt"]
        else:
            cnt = 0
            f_min = f_max = None
            try:
                with open(fp, "rb") as f:
                    while True:
                        hdr = f.read(4)
                        if not hdr or len(hdr) < 4:
                            break
                        sz = struct.unpack(">I", hdr)[0]
                        cd = f.read(sz)
                        if len(cd) < sz:
                            break
                        pl = pickle.loads(zlib.decompress(cd))
                        cols = pl.get("columns", [])
                        rows = pl.get("rows", [])
                        if "timestamp" not in cols:
                            continue
                        ts_idx = cols.index("timestamp")
                        for row in rows:
                            if len(row) <= ts_idx:
                                continue
                            dt = _parse_dt(row[ts_idx])
                            if not dt:
                                continue
                            cnt += 1
                            if f_min is None or dt < f_min:
                                f_min = dt
                            if f_max is None or dt > f_max:
                                f_max = dt
            except Exception:
                pass
            _BIN_META_CACHE[fp] = {"key": cache_k, "count": cnt, "min_dt": f_min, "max_dt": f_max}
            archive_records += cnt
        if f_min and (earliest_ts is None or f_min < earliest_ts):
            earliest_ts = f_min
        if f_max and (latest_ts is None or f_max > latest_ts):
            latest_ts = f_max

    live_counts = {
        "server_metrics": AgentMetric.query.count(),
        "alerts": AlertEvent.query.count(),
        "process_snapshots": ProcessSnapshot.query.count(),
        "command_results": AgentCommandResult.query.count(),
    }
    live_min = db.session.query(db.func.min(AgentMetric.timestamp)).scalar()
    live_max = db.session.query(db.func.max(AgentMetric.timestamp)).scalar()
    for candidate in (live_min, live_max):
        dt = _parse_dt(candidate)
        if dt:
            if earliest_ts is None or dt < earliest_ts:
                earliest_ts = dt
            if latest_ts is None or dt > latest_ts:
                latest_ts = dt

    db_path = _sqlite_db_file_path()
    db_size_bytes = os.path.getsize(db_path) if db_path and os.path.exists(db_path) else 0
    wal_size_bytes = os.path.getsize(db_path + "-wal") if db_path and os.path.exists(db_path + "-wal") else 0
    freelist_bytes = 0
    try:
        if db_path:
            page_sz = db.session.execute(text("PRAGMA page_size")).scalar() or 4096
            free_pg = db.session.execute(text("PRAGMA freelist_count")).scalar() or 0
            freelist_bytes = int(page_sz) * int(free_pg)
    except Exception:
        pass

    now = datetime.now(timezone.utc)
    days_span = round((latest_ts - earliest_ts).total_seconds() / 86400, 2) if earliest_ts and latest_ts else 0
    total_live = sum(live_counts.values())

    return {
        "success": True,
        "data_dir": get_data_root(),
        "archive_dir": archive_dir,
        "db_path": db_path,
        "total_files": len(archive_files),
        "archive_records": archive_records,
        "archive_size_bytes": archive_size_bytes,
        "live_records": total_live,
        "live_breakdown": live_counts,
        "total_records": archive_records + total_live,
        "days_covered": days_span,
        "db_size_bytes": db_size_bytes,
        "wal_size_bytes": wal_size_bytes,
        "freelist_bytes": freelist_bytes,
        "earliest_date": earliest_ts.isoformat() if earliest_ts else None,
        "latest_date": latest_ts.isoformat() if latest_ts else None,
        "days_from_oldest_to_now": round((now - earliest_ts).total_seconds() / 86400, 2) if earliest_ts else 0,
    }


def get_archive_view(days, limit=300):
    limit = max(1, min(int(limit or 300), 5000))
    per_table_cap = max(20, limit // 2)
    cutoff_dt = datetime.now(timezone.utc) - timedelta(days=days)
    results = []
    seen_keys = set()

    for tbl, loader in (
        ("server_metrics", _live_metric_rows),
        ("alerts", _live_alert_rows),
        ("process_snapshots", _live_snapshot_rows),
    ):
        for row_dict in loader(cutoff_dt=cutoff_dt, limit=per_table_cap):
            if tbl == "process_snapshots" and not any(row_dict.get(k) for k in SNAPSHOT_JSON_COLS):
                continue
            if row_dict.get("id") is not None:
                seen_keys.add((tbl, row_dict["id"]))
            results.append({"table": tbl, "data": row_dict})
            if len(results) >= limit:
                break
        if len(results) >= limit:
            break

    if len(results) < limit:
        for tbl, cols, rows in iter_archive_chunks():
            if "timestamp" not in cols:
                continue
            ts_idx = cols.index("timestamp")
            for row in rows:
                if len(row) <= ts_idx:
                    continue
                dt = _parse_dt(row[ts_idx])
                if not dt or dt < cutoff_dt:
                    continue
                row_dict = dict(zip(cols, row))
                if tbl == "process_snapshots" and not any(row_dict.get(k) for k in SNAPSHOT_JSON_COLS):
                    continue
                if row_dict.get("id") is not None and (tbl, row_dict["id"]) in seen_keys:
                    continue
                if row_dict.get("id") is not None:
                    seen_keys.add((tbl, row_dict["id"]))
                results.append({"table": tbl, "data": row_dict})
                if len(results) >= limit:
                    break
            if len(results) >= limit:
                break

    return {
        "success": True,
        "filtered_days": days,
        "limit": limit,
        "cutoff_date": cutoff_dt.isoformat(),
        "records_found": len(results),
        "data": results,
    }


def _load_snapshot_map(cutoff_dt=None, target_server=None):
    snaps = {}
    wanted = (target_server or "").strip().lower()

    def _add(d):
        mid = d.get("metric_id")
        if mid is None:
            return
        if wanted and str(d.get("server_name", "")).strip().lower() != wanted:
            return
        if not any(d.get(k) for k in SNAPSHOT_JSON_COLS):
            return
        snaps[mid] = {k: d.get(k) for k in SNAPSHOT_JSON_COLS}
        snaps[mid]["snapshot_trigger"] = d.get("trigger_reason")

    for _, cols, rows in iter_archive_chunks("process_snapshots"):
        for row in rows:
            _add(dict(zip(cols, row)))
    for d in _live_snapshot_rows(cutoff_dt=cutoff_dt, target_server=target_server):
        _add(d)
    return snaps


def build_export_csv_or_zip(target_table="server_metrics", days=None, target_server=None,
                            as_zip=False, include_proc=True, only_snap=False):
    """Build CSV or ZIP export matching Project 1's /api/archive/export/csv."""
    if target_table not in VALID_TABLES:
        return None, {
            "success": False,
            "error": f"Invalid table '{target_table}'. Valid tables: {', '.join(VALID_TABLES)}",
        }, 400

    cutoff_dt = datetime.now(timezone.utc) - timedelta(days=days) if days else None
    server_data = {}
    master_columns = set()
    archived_ids = set()

    for _, cols, rows in iter_archive_chunks(target_table):
        for c in cols:
            master_columns.add(c)
        ts_idx = cols.index("timestamp") if "timestamp" in cols else -1
        srv_col = next((c for c in ("server_name", "name", "hostname") if c in cols), None)
        srv_idx = cols.index(srv_col) if srv_col else -1
        for row in rows:
            if ts_idx != -1 and cutoff_dt is not None and len(row) > ts_idx:
                dt = _parse_dt(row[ts_idx])
                if dt and dt < cutoff_dt:
                    continue
            current_srv = str(row[srv_idx]).strip() if srv_idx != -1 and len(row) > srv_idx and row[srv_idx] else "unassigned_server"
            if target_server and current_srv.lower() != target_server.strip().lower():
                continue
            row_dict = dict(zip(cols, row))
            if target_table == "process_snapshots" and not any(row_dict.get(k) for k in SNAPSHOT_JSON_COLS):
                continue
            if row_dict.get("id") is not None:
                archived_ids.add(row_dict["id"])
            server_data.setdefault(current_srv, []).append(row_dict)

    loader = {
        "server_metrics": _live_metric_rows,
        "alerts": _live_alert_rows,
        "process_snapshots": _live_snapshot_rows,
    }[target_table]
    for row_dict in loader(cutoff_dt=cutoff_dt, target_server=target_server):
        if row_dict.get("id") in archived_ids:
            continue
        if target_table == "process_snapshots" and not any(row_dict.get(k) for k in SNAPSHOT_JSON_COLS):
            continue
        master_columns.update(row_dict.keys())
        srv_name = str(row_dict.get("server_name") or "unassigned_server").strip()
        server_data.setdefault(srv_name, []).append(row_dict)

    if target_table == "server_metrics" and include_proc and server_data:
        snaps = _load_snapshot_map(cutoff_dt=cutoff_dt, target_server=target_server)
        master_columns.update(SNAPSHOT_JSON_COLS + ["snapshot_trigger"])
        for srv in list(server_data.keys()):
            for rec in server_data[srv]:
                s = snaps.get(rec.get("id"))
                if s:
                    rec.update(s)
            if only_snap:
                server_data[srv] = [
                    r for r in server_data[srv]
                    if r.get("snapshot_trigger") is not None or any(r.get(k) for k in SNAPSHOT_JSON_COLS)
                ]
                if not server_data[srv]:
                    del server_data[srv]

    if not server_data:
        available = sorted({a.name for a in Agent.query.all()})
        return None, {
            "success": False,
            "error": "No data found matching your specified filters.",
            "filters": {"server": target_server, "days": days, "table": target_table},
            "available_servers": available,
        }, 404

    priority_cols = [
        "name", "server_name", "timestamp", "status", "cpu_value", "memory_percent",
        "root_storage_percent", "inlet_temp_c", "services_count", "failed_services_count",
        "failed_service_names", "top_cpu_process", "top_cpu_percent", "top_mem_process", "top_mem_percent",
        "alert_type", "severity", "message", "value",
    ]
    last_cols = SNAPSHOT_JSON_COLS + ["snapshot_trigger"]
    ordered_headers = [c for c in priority_cols if c in master_columns]
    ordered_headers += sorted([c for c in master_columns if c not in ordered_headers and c not in last_cols])
    ordered_headers += [c for c in last_cols if c in master_columns]

    timestamp_str = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")

    if as_zip or (len(server_data) > 1 and not target_server):
        zip_buf = io.BytesIO()
        with zipfile.ZipFile(zip_buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for srv_name, records in server_data.items():
                csv_buf = io.StringIO()
                writer = csv.DictWriter(csv_buf, fieldnames=ordered_headers, extrasaction="ignore")
                writer.writeheader()
                writer.writerows(records)
                safe_name = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", srv_name).strip("_") or "server"
                zf.writestr(f"{safe_name}_{target_table}.csv", csv_buf.getvalue())
        zip_buf.seek(0)
        return ("zip", zip_buf, f"server_archives_{target_table}_{timestamp_str}.zip"), None, 200

    srv_name = next(iter(server_data.keys()))
    records = server_data[srv_name]
    csv_buf = io.StringIO()
    writer = csv.DictWriter(csv_buf, fieldnames=ordered_headers, extrasaction="ignore")
    writer.writeheader()
    writer.writerows(records)
    safe_name = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", srv_name).strip("_") or "server"
    return ("csv", csv_buf.getvalue(), f"{safe_name}_{target_table}_{timestamp_str}.csv"), None, 200
