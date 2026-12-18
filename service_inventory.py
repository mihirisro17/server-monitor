"""
service_inventory.py — Cross-fleet normalization and indexing of Web Servers,
Databases, NTP, DHCP, DNS, WSGI/ASGI (Gunicorn, Uvicorn, uWSGI), and
Python Frameworks (Flask, Django, FastAPI).

Uses deep telemetry in `metrics["service_stacks"]` reported by agent.py >= 2.1.0,
and falls back cleanly to heuristic extraction from `listening_ports`, `services`,
and `processes` when an agent has not yet applied its OTA update.
"""
import json
import os
import re
import threading
from datetime import datetime, timezone

from extensions import get_data_root

_GEOENTITY_RE = re.compile(r"geo[-_ ]?entit(?:y|i)|geoenity", re.I)
_RIDAM_PRIMARY_RE = re.compile(r"rds[-_ ]?map[-_ ]?server|rds[-_ ]?server|vedas[-_ ]?raster[-_ ]?map[-_ ]?server|ridam|\[ridam\]", re.I)
_RIDAM_GENERIC_RE = re.compile(r"rds[-_ ]?map|vedas[-_ ]?raster[-_ ]?map|ridam|\[ridam\]", re.I)
_GENERIC_UNITS = {"", "user@1000", "gunicorn", "uvicorn", "uwsgi", "python", "python3"}


def _is_generic_unit(unit_name):
    low = str(unit_name or "").strip().lower()
    if low.endswith(".service"):
        low = low[:-8]
    return (not low) or (low in _GENERIC_UNITS) or low.startswith(("session-", "user@"))



CATEGORY_META = [
    {"key": "web", "label": "Web Servers", "icon": "fa-globe", "color": "#38bdf8"},
    {"key": "database", "label": "Databases", "icon": "fa-database", "color": "#a855f7"},
    {"key": "nfs", "label": "NFS Servers", "icon": "fa-hdd", "color": "#14b8a6"},
    {"key": "ntp", "label": "NTP / Time", "icon": "fa-clock", "color": "#22d3ee"},
    {"key": "dhcp", "label": "DHCP Servers", "icon": "fa-ethernet", "color": "#f59e0b"},
    {"key": "dns", "label": "DNS Servers", "icon": "fa-sitemap", "color": "#10b981"},
    {"key": "wsgi", "label": "WSGI / ASGI Servers", "icon": "fa-cogs", "color": "#6366f1"},
    {"key": "framework", "label": "Flask / Django / Python Web", "icon": "fa-code", "color": "#ec4899"},
]
CATEGORY_LABEL_BY_KEY = {c["key"]: c["label"] for c in CATEGORY_META}
CATEGORY_ORDER = {c["key"]: idx for idx, c in enumerate(CATEGORY_META)}


def _extract_pids_from_ss(proc_str):
    return [int(p) for p in re.findall(r"pid=(\d+)", str(proc_str or ""))]


def _extract_proc_names_from_ss(proc_str):
    return re.findall(r'\("([^"]+)",pid=\d+', str(proc_str or ""))


def _extract_target_and_env(cmd):
    cmd_s = str(cmd or "")
    env_name = ""
    mc = re.search(r"/(?:mini|ana)conda[^/]*/envs/([^/]+)/bin/", cmd_s)
    if mc:
        env_name = mc.group(1)
    else:
        mv = re.search(r"/([^/]*(?:venv|env)[^/]*)/bin/python", cmd_s, re.I)
        if mv:
            env_name = mv.group(1)

    target = ""
    parts = cmd_s.split()
    for t in reversed(parts):
        if t.startswith("-"):
            continue
        if ":" in t and not t.startswith(("http:", "https:", "/")) and not re.match(r"^(?:\d+\.){3}\d+:\d+$", t) and not re.match(r"^\[::\]:\d+$", t) and not re.match(r"^0\.0\.0\.0:\d+$", t):
            target = t[:100]
            break
    if not target:
        for t in parts:
            if t.endswith(".py") and not t.endswith("/agent.py"):
                target = t[:120]
                break
    return env_name, target


_GENERIC_DIRS = {"/", "/root", "/home", "/tmp", "/var", "/var/tmp", "/opt", "/usr", "/etc"}


def _derive_app_name(item):
    cat = str(item.get("category") or "").lower()
    skey = str(item.get("service_key") or "").lower()
    if cat not in ("wsgi", "framework") and skey not in (
        "gunicorn", "uvicorn", "uwsgi", "waitress", "daphne", "hypercorn",
        "flask", "django", "fastapi", "tornado", "aiohttp", "python_web",
    ):
        return str(item.get("app_name") or "")

    unit = str(item.get("unit") or "").strip()
    target = str(item.get("app_target") or "").strip()
    cwd = str(item.get("cwd") or "").strip()
    env_name = str(item.get("env_name") or "").strip()
    cmd = str(item.get("command") or "").strip()
    explicit = str(item.get("app_name") or "").strip()

    primary_blob = f"{explicit} {unit} {target} {cwd}".lower()
    full_blob = f"{explicit} {unit} {target} {cwd} {env_name} {cmd}".lower()

    if _GEOENTITY_RE.search(full_blob):
        return "geoentity"

    if _RIDAM_PRIMARY_RE.search(primary_blob):
        return "ridam"
    if _is_generic_unit(unit) and _RIDAM_GENERIC_RE.search(full_blob):
        return "ridam"

    if explicit:
        return explicit
    if unit and not _is_generic_unit(unit):
        return unit
    if cwd and cwd not in _GENERIC_DIRS and not (cwd.startswith("/home/") and cwd.strip("/").count("/") == 1):
        return cwd.rstrip("/").rsplit("/", 1)[-1] or cwd
    if target:
        stem = target.split(":", 1)[0]
        if stem.endswith(".py"):
            stem = stem.rsplit("/", 1)[-1][:-3]
        if stem not in ("app", "main", "run", "server", "server_main", "wsgi", "asgi", "application"):
            return stem
    return env_name or ""


def _normalize_stack_entry(item):
    if not isinstance(item, dict):
        return None
    cat = str(item.get("category") or "wsgi").lower()
    if cat not in CATEGORY_LABEL_BY_KEY:
        cat = "wsgi"
    skey_norm = str(item.get("service_key") or "unknown").lower()
    ports = [str(p) for p in (item.get("ports") or []) if p]
    if skey_norm == "nfs_server":
        ports = [p for p in ports if ":" not in p or (p.split(":")[-1].isdigit() and int(p.split(":")[-1]) in (2049, 20048, 111))]
    port_nums = sorted({
        int(str(p).split(":")[-1])
        for p in ports
        if ":" in str(p) and str(p).split(":")[-1].isdigit()
    } | {
        int(pn) for pn in (item.get("port_numbers") or []) if (isinstance(pn, int) or str(pn).isdigit()) and (skey_norm != "nfs_server" or int(pn) in (2049, 20048, 111))
    })
    norm = {
        "category": cat,
        "category_label": item.get("category_label") or CATEGORY_LABEL_BY_KEY[cat],
        "service_key": str(item.get("service_key") or "unknown").lower(),
        "service_name": str(item.get("service_name") or item.get("engine") or "Service"),
        "app_name": str(item.get("app_name") or ""),
        "engine": str(item.get("engine") or item.get("service_key") or "").lower(),
        "framework": str(item.get("framework") or ""),
        "runtime": str(item.get("runtime") or item.get("service_name") or ""),
        "status": str(item.get("status") or "running").lower(),
        "role": str(item.get("role") or ""),
        "ports": sorted(set(ports)),
        "port_numbers": port_nums,
        "pids": [int(x) for x in (item.get("pids") or []) if str(x).isdigit()][:20],
        "worker_count": int(item.get("worker_count") or 0),
        "unit": str(item.get("unit") or ""),
        "cwd": str(item.get("cwd") or ""),
        "env_name": str(item.get("env_name") or ""),
        "app_target": str(item.get("app_target") or ""),
        "command": str(item.get("command") or "")[:240],
        "source": str(item.get("source") or "process+socket"),
        "details": str(item.get("details") or ""),
        "confidence": str(item.get("confidence") or ("inferred" if item.get("source") == "inferred" else "exact")),
    }
    norm["app_name"] = _derive_app_name(norm)
    return norm


def infer_stacks_from_legacy_metrics(m):
    """Best-effort stack extraction from pre-2.1.0 listening_ports, services, processes."""
    if not isinstance(m, dict) or not m:
        return []

    ports = m.get("listening_ports") or []
    svcs = m.get("services") or []
    procs = []
    seen_p = set()
    for p in (m.get("processes") or []) + (m.get("top_cpu_processes") or []) + (m.get("top_mem_processes") or []):
        if isinstance(p, dict) and p.get("pid") not in seen_p:
            seen_p.add(p.get("pid"))
            procs.append(p)

    svc_by_low = {str(s.get("name") or "").lower(): s for s in svcs if isinstance(s, dict)}
    buckets = {}

    def _add(bkey, init, port_label="", pids=None):
        if bkey not in buckets:
            buckets[bkey] = init
        b = buckets[bkey]
        if port_label and port_label not in b["ports"]:
            b["ports"].append(port_label)
        for pid in (pids or []):
            if pid not in b["pids"]:
                b["pids"].append(pid)

    # 1. Inspect systemd services for well-known Web/DB/NTP/DHCP/DNS units
    unit_rules = [
        (r"^nginx(?:_|$)", ("web", "Web Server", "nginx", "Nginx", "Reverse Proxy / Web")),
        (r"^(?:apache2|httpd)$", ("web", "Web Server", "apache2", "Apache HTTP Server", "Web / VirtualHost Server")),
        (r"^caddy$", ("web", "Web Server", "caddy", "Caddy", "Web / Auto-HTTPS Proxy")),
        (r"^haproxy$", ("web", "Web Server", "haproxy", "HAProxy", "Load Balancer")),
        (r"^traefik$", ("web", "Web Server", "traefik", "Traefik", "Reverse Proxy")),
        (r"^postgresql(?:@|$)", ("database", "Database", "postgresql", "PostgreSQL", "Relational DB")),
        (r"^pgbouncer$", ("database", "Database", "pgbouncer", "PgBouncer", "PostgreSQL Pooler")),
        (r"^(?:mysql|mariadb)$", ("database", "Database", "mysql", "MySQL / MariaDB", "Relational DB")),
        (r"^mongod$", ("database", "Database", "mongodb", "MongoDB", "NoSQL Document DB")),
        (r"^redis(?:-server)?$", ("database", "Database", "redis", "Redis", "In-Memory Cache / DB")),
        (r"^(?:chrony|chronyd)$", ("ntp", "NTP / Time", "chrony", "Chrony NTP", "Time Sync")),
        (r"^(?:ntp|ntpd|ntpsec)$", ("ntp", "NTP / Time", "ntpd", "NTPd", "NTP Time Server")),
        (r"^systemd-timesyncd$", ("ntp", "NTP / Time", "timesyncd", "systemd-timesyncd", "Time Sync Client")),
        (r"^(?:isc-dhcp-server|dhcpd)$", ("dhcp", "DHCP Server", "isc_dhcp", "ISC DHCP Server", "DHCP Server")),
        (r"^kea-dhcp[46]?(?:-server)?$", ("dhcp", "DHCP Server", "kea_dhcp", "Kea DHCP", "DHCP Server")),
        (r"^(?:bind9|named)$", ("dns", "DNS Server", "bind9", "BIND9 (named)", "DNS Server")),
        (r"^unbound$", ("dns", "DNS Server", "unbound", "Unbound", "Recursive DNS")),
        (r"^coredns$", ("dns", "DNS Server", "coredns", "CoreDNS", "DNS Server")),
        (r"^(?:nfs-server|nfs-kernel-server|nfs-ganesha)$", ("nfs", "NFS Server", "nfs_server", "NFS Server", "NFS File Server")),
    ]

    for uname_low, s in svc_by_low.items():
        act = str(s.get("active") or "")
        if act not in ("active", "failed"):
            continue
        for pat, (cat, cat_lbl, skey, sname, role) in unit_rules:
            if re.match(pat, uname_low):
                st = "running" if act == "active" else "failed"
                display_name = sname
                if skey == "postgresql":
                    mv = re.search(r"@(\d+)-", uname_low)
                    if mv:
                        display_name = f"PostgreSQL {mv.group(1)}"
                # Avoid duplicate postgresql + postgresql@16-main entries
                dedupe_key = skey if skey in ("postgresql", "mysql", "redis", "nfs_server") else (skey, uname_low if st == "failed" else "")
                if dedupe_key in buckets and "@" in uname_low:
                    buckets[dedupe_key]["service_name"] = display_name
                    buckets[dedupe_key]["unit"] = s.get("name", "")
                    if st == "failed" and buckets[dedupe_key]["status"] != "running":
                        buckets[dedupe_key]["status"] = "failed"
                else:
                    _add(
                        dedupe_key,
                        {
                            "category": cat, "category_label": cat_lbl,
                            "service_key": skey, "service_name": display_name,
                            "engine": skey, "framework": "", "runtime": display_name,
                            "status": st, "role": role,
                            "ports": [], "pids": [], "worker_count": 0,
                            "unit": s.get("name", ""), "cwd": "", "env_name": "", "app_target": "",
                            "command": s.get("description", ""), "source": "inferred",
                            "details": "From systemd unit (waiting OTA scan for deep details)" if st == "running" else f"Failed systemd unit: {s.get('description', uname_low)}",
                            "confidence": "inferred",
                        },
                    )
                break

    # 2. Match processes to map gunicorn/uvicorn/flask/django/postgres commands
    proc_by_pid = {int(p["pid"]): p for p in procs if str(p.get("pid", "")).isdigit()}
    proc_cmd_by_name = {}
    for p in procs:
        cmd = str(p.get("cmd") or p.get("command") or "")
        pn = str(p.get("name") or "").lower()
        proc_cmd_by_name.setdefault(pn, []).append(p)

    # Track per-port WSGI/Python listeners from ss output
    for pr in ports:
        if not isinstance(pr, dict):
            continue
        proto = str(pr.get("proto") or "").lower()
        port = str(pr.get("port") or "")
        addr = str(pr.get("address") or "")
        praw = str(pr.get("process") or "")
        names = _extract_proc_names_from_ss(praw)
        pids = _extract_pids_from_ss(praw)
        plabel = f"{proto}:{port}" if port else ""
        pname_low = (names[0].lower() if names else "")

        if "nginx" in pname_low:
            _add("nginx", {
                "category": "web", "category_label": "Web Server",
                "service_key": "nginx", "service_name": "Nginx",
                "engine": "nginx", "framework": "", "runtime": "Nginx",
                "status": "running", "role": "Reverse Proxy / Web",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "nginx", "cwd": "", "env_name": "", "app_target": "",
                "command": "nginx", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "apache2" in pname_low or "httpd" in pname_low:
            _add("apache2", {
                "category": "web", "category_label": "Web Server",
                "service_key": "apache2", "service_name": "Apache HTTP Server",
                "engine": "apache2", "framework": "", "runtime": "Apache",
                "status": "running", "role": "Web Server",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "apache2", "cwd": "", "env_name": "", "app_target": "",
                "command": "apache2", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "postgres" in pname_low:
            bkey = "postgresql" if "postgresql" in buckets else ("postgresql", "")
            _add(bkey, {
                "category": "database", "category_label": "Database",
                "service_key": "postgresql", "service_name": "PostgreSQL",
                "engine": "postgresql", "framework": "", "runtime": "PostgreSQL",
                "status": "running", "role": "Relational DB",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "postgresql", "cwd": "", "env_name": "", "app_target": "",
                "command": "postgres", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "mongod" in pname_low:
            _add("mongodb", {
                "category": "database", "category_label": "Database",
                "service_key": "mongodb", "service_name": "MongoDB",
                "engine": "mongodb", "framework": "", "runtime": "MongoDB",
                "status": "running", "role": "NoSQL Document DB",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "mongod", "cwd": "", "env_name": "", "app_target": "",
                "command": "mongod", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "redis-server" in pname_low:
            _add("redis", {
                "category": "database", "category_label": "Database",
                "service_key": "redis", "service_name": "Redis",
                "engine": "redis", "framework": "", "runtime": "Redis",
                "status": "running", "role": "In-Memory Cache / DB",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "redis", "cwd": "", "env_name": "", "app_target": "",
                "command": "redis-server", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "chronyd" in pname_low:
            _add(("chrony", ""), {
                "category": "ntp", "category_label": "NTP / Time",
                "service_key": "chrony", "service_name": "Chrony NTP",
                "engine": "chrony", "framework": "", "runtime": "Chrony",
                "status": "running", "role": "NTP Time Server" if port == "123" else "Time Sync",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "chrony", "cwd": "", "env_name": "", "app_target": "",
                "command": "chronyd", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "ntpd" in pname_low:
            _add(("ntpd", ""), {
                "category": "ntp", "category_label": "NTP / Time",
                "service_key": "ntpd", "service_name": "NTPd",
                "engine": "ntpd", "framework": "", "runtime": "NTPd",
                "status": "running", "role": "NTP Time Server",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "ntp", "cwd": "", "env_name": "", "app_target": "",
                "command": "ntpd", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif "dnsmasq" in pname_low:
            if port == "53":
                _add(("dnsmasq_dns", ""), {
                    "category": "dns", "category_label": "DNS Server",
                    "service_key": "dnsmasq_dns", "service_name": "Dnsmasq (DNS)",
                    "engine": "dnsmasq", "framework": "", "runtime": "dnsmasq",
                    "status": "running", "role": "DNS Forwarder / Resolver",
                    "ports": [], "pids": [], "worker_count": 1,
                    "unit": "dnsmasq", "cwd": "", "env_name": "", "app_target": "",
                    "command": "dnsmasq", "source": "inferred", "details": "", "confidence": "inferred",
                }, plabel, pids)
            elif port in ("67", "547"):
                _add(("dnsmasq_dhcp", ""), {
                    "category": "dhcp", "category_label": "DHCP Server",
                    "service_key": "dnsmasq_dhcp", "service_name": "Dnsmasq (DHCP)",
                    "engine": "dnsmasq", "framework": "", "runtime": "dnsmasq",
                    "status": "running", "role": "DHCP Address Server",
                    "ports": [], "pids": [], "worker_count": 1,
                    "unit": "dnsmasq", "cwd": "", "env_name": "", "app_target": "",
                    "command": "dnsmasq", "source": "inferred", "details": "", "confidence": "inferred",
                }, plabel, pids)
        elif port == "2049":
            _add("nfs_server", {
                "category": "nfs", "category_label": "NFS Server",
                "service_key": "nfs_server", "service_name": "NFS Server",
                "engine": "nfsd", "framework": "", "runtime": "Kernel nfsd / nfs-server",
                "status": "running", "role": "NFS File Server",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "nfs-server", "cwd": "", "env_name": "", "app_target": "",
                "command": "nfsd", "source": "inferred", "details": "Port 2049 listening", "confidence": "inferred",
            }, plabel, pids)
        elif "systemd-resolve" in pname_low and addr.split("%", 1)[0] not in ("127.0.0.53", "127.0.0.54", "127.0.0.1", "::1"):
            _add(("systemd_resolved", ""), {
                "category": "dns", "category_label": "DNS Server",
                "service_key": "systemd_resolved", "service_name": "systemd-resolved",
                "engine": "systemd-resolved", "framework": "", "runtime": "systemd-resolved",
                "status": "running", "role": "Network DNS Listener",
                "ports": [], "pids": [], "worker_count": 1,
                "unit": "systemd-resolved", "cwd": "", "env_name": "", "app_target": "",
                "command": "systemd-resolved", "source": "inferred", "details": "", "confidence": "inferred",
            }, plabel, pids)
        elif any(x in pname_low for x in ("gunicorn", "uvicorn", "uwsgi", "waitress", "daphne", "hypercorn")) and proto.startswith("tcp"):
            eng = next(x for x in ("gunicorn", "uvicorn", "uwsgi", "waitress", "daphne", "hypercorn") if x in pname_low)
            display = {"gunicorn": "Gunicorn", "uvicorn": "Uvicorn", "uwsgi": "uWSGI", "waitress": "Waitress", "daphne": "Daphne", "hypercorn": "Hypercorn"}[eng]
            matched_proc = next((proc_by_pid[pid] for pid in pids if pid in proc_by_pid), None)
            cmd_txt = (matched_proc or {}).get("cmd", "")
            env_nm, tgt = _extract_target_and_env(cmd_txt)
            fw_hint = ""
            lc = cmd_txt.lower()
            if "django" in lc or ".wsgi:application" in lc or ".asgi:application" in lc or eng == "daphne":
                fw_hint = "Django"
            elif "flask" in lc or "flask_app" in lc:
                fw_hint = "Flask"
            _add((eng, port), {
                "category": "wsgi", "category_label": "WSGI / ASGI Server",
                "service_key": eng, "service_name": display,
                "engine": eng, "framework": fw_hint, "runtime": display,
                "status": "running", "role": f"Python {'ASGI' if eng in ('uvicorn','daphne','hypercorn') else 'WSGI'} Server",
                "ports": [], "pids": [], "worker_count": max(1, len(pids)),
                "unit": "", "cwd": "", "env_name": env_nm, "app_target": tgt,
                "command": cmd_txt[:200] or f"{eng} on {plabel}", "source": "inferred",
                "details": "Detected from listening socket (deep framework check on next agent OTA sync)", "confidence": "inferred",
            }, plabel, pids)
        elif pname_low.startswith("python") and proto.startswith("tcp"):
            matched_proc = next((proc_by_pid[pid] for pid in pids if pid in proc_by_pid), None)
            cmd_txt = (matched_proc or {}).get("cmd", "")
            if "/agent.py" in cmd_txt:
                continue
            env_nm, tgt = _extract_target_and_env(cmd_txt)
            lc = cmd_txt.lower()
            fw = "Django" if ("manage.py" in lc or "django" in lc) else ("Flask" if ("flask" in lc or "flask_env" in lc or "werkzeug" in lc) else ("Uvicorn" if "uvicorn" in lc else "Python HTTP"))
            if "uvicorn" in lc:
                _add(("uvicorn", port), {
                    "category": "wsgi", "category_label": "WSGI / ASGI Server",
                    "service_key": "uvicorn", "service_name": "Uvicorn",
                    "engine": "uvicorn", "framework": "", "runtime": "Uvicorn",
                    "status": "running", "role": "Python ASGI Server",
                    "ports": [], "pids": [], "worker_count": max(1, len(pids)),
                    "unit": "", "cwd": "", "env_name": env_nm, "app_target": tgt,
                    "command": cmd_txt[:200], "source": "inferred", "details": "", "confidence": "inferred",
                }, plabel, pids)
            else:
                skey = "django" if fw == "Django" else ("flask" if fw == "Flask" else "python_web")
                _add(("py", port), {
                    "category": "framework", "category_label": "Flask / Django / Python Web",
                    "service_key": skey, "service_name": fw if fw in ("Flask", "Django") else "Python HTTP / WSGI",
                    "engine": "python", "framework": fw, "runtime": "Python",
                    "status": "running", "role": f"{fw} Service",
                    "ports": [], "pids": [], "worker_count": max(1, len(pids)),
                    "unit": "", "cwd": "", "env_name": env_nm, "app_target": tgt,
                    "command": cmd_txt[:200] or f"python listening on {plabel}", "source": "inferred",
                    "details": "Detected from listening socket (deep AST/cwd check on agent OTA sync)", "confidence": "inferred",
                }, plabel, pids)

    # 3. Also catch gunicorn / uvicorn / manage.py / tomcat in processes when ss was truncated
    existing_ports_cmds = " ".join(b.get("command", "") + " " + " ".join(b.get("ports", [])) for b in buckets.values()).lower()
    for p in procs:
        cmd = str(p.get("cmd") or p.get("command") or "")
        lc = cmd.lower()
        if not cmd or "/agent.py" in lc:
            continue
        env_nm, tgt = _extract_target_and_env(cmd)
        if "apache-tomcat" in lc or "org.apache.catalina" in lc:
            _add("tomcat", {
                "category": "web", "category_label": "Web Server",
                "service_key": "tomcat", "service_name": "Apache Tomcat",
                "engine": "tomcat", "framework": "Java Servlet", "runtime": "JVM / Tomcat",
                "status": "running", "role": "Java Web Container",
                "ports": [], "pids": [p.get("pid")], "worker_count": 1,
                "unit": "", "cwd": "", "env_name": "", "app_target": "",
                "command": cmd[:200], "source": "inferred", "details": "", "confidence": "inferred",
            })
        elif "-m uvicorn" in lc or "/uvicorn" in lc:
            pm = re.search(r"--port\s+(\d+)", lc)
            pport = pm.group(1) if pm else str(p.get("pid"))
            if ("uvicorn", pport) not in buckets:
                _add(("uvicorn", pport), {
                    "category": "wsgi", "category_label": "WSGI / ASGI Server",
                    "service_key": "uvicorn", "service_name": "Uvicorn",
                    "engine": "uvicorn", "framework": "", "runtime": "Uvicorn",
                    "status": "running", "role": "Python ASGI Server",
                    "ports": [f"tcp:{pm.group(1)}"] if pm else [], "pids": [p.get("pid")], "worker_count": 1,
                    "unit": "", "cwd": "", "env_name": env_nm, "app_target": tgt,
                    "command": cmd[:200], "source": "inferred", "details": "", "confidence": "inferred",
                })
        elif "/gunicorn" in lc or "bin/gunicorn" in lc:
            bm = re.search(r"(?:-b|--bind)\s+[^:\s]+:(\d+)", lc)
            pport = bm.group(1) if bm else str(p.get("pid"))
            if ("gunicorn", pport) not in buckets and (not bm or f":{bm.group(1)}" not in existing_ports_cmds):
                fw_hint = "Django" if (".wsgi:" in lc or "django" in lc) else ("Flask" if "flask" in lc else "")
                wm = re.search(r"(?:-w|--workers)\s+(\d+)", lc)
                _add(("gunicorn", pport), {
                    "category": "wsgi", "category_label": "WSGI / ASGI Server",
                    "service_key": "gunicorn", "service_name": "Gunicorn",
                    "engine": "gunicorn", "framework": fw_hint, "runtime": "Gunicorn",
                    "status": "running", "role": "Python WSGI Server",
                    "ports": [f"tcp:{bm.group(1)}"] if bm else [], "pids": [p.get("pid")],
                    "worker_count": int(wm.group(1)) if wm else 1,
                    "unit": "", "cwd": "", "env_name": env_nm, "app_target": tgt,
                    "command": cmd[:200], "source": "inferred", "details": "", "confidence": "inferred",
                })
        elif "manage.py runserver" in lc or "django" in lc:
            _add(("django_proc", str(p.get("pid"))), {
                "category": "framework", "category_label": "Flask / Django / Python Web",
                "service_key": "django", "service_name": "Django",
                "engine": "python", "framework": "Django", "runtime": "Django",
                "status": "running", "role": "Django Application",
                "ports": [], "pids": [p.get("pid")], "worker_count": 1,
                "unit": "", "cwd": "", "env_name": env_nm, "app_target": tgt,
                "command": cmd[:200], "source": "inferred", "details": "", "confidence": "inferred",
            })

    out = []
    for raw in buckets.values():
        norm = _normalize_stack_entry(raw)
        if norm:
            out.append(norm)
    out.sort(key=lambda x: (0 if x["status"] == "running" else 1, CATEGORY_ORDER.get(x["category"], 9), x["service_name"]))
    return out


def classify_server_stacks(m):
    """Return normalized list of detected stacks + boolean deep_scanned flag."""
    if not isinstance(m, dict):
        return [], False
    if isinstance(m.get("service_stacks"), list):
        items = [_normalize_stack_entry(x) for x in m["service_stacks"]]
        return [x for x in items if x], True
    return infer_stacks_from_legacy_metrics(m), False


def compact_stack_tags(m):
    """Short lowercase service/framework tags for fast /api/status filtering."""
    stacks, deep = classify_server_stacks(m)
    tags = []
    seen = set()
    for st in stacks:
        for t in (st.get("service_key"), st.get("framework").lower().split()[0] if st.get("framework") else "", (st.get("app_name") or "").lower()):
            if t and t not in seen:
                seen.add(t)
                tags.append(t)
    return {"tags": tags, "count": len(stacks), "deep": deep}


def build_fleet_service_inventory(server_rows):
    """
    Build BOTH:
      - services_index: Service-wise view across all servers (including cross-cutting
        Flask / Django framework groups even when served via Gunicorn / Uvicorn / uWSGI)
      - servers: Server-wise breakdown with full per-host stack details
      - summary: Fleet-wide KPI counts for Web, DB, NTP, DHCP, DNS, WSGI/ASGI, Flask, Django
    """
    servers_out = []
    service_buckets = {}  # service_key -> metadata + per_server dict

    CANONICAL_SERVICE_NAMES = {
        "postgresql": "PostgreSQL",
        "kea_dhcp": "Kea DHCP",
        "nginx": "Nginx",
        "apache2": "Apache HTTP Server",
        "mysql": "MySQL / MariaDB",
        "mongodb": "MongoDB",
        "redis": "Redis",
        "nfs_server": "NFS Server",
        "chrony": "Chrony NTP",
        "ntpd": "NTPd",
        "timesyncd": "systemd-timesyncd",
        "dnsmasq_dns": "Dnsmasq (DNS)",
        "dnsmasq_dhcp": "Dnsmasq (DHCP)",
        "isc_dhcp": "ISC DHCP Server",
        "bind9": "BIND9 (named)",
        "gunicorn": "Gunicorn",
        "uvicorn": "Uvicorn",
        "uwsgi": "uWSGI",
        "waitress": "Waitress",
        "daphne": "Daphne",
        "hypercorn": "Hypercorn",
        "flask": "Flask",
        "django": "Django",
        "fastapi": "FastAPI",
        "geoentity": "geoentity",
        "ridam": "ridam",
    }

    def _register_service_instance(srv_meta, inst, override_key=None, override_name=None, override_cat=None, override_cat_lbl=None):
        skey = override_key or inst["service_key"]
        sname = override_name or CANONICAL_SERVICE_NAMES.get(skey, inst["service_name"])
        cat = override_cat or inst["category"]
        cat_lbl = override_cat_lbl or inst["category_label"]
        if skey not in service_buckets:
            service_buckets[skey] = {
                "service_key": skey,
                "service_name": sname,
                "category": cat,
                "category_label": cat_lbl,
                "by_server": {},
            }
        sb = service_buckets[skey]
        aid = srv_meta["agent_id"]
        if aid not in sb["by_server"]:
            sb["by_server"][aid] = {
                "agent_id": aid,
                "server_name": srv_meta["server_name"],
                "ip": srv_meta["ip"],
                "group": srv_meta["group"],
                "room_number": srv_meta["room_number"],
                "rack_number": srv_meta["rack_number"],
                "server_status": srv_meta["status"],
                "deep_scanned": srv_meta["deep_scanned"],
                "instances": [],
                "ports": [],
                "frameworks": [],
                "runtimes": [],
                "units": [],
                "running_count": 0,
                "failed_count": 0,
            }
        host_rec = sb["by_server"][aid]
        host_rec["instances"].append(inst)
        if inst["status"] == "failed":
            host_rec["failed_count"] += 1
        else:
            host_rec["running_count"] += 1
        for p in inst["ports"]:
            if p not in host_rec["ports"]:
                host_rec["ports"].append(p)
        if inst["framework"] and inst["framework"] not in host_rec["frameworks"]:
            host_rec["frameworks"].append(inst["framework"])
        if inst["runtime"] and inst["runtime"] not in host_rec["runtimes"]:
            host_rec["runtimes"].append(inst["runtime"])
        if inst["unit"] and inst["unit"] not in host_rec["units"]:
            host_rec["units"].append(inst["unit"])

    kpi_servers = {
        "web": set(),
        "database": set(),
        "nfs": set(),
        "ntp_server": set(),
        "ntp_any": set(),
        "dhcp": set(),
        "dns": set(),
        "gunicorn": set(),
        "uvicorn": set(),
        "uwsgi": set(),
        "wsgi_any": set(),
        "flask": set(),
        "django": set(),
        "fastapi": set(),
        "geoentity": set(),
        "ridam": set(),
    }

    deep_scanned_cnt = 0
    for sr in server_rows:
        m = sr.get("metrics") or {}
        stacks, deep = classify_server_stacks(m)
        if deep:
            deep_scanned_cnt += 1

        srv_meta = {
            "agent_id": sr["agent_id"],
            "server_name": sr["name"],
            "ip": sr.get("ip") or "",
            "group": sr.get("group") or "default",
            "room_number": sr.get("room_number") or "",
            "rack_number": sr.get("rack_number") or "",
            "status": sr.get("status") or "offline",
            "agent_version": sr.get("agent_version") or m.get("agent_version") or "2.0.0",
            "deep_scanned": deep,
            "stack_count": len(stacks),
            "stacks": stacks,
            "categories_present": sorted({st["category"] for st in stacks}, key=lambda k: CATEGORY_ORDER.get(k, 9)),
            "tags": sorted({
                t for st in stacks for t in (st["service_key"], st["framework"].lower().split()[0] if st["framework"] else "", (st.get("app_name") or "").lower()) if t
            }),
        }
        servers_out.append(srv_meta)

        aid = sr["agent_id"]
        for st in stacks:
            _register_service_instance(srv_meta, st)

            # Cross-index Flask / Django / FastAPI frameworks even when served via Gunicorn / Uvicorn / uWSGI / Apache
            fw_low = (st.get("framework") or "").lower()
            app_nm_low = (st.get("app_name") or "").lower()
            if "flask" in fw_low and st["service_key"] != "flask":
                _register_service_instance(
                    srv_meta,
                    st,
                    override_key="flask",
                    override_name="Flask",
                    override_cat="framework",
                    override_cat_lbl="Flask / Django / Python Web",
                )
            elif "django" in fw_low and st["service_key"] != "django":
                _register_service_instance(
                    srv_meta,
                    st,
                    override_key="django",
                    override_name="Django",
                    override_cat="framework",
                    override_cat_lbl="Flask / Django / Python Web",
                )
            elif "fastapi" in fw_low and st["service_key"] != "fastapi":
                _register_service_instance(
                    srv_meta,
                    st,
                    override_key="fastapi",
                    override_name="FastAPI",
                    override_cat="framework",
                    override_cat_lbl="Flask / Django / Python Web",
                )

            if app_nm_low == "geoentity" and st["service_key"] != "geoentity":
                _register_service_instance(
                    srv_meta,
                    st,
                    override_key="geoentity",
                    override_name="geoentity",
                    override_cat="framework",
                    override_cat_lbl="Named Apps / Python Web",
                )
            elif app_nm_low == "ridam" and st["service_key"] != "ridam":
                _register_service_instance(
                    srv_meta,
                    st,
                    override_key="ridam",
                    override_name="ridam",
                    override_cat="framework",
                    override_cat_lbl="Named Apps / Python Web",
                )

            # Update fleet KPI sets
            cat = st["category"]
            sk = st["service_key"]
            if cat == "web":
                kpi_servers["web"].add(aid)
            elif cat == "database":
                kpi_servers["database"].add(aid)
            elif cat == "nfs":
                kpi_servers["nfs"].add(aid)
            elif cat == "ntp":
                kpi_servers["ntp_any"].add(aid)
                if sk in ("ntpd", "chrony") and ("server" in st["role"].lower() or any(":123" in p for p in st["ports"])):
                    kpi_servers["ntp_server"].add(aid)
            elif cat == "dhcp":
                kpi_servers["dhcp"].add(aid)
            elif cat == "dns":
                kpi_servers["dns"].add(aid)
            elif cat == "wsgi":
                kpi_servers["wsgi_any"].add(aid)
                if sk == "gunicorn":
                    kpi_servers["gunicorn"].add(aid)
                elif sk == "uvicorn":
                    kpi_servers["uvicorn"].add(aid)
                elif sk == "uwsgi":
                    kpi_servers["uwsgi"].add(aid)
            if sk == "flask" or "flask" in fw_low:
                kpi_servers["flask"].add(aid)
            if sk == "django" or "django" in fw_low:
                kpi_servers["django"].add(aid)
            if sk == "fastapi" or "fastapi" in fw_low:
                kpi_servers["fastapi"].add(aid)
            if app_nm_low == "geoentity":
                kpi_servers["geoentity"].add(aid)
            elif app_nm_low == "ridam":
                kpi_servers["ridam"].add(aid)

    # Collapse PostgreSQL 14/15/16/17/18 cleanly into their versioned keys OR keep a helpful unified ordering
    services_index = []
    for skey, sb in service_buckets.items():
        srv_list = sorted(sb["by_server"].values(), key=lambda x: (0 if x["server_status"] == "online" else 1, x["server_name"]))
        services_index.append({
            "service_key": sb["service_key"],
            "service_name": sb["service_name"],
            "category": sb["category"],
            "category_label": sb["category_label"],
            "server_count": len(srv_list),
            "instance_count": sum(len(x["instances"]) for x in srv_list),
            "running_count": sum(x["running_count"] for x in srv_list),
            "failed_count": sum(x["failed_count"] for x in srv_list),
            "servers": srv_list,
        })

    services_index.sort(key=lambda x: (CATEGORY_ORDER.get(x["category"], 9), -x["server_count"], x["service_name"]))
    servers_out.sort(key=lambda x: (0 if x["status"] == "online" else 1, -x["stack_count"], x["server_name"]))

    return {
        "categories": CATEGORY_META,
        "summary": {
            "total_servers": len(servers_out),
            "online_servers": sum(1 for s in servers_out if s["status"] == "online"),
            "deep_scanned_servers": deep_scanned_cnt,
            "legacy_inferred_servers": len(servers_out) - deep_scanned_cnt,
            "unique_services": len(services_index),
            "web_servers": len(kpi_servers["web"]),
            "db_servers": len(kpi_servers["database"]),
            "nfs_servers": len(kpi_servers["nfs"]),
            "ntp_servers": len(kpi_servers["ntp_server"]),
            "ntp_any": len(kpi_servers["ntp_any"]),
            "dhcp_servers": len(kpi_servers["dhcp"]),
            "dns_servers": len(kpi_servers["dns"]),
            "gunicorn_servers": len(kpi_servers["gunicorn"]),
            "uvicorn_servers": len(kpi_servers["uvicorn"]),
            "uwsgi_servers": len(kpi_servers["uwsgi"]),
            "wsgi_servers": len(kpi_servers["wsgi_any"]),
            "flask_servers": len(kpi_servers["flask"]),
            "django_servers": len(kpi_servers["django"]),
            "fastapi_servers": len(kpi_servers["fastapi"]),
            "geoentity_servers": len(kpi_servers["geoentity"]),
            "ridam_servers": len(kpi_servers["ridam"]),
        },
        "services_index": services_index,
        "servers": servers_out,
    }


# ═══════════════════════════════════════════════════════════════════════════
# RIDAM & GeoEntity Dedicated Alert Evaluation + Running Baseline Tracking
# ═══════════════════════════════════════════════════════════════════════════

_APP_BASELINE_LOCK = threading.RLock()
_APP_BASELINE_CACHE = None
_APP_BASELINE_PATH = None


def _baseline_file_path():
    return os.path.join(get_data_root(), "app_service_baseline.json")


def _load_app_baseline():
    global _APP_BASELINE_CACHE, _APP_BASELINE_PATH
    path = _baseline_file_path()
    with _APP_BASELINE_LOCK:
        if _APP_BASELINE_CACHE is not None and _APP_BASELINE_PATH == path:
            return _APP_BASELINE_CACHE
        data = {}
        if os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    parsed = json.load(fh)
                if isinstance(parsed, dict):
                    data = parsed
            except Exception:
                data = {}
        _APP_BASELINE_CACHE = data
        _APP_BASELINE_PATH = path
        return _APP_BASELINE_CACHE


def _save_app_baseline(data):
    path = _baseline_file_path()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.tmp.{os.getpid()}.{threading.get_ident()}"
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def _strip_service_suffix(unit_name):
    s = str(unit_name or "").strip()
    if s.endswith(".service"):
        return s[:-8]
    return s


def _match_app_from_unit(unit_name, description=""):
    """
    Identify whether a systemd unit belongs to GeoEntity or RIDAM.
    Checks only unit name and description so unrelated services sharing a conda
    env path (e.g. physical_monitor_api_server) are not misclassified.
    """
    blob = f"{_strip_service_suffix(unit_name)} {description or ''}".strip()
    if not blob:
        return ""
    if _GEOENTITY_RE.search(blob):
        return "geoentity"
    if _RIDAM_PRIMARY_RE.search(blob):
        return "ridam"
    return ""


def _build_instance_key(app, unit_norm="", target="", ports=None, cwd="", service_key=""):
    if unit_norm and not _is_generic_unit(unit_norm):
        return f"{app}|unit:{unit_norm.lower()}"
    ports_sig = ",".join(sorted(str(p) for p in (ports or []) if p))
    tgt = str(target or "").strip().lower()
    cwd_s = str(cwd or "").strip().lower()
    ident = tgt or ports_sig or cwd_s or str(service_key or "proc").lower()
    return f"{app}|proc:{ident}"


def _collect_merged_units(m):
    """Merge systemd `services` and `failed_services` keyed by lowercase stripped unit name."""
    merged = {}
    for s in (m.get("services") or []):
        if isinstance(s, dict):
            raw_name = str(s.get("name") or "").strip()
            if not raw_name:
                continue
            norm = _strip_service_suffix(raw_name)
            merged[norm.lower()] = {
                "name": norm,
                "active": str(s.get("active") or "").strip().lower(),
                "sub": str(s.get("sub") or "").strip().lower(),
                "description": str(s.get("description") or "").strip(),
            }
        elif isinstance(s, str) and s.strip():
            norm = _strip_service_suffix(s)
            merged[norm.lower()] = {"name": norm, "active": "active", "sub": "running", "description": ""}

    for fs in (m.get("failed_services") or []):
        if isinstance(fs, dict):
            raw_name = str(fs.get("name") or "").strip()
            if not raw_name:
                continue
            norm = _strip_service_suffix(raw_name)
            low = norm.lower()
            if low not in merged:
                merged[low] = {
                    "name": norm,
                    "active": str(fs.get("active") or "failed").strip().lower(),
                    "sub": str(fs.get("sub") or "failed").strip().lower(),
                    "description": str(fs.get("description") or "").strip(),
                }
            elif merged[low]["active"] != "active":
                merged[low]["active"] = "failed"
                merged[low]["sub"] = str(fs.get("sub") or merged[low]["sub"] or "failed").strip().lower()
        elif isinstance(fs, str) and fs.strip():
            norm = _strip_service_suffix(fs)
            low = norm.lower()
            if low not in merged:
                merged[low] = {"name": norm, "active": "failed", "sub": "failed", "description": ""}
            elif merged[low]["active"] != "active":
                merged[low]["active"] = "failed"
                merged[low]["sub"] = "failed"
    return merged


def evaluate_ridam_geoentity_alerts(agent_id, server_name, m, update_baseline=True):
    """
    Detect failures, crash-loops, or unexpected stops strictly for RIDAM and
    GeoEntity services on an online host.

    Note: General unrelated OS systemd units are intentionally excluded; only
    services matching RIDAM or GeoEntity are evaluated.
    """
    if not isinstance(m, dict) or not m:
        return []

    has_telemetry = any(k in m for k in ("services", "failed_services", "service_stacks", "listening_ports", "processes"))
    if not has_telemetry:
        return []

    agent_key = str(agent_id or "")
    merged_units = _collect_merged_units(m)
    stacks, _deep = classify_server_stacks(m)
    has_listening_sockets = isinstance(m.get("listening_ports"), list) and len(m.get("listening_ports") or []) > 0

    alerts_by_key = {}
    observed_running = {}
    matched_units_by_key = {}

    def _app_label(app_id):
        return "RIDAM" if app_id == "ridam" else "GeoEntity"

    # 1. Evaluate systemd units matching RIDAM / GeoEntity
    for ulow, svc in merged_units.items():
        unit_norm = svc["name"]
        desc = svc["description"]
        app = _match_app_from_unit(unit_norm, desc)
        if not app:
            continue

        inst_key = _build_instance_key(app, unit_norm=unit_norm)
        matched_units_by_key[inst_key] = svc
        active = svc["active"]
        sub = svc["sub"]
        ui_type = _app_label(app)

        if active == "failed" or sub == "failed":
            alerts_by_key[inst_key] = {
                "app": app,
                "ui_type": ui_type,
                "alert_type": "service_failed",
                "reason": "systemd_failed",
                "severity": "critical",
                "unit": unit_norm,
                "label": unit_norm,
                "ports": [],
                "baseline_key": inst_key,
                "can_restart": True,
                "dismissible": False,
                "message": f"{ui_type} service '{unit_norm}' FAILED (active={active or 'failed'}, sub={sub or 'failed'})",
                "dedupe_key": f"app_svc:{inst_key}:failed",
            }
        elif sub == "auto-restart":
            alerts_by_key[inst_key] = {
                "app": app,
                "ui_type": ui_type,
                "alert_type": "service_crash_loop",
                "reason": "auto_restart",
                "severity": "warning",
                "unit": unit_norm,
                "label": unit_norm,
                "ports": [],
                "baseline_key": inst_key,
                "can_restart": True,
                "dismissible": False,
                "message": f"{ui_type} service '{unit_norm}' is crash-looping (sub=auto-restart)",
                "dedupe_key": f"app_svc:{inst_key}:crash_loop",
            }
        elif active == "active" and sub == "running":
            observed_running[inst_key] = {
                "app": app,
                "unit": unit_norm,
                "label": unit_norm,
                "ports": [],
                "target": "",
                "has_unit": True,
            }
        # Note: active="activating", sub="start" (batch timers/oneshots) and
        # inactive/dead units never seen running are intentionally ignored.

    # 2. Evaluate classified service stacks for RIDAM / GeoEntity
    for st in stacks:
        app = str(st.get("app_name") or "").lower()
        if app not in ("ridam", "geoentity"):
            continue
        unit_norm = _strip_service_suffix(st.get("unit") or "")
        effective_unit = "" if _is_generic_unit(unit_norm) else unit_norm
        ports = sorted(set(str(p) for p in (st.get("ports") or []) if p))
        target = str(st.get("app_target") or "").strip()
        label = effective_unit or target or (f"{st.get('service_name')} {', '.join(ports)}".strip() if ports else st.get("service_name") or app)
        inst_key = _build_instance_key(
            app,
            unit_norm=effective_unit,
            target=target,
            ports=ports,
            cwd=st.get("cwd") or "",
            service_key=st.get("service_key") or "",
        )
        ui_type = _app_label(app)
        status = str(st.get("status") or "running").lower()

        if inst_key in alerts_by_key:
            # Enrich existing unit alert with known ports
            if ports and not alerts_by_key[inst_key]["ports"]:
                alerts_by_key[inst_key]["ports"] = ports
            continue

        if status == "failed":
            alerts_by_key[inst_key] = {
                "app": app,
                "ui_type": ui_type,
                "alert_type": "service_failed",
                "reason": "stack_failed",
                "severity": "critical",
                "unit": effective_unit,
                "label": label,
                "ports": ports,
                "baseline_key": inst_key,
                "can_restart": bool(effective_unit),
                "dismissible": False,
                "message": f"{ui_type} stack '{label}' is in FAILED state",
                "dedupe_key": f"app_svc:{inst_key}:failed",
            }
        elif status == "running":
            existing = observed_running.get(inst_key)
            if existing:
                if ports:
                    existing["ports"] = sorted(set(existing["ports"]) | set(ports))
                if target and not existing["target"]:
                    existing["target"] = target
            else:
                observed_running[inst_key] = {
                    "app": app,
                    "unit": effective_unit,
                    "label": label,
                    "ports": ports,
                    "target": target,
                    "has_unit": bool(effective_unit),
                }

    # 3. Evaluate & update persistent baseline (detect unexpected stops / port loss)
    now_iso = datetime.now(timezone.utc).isoformat()
    with _APP_BASELINE_LOCK:
        all_bl = _load_app_baseline()
        agent_bl = all_bl.get(agent_key)
        if not isinstance(agent_bl, dict):
            agent_bl = {}
        changed = False

        if update_baseline:
            if agent_key not in all_bl:
                all_bl[agent_key] = agent_bl

            for inst_key, info in observed_running.items():
                entry = agent_bl.get(inst_key)
                if not isinstance(entry, dict):
                    agent_bl[inst_key] = {
                        "app": info["app"],
                        "unit": info["unit"],
                        "label": info["label"],
                        "ports": list(info["ports"]),
                        "target": info["target"],
                        "has_unit": bool(info["has_unit"]),
                        "seen_count": 1,
                        "miss_count": 0,
                        "port_miss_count": 0,
                        "last_seen": now_iso,
                    }
                    changed = True
                else:
                    prev_seen = int(entry.get("seen_count") or 0)
                    entry["seen_count"] = min(prev_seen + 1, 1000000)
                    if prev_seen < 2 or int(entry.get("miss_count") or 0) > 0:
                        changed = True
                    entry["miss_count"] = 0
                    entry["last_seen"] = now_iso
                    if info["unit"] and entry.get("unit") != info["unit"]:
                        entry["unit"] = info["unit"]
                        entry["has_unit"] = True
                        changed = True
                    if info["label"] and entry.get("label") != info["label"]:
                        entry["label"] = info["label"]
                        changed = True

                    base_ports = list(entry.get("ports") or [])
                    if info["ports"]:
                        new_ports = sorted(set(info["ports"]))
                        if new_ports != base_ports or int(entry.get("port_miss_count") or 0) > 0:
                            entry["ports"] = new_ports
                            changed = True
                        entry["port_miss_count"] = 0
                    elif base_ports and has_listening_sockets:
                        entry["port_miss_count"] = int(entry.get("port_miss_count") or 0) + 1
                        if entry["port_miss_count"] in (1, 2):
                            changed = True

            for inst_key, entry in list(agent_bl.items()):
                if not isinstance(entry, dict) or inst_key in observed_running:
                    continue
                if inst_key in alerts_by_key:
                    # Already failing or crash-looping; reset transient miss_count so it doesn't double-count
                    if int(entry.get("miss_count") or 0) != 0:
                        entry["miss_count"] = 0
                        changed = True
                    continue
                established = bool(entry.get("has_unit")) or int(entry.get("seen_count") or 0) >= 2
                if not established:
                    # Short-lived one-off script never established as daemon — drop cleanly
                    del agent_bl[inst_key]
                    changed = True
                    continue
                svc_info = matched_units_by_key.get(inst_key)
                if svc_info and svc_info["active"] in ("activating", "reloading"):
                    # Legitimately restarting/reloading right now — give it a moment
                    continue
                entry["miss_count"] = int(entry.get("miss_count") or 0) + 1
                if entry["miss_count"] <= 3:
                    changed = True

            if changed:
                try:
                    _save_app_baseline(all_bl)
                except Exception:
                    pass

        # Emit unexpected-stop & port-loss alerts from baseline state
        for inst_key, entry in agent_bl.items():
            if not isinstance(entry, dict) or inst_key in alerts_by_key:
                continue
            app = str(entry.get("app") or "")
            if app not in ("ridam", "geoentity"):
                continue
            ui_type = _app_label(app)
            unit_norm = str(entry.get("unit") or "")
            label = str(entry.get("label") or unit_norm or app)
            base_ports = list(entry.get("ports") or [])
            ports_hint = f" on {', '.join(base_ports)}" if base_ports else ""

            if inst_key in observed_running:
                if base_ports and int(entry.get("port_miss_count") or 0) >= 2 and has_listening_sockets and not observed_running[inst_key]["ports"]:
                    alerts_by_key[inst_key] = {
                        "app": app,
                        "ui_type": ui_type,
                        "alert_type": "port_down",
                        "reason": "listening_port_lost",
                        "severity": "critical",
                        "unit": unit_norm,
                        "label": label,
                        "ports": base_ports,
                        "baseline_key": inst_key,
                        "can_restart": bool(unit_norm),
                        "dismissible": True,
                        "message": f"{ui_type} service '{label}' lost listening port(s) {', '.join(base_ports)} while active",
                        "dedupe_key": f"app_svc:{inst_key}:port_down",
                    }
                continue

            # Not running right now: check whether stopped or disappeared
            svc_info = matched_units_by_key.get(inst_key)
            if svc_info and svc_info["active"] in ("activating", "reloading"):
                continue

            miss_cnt = int(entry.get("miss_count") or 0)
            explicit_inactive = bool(svc_info and svc_info["active"] in ("inactive", "deactivating"))
            if explicit_inactive and (bool(entry.get("has_unit")) or int(entry.get("seen_count") or 0) >= 2):
                alerts_by_key[inst_key] = {
                    "app": app,
                    "ui_type": ui_type,
                    "alert_type": "service_stopped",
                    "reason": f"systemd_{svc_info['active']}_{svc_info['sub']}",
                    "severity": "critical",
                    "unit": unit_norm,
                    "label": label,
                    "ports": base_ports,
                    "baseline_key": inst_key,
                    "can_restart": bool(unit_norm),
                    "dismissible": True,
                    "message": (
                        f"{ui_type} service '{label}' stopped unexpectedly"
                        f"{ports_hint} (state: {svc_info['active']}/{svc_info['sub'] or 'dead'})"
                    ),
                    "dedupe_key": f"app_svc:{inst_key}:stopped",
                }
            elif miss_cnt >= 2 and (bool(entry.get("has_unit")) or int(entry.get("seen_count") or 0) >= 2):
                alerts_by_key[inst_key] = {
                    "app": app,
                    "ui_type": ui_type,
                    "alert_type": "service_stopped",
                    "reason": "process_vanished",
                    "severity": "critical",
                    "unit": unit_norm,
                    "label": label,
                    "ports": base_ports,
                    "baseline_key": inst_key,
                    "can_restart": bool(unit_norm),
                    "dismissible": True,
                    "message": f"{ui_type} service '{label}' stopped / disappeared (was previously running{ports_hint})",
                    "dedupe_key": f"app_svc:{inst_key}:stopped",
                }

    out = list(alerts_by_key.values())
    out.sort(key=lambda a: (0 if a["severity"] == "critical" else 1, a["ui_type"], a["label"]))
    return out


def clear_app_baseline_entry(agent_id, baseline_key=None):
    """
    Remove a baseline entry (or all entries for an agent) when an app instance
    was intentionally retired/stopped so it no longer triggers 'stopped' alerts.
    Returns number of entries removed.
    """
    agent_key = str(agent_id or "")
    if not agent_key:
        return 0
    with _APP_BASELINE_LOCK:
        all_bl = _load_app_baseline()
        agent_bl = all_bl.get(agent_key)
        if not isinstance(agent_bl, dict) or not agent_bl:
            return 0
        removed = 0
        if baseline_key:
            if baseline_key in agent_bl:
                del agent_bl[baseline_key]
                removed = 1
        else:
            removed = len(agent_bl)
            del all_bl[agent_key]
        if removed:
            if agent_key in all_bl and not all_bl[agent_key]:
                del all_bl[agent_key]
            _save_app_baseline(all_bl)
        return removed
