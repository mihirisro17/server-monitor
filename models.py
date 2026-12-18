"""
models.py — All database models for the Agent-Based Server Monitor
"""
import secrets
from datetime import datetime, timezone
from extensions import db


def _utcnow():
    return datetime.now(timezone.utc)


class Agent(db.Model):
    __tablename__ = "agents"
    id               = db.Column(db.String(36),  primary_key=True, default=lambda: secrets.token_hex(8))
    name             = db.Column(db.String(128), nullable=False)
    ip               = db.Column(db.String(45),  nullable=False, default="")
    hostname         = db.Column(db.String(256), nullable=True,  default="")
    ssh_user         = db.Column(db.String(64),  nullable=True,  default="ubuntu")
    token            = db.Column(db.String(64),  unique=True, nullable=False)
    poll_interval    = db.Column(db.Integer,     default=30)      # seconds — the "crontab"
    enabled          = db.Column(db.Boolean,     default=True)
    group            = db.Column(db.String(64),  default="default")
    room_number      = db.Column(db.String(64),  nullable=True,  default="")
    rack_number      = db.Column(db.String(64),  nullable=True,  default="")
    asset_id         = db.Column(db.String(64),  nullable=True,  default="")
    hidden           = db.Column(db.Boolean,     default=False)
    provisioned      = db.Column(db.Boolean,     default=True)    # token created from app
    registered       = db.Column(db.Boolean,     default=False)   # agent has connected at least once
    last_seen        = db.Column(db.DateTime,    nullable=True)
    last_boot_time   = db.Column(db.String(64),  nullable=True)
    agent_version    = db.Column(db.String(32),  nullable=True,  default="2.0")
    agent_hash       = db.Column(db.String(64),  nullable=True)
    serial_number    = db.Column(db.String(128), nullable=True)
    last_fstab_scan  = db.Column(db.DateTime,    nullable=True)
    last_mount_sync  = db.Column(db.DateTime,    nullable=True)
    last_error       = db.Column(db.Text,        nullable=True)
    pending_commands = db.Column(db.Text,        default="[]")    # JSON list of queued commands
    created_at       = db.Column(db.DateTime,    default=_utcnow)

    metrics          = db.relationship("AgentMetric",         backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    schedule_changes = db.relationship("AgentScheduleChange", backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    alert_events     = db.relationship("AlertEvent",          backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    snapshots        = db.relationship("ProcessSnapshot",     backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    crashes          = db.relationship("CrashEvent",          backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    expected_mounts  = db.relationship("ExpectedMount",       backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    mount_telemetry  = db.relationship("MountTelemetry",      backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    operation_logs   = db.relationship("OperationLog",        backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    user_tracks      = db.relationship("UserSessionTrack",    backref="agent", lazy="dynamic", cascade="all, delete-orphan")
    cmd_results      = db.relationship("AgentCommandResult",  backref="agent", lazy="dynamic", cascade="all, delete-orphan")

    def to_dict(self):
        return {
            "id":              self.id,
            "name":            self.name,
            "ip":              self.ip,
            "hostname":        self.hostname,
            "ssh_user":        self.ssh_user or "ubuntu",
            "poll_interval":   self.poll_interval,
            "enabled":         self.enabled,
            "group":           self.group,
            "room_number":     self.room_number or "",
            "rack_number":     self.rack_number or "",
            "asset_id":        self.asset_id or "",
            "hidden":          self.hidden,
            "provisioned":     self.provisioned,
            "registered":      self.registered,
            "last_seen":       self.last_seen.isoformat() if self.last_seen else None,
            "last_boot_time":  self.last_boot_time,
            "agent_version":   self.agent_version or "2.0",
            "agent_hash":      self.agent_hash,
            "serial_number":   self.serial_number,
            "last_fstab_scan": self.last_fstab_scan.isoformat() if self.last_fstab_scan else None,
            "last_mount_sync": self.last_mount_sync.isoformat() if self.last_mount_sync else None,
            "last_error":      self.last_error,
            "created_at":      self.created_at.isoformat() if self.created_at else None,
        }


class AgentMetric(db.Model):
    __tablename__ = "agent_metrics"
    id        = db.Column(db.Integer,    primary_key=True, autoincrement=True)
    agent_id  = db.Column(db.String(36), db.ForeignKey("agents.id"), nullable=False, index=True)
    timestamp = db.Column(db.DateTime,   default=_utcnow, index=True)
    payload   = db.Column(db.Text,       nullable=False)   # JSON blob


class AgentScheduleChange(db.Model):
    """
    Audit log of every crontab/interval change made from the UI.
    Agent applies the change automatically via the /config poll endpoint.
    """
    __tablename__ = "agent_schedule_changes"
    id           = db.Column(db.Integer,    primary_key=True, autoincrement=True)
    agent_id     = db.Column(db.String(36), db.ForeignKey("agents.id"), nullable=False, index=True)
    old_interval = db.Column(db.Integer)
    new_interval = db.Column(db.Integer)
    changed_by   = db.Column(db.String(64), default="ui")
    changed_at   = db.Column(db.DateTime,   default=_utcnow)


class AlertEvent(db.Model):
    """Historical alert events for alert history, trends, and health score."""
    __tablename__ = "alert_events"
    id          = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    agent_id    = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=False, index=True)
    server_name = db.Column(db.String(128), nullable=False, index=True)
    group       = db.Column(db.String(64),  default="default")
    alert_type  = db.Column(db.String(48),  nullable=False, index=True)  # cpu|memory|storage|service_failed|temperature|mount|offline
    severity    = db.Column(db.String(24),  nullable=False, index=True)  # warning|critical
    message     = db.Column(db.Text,        nullable=False)
    value       = db.Column(db.Float,       nullable=True)
    timestamp   = db.Column(db.DateTime,    default=_utcnow, index=True)


class ProcessSnapshot(db.Model):
    """Periodic / alert-triggered snapshots of services and top CPU/memory processes."""
    __tablename__ = "process_snapshots"
    id                     = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    agent_id               = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=False, index=True)
    server_name            = db.Column(db.String(128), nullable=False, index=True)
    metric_id              = db.Column(db.Integer,     nullable=True, index=True)
    trigger_reason         = db.Column(db.String(24),  default="periodic", index=True)  # first|periodic|alert
    services_json          = db.Column(db.Text,        nullable=True)
    failed_services_json   = db.Column(db.Text,        nullable=True)
    top_cpu_processes_json = db.Column(db.Text,        nullable=True)
    top_mem_processes_json = db.Column(db.Text,        nullable=True)
    timestamp              = db.Column(db.DateTime,    default=_utcnow, index=True)


class CrashEvent(db.Model):
    """Tracks detected agent outages, unexpected reboots, and post-mortem evidence."""
    __tablename__ = "crash_events"
    id                       = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    agent_id                 = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=False, index=True)
    server_name              = db.Column(db.String(128), nullable=False, index=True)
    crash_type               = db.Column(db.String(32),  default="offline")     # offline|reboot
    cause                    = db.Column(db.String(64),  default="unknown")     # oom|kernel_panic|hardware|segfault|service_failure|unclean_shutdown|planned_reboot|unknown
    culprit                  = db.Column(db.String(256), nullable=True)
    status                   = db.Column(db.String(24),  default="open", index=True)  # open|analyzing|analyzed
    went_down_at             = db.Column(db.DateTime,    default=_utcnow, index=True)
    came_back_at             = db.Column(db.DateTime,    nullable=True)
    downtime_seconds         = db.Column(db.Float,       nullable=True)
    pre_crash_services_json  = db.Column(db.Text,        nullable=True)
    pre_crash_processes_json = db.Column(db.Text,        nullable=True)
    evidence_json            = db.Column(db.Text,        nullable=True)
    summary                  = db.Column(db.Text,        nullable=True)
    created_at               = db.Column(db.DateTime,    default=_utcnow)


class ExpectedMount(db.Model):
    """Expected mounts discovered from /etc/fstab on each agent."""
    __tablename__ = "expected_mounts"
    id          = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    agent_id    = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=False, index=True)
    server_name = db.Column(db.String(128), nullable=False)
    device      = db.Column(db.String(512), nullable=False)
    mount_point = db.Column(db.String(512), nullable=False)
    fs_type     = db.Column(db.String(64),  nullable=False)
    options     = db.Column(db.Text,        default="defaults")
    fstab_entry = db.Column(db.Text,        nullable=True)
    is_network  = db.Column(db.Boolean,     default=True)
    updated_at  = db.Column(db.DateTime,    default=_utcnow)

    __table_args__ = (
        db.UniqueConstraint("agent_id", "mount_point", name="uq_expected_mount_agent_mp"),
    )


class MountTelemetry(db.Model):
    """Latest live mount analysis telemetry reported by each agent."""
    __tablename__ = "mount_telemetry"
    id               = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    agent_id         = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=False, index=True)
    server_name      = db.Column(db.String(128), nullable=False)
    mount_point      = db.Column(db.String(512), nullable=False)
    expected_device  = db.Column(db.String(512), nullable=True)
    expected_fs_type = db.Column(db.String(64),  nullable=True)
    expected_options = db.Column(db.Text,        nullable=True)
    fstab_entry      = db.Column(db.Text,        nullable=True)
    is_mounted       = db.Column(db.Boolean,     default=False)
    status           = db.Column(db.String(32),  default="UNKNOWN")  # HEALTHY|UNMOUNTED|STALE|DEGRADED_RO|CRITICAL_SPACE|WARNING_SPACE|UNTRACKED_TEMP|ERROR
    status_reason    = db.Column(db.Text,        nullable=True)
    active_device    = db.Column(db.String(512), nullable=True)
    active_fs_type   = db.Column(db.String(64),  nullable=True)
    active_mode      = db.Column(db.String(16),  nullable=True)
    host_reachable   = db.Column(db.Boolean,     nullable=True)
    ping_latency_ms  = db.Column(db.Float,       nullable=True)
    total_bytes      = db.Column(db.BigInteger,  default=0)
    used_bytes       = db.Column(db.BigInteger,  default=0)
    avail_bytes      = db.Column(db.BigInteger,  default=0)
    usage_pct        = db.Column(db.Float,       default=0.0)
    inode_pct        = db.Column(db.Float,       default=0.0)
    latency_ms       = db.Column(db.Float,       default=0.0)
    checked_at       = db.Column(db.DateTime,    default=_utcnow)

    __table_args__ = (
        db.UniqueConstraint("agent_id", "mount_point", name="uq_mount_tel_agent_mp"),
    )


class OperationLog(db.Model):
    """Audit trail for mount scans, repairs, agent deploys, and kicks."""
    __tablename__ = "operation_logs"
    id          = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    timestamp   = db.Column(db.DateTime,    default=_utcnow, index=True)
    agent_id    = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=True, index=True)
    server_name = db.Column(db.String(128), nullable=False)
    action      = db.Column(db.String(64),  nullable=False)
    target      = db.Column(db.String(512), nullable=True)
    status      = db.Column(db.String(32),  nullable=False)
    details     = db.Column(db.Text,        nullable=True)


class UserSessionTrack(db.Model):
    """Persistent cross-server SSH user session tracking by client IP."""
    __tablename__ = "user_session_tracks"
    id                   = db.Column(db.Integer,     primary_key=True, autoincrement=True)
    agent_id             = db.Column(db.String(36),  db.ForeignKey("agents.id"), nullable=False, index=True)
    server_name          = db.Column(db.String(128), nullable=False)
    server_ip            = db.Column(db.String(45),  nullable=True)
    user_ip              = db.Column(db.String(64),  nullable=False, index=True)
    user_name            = db.Column(db.String(64),  nullable=False)
    first_seen           = db.Column(db.DateTime,    default=_utcnow)
    last_seen            = db.Column(db.DateTime,    default=_utcnow)
    total_sessions       = db.Column(db.Integer,     default=1)
    session_history_json = db.Column(db.Text,        default="[]")

    __table_args__ = (
        db.UniqueConstraint("agent_id", "user_ip", name="uq_user_track_agent_ip"),
    )


class AgentCommandResult(db.Model):
    """Stores results of on-demand commands pushed back by agents."""
    __tablename__ = "agent_command_results"
    id           = db.Column(db.Integer,    primary_key=True, autoincrement=True)
    cmd_id       = db.Column(db.String(36), unique=True, nullable=False, index=True)
    agent_id     = db.Column(db.String(36), db.ForeignKey("agents.id"), nullable=False, index=True)
    action       = db.Column(db.String(64), nullable=False)
    status       = db.Column(db.String(24), default="pending")  # pending|completed|error
    result_json  = db.Column(db.Text,       nullable=True)
    created_at   = db.Column(db.DateTime,   default=_utcnow, index=True)
    completed_at = db.Column(db.DateTime,   nullable=True)


class ViewPreset(db.Model):
    """Saved per-user view presets (selected servers, allowed sections, landing page, default flag)."""
    __tablename__ = "view_presets"
    id              = db.Column(db.String(36),  primary_key=True, default=lambda: secrets.token_hex(8))
    owner_key       = db.Column(db.String(64),  default="", index=True)
    name            = db.Column(db.String(128), nullable=False)
    server_ids_json = db.Column(db.Text,        default="[]")
    sections_json   = db.Column(db.Text,        default='["dashboard","mounts","analytics","diagnostics"]')
    landing_page    = db.Column(db.String(32),  default="dashboard")
    is_default      = db.Column(db.Boolean,     default=False)
    created_at      = db.Column(db.DateTime,    default=_utcnow)

    def to_dict(self):
        import json
        try:
            sids = json.loads(self.server_ids_json or "[]")
        except Exception:
            sids = []
        try:
            secs = json.loads(self.sections_json or "[]")
        except Exception:
            secs = ["dashboard", "mounts", "analytics", "diagnostics"]
        return {
            "id": self.id,
            "owner_key": self.owner_key or "",
            "name": self.name,
            "server_ids": sids,
            "sections": secs,
            "landing_page": self.landing_page or "dashboard",
            "is_default": bool(self.is_default),
            "created_at": self.created_at.isoformat() if self.created_at else None,
        }


class SystemConfig(db.Model):
    """Key-value store for central portal settings (e.g. Power Control Admin ID & hashed password)."""
    __tablename__ = "system_config"
    key        = db.Column(db.String(64), primary_key=True)
    value      = db.Column(db.Text, nullable=False, default="")
    updated_at = db.Column(db.DateTime, default=_utcnow)
