"""
migrate_db.py — Run this to upgrade an existing monitor.db to the latest schema.
Safe to run multiple times — skips columns and tables that already exist.
"""
import os
import sqlite3
from extensions import get_db_path, migrate_legacy_data_if_needed

DB_PATH = os.environ.get("MONITOR_DB_PATH") or get_db_path()


def column_exists(cursor, table, column):
    cursor.execute(f"PRAGMA table_info({table})")
    return any(row[1] == column for row in cursor.fetchall())


def migrate():
    migrate_legacy_data_if_needed()
    print(f"Opening DB: {DB_PATH}")
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()

    migrations = [
        ("provisioned",      "ALTER TABLE agents ADD COLUMN provisioned      BOOLEAN DEFAULT 1"),
        ("registered",       "ALTER TABLE agents ADD COLUMN registered       BOOLEAN DEFAULT 0"),
        ("pending_commands", "ALTER TABLE agents ADD COLUMN pending_commands TEXT DEFAULT '[]'"),
        ("ssh_user",         "ALTER TABLE agents ADD COLUMN ssh_user         VARCHAR(64) DEFAULT 'ubuntu'"),
        ("last_boot_time",   "ALTER TABLE agents ADD COLUMN last_boot_time   VARCHAR(64)"),
        ("agent_version",    "ALTER TABLE agents ADD COLUMN agent_version    VARCHAR(32) DEFAULT '2.0'"),
        ("agent_hash",       "ALTER TABLE agents ADD COLUMN agent_hash       VARCHAR(64)"),
        ("serial_number",    "ALTER TABLE agents ADD COLUMN serial_number    VARCHAR(128)"),
        ("last_fstab_scan",  "ALTER TABLE agents ADD COLUMN last_fstab_scan  DATETIME"),
        ("last_mount_sync",  "ALTER TABLE agents ADD COLUMN last_mount_sync  DATETIME"),
        ("last_error",       "ALTER TABLE agents ADD COLUMN last_error       TEXT"),
        ("room_number",      "ALTER TABLE agents ADD COLUMN room_number      VARCHAR(64) DEFAULT ''"),
        ("rack_number",      "ALTER TABLE agents ADD COLUMN rack_number      VARCHAR(64) DEFAULT ''"),
        ("asset_id",         "ALTER TABLE agents ADD COLUMN asset_id         VARCHAR(64) DEFAULT ''"),
    ]

    for col, sql in migrations:
        if column_exists(cur, "agents", col):
            print(f"  ✓  Column '{col}' already exists — skipping")
        else:
            cur.execute(sql)
            print(f"  +  Added column '{col}'")

    if cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='view_presets'").fetchone():
        if not column_exists(cur, "view_presets", "owner_key"):
            cur.execute("ALTER TABLE view_presets ADD COLUMN owner_key VARCHAR(64) DEFAULT ''")
            print("  +  Added column 'view_presets.owner_key'")

    for tbl in ("expected_mounts", "mount_telemetry"):
        if cur.execute(f"SELECT name FROM sqlite_master WHERE type='table' AND name='{tbl}'").fetchone():
            if not column_exists(cur, tbl, "fstab_entry"):
                cur.execute(f"ALTER TABLE {tbl} ADD COLUMN fstab_entry TEXT")
                print(f"  +  Added column '{tbl}.fstab_entry'")

    cur.execute("UPDATE agents SET registered = 1 WHERE registered IS NULL OR registered = 0")
    updated = cur.rowcount
    if updated:
        print(f"  ✓  Marked {updated} existing agent(s) as registered=1")

    conn.commit()
    conn.close()

    # Also ensure all new SQLAlchemy tables are created
    from app import create_app
    create_app(start_bg=False)
    print("\nMigration complete. You can now restart Flask.")


if __name__ == "__main__":
    migrate()
