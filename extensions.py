import fcntl
import os
import shutil
import sqlite3
import threading
from flask_sqlalchemy import SQLAlchemy

APP_ROOT = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DATA_ROOT = "/DATA/monitoring_apps_data/server_monitor"

db = SQLAlchemy()
db_write_lock = threading.RLock()
archive_run_lock = threading.Lock()


def get_data_root() -> str:
    """Return the configured persistent data directory, creating it if needed."""
    configured = os.environ.get("SERVER_MONITOR_DATA_DIR")
    target = os.path.abspath(configured) if configured else DEFAULT_DATA_ROOT
    os.makedirs(target, exist_ok=True)
    return target


def get_db_path() -> str:
    """Return the SQLite database file path under the persistent data root."""
    return os.path.join(get_data_root(), "monitor.db")


def get_archive_dir() -> str:
    """Return the binary archive directory under the persistent data root."""
    return os.path.join(get_data_root(), "archives")


def get_central_json_path() -> str:
    """Return the centralized mount state JSON file path under the persistent data root."""
    return os.path.join(get_data_root(), "centralized_state.json")


def _atomic_copy_file(src: str, dst: str) -> None:
    """Copy a file atomically via a staging temp file in the destination directory."""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp_dst = f"{dst}.migrating.{os.getpid()}"
    try:
        shutil.copy2(src, tmp_dst)
        os.replace(tmp_dst, dst)
    finally:
        if os.path.exists(tmp_dst):
            try:
                os.remove(tmp_dst)
            except OSError:
                pass


def migrate_legacy_data_if_needed() -> None:
    """
    One-time safe migration from legacy app-directory storage (./monitor.db and ./data/)
    into DEFAULT_DATA_ROOT (/DATA/monitoring_apps_data/server_monitor).

    Runs only for the default production data root (or when SERVER_MONITOR_AUTO_MIGRATE=1)
    so isolated test runs using custom SERVER_MONITOR_DATA_DIR stay fast and clean.
    """
    data_root = get_data_root()
    force_migrate = os.environ.get("SERVER_MONITOR_AUTO_MIGRATE") == "1"
    if os.environ.get("SERVER_MONITOR_AUTO_MIGRATE") == "0":
        return
    if os.path.abspath(data_root) != os.path.abspath(DEFAULT_DATA_ROOT) and not force_migrate:
        return

    legacy_db = os.path.join(APP_ROOT, "monitor.db")
    legacy_data_dir = os.path.join(APP_ROOT, "data")
    legacy_json = os.path.join(legacy_data_dir, "centralized_state.json")
    legacy_arch_dir = os.path.join(legacy_data_dir, "archives")

    target_db = os.path.join(data_root, "monitor.db")
    target_json = os.path.join(data_root, "centralized_state.json")
    target_arch_dir = os.path.join(data_root, "archives")

    lock_path = os.path.join(data_root, ".migration.lock")
    with open(lock_path, "w") as lock_file:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        try:
            # 1. SQLite database (transactional online backup includes active WAL frames)
            if (not os.path.exists(target_db) or os.path.getsize(target_db) == 0) and os.path.exists(legacy_db):
                tmp_db = f"{target_db}.migrating"
                if os.path.exists(tmp_db):
                    try:
                        os.remove(tmp_db)
                    except OSError:
                        pass
                print(f"[storage] Migrating monitor.db from {legacy_db} -> {target_db} ...")
                src_conn = sqlite3.connect(legacy_db, timeout=30.0)
                dst_conn = sqlite3.connect(tmp_db, timeout=30.0)
                try:
                    src_conn.backup(dst_conn, pages=2000)
                finally:
                    dst_conn.close()
                    src_conn.close()
                os.replace(tmp_db, target_db)
                print(f"[storage] Migrated monitor.db to {target_db} ({os.path.getsize(target_db)} bytes)")

            # 2. centralized_state.json
            if not os.path.exists(target_json) and os.path.isfile(legacy_json):
                _atomic_copy_file(legacy_json, target_json)
                print(f"[storage] Migrated centralized_state.json -> {target_json}")

            # 3. Binary archives
            if os.path.isdir(legacy_arch_dir):
                os.makedirs(target_arch_dir, exist_ok=True)
                for fname in sorted(os.listdir(legacy_arch_dir)):
                    if not fname.endswith(".bin"):
                        continue
                    src_bin = os.path.join(legacy_arch_dir, fname)
                    dst_bin = os.path.join(target_arch_dir, fname)
                    if os.path.isfile(src_bin) and not os.path.exists(dst_bin):
                        _atomic_copy_file(src_bin, dst_bin)
                        print(f"[storage] Migrated archive {fname} -> {dst_bin}")
        finally:
            fcntl.flock(lock_file, fcntl.LOCK_UN)
