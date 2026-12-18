"""
app.py — Entry point for Server Monitor (Agent-Based)
"""
import os
import sqlite3
from flask import Flask, request
from sqlalchemy import event
from sqlalchemy.engine import Engine, make_url
from extensions import db, get_db_path, migrate_legacy_data_if_needed
from routes import main_bp
from agent_routes import agent_bp
from background_tasks import start_background_tasks


_sqlite_listener_registered = False


def _register_sqlite_pragmas():
    global _sqlite_listener_registered
    if _sqlite_listener_registered:
        return
    _sqlite_listener_registered = True

    @event.listens_for(Engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, _connection_record):
        if isinstance(dbapi_connection, sqlite3.Connection):
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute("PRAGMA journal_mode=WAL")
                cursor.execute("PRAGMA synchronous=NORMAL")
                cursor.execute("PRAGMA busy_timeout=30000")
                cursor.execute("PRAGMA temp_store=MEMORY")
            finally:
                cursor.close()


def create_app(start_bg=True):
    app = Flask(__name__)
    app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "dev-secret-change-me")
    env_db_url = os.environ.get("DATABASE_URL")
    if env_db_url:
        db_uri = env_db_url
    else:
        migrate_legacy_data_if_needed()
        db_uri = f"sqlite:///{get_db_path()}"
    app.config["SQLALCHEMY_DATABASE_URI"] = db_uri
    app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
    if db_uri.startswith("sqlite:"):
        app.config["SQLALCHEMY_ENGINE_OPTIONS"] = {
            "connect_args": {"timeout": 30.0, "check_same_thread": False},
            "pool_pre_ping": True,
        }
        _register_sqlite_pragmas()
    # Disable Flask's default static file caching — prevents browsers from
    # serving stale JS/CSS after a redeploy. Combined with cache_bust query
    # params in routes.py, this guarantees fresh files every load.
    app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0

    db.init_app(app)

    # Ensure models are imported before create_all()
    import models  # noqa: F401

    app.register_blueprint(main_bp)
    app.register_blueprint(agent_bp)

    @app.after_request
    def add_no_cache_headers(response):
        # Belt-and-suspenders: explicitly tell browsers never to cache
        # JS/CSS/HTML so stale-function errors can never happen after a redeploy.
        if request.path.startswith("/static/") or request.path == "/":
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Pragma"] = "no-cache"
            response.headers["Expires"] = "0"
        return response

    with app.app_context():
        db.create_all()          # creates all new tables that don't exist yet
        _auto_migrate(app)       # safely adds missing columns to existing tables
        _seed_system_config()    # ensure power control admin credentials exist

    if start_bg:
        # Avoid starting two background threads under Flask's debug reloader
        if not app.debug or os.environ.get("WERKZEUG_RUN_MAIN") == "true" or os.environ.get("WERKZEUG_RUN_MAIN") is None:
            start_background_tasks(app)

    return app


def _auto_migrate(app):
    """
    Safely adds any new columns to existing tables.
    SQLite does not support DROP/ALTER beyond ADD COLUMN,
    so we just add missing columns with their defaults.
    Never fails if column already exists.
    """
    uri = app.config["SQLALCHEMY_DATABASE_URI"]
    db_path = make_url(uri).database if uri.startswith("sqlite:") else uri.replace("sqlite:///", "", 1)
    if not db_path or not os.path.exists(db_path):
        return  # fresh DB — create_all() already handled everything

    conn = sqlite3.connect(db_path, timeout=30.0)
    cur = conn.cursor()

    def col_exists(table, col):
        cur.execute(f"PRAGMA table_info({table})")
        return any(r[1] == col for r in cur.fetchall())

    # agents table — add any new columns here as the schema evolves
    new_columns = [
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

    for col, sql in new_columns:
        if not col_exists("agents", col):
            cur.execute(sql)
            print(f"[migrate] Added column: agents.{col}")

    if cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='view_presets'").fetchone():
        if not col_exists("view_presets", "owner_key"):
            cur.execute("ALTER TABLE view_presets ADD COLUMN owner_key VARCHAR(64) DEFAULT ''")
            print("[migrate] Added column: view_presets.owner_key")

    for tbl in ("expected_mounts", "mount_telemetry"):
        if cur.execute(f"SELECT name FROM sqlite_master WHERE type='table' AND name='{tbl}'").fetchone():
            if not col_exists(tbl, "fstab_entry"):
                cur.execute(f"ALTER TABLE {tbl} ADD COLUMN fstab_entry TEXT")
                print(f"[migrate] Added column: {tbl}.fstab_entry")

    # Existing rows created before this flow are already "registered"
    cur.execute("UPDATE agents SET registered = 1 WHERE registered IS NULL OR registered = 0")

    conn.commit()
    conn.close()


def _seed_system_config():
    from werkzeug.security import generate_password_hash
    from models import SystemConfig

    if not SystemConfig.query.get("power_admin_id"):
        db.session.add(SystemConfig(key="power_admin_id", value=os.environ.get("POWER_ADMIN_ID", "admin")))
    if not SystemConfig.query.get("power_admin_password_hash"):
        default_pw = os.environ.get("POWER_ADMIN_PASS", "9898123@Vedas")
        db.session.add(SystemConfig(key="power_admin_password_hash", value=generate_password_hash(default_pw)))
    if not SystemConfig.query.get("auto_mount_daily_enabled"):
        db.session.add(SystemConfig(key="auto_mount_daily_enabled", value="true"))
    if not SystemConfig.query.get("auto_mount_last_run"):
        db.session.add(SystemConfig(key="auto_mount_last_run", value=""))
    db.session.commit()


if __name__ == "__main__":
    application = create_app()
    port = int(os.environ.get("PORT", 1212))
    application.run(host="0.0.0.0", port=port, debug=True)
