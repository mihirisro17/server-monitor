"""
alert_socket.py — Non-blocking push-alert forwarder to http://127.0.0.1:5015/push-alert.
Provides direct `send_alert_to_socket(...)` plus thread-pool dispatch and cooldown deduplication
so periodic telemetry polls never flood the receiver or stall SQLite write transactions.
"""
from concurrent.futures import ThreadPoolExecutor
import os
import socket
import threading
import time

import requests

ALERT_ENDPOINT = os.environ.get("ALERT_ENDPOINT", "http://127.0.0.1:5015/push-alert")
MONITOR_SOURCE = os.environ.get("MONITOR_SOURCE", "server_monitor_dashboard")
TIMEOUT = float(os.environ.get("ALERT_TIMEOUT", "3"))
ALERT_COOLDOWN_SEC = float(os.environ.get("ALERT_COOLDOWN_SEC", "300"))

_HOST_NAME = socket.gethostname()
_EXECUTOR = ThreadPoolExecutor(max_workers=4, thread_name_prefix="alert-push")
_STATE_LOCK = threading.Lock()
_ACTIVE_ALERTS = {}  # (agent_id, dedupe_key) -> (severity, last_sent_monotonic)
_SEVERITY_RANK = {"info": 0, "warning": 1, "critical": 2}


def send_alert_to_socket(category, alert_type, message, server_name, metadata=None):
    """Push a single alert payload to the configured alert socket HTTP endpoint."""
    meta = dict(metadata or {})
    meta.setdefault("monitor_host", _HOST_NAME)
    payload = {
        "category": category,            # e.g. "server"
        "type": alert_type,              # e.g. "offline", "cpu_high"
        "message": message,
        "source": MONITOR_SOURCE,        # identifies THIS monitoring system
        "server": server_name,
        "metadata": meta,
    }
    try:
        r = requests.post(ALERT_ENDPOINT, json=payload, timeout=TIMEOUT)
        if not r.ok:
            print("Failed to push alert:", r.status_code, r.text)
            return False
        return True
    except Exception as exc:
        print("Error pushing alert:", exc)
        return False


def dispatch_alert_async(category, alert_type, message, server_name, metadata=None):
    """Queue `send_alert_to_socket` onto a bounded background thread pool."""
    try:
        _EXECUTOR.submit(send_alert_to_socket, category, alert_type, message, server_name, metadata)
    except Exception as exc:
        print("Error scheduling alert push:", exc)


def clear_agent_active_alerts(agent_id):
    """Reset active alert cooldown state for an agent (e.g. when transitioning offline)."""
    with _STATE_LOCK:
        stale_keys = [k for k in _ACTIVE_ALERTS if k[0] == agent_id]
        for k in stale_keys:
            _ACTIVE_ALERTS.pop(k, None)


def dispatch_periodic_alerts(agent_id, server_name, alert_items, active_keys=None):
    """
    Clear resolved alert keys for `agent_id` and asynchronously push new, escalated,
    or cooldown-expired alert items to the socket endpoint.
    """
    now_mono = time.monotonic()
    active_set = set(active_keys or ())
    to_send = []

    with _STATE_LOCK:
        if active_keys is not None:
            resolved = [k for k in _ACTIVE_ALERTS if k[0] == agent_id and k[1] not in active_set]
            for k in resolved:
                _ACTIVE_ALERTS.pop(k, None)

        for item in alert_items or ():
            dedupe_key = item.get("dedupe_key") or item.get("alert_type")
            sev = item.get("severity") or "warning"
            state_key = (agent_id, dedupe_key)
            prev = _ACTIVE_ALERTS.get(state_key)

            should_send = False
            if prev is None:
                should_send = True
            else:
                prev_sev, prev_ts = prev
                if _SEVERITY_RANK.get(sev, 0) > _SEVERITY_RANK.get(prev_sev, 0):
                    should_send = True
                elif (now_mono - prev_ts) >= ALERT_COOLDOWN_SEC:
                    should_send = True

            if should_send:
                _ACTIVE_ALERTS[state_key] = (sev, now_mono)
                to_send.append(item)

    for item in to_send:
        dispatch_alert_async(
            item.get("category", "server"),
            item["alert_type"],
            item["message"],
            server_name,
            item.get("metadata"),
        )
