#!/usr/bin/env python3
"""
agent.py — Full-Featured Server Monitor Agent (v2.0)

Collects:
  - CPU (overall, per-core, freq, load average), Memory & Swap
  - Disks & Filesystems (bounded timeout so hung NFS never blocks local disks)
  - Network per-interface + Net I/O rates + Disk I/O rates + TCP states
  - NFS client faults & max latency + IPMI/Sensor temperatures + NVIDIA GPU
  - Processes (top CPU & top MEM) + Systemd Services (running + failed w/ reason)
  - SSH Sessions (active who, login history, user summary)
  - Mounts Analysis (expected /etc/fstab vs /proc/mounts, 3s subprocess probe,
    host ping reachability, UNTRACKED_TEMP detection, local SQLite history)

Executes queued central commands (polled every 5s for fast interactive UX):
  - kick (by pid, tty, or ip)
  - du_scan (deep storage analysis: directories, largest files, file types)
  - du_debug
  - fstab_scan, mount_sync, mount_repair, mount_diagnose, mount_speed_test
  - network_mesh_ping (server-to-server ping latency, jitter, loss, hops)
  - server_logs (journalctl / syslog)
  - gpu_smi (live nvidia-smi)
  - crash_analysis (previous/current boot logs post-mortem)
  - user_services (active processes per SSH user/TTY)
"""
import hashlib
import ipaddress
import json
import logging
import os
import platform
import re
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import types
import urllib.error
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

try:
    import psutil
    _HAS_PSUTIL = True
except ImportError:
    _HAS_PSUTIL = False


    class _SimpleStruct:
        def __init__(self, **kwargs):
            self._data = kwargs
            for k, v in kwargs.items():
                setattr(self, k, v)

        def _asdict(self):
            return dict(self._data)


    class _PsutilFallback:
        AF_LINK = getattr(socket, "AF_PACKET", -1)

        class NoSuchProcess(Exception):
            pass

        class AccessDenied(Exception):
            pass

        def __init__(self):
            self._prev_cpu = None
            self._prev_percpu = None

        @staticmethod
        def _read_proc_stat():
            totals = {}
            try:
                with open("/proc/stat", "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        if ln.startswith("cpu"):
                            parts = ln.split()
                            label = parts[0]
                            nums = [int(x) for x in parts[1:] if x.isdigit()]
                            if len(nums) >= 4:
                                idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
                                total = sum(nums)
                                totals[label] = (total, idle)
            except OSError:
                pass
            return totals

        @staticmethod
        def _calc_pct(prev, curr):
            dt = curr[0] - prev[0]
            di = curr[1] - prev[1]
            if dt <= 0:
                return 0.0
            return round(max(0.0, min(100.0, ((dt - di) / dt) * 100.0)), 1)

        def cpu_percent(self, interval=0, percpu=False):
            s1 = self._read_proc_stat()
            if interval and interval > 0:
                # Snapshot per-core baseline before sleeping so a subsequent percpu=True call gets the delta
                self._prev_percpu = {k: v for k, v in s1.items() if k != "cpu"}
                self._prev_cpu = s1.get("cpu")
                time.sleep(min(float(interval), 5.0))
                s2 = self._read_proc_stat()
                if percpu:
                    cores = sorted(
                        [k for k in s2 if k != "cpu"],
                        key=lambda k: int(k[3:]) if k[3:].isdigit() else 9999,
                    )
                    res = [self._calc_pct(s1.get(k, s2[k]), s2[k]) for k in cores]
                    self._prev_percpu = {k: s2[k] for k in cores}
                    return res
                if "cpu" in s2:
                    self._prev_cpu = s2["cpu"]
                    return self._calc_pct(s1.get("cpu", s2["cpu"]), s2["cpu"])
                return 0.0

            if percpu:
                cores = sorted(
                    [k for k in s1 if k != "cpu"],
                    key=lambda k: int(k[3:]) if k[3:].isdigit() else 9999,
                )
                prev_map = self._prev_percpu or {}
                res = [self._calc_pct(prev_map.get(k, s1[k]), s1[k]) for k in cores]
                self._prev_percpu = {k: s1[k] for k in cores}
                return res

            if "cpu" in s1:
                prev = self._prev_cpu or s1["cpu"]
                pct = self._calc_pct(prev, s1["cpu"])
                self._prev_cpu = s1["cpu"]
                return pct
            return 0.0

        @staticmethod
        def cpu_count(logical=True):
            if logical:
                return os.cpu_count() or 1
            try:
                pairs = set()
                phys = core = None
                with open("/proc/cpuinfo", "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        low = ln.strip().lower()
                        if not low:
                            if core is not None:
                                pairs.add((phys or "0", core))
                            phys = core = None
                        elif low.startswith("physical id"):
                            phys = ln.split(":", 1)[1].strip()
                        elif low.startswith("core id"):
                            core = ln.split(":", 1)[1].strip()
                    if core is not None:
                        pairs.add((phys or "0", core))
                if pairs:
                    return len(pairs)
            except OSError:
                pass
            return os.cpu_count() or 1

        @staticmethod
        def cpu_freq():
            cur = mn = mx = 0.0
            base = "/sys/devices/system/cpu/cpu0/cpufreq"
            try:
                if os.path.exists(f"{base}/scaling_cur_freq"):
                    with open(f"{base}/scaling_cur_freq") as f:
                        cur = round(float(f.read().strip()) / 1000.0, 2)
                if os.path.exists(f"{base}/cpuinfo_min_freq"):
                    with open(f"{base}/cpuinfo_min_freq") as f:
                        mn = round(float(f.read().strip()) / 1000.0, 2)
                if os.path.exists(f"{base}/cpuinfo_max_freq"):
                    with open(f"{base}/cpuinfo_max_freq") as f:
                        mx = round(float(f.read().strip()) / 1000.0, 2)
            except Exception:
                pass
            if not cur:
                try:
                    with open("/proc/cpuinfo", "r", encoding="utf-8", errors="replace") as f:
                        for ln in f:
                            if ln.lower().startswith("cpu mhz"):
                                cur = round(float(ln.split(":", 1)[1].strip()), 2)
                                break
                except Exception:
                    pass
            return _SimpleStruct(current=cur, min=mn, max=mx) if (cur or mn or mx) else None

        @staticmethod
        def _read_meminfo():
            info = {}
            try:
                with open("/proc/meminfo", "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        if ":" in ln:
                            k, rest = ln.split(":", 1)
                            vals = rest.strip().split()
                            if vals and vals[0].isdigit():
                                info[k.strip()] = int(vals[0]) * 1024
            except OSError:
                pass
            return info

        def virtual_memory(self):
            mi = self._read_meminfo()
            total = mi.get("MemTotal", 0)
            free = mi.get("MemFree", 0)
            buffers = mi.get("Buffers", 0)
            cached = mi.get("Cached", 0) + mi.get("SReclaimable", 0)
            avail = mi.get("MemAvailable", free + buffers + cached)
            avail = min(avail, total) if total else avail
            used = max(0, total - avail)
            pct = round((used / total) * 100.0, 1) if total > 0 else 0.0
            return _SimpleStruct(
                total=total,
                available=avail,
                free=avail,
                used=used,
                buffers=buffers,
                cached=cached,
                percent=pct,
            )

        def swap_memory(self):
            mi = self._read_meminfo()
            total = mi.get("SwapTotal", 0)
            free = mi.get("SwapFree", 0)
            used = max(0, total - free)
            pct = round((used / total) * 100.0, 1) if total > 0 else 0.0
            return _SimpleStruct(total=total, used=used, free=free, percent=pct)

        @staticmethod
        def disk_partitions(all=False):
            pseudo = {
                "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2",
                "pstore", "securityfs", "debugfs", "tracefs", "configfs", "fusectl",
                "mqueue", "hugetlbfs", "autofs", "efivarfs", "binfmt_misc", "rpc_pipefs",
                "nsfs", "ramfs", "squashfs",
            }
            parts = []
            try:
                with open("/proc/mounts", "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        cols = ln.split()
                        if len(cols) < 4:
                            continue
                        dev, mp, fs, opts = cols[0], cols[1], cols[2], cols[3]
                        if not all and (fs in pseudo or mp.startswith("/snap")):
                            continue
                        parts.append(_SimpleStruct(device=dev, mountpoint=mp, fstype=fs, opts=opts))
            except OSError:
                pass
            return parts

        @staticmethod
        def disk_usage(path):
            st = os.statvfs(path)
            total = st.f_blocks * st.f_frsize
            avail = st.f_bavail * st.f_frsize
            free_root = st.f_bfree * st.f_frsize
            used = max(0, total - free_root)
            pct = round((used / total) * 100.0, 1) if total > 0 else 0.0
            return _SimpleStruct(total=total, used=used, free=avail, percent=pct)

        @staticmethod
        def net_io_counters(pernic=False):
            ifaces = {}
            try:
                with open("/proc/net/dev", "r", encoding="utf-8", errors="replace") as f:
                    for ln in f.readlines()[2:]:
                        if ":" not in ln:
                            continue
                        name, rest = ln.split(":", 1)
                        name = name.strip()
                        vals = [int(x) for x in rest.split() if x.isdigit()]
                        if len(vals) >= 11:
                            ifaces[name] = _SimpleStruct(
                                bytes_recv=vals[0],
                                packets_recv=vals[1],
                                errin=vals[2],
                                bytes_sent=vals[8],
                                packets_sent=vals[9],
                                errout=vals[10],
                            )
            except OSError:
                pass
            if pernic:
                return ifaces
            return _SimpleStruct(
                bytes_recv=sum(x.bytes_recv for x in ifaces.values()),
                bytes_sent=sum(x.bytes_sent for x in ifaces.values()),
                packets_recv=sum(x.packets_recv for x in ifaces.values()),
                packets_sent=sum(x.packets_sent for x in ifaces.values()),
                errin=sum(x.errin for x in ifaces.values()),
                errout=sum(x.errout for x in ifaces.values()),
            )

        def net_if_addrs(self):
            addrs = {}
            try:
                net_dir = "/sys/class/net"
                if os.path.isdir(net_dir):
                    for iface in os.listdir(net_dir):
                        addrs[iface] = []
                        mac_path = os.path.join(net_dir, iface, "address")
                        if os.path.isfile(mac_path):
                            try:
                                with open(mac_path) as mf:
                                    mac = mf.read().strip()
                                if mac:
                                    addrs[iface].append(_SimpleStruct(family=self.AF_LINK, address=mac))
                            except OSError:
                                pass
            except OSError:
                pass
            try:
                r = subprocess.run(["ip", "-o", "-4", "addr", "show"], capture_output=True, text=True, timeout=4)
                if r.returncode == 0:
                    for ln in r.stdout.splitlines():
                        parts = ln.split()
                        if len(parts) >= 4:
                            iface = parts[1]
                            ip_cidr = parts[3]
                            ip_only = ip_cidr.split("/", 1)[0]
                            addrs.setdefault(iface, []).append(_SimpleStruct(family=socket.AF_INET, address=ip_only))
            except Exception:
                pass
            return addrs

        @staticmethod
        def process_iter(attrs=None):
            status_map = {
                "R": "running", "S": "sleeping", "D": "disk-sleep",
                "Z": "zombie", "T": "stopped", "t": "tracing-stop", "I": "idle",
            }
            try:
                r = subprocess.run(
                    ["ps", "-eo", "pid=,user=,pcpu=,pmem=,stat=,nlwp=,comm=,args="],
                    capture_output=True, text=True, timeout=6,
                )
                if r.returncode != 0:
                    return []
                out = []
                for ln in r.stdout.splitlines():
                    parts = ln.split(None, 7)
                    if len(parts) < 7:
                        continue
                    try:
                        pid = int(parts[0])
                        cpu = float(parts[2])
                        mem = float(parts[3])
                        nlwp = int(parts[5])
                    except ValueError:
                        continue
                    stat_ch = parts[4][0] if parts[4] else "?"
                    cmdline = parts[7].split() if len(parts) > 7 and parts[7] else [parts[6]]
                    out.append(_SimpleStruct(info={
                        "pid": pid,
                        "username": parts[1],
                        "cpu_percent": cpu,
                        "memory_percent": mem,
                        "status": status_map.get(stat_ch, stat_ch),
                        "num_threads": nlwp,
                        "name": parts[6],
                        "cmdline": cmdline,
                    }))
                return out
            except Exception:
                return []

        @staticmethod
        def boot_time():
            try:
                with open("/proc/stat", "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        if ln.startswith("btime "):
                            return float(ln.split()[1])
            except Exception:
                pass
            try:
                with open("/proc/uptime", "r", encoding="utf-8", errors="replace") as f:
                    up = float(f.read().split()[0])
                    return time.time() - up
            except Exception:
                return time.time()

        @staticmethod
        def sensors_temperatures():
            result = {}
            hwmon_root = "/sys/class/hwmon"
            if not os.path.isdir(hwmon_root):
                return result
            try:
                for hw in sorted(os.listdir(hwmon_root)):
                    hdir = os.path.join(hwmon_root, hw)
                    chip = hw
                    name_file = os.path.join(hdir, "name")
                    if os.path.isfile(name_file):
                        try:
                            with open(name_file) as nf:
                                chip = nf.read().strip() or hw
                        except OSError:
                            pass
                    entries = []
                    for fn in sorted(os.listdir(hdir)):
                        if fn.startswith("temp") and fn.endswith("_input"):
                            prefix = fn[:-6]
                            try:
                                with open(os.path.join(hdir, fn)) as tf:
                                    val_c = float(tf.read().strip()) / 1000.0
                                label = prefix
                                lpath = os.path.join(hdir, f"{prefix}_label")
                                if os.path.isfile(lpath):
                                    with open(lpath) as lf:
                                        label = lf.read().strip() or prefix
                                entries.append(_SimpleStruct(label=label, current=val_c))
                            except Exception:
                                pass
                    if entries:
                        result.setdefault(chip, []).extend(entries)
            except OSError:
                pass
            return result


    psutil = _PsutilFallback()

try:
    import requests
    _HAS_REQUESTS = True
except ImportError:
    _HAS_REQUESTS = False


    class _StdlibHTTPError(Exception):
        pass


    class _StdlibConnectionError(OSError):
        pass


    class _StdlibResponse:
        def __init__(self, status_code, content, url=""):
            self.status_code = status_code
            self.content = content or b""
            self.url = url

        @property
        def text(self):
            return self.content.decode("utf-8", errors="replace")

        def json(self):
            return json.loads(self.text)

        def raise_for_status(self):
            if 400 <= self.status_code < 600:
                raise _StdlibHTTPError(f"{self.status_code} Error for url: {self.url}")


    class _StdlibRequests:
        ConnectionError = _StdlibConnectionError
        HTTPError = _StdlibHTTPError

        @staticmethod
        def _request(method, url, headers=None, json_body=None, data=None, timeout=15):
            hdrs = dict(headers or {})
            payload = None
            if json_body is not None:
                payload = json.dumps(json_body).encode("utf-8")
                hdrs.setdefault("Content-Type", "application/json")
            elif data is not None:
                payload = data if isinstance(data, bytes) else str(data).encode("utf-8")
            req = urllib.request.Request(url, data=payload, headers=hdrs, method=method)
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return _StdlibResponse(resp.status, resp.read(), url=url)
            except urllib.error.HTTPError as e:
                body = b""
                try:
                    body = e.read()
                except Exception:
                    pass
                return _StdlibResponse(e.code, body, url=url)
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                raise _StdlibConnectionError(str(e)) from e

        def get(self, url, headers=None, timeout=15):
            return self._request("GET", url, headers=headers, timeout=timeout)

        def post(self, url, json=None, data=None, headers=None, timeout=15):
            return self._request("POST", url, headers=headers, json_body=json, data=data, timeout=timeout)


    requests = _StdlibRequests()

AGENT_VERSION = "2.1.0"
CONFIG_PATH = Path(os.environ.get("AGENT_CONFIG", "/etc/monitor-agent/config.json"))
MOUNT_STAT_TIMEOUT = 3.0
NETWORK_FS_TYPES = {
    "nfs", "nfs4", "cifs", "smb", "smb3", "smbfs", "fuse.sshfs", "sshfs",
    "glusterfs", "ceph", "lustre", "afs", "ncpfs", "9p", "davfs", "fuse.davfs",
    "fuse.rclone",
}


def _setup_logging():
    handlers = [logging.StreamHandler(sys.stdout)]
    for log_path in ("/var/log/monitor-agent.log", os.path.expanduser("~/monitor-agent.log"), "/tmp/monitor-agent.log"):
        try:
            handlers.append(logging.FileHandler(log_path, "a"))
            break
        except OSError:
            continue
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        handlers=handlers,
    )
    return logging.getLogger("monitor-agent")


log = _setup_logging()


def _get_agent_state_dir():
    for candidate in ("/var/lib/monitor-agent", os.path.expanduser("~/.monitor-agent"), "/tmp/monitor-agent"):
        try:
            os.makedirs(candidate, exist_ok=True)
            test_f = os.path.join(candidate, ".write_test")
            with open(test_f, "w") as tf:
                tf.write("ok")
            os.remove(test_f)
            return candidate
        except OSError:
            continue
    return "/tmp"


STATE_DIR = _get_agent_state_dir()
EXPECTED_FSTAB_JSON = os.path.join(STATE_DIR, "expected_mounts.json")
LOCAL_ANALYSIS_JSON = os.path.join(STATE_DIR, "local_analysis.json")
LOCAL_ANALYSIS_DB = os.path.join(STATE_DIR, "local_analysis.db")

_du_scan_cache = {}
_prev_io_sample = {"ts": None, "net_rx": 0, "net_tx": 0, "disk_r": 0, "disk_w": 0}
_hardware_cache = None


def _local_script_sha256():
    try:
        with open(os.path.abspath(__file__), "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    except Exception:
        return None


# ═══════════════════════════════════════════════════════════════════════
#  SUBPROCESS PROBE MODE (used by Mounts Analysis so hung NFS never blocks)
# ═══════════════════════════════════════════════════════════════════════

def probe_single_mount(mount_point: str) -> None:
    st = os.statvfs(mount_point)
    total = st.f_blocks * st.f_frsize
    avail = st.f_bavail * st.f_frsize
    free = st.f_bfree * st.f_frsize
    used = max(0, total - free)
    usage_pct = round((used / total) * 100.0, 2) if total > 0 else 0.0

    inodes_total = st.f_files
    inodes_free = st.f_ffree
    inodes_used = max(0, inodes_total - inodes_free)
    inode_pct = round((inodes_used / inodes_total) * 100.0, 2) if inodes_total > 0 else 0.0

    # Verify directory traversal actually responds (catches stale NFS handles)
    os.listdir(mount_point)

    print(json.dumps({
        "total_bytes": total,
        "used_bytes": used,
        "avail_bytes": avail,
        "usage_pct": usage_pct,
        "inode_pct": inode_pct,
    }))


# ═══════════════════════════════════════════════════════════════════════
#  CONFIG & REGISTRATION
# ═══════════════════════════════════════════════════════════════════════

_ACTIVE_CFG = None


def load_config():
    global _ACTIVE_CFG
    if not CONFIG_PATH.exists():
        log.error(f"Config not found at {CONFIG_PATH}")
        sys.exit(1)
    with open(CONFIG_PATH) as f:
        _ACTIVE_CFG = json.load(f)
        return _ACTIVE_CFG


def save_config(cfg):
    global _ACTIVE_CFG
    _ACTIVE_CFG = cfg
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(CONFIG_PATH, "w") as f:
        json.dump(cfg, f, indent=2)


def local_ip(cfg=None):
    target_cfg = cfg or _ACTIVE_CFG or {}
    candidates = []
    for u in [target_cfg.get("central_url")] + list(target_cfg.get("fallback_urls") or []):
        if u:
            try:
                p = urlparse(str(u))
                if p.hostname:
                    candidates.append((p.hostname, p.port or (443 if p.scheme == "https" else 80)))
            except Exception:
                pass
    candidates.append(("8.8.8.8", 80))
    for host, port in candidates:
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
    return "127.0.0.1"


def _candidate_central_urls(cfg):
    seen = []
    raw = [cfg.get("central_url")] + list(cfg.get("fallback_urls") or [])
    for u in raw:
        if not u:
            continue
        clean = str(u).strip().rstrip("/")
        if clean and clean not in seen:
            seen.append(clean)
        # Also test with/without /server_monitor prefix if behind a reverse proxy
        if clean.endswith("/server_monitor"):
            stripped = clean[: -len("/server_monitor")].rstrip("/")
            if stripped and stripped not in seen:
                seen.append(stripped)
        elif clean:
            prefixed = clean + "/server_monitor"
            if prefixed not in seen:
                seen.append(prefixed)
    return seen


def register(cfg):
    tok = cfg.get("token", "")
    if not tok:
        log.error("No token in config.")
        return False
    ip_addr = local_ip(cfg)
    for candidate in _candidate_central_urls(cfg):
        url = candidate + "/api/agents/register"
        try:
            r = requests.post(
                url,
                json={
                    "ip": ip_addr,
                    "hostname": socket.gethostname(),
                    "platform": platform.platform(),
                    "agent_version": AGENT_VERSION,
                    "agent_hash": _local_script_sha256(),
                },
                headers={"Authorization": f"Bearer {tok}"},
                timeout=12,
            )
            if r.status_code == 403:
                log.error("Token not recognised.")
                return False
            if r.status_code == 404:
                log.warning(f"Register endpoint not found at {url} (HTTP 404), trying next URL...")
                continue
            r.raise_for_status()
            d = r.json()
            cfg["central_url"] = candidate
            cfg["agent_id"] = d["agent_id"]
            cfg["poll_interval"] = int(d.get("poll_interval", cfg.get("poll_interval", 30)))
            save_config(cfg)
            log.info(f"Registered OK via {candidate} — agent_id={cfg['agent_id']}")
            return True
        except requests.ConnectionError:
            log.warning(f"Cannot reach {candidate}")
        except Exception as e:
            log.error(f"Registration failed via {candidate}: {e}")
    return False


def _run(cmd, timeout=5):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.stdout.strip().splitlines() if r.returncode == 0 else []
    except Exception:
        return []


def _run_text(cmd, timeout=8, shell=False):
    try:
        r = subprocess.run(cmd, shell=shell, capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout.strip(), r.stderr.strip()
    except subprocess.TimeoutExpired:
        return 124, "", f"Timed out after {timeout}s"
    except Exception as e:
        return 1, "", str(e)


# ═══════════════════════════════════════════════════════════════════════
#  MOUNTS ANALYSIS HELPERS (Project 2 + Project 1 combined)
# ═══════════════════════════════════════════════════════════════════════

def _decode_mount_path(path):
    if not path:
        return path
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), path)


def _extract_remote_host(fs):
    if not fs:
        return None
    fs = fs.strip()
    if fs.startswith("//") or fs.startswith("\\\\"):
        cleaned = fs.replace("\\", "/").lstrip("/")
        host_part = cleaned.split("/", 1)[0].strip()
        return host_part.split("@")[-1] if host_part else None
    if fs.startswith("[") and "]:" in fs:
        return fs[1:].split("]:", 1)[0].strip() or None
    if ":" in fs and not fs.startswith("/"):
        cand = fs.split(":", 1)[0].strip()
        return cand.split("@")[-1] if cand else None
    return None


def _ping_host(host, count=1, timeout=2):
    if not host:
        return False, None
    rc, out, _ = _run_text(["ping", "-c", str(count), "-W", str(timeout), str(host)], timeout=timeout + 2)
    if rc == 0 and out:
        m = re.search(r"time[=<]([\d.]+)\s*ms", out)
        return True, (round(float(m.group(1)), 2) if m else None)
    return False, None


def parse_proc_mounts():
    active = {}
    if not os.path.exists("/proc/mounts"):
        return active
    with open("/proc/mounts", "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            parts = line.strip().split()
            if len(parts) < 4:
                continue
            device = _decode_mount_path(parts[0])
            mp = os.path.normpath(_decode_mount_path(parts[1]))
            fstype = parts[2]
            if fstype == "autofs":
                continue
            opts = parts[3].split(",")
            active[mp] = {
                "active_device": device,
                "active_fs_type": fstype,
                "active_options": opts,
                "access_mode": "ro" if "ro" in opts else "rw",
            }
    return active


def scan_etc_fstab(include_local=False):
    ignore_fs = {"swap", "proc", "sysfs", "devpts", "tmpfs", "devtmpfs", "cgroup", "cgroup2", "pstore", "efivarfs", "autofs"}
    mounts = []
    if os.path.exists("/etc/fstab"):
        with open("/etc/fstab", "r", encoding="utf-8", errors="replace") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split()
                if len(parts) < 4:
                    continue
                device = _decode_mount_path(parts[0])
                mp = _decode_mount_path(parts[1])
                fstype = parts[2]
                opts = parts[3]
                if fstype.lower() in ignore_fs or mp in {"none", "swap"}:
                    continue
                if "noauto" in opts.split(","):
                    continue
                is_net = (
                    fstype.lower() in NETWORK_FS_TYPES
                    or ":" in device
                    or device.startswith("//")
                    or "_netdev" in opts
                )
                dump_freq = parts[4] if len(parts) > 4 else "0"
                fs_passno = parts[5] if len(parts) > 5 else "0"
                if is_net or include_local:
                    mounts.append({
                        "device": device,
                        "mount_point": os.path.normpath(mp),
                        "fs_type": fstype,
                        "options": opts,
                        "dump": dump_freq,
                        "pass": fs_passno,
                        "fstab_entry": line,
                        "is_network": is_net,
                    })
    payload = {
        "hostname": socket.gethostname(),
        "scanned_at": datetime.now(timezone.utc).isoformat(),
        "mounts": mounts,
    }
    try:
        with open(EXPECTED_FSTAB_JSON, "w", encoding="utf-8") as out:
            json.dump(payload, out, indent=2)
    except OSError:
        pass
    return payload


def _save_mount_local_db(payload):
    try:
        conn = sqlite3.connect(LOCAL_ANALYSIS_DB)
        cur = conn.cursor()
        cur.execute("""
            CREATE TABLE IF NOT EXISTS mount_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                analyzed_at TEXT,
                mount_point TEXT,
                status TEXT,
                status_reason TEXT,
                usage_pct REAL,
                latency_ms REAL,
                raw_json TEXT
            )
        """)
        for m in payload.get("mounts", []):
            cur.execute(
                "INSERT INTO mount_history (analyzed_at, mount_point, status, status_reason, usage_pct, latency_ms, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (payload["analyzed_at"], m["mount_point"], m["status"], m["status_reason"], m["usage_pct"], m["latency_ms"], json.dumps(m)),
            )
        cur.execute("DELETE FROM mount_history WHERE id NOT IN (SELECT id FROM mount_history ORDER BY id DESC LIMIT 1500)")
        conn.commit()
        conn.close()
    except Exception:
        pass


def analyze_mounts(force_hidden_check=False):
    """Analyze current /etc/fstab mounts vs /proc/mounts with 3s subprocess probe + host ping."""
    # Always re-read /etc/fstab so removed or commented entries stop alerting immediately
    expected_mounts = scan_etc_fstab().get("mounts", [])

    active_mounts = parse_proc_mounts()
    hidden_under_map = _get_cached_hidden_under_mounted(expected_mounts, active_mounts, force=force_hidden_check)

    # Collect unique remote backing hosts to ping in parallel
    all_hosts = set()
    for exp in expected_mounts:
        h = _extract_remote_host(exp.get("device"))
        if h:
            all_hosts.add(h)
    for act in active_mounts.values():
        if act["active_fs_type"].lower() in NETWORK_FS_TYPES or ":" in act["active_device"] or act["active_device"].startswith("//"):
            h = _extract_remote_host(act["active_device"])
            if h:
                all_hosts.add(h)

    ping_map = {}
    if all_hosts:
        with ThreadPoolExecutor(max_workers=min(10, len(all_hosts))) as ex:
            futs = {ex.submit(_ping_host, h): h for h in all_hosts}
            for fut in as_completed(futs):
                h = futs[fut]
                try:
                    ping_map[h] = fut.result()
                except Exception:
                    ping_map[h] = (False, None)

    def _probe_record(mp, exp_dev, exp_fs, exp_opts, active, is_untracked=False, fstab_entry=None):
        expected_mode = "ro" if "ro" in (exp_opts or "").split(",") else "rw"
        remote_host = _extract_remote_host(active["active_device"] if active else exp_dev)
        host_ok, ping_lat = ping_map.get(remote_host, (None, None)) if remote_host else (None, None)

        resolved_fstab_entry = None
        if not is_untracked:
            resolved_fstab_entry = (fstab_entry or "").strip() or f"{exp_dev} {mp} {exp_fs} {exp_opts or 'defaults'} 0 0"

        rec = {
            "mount_point": mp,
            "expected_device": exp_dev,
            "expected_fs_type": exp_fs,
            "expected_options": exp_opts or "defaults",
            "in_fstab": not is_untracked,
            "fstab_entry": resolved_fstab_entry,
            "is_mounted": active is not None,
            "status": "UNKNOWN",
            "status_reason": "",
            "active_device": active["active_device"] if active else None,
            "active_fs_type": active["active_fs_type"] if active else None,
            "active_mode": active["access_mode"] if active else None,
            "remote_host": remote_host,
            "host_reachable": host_ok,
            "ping_latency_ms": ping_lat,
            "total_bytes": 0,
            "used_bytes": 0,
            "avail_bytes": 0,
            "usage_pct": 0.0,
            "inode_pct": 0.0,
            "latency_ms": 0.0,
            "checked_at": datetime.now(timezone.utc).isoformat(),
        }

        if not active:
            rec["status"] = "UNMOUNTED"
            rec["status_reason"] = "Mount point not present in /proc/mounts"
            return rec

        start_t = time.monotonic()
        try:
            proc = subprocess.run(
                [sys.executable, os.path.abspath(__file__), "--probe-mount", mp],
                capture_output=True,
                text=True,
                timeout=MOUNT_STAT_TIMEOUT,
            )
            rec["latency_ms"] = round((time.monotonic() - start_t) * 1000.0, 2)
            if proc.returncode == 0 and proc.stdout.strip():
                rec.update(json.loads(proc.stdout.strip()))
                if is_untracked:
                    rec["status"] = "UNTRACKED_TEMP"
                    rec["status_reason"] = "Temporary / manual mount active in /proc/mounts (not in /etc/fstab)"
                elif expected_mode == "rw" and active["access_mode"] == "ro":
                    rec["status"] = "DEGRADED_RO"
                    rec["status_reason"] = "Mounted Read-Only (expected Read-Write)"
                elif rec["usage_pct"] >= 95.0:
                    rec["status"] = "CRITICAL_SPACE"
                    rec["status_reason"] = f"Disk usage critical ({rec['usage_pct']}%)"
                elif rec["usage_pct"] >= 85.0:
                    rec["status"] = "WARNING_SPACE"
                    rec["status_reason"] = f"Disk usage high ({rec['usage_pct']}%)"
                else:
                    rec["status"] = "HEALTHY"
                    rec["status_reason"] = "Mounted and responsive"
                bnote = _get_tmp_backup_note(mp)
                if bnote:
                    rec["tmp_backup"] = bnote
                    rec["tmp_backup_path"] = bnote.get("tmp_path", "")
                    verb = "bind-mounted at" if bnote.get("method") == "bind_mount" else "moved to"
                    du_txt = f", DU: {bnote['du_human']}" if bnote.get("du_human") else ""
                    ls_txt = f" [{bnote['ls_preview']}]" if bnote.get("ls_preview") else ""
                    rec["status_reason"] = (
                        f"{rec['status_reason']} · Mount location was not empty ({bnote.get('item_count', 0)} item(s){du_txt}); "
                        f"{verb} {bnote.get('tmp_path')}{ls_txt}"
                    )
                hnote = hidden_under_map.get(mp)
                if hnote and hnote.get("has_data"):
                    rec["hidden_under_mount"] = hnote
                    rec["status_reason"] = (
                        f"{rec['status_reason']} · Underlying dir NOT empty ({hnote.get('item_count', 0)} hidden item(s), "
                        f"DU: {hnote.get('du_human', 'N/A')}: {hnote.get('ls_preview', '')})"
                    )
            else:
                if is_untracked:
                    rec["status"] = "UNTRACKED_TEMP"
                    rec["status_reason"] = "Temporary / non-fstab mount active in /proc/mounts (probe returned error)"
                else:
                    rec["status"] = "ERROR"
                    err_msg = (proc.stderr or "Permission or I/O error").strip().splitlines()
                    rec["status_reason"] = f"Probe failed: {(err_msg[-1] if err_msg else 'error')[:140]}"
        except subprocess.TimeoutExpired:
            rec["latency_ms"] = round(MOUNT_STAT_TIMEOUT * 1000.0, 2)
            if is_untracked:
                rec["status"] = "UNTRACKED_TEMP"
                rec["status_reason"] = f"Temporary / non-fstab mount timed out after {MOUNT_STAT_TIMEOUT}s (not in /etc/fstab)"
            else:
                rec["status"] = "STALE"
                rec["status_reason"] = f"Mount hung / timed out after {MOUNT_STAT_TIMEOUT}s (Stale file handle)"
        return rec

    results = []
    expected_mp_set = set()
    for exp in expected_mounts:
        mp = os.path.normpath(exp["mount_point"])
        expected_mp_set.add(mp)
        results.append(_probe_record(mp, exp["device"], exp["fs_type"], exp.get("options", "defaults"), active_mounts.get(mp), False, exp.get("fstab_entry")))

    for mp, act in active_mounts.items():
        if mp in expected_mp_set or mp.startswith(TMP_BACKUP_ROOT):
            continue
        fs = act["active_fs_type"].lower()
        dev = act["active_device"]
        if fs in NETWORK_FS_TYPES or ":" in dev or dev.startswith("//"):
            results.append(_probe_record(mp, dev, act["active_fs_type"], ",".join(act["active_options"]), act, True))

    payload = {
        "hostname": socket.gethostname(),
        "analyzed_at": datetime.now(timezone.utc).isoformat(),
        "total_mounts": len(results),
        "healthy_count": sum(1 for r in results if r["status"] == "HEALTHY"),
        "unmounted_count": sum(1 for r in results if r.get("in_fstab", True) and r["status"] == "UNMOUNTED"),
        "stale_count": sum(1 for r in results if r.get("in_fstab", True) and r["status"] == "STALE"),
        "warning_count": sum(1 for r in results if r.get("in_fstab", True) and r["status"] in {"DEGRADED_RO", "ERROR"}),
        "expected_mounts": expected_mounts,
        "mounts": results,
    }

    try:
        with open(LOCAL_ANALYSIS_JSON, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
    except OSError:
        pass
    _save_mount_local_db(payload)
    return payload


# ═══════════════════════════════════════════════════════════════════════
#  ADDITIONAL TELEMETRY (IO RATES, NFS, IPMI TEMP, GPU, SERVICES)
# ═══════════════════════════════════════════════════════════════════════

def _collect_additional_params():
    now = time.monotonic()
    net_rx = net_tx = disk_r = disk_w = 0
    try:
        with open("/proc/net/dev") as f:
            for line in f.readlines()[2:]:
                parts = line.replace(":", ": ", 1).split()
                if len(parts) >= 11:
                    net_rx += int(parts[1])
                    net_tx += int(parts[9])
    except Exception:
        pass
    try:
        with open("/proc/diskstats") as f:
            for line in f:
                if any(k in line for k in ("sd", "nvme", "vd", "xvd")):
                    parts = line.split()
                    if len(parts) >= 11:
                        disk_r += int(parts[5])
                        disk_w += int(parts[9])
    except Exception:
        pass

    prev = _prev_io_sample
    rx_rate = tx_rate = r_rate = w_rate = 0
    if prev["ts"] is not None:
        dt = max(0.5, now - prev["ts"])
        rx_rate = max(0, int((net_rx - prev["net_rx"]) / dt))
        tx_rate = max(0, int((net_tx - prev["net_tx"]) / dt))
        r_rate = max(0, int((disk_r - prev["disk_r"]) / dt))
        w_rate = max(0, int((disk_w - prev["disk_w"]) / dt))
    _prev_io_sample.update({"ts": now, "net_rx": net_rx, "net_tx": net_tx, "disk_r": disk_r, "disk_w": disk_w})

    nfs_faults = 0
    _, nfs_out, _ = _run_text("nfsstat -c 2>/dev/null | awk '/Client rpc:/ {getline; print $5+0}' | head -1", timeout=4, shell=True)
    if nfs_out:
        try:
            nfs_faults = int(float(nfs_out))
        except ValueError:
            pass

    max_nfs_lat = 0.0
    _, lat_out, _ = _run_text("nfsiostat 2>/dev/null | awk '$4 ~ /^[0-9]+([.][0-9]+)?$/ {print $4}' | sort -nr | head -1", timeout=4, shell=True)
    if lat_out:
        try:
            max_nfs_lat = float(lat_out)
        except ValueError:
            pass

    params = {
        "net_io": {
            "rx_bytes": net_rx,
            "tx_bytes": net_tx,
            "rx_rate_bytes_sec": rx_rate,
            "tx_rate_bytes_sec": tx_rate,
        },
        "disk_io": {
            "read_sectors": disk_r,
            "write_sectors": disk_w,
            "read_rate_sectors_sec": r_rate,
            "write_rate_sectors_sec": w_rate,
        },
        "nfs_faults": nfs_faults,
        "max_nfs_latency_ms": max_nfs_lat,
    }

    # IPMI Inlet Temperature (if ipmitool or /tmp/ipmitool-static exists)
    ipmi_bin = "/tmp/ipmitool-static" if os.path.exists("/tmp/ipmitool-static") else ("ipmitool" if _which("ipmitool") else None)
    if ipmi_bin:
        _, ipmi_out, _ = _run_text(f"{ipmi_bin} sdr type Temperature 2>/dev/null | grep -iE 'inlet temp'", timeout=6, shell=True)
        if ipmi_out:
            params["ipmi_inlet_temp_raw"] = ipmi_out
            m = re.search(r"(\d+)\s*degrees\s*C", ipmi_out, re.IGNORECASE)
            if m:
                params["inlet_temp_c"] = int(m.group(1))

    # Sensor temperatures fallback from psutil
    try:
        temps = psutil.sensors_temperatures()
        if temps:
            readings = []
            for chip, entries in temps.items():
                for e in entries:
                    if e.current is not None:
                        readings.append({"chip": chip, "label": e.label or chip, "current": round(e.current, 1)})
            if readings:
                params["sensor_temps"] = readings[:12]
                if "inlet_temp_c" not in params:
                    # expose max package/ambient temp as cpu_temp_c (do not confuse with IPMI inlet unless labeled inlet)
                    for r in readings:
                        if "inlet" in r["label"].lower() or "ambient" in r["label"].lower():
                            params["inlet_temp_c"] = round(r["current"], 1)
                            break
    except Exception:
        pass

    return params


def _which(name):
    for p in os.environ.get("PATH", "").split(os.pathsep):
        fp = os.path.join(p, name)
        if os.path.isfile(fp) and os.access(fp, os.X_OK):
            return fp
    return None


def _read_dmi(field):
    p = f"/sys/class/dmi/id/{field}"
    try:
        if os.path.exists(p):
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                val = f.read().strip()
                if val and val.lower() not in ("none", "to be filled by o.e.m.", "not specified", "default string"):
                    return val
    except Exception:
        pass
    return None


def _collect_hardware_info():
    global _hardware_cache
    if _hardware_cache is not None:
        return _hardware_cache

    serial = _read_dmi("product_serial")
    uuid = _read_dmi("product_uuid")
    vendor = _read_dmi("sys_vendor")
    model = _read_dmi("product_name")
    board_name = _read_dmi("board_name")
    board_serial = _read_dmi("board_serial")
    bios_vendor = _read_dmi("bios_vendor")
    bios_version = _read_dmi("bios_version")
    bios_date = _read_dmi("bios_date")
    asset_tag = _read_dmi("chassis_asset_tag")

    if not serial and _which("dmidecode"):
        rc, out, _ = _run_text(["dmidecode", "-s", "system-serial-number"], timeout=4)
        if rc == 0 and out and "not specified" not in out.lower():
            serial = out.splitlines()[0].strip()
    if not uuid and _which("dmidecode"):
        rc, out, _ = _run_text(["dmidecode", "-s", "system-uuid"], timeout=4)
        if rc == 0 and out:
            uuid = out.splitlines()[0].strip()

    machine_id = None
    if os.path.exists("/etc/machine-id"):
        try:
            with open("/etc/machine-id") as f:
                machine_id = f.read().strip()
        except Exception:
            pass

    cpu_model = None
    try:
        with open("/proc/cpuinfo") as f:
            for ln in f:
                if ln.startswith("model name"):
                    cpu_model = ln.split(":", 1)[1].strip()
                    break
    except Exception:
        pass

    os_pretty = platform.platform()
    if os.path.exists("/etc/os-release"):
        try:
            with open("/etc/os-release") as f:
                for ln in f:
                    if ln.startswith("PRETTY_NAME="):
                        os_pretty = ln.split("=", 1)[1].strip().strip('"')
                        break
        except Exception:
            pass

    virt = "physical"
    rc_v, out_v, _ = _run_text(["systemd-detect-virt"], timeout=3)
    if rc_v == 0 and out_v and out_v != "none":
        virt = out_v.strip()

    macs = []
    try:
        af_link = getattr(psutil, "AF_LINK", None)
        for iface, addrs in psutil.net_if_addrs().items():
            if iface == "lo":
                continue
            for a in addrs:
                if af_link and a.family == af_link and a.address and a.address != "00:00:00:00:00:00":
                    macs.append({"interface": iface, "mac": a.address})
    except Exception:
        pass

    _hardware_cache = {
        "serial_number": serial or machine_id or "Unavailable",
        "serial_source": "DMI/BIOS" if serial else ("machine-id" if machine_id else "unknown"),
        "system_uuid": uuid or "Unavailable",
        "manufacturer": vendor or "Unknown",
        "product_name": model or "Unknown",
        "board_name": board_name or "Unknown",
        "board_serial": board_serial or "Unavailable",
        "bios_vendor": bios_vendor or "Unknown",
        "bios_version": bios_version or "Unknown",
        "bios_date": bios_date or "Unknown",
        "asset_tag": asset_tag or "None",
        "cpu_model": cpu_model or platform.processor() or "Unknown",
        "physical_cores": psutil.cpu_count(logical=False) or 0,
        "logical_cores": psutil.cpu_count(logical=True) or 0,
        "os_pretty": os_pretty,
        "kernel": platform.release(),
        "architecture": platform.machine(),
        "virtualization": virt,
        "machine_id": machine_id or "Unavailable",
        "primary_mac": macs[0]["mac"] if macs else "Unavailable",
        "mac_addresses": macs,
        "python_version": platform.python_version(),
    }
    return _hardware_cache


def _parse_listening_sockets_detail():
    """Parse listening TCP/UDP sockets with full PID list and prioritize TCP/service ports."""
    rows = []
    states = {}
    rc, out, _ = _run_text(["ss", "-tulnpH"], timeout=5)
    if rc != 0 or not out:
        rc, out, _ = _run_text(["ss", "-tulnp"], timeout=5)
        if out:
            out = "\n".join(out.splitlines()[1:])
    if rc != 0 or not out:
        rc, out, _ = _run_text(["netstat", "-tulnp"], timeout=5)
        if out:
            out = "\n".join([ln for ln in out.splitlines() if ln.startswith(("tcp", "udp"))])

    if out:
        for line in out.splitlines():
            parts = line.split()
            if len(parts) < 5:
                continue
            proto = parts[0].lower()
            local = parts[4] if proto.startswith(("tcp", "udp")) and len(parts) >= 5 else parts[3]
            if ":" in local:
                addr, port = local.rsplit(":", 1)
            else:
                addr, port = local, ""
            tail = " ".join(parts[5:]) if len(parts) > 5 else parts[-1]
            pids = [int(p) for p in re.findall(r"pid=(\d+)", tail)]
            if not pids:
                m_netstat = re.search(r"\b(\d+)/", tail)
                if m_netstat:
                    pids = [int(m_netstat.group(1))]
            names = re.findall(r'\("([^"]+)",pid=\d+', tail)
            if not names and "/" in tail:
                m_nm = re.search(r"\d+/([^\s,]+)", tail)
                if m_nm:
                    names = [m_nm.group(1)]
            proc_name = names[0] if names else ""
            try:
                port_num = int(port)
            except (TypeError, ValueError):
                port_num = 0
            # Keep TCP listeners + well-known/privileged UDP listeners ahead of high ephemeral UDP sockets
            is_ephem_udp = proto.startswith("udp") and port_num > 32767
            rows.append({
                "proto": proto,
                "address": addr,
                "port": port,
                "port_num": port_num,
                "pids": pids,
                "proc_name": proc_name,
                "process": tail[:140],
                "_priority": 2 if is_ephem_udp else (0 if proto.startswith("tcp") else 1),
            })

    rc2, out2, _ = _run_text(["ss", "-tan"], timeout=5)
    if out2:
        for line in out2.splitlines()[1:]:
            st = line.split()[0] if line.split() else ""
            if st:
                states[st] = states.get(st, 0) + 1

    rows.sort(key=lambda r: (r["_priority"], r["port_num"], r["proto"], r["address"]))
    return rows, states


def _collect_network_ports():
    """Collect open listening ports and TCP connection state summary."""
    rows, states = _parse_listening_sockets_detail()
    ports = [
        {
            "proto": r["proto"],
            "address": r["address"],
            "port": r["port"],
            "process": r["process"][:80],
        }
        for r in rows[:160]
    ]
    return ports, states


def _detect_pci_gpus():
    if not _which("lspci"):
        return []
    rc, out, _ = _run_text("lspci 2>/dev/null | grep -iE 'vga|3d|nvidia|amdgpu|radeon'", timeout=4, shell=True)
    if rc != 0 or not out:
        return []
    return [ln.strip() for ln in out.splitlines() if ln.strip()][:8]


def _collect_gpu_processes(uuid_to_idx):
    rc, out, _ = _run_text(
        ["nvidia-smi", "--query-compute-apps=gpu_uuid,pid,process_name,used_memory", "--format=csv,noheader,nounits"],
        timeout=5,
    )
    procs = []
    if rc != 0 or not out:
        return procs
    for line in out.splitlines():
        p = [x.strip() for x in line.split(",")]
        if len(p) >= 4:
            try:
                procs.append({
                    "gpu_uuid": p[0],
                    "gpu_index": uuid_to_idx.get(p[0], "?"),
                    "pid": int(p[1]) if p[1].isdigit() else p[1],
                    "process_name": p[2],
                    "used_memory_mb": int(float(p[3])) if p[3] and p[3] not in ("[N/A]", "N/A") else 0,
                })
            except ValueError:
                pass
    return procs


def _collect_gpu():
    if not _which("nvidia-smi"):
        return None
    rc, out, _ = _run_text(
        ["nvidia-smi", "--query-gpu=name,index,uuid,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,temperature.gpu,power.draw,power.limit", "--format=csv,noheader,nounits"],
        timeout=6,
    )
    extended = True
    if rc != 0 or not out:
        extended = False
        rc, out, _ = _run_text(
            ["nvidia-smi", "--query-gpu=name,index,uuid,utilization.gpu,memory.total,memory.used,memory.free,temperature.gpu", "--format=csv,noheader,nounits"],
            timeout=6,
        )
    if rc != 0:
        return None
    gpus = []
    uuid_to_idx = {}
    for line in out.splitlines():
        p = [x.strip() for x in line.split(",")]
        try:
            if extended and len(p) >= 11:
                def _flt(v):
                    return float(v) if v and v not in ("[N/A]", "N/A", "[Not Supported]") else 0.0
                g = {
                    "index": p[1],
                    "name": p[0],
                    "uuid": p[2],
                    "utilization_gpu": _flt(p[3]),
                    "utilization_mem": _flt(p[4]),
                    "memory_total": int(_flt(p[5])),
                    "memory_used": int(_flt(p[6])),
                    "memory_free": int(_flt(p[7])),
                    "temperature": _flt(p[8]),
                    "power_draw_w": round(_flt(p[9]), 1),
                    "power_limit_w": round(_flt(p[10]), 1),
                }
                uuid_to_idx[p[2]] = p[1]
                gpus.append(g)
            elif len(p) >= 8:
                g = {
                    "index": p[1],
                    "name": p[0],
                    "uuid": p[2],
                    "utilization_gpu": float(p[3]) if p[3] else 0.0,
                    "utilization_mem": 0.0,
                    "memory_total": int(float(p[4])) if p[4] else 0,
                    "memory_used": int(float(p[5])) if p[5] else 0,
                    "memory_free": int(float(p[6])) if p[6] else 0,
                    "temperature": float(p[7]) if p[7] else 0.0,
                    "power_draw_w": 0.0,
                    "power_limit_w": 0.0,
                }
                uuid_to_idx[p[2]] = p[1]
                gpus.append(g)
        except ValueError:
            pass
    procs = _collect_gpu_processes(uuid_to_idx)
    return {"present": True, "gpu_count": len(gpus), "gpus": gpus, "processes": procs}


def _collect_storage_bounded():
    """Bounded df so one hung NFS mount never drops local disks."""
    disks = []
    root_pct = None
    seen_mps = set()

    rc, out, _ = _run_text("LC_ALL=C timeout -s KILL 4 df -P -B1 2>/dev/null | tail -n +2", timeout=6, shell=True)
    if rc != 0 or not out:
        rc, out, _ = _run_text("LC_ALL=C timeout -s KILL 4 df -P -B1 -l 2>/dev/null | tail -n +2", timeout=6, shell=True)

    if out:
        for line in out.splitlines():
            parts = line.split(None, 5)
            if len(parts) < 6:
                continue
            try:
                dev, total, used, avail = parts[0], int(parts[1]), int(parts[2]), int(parts[3])
                pct_str = parts[4].rstrip("%")
                pct = float(pct_str) if pct_str and pct_str != "-" else 0.0
                mp = parts[5].strip()
                if dev in ("tmpfs", "devtmpfs") or mp.startswith("/snap"):
                    continue
                seen_mps.add(mp)
                disks.append({
                    "mountpoint": mp,
                    "device": dev,
                    "filesystem": dev,
                    "fstype": "",
                    "total": total,
                    "size": total,
                    "used": used,
                    "free": avail,
                    "available": avail,
                    "percent": round(pct, 1),
                })
                if mp == "/":
                    root_pct = round(pct, 1)
            except (ValueError, IndexError):
                continue

    # Enrich fstype from /proc/mounts
    proc_mounts = parse_proc_mounts()
    for d in disks:
        pm = proc_mounts.get(os.path.normpath(d["mountpoint"]))
        if pm:
            d["fstype"] = pm["active_fs_type"]

    if not disks:
        for p in psutil.disk_partitions(all=False):
            try:
                u = psutil.disk_usage(p.mountpoint)
                disks.append({
                    "mountpoint": p.mountpoint,
                    "device": p.device,
                    "filesystem": p.device,
                    "fstype": p.fstype,
                    "total": u.total,
                    "size": u.total,
                    "used": u.used,
                    "free": u.free,
                    "available": u.free,
                    "percent": round(u.percent, 1),
                })
                if p.mountpoint == "/":
                    root_pct = round(u.percent, 1)
            except (PermissionError, OSError):
                pass
    return disks, root_pct


_SERVICE_UNIT_DEFS_CACHE = {"ts": 0.0, "data": {}}
_INFRA_HINTS_CACHE = {"ts": 0.0, "data": {}}
_DOCKER_STACKS_CACHE = {"ts": 0.0, "data": []}
_FRAMEWORK_DETECT_CACHE = {}

_GENERIC_CWDS = {"/", "/root", "/home", "/tmp", "/var", "/var/tmp", "/opt", "/usr", "/etc"}

_STACK_DAEMON_SPECS = {
    "nginx": ("web", "Web Server", "nginx", "Nginx", "Reverse Proxy / Web"),
    "apache2": ("web", "Web Server", "apache2", "Apache HTTP Server", "Web / VirtualHost Server"),
    "httpd": ("web", "Web Server", "apache2", "Apache HTTP Server", "Web / VirtualHost Server"),
    "caddy": ("web", "Web Server", "caddy", "Caddy", "Web / Auto-HTTPS Proxy"),
    "haproxy": ("web", "Web Server", "haproxy", "HAProxy", "Load Balancer / Proxy"),
    "traefik": ("web", "Web Server", "traefik", "Traefik", "Reverse Proxy"),
    "lighttpd": ("web", "Web Server", "lighttpd", "Lighttpd", "Web Server"),
    "postgres": ("database", "Database", "postgresql", "PostgreSQL", "Relational DB"),
    "postgresql": ("database", "Database", "postgresql", "PostgreSQL", "Relational DB"),
    "pgbouncer": ("database", "Database", "pgbouncer", "PgBouncer", "PostgreSQL Pooler"),
    "mysqld": ("database", "Database", "mysql", "MySQL / MariaDB", "Relational DB"),
    "mariadbd": ("database", "Database", "mysql", "MariaDB / MySQL", "Relational DB"),
    "mongod": ("database", "Database", "mongodb", "MongoDB", "NoSQL Document DB"),
    "mongos": ("database", "Database", "mongodb", "MongoDB Router", "Sharded DB Router"),
    "redis-server": ("database", "Database", "redis", "Redis", "In-Memory Cache / DB"),
    "keydb-server": ("database", "Database", "redis", "KeyDB / Redis", "In-Memory Cache / DB"),
    "memcached": ("database", "Database", "memcached", "Memcached", "Memory Object Cache"),
    "clickhouse-serv": ("database", "Database", "clickhouse", "ClickHouse", "OLAP Columnar DB"),
    "clickhouse-server": ("database", "Database", "clickhouse", "ClickHouse", "OLAP Columnar DB"),
    "influxd": ("database", "Database", "influxdb", "InfluxDB", "Time-Series DB"),
    "cockroach": ("database", "Database", "cockroachdb", "CockroachDB", "Distributed SQL"),
    "chronyd": ("ntp", "NTP / Time", "chrony", "Chrony NTP", "Time Sync"),
    "ntpd": ("ntp", "NTP / Time", "ntpd", "NTPd", "NTP Time Server"),
    "ntpsec": ("ntp", "NTP / Time", "ntpd", "NTPsec", "NTP Time Server"),
    "systemd-timesyn": ("ntp", "NTP / Time", "timesyncd", "systemd-timesyncd", "Time Sync Client"),
    "systemd-timesyncd": ("ntp", "NTP / Time", "timesyncd", "systemd-timesyncd", "Time Sync Client"),
    "dhcpd": ("dhcp", "DHCP Server", "isc_dhcp", "ISC DHCP Server", "IPv4/IPv6 DHCP"),
    "isc-dhcp-server": ("dhcp", "DHCP Server", "isc_dhcp", "ISC DHCP Server", "IPv4/IPv6 DHCP"),
    "kea-dhcp4": ("dhcp", "DHCP Server", "kea_dhcp", "Kea DHCPv4", "DHCP Server"),
    "kea-dhcp6": ("dhcp", "DHCP Server", "kea_dhcp", "Kea DHCPv6", "DHCPv6 Server"),
    "udhcpd": ("dhcp", "DHCP Server", "udhcpd", "uDHCPd", "DHCP Server"),
    "named": ("dns", "DNS Server", "bind9", "BIND9 (named)", "Authoritative / Recursive DNS"),
    "unbound": ("dns", "DNS Server", "unbound", "Unbound", "Recursive DNS Resolver"),
    "coredns": ("dns", "DNS Server", "coredns", "CoreDNS", "DNS Server"),
    "pdns_server": ("dns", "DNS Server", "powerdns", "PowerDNS", "DNS Server"),
    "pdns_recursor": ("dns", "DNS Server", "powerdns", "PowerDNS Recursor", "Recursive DNS"),
    "gunicorn": ("wsgi", "WSGI / ASGI Server", "gunicorn", "Gunicorn", "Python WSGI Server"),
    "uvicorn": ("wsgi", "WSGI / ASGI Server", "uvicorn", "Uvicorn", "Python ASGI Server"),
    "uwsgi": ("wsgi", "WSGI / ASGI Server", "uwsgi", "uWSGI", "WSGI Application Server"),
    "waitress-serve": ("wsgi", "WSGI / ASGI Server", "waitress", "Waitress", "Python WSGI Server"),
    "daphne": ("wsgi", "WSGI / ASGI Server", "daphne", "Daphne", "Django ASGI Server"),
    "hypercorn": ("wsgi", "WSGI / ASGI Server", "hypercorn", "Hypercorn", "Python ASGI Server"),
}


def _read_proc_environ_keys(pid, keys):
    out = {}
    try:
        with open(f"/proc/{pid}/environ", "rb") as f:
            raw = f.read(65536)
        for item in raw.split(b"\x00"):
            if b"=" not in item:
                continue
            k, v = item.split(b"=", 1)
            ks = k.decode("utf-8", errors="replace")
            if ks in keys:
                out[ks] = v.decode("utf-8", errors="replace")
    except OSError:
        pass
    return out


def _read_proc_systemd_unit(pid):
    try:
        with open(f"/proc/{pid}/cgroup", "r", encoding="utf-8", errors="replace") as f:
            for ln in f:
                m = re.search(r"/([A-Za-z0-9_.@:-]+\.service)\b", ln)
                if m:
                    return m.group(1)[:-8]
    except OSError:
        pass
    return ""


def _read_proc_ppid(pid):
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as f:
            s = f.read()
        rp = s.rfind(")")
        if rp != -1:
            rest = s[rp + 2:].split()
            if len(rest) >= 2:
                return int(rest[1])
    except Exception:
        pass
    return 0


def _inspect_systemd_unit_defs():
    now = time.monotonic()
    if _SERVICE_UNIT_DEFS_CACHE["data"] and (now - _SERVICE_UNIT_DEFS_CACHE["ts"]) < 180:
        return _SERVICE_UNIT_DEFS_CACHE["data"]
    defs = {}
    for d in ("/etc/systemd/system", "/usr/local/lib/systemd/system"):
        if not os.path.isdir(d):
            continue
        try:
            for fn in os.listdir(d):
                if not fn.endswith(".service"):
                    continue
                fp = os.path.join(d, fn)
                if not (os.path.isfile(fp) or os.path.islink(fp)):
                    continue
                if os.path.realpath(fp) == "/dev/null":
                    continue
                info = {"unit": fn[:-8], "working_dir": "", "exec_start": "", "description": "", "env": ""}
                try:
                    with open(fp, "r", encoding="utf-8", errors="replace") as f:
                        for ln in f:
                            s = ln.strip()
                            if not s or s.startswith(("#", ";")):
                                continue
                            if s.startswith("WorkingDirectory="):
                                info["working_dir"] = s.split("=", 1)[1].strip()
                            elif s.startswith("ExecStart="):
                                info["exec_start"] = s.split("=", 1)[1].strip()
                            elif s.startswith("Description="):
                                info["description"] = s.split("=", 1)[1].strip()
                            elif s.startswith("Environment="):
                                info["env"] += " " + s.split("=", 1)[1].strip()
                except OSError:
                    pass
                defs[info["unit"]] = info
        except OSError:
            pass
    _SERVICE_UNIT_DEFS_CACHE["ts"] = now
    _SERVICE_UNIT_DEFS_CACHE["data"] = defs
    return defs


def _inspect_infra_role_hints():
    now = time.monotonic()
    if _INFRA_HINTS_CACHE["data"] and (now - _INFRA_HINTS_CACHE["ts"]) < 180:
        return _INFRA_HINTS_CACHE["data"]

    hints = {
        "chrony_server": False,
        "chrony_detail": "",
        "ntpd_detail": "",
        "dnsmasq_dhcp": False,
        "dnsmasq_detail": "",
        "dhcpd_detail": "",
        "nginx_sites": [],
        "apache_wsgi": [],
        "apache_sites": [],
        "nfs_exports": [],
        "nfs_export_paths": [],
    }

    # Chrony config
    for cp in ("/etc/chrony/chrony.conf", "/etc/chrony.conf"):
        if os.path.isfile(cp):
            try:
                allows, pools = [], []
                with open(cp, "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        s = ln.strip()
                        if not s or s.startswith("#"):
                            continue
                        if s.startswith("allow"):
                            allows.append(s.split(None, 1)[1] if len(s.split(None, 1)) > 1 else "all")
                        elif s.startswith("local stratum"):
                            allows.append(s)
                        elif s.startswith(("server ", "pool ")):
                            pools.append(s.split()[1])
                hints["chrony_server"] = bool(allows)
                parts = []
                if allows:
                    parts.append(f"allow: {', '.join(allows[:3])}")
                if pools:
                    parts.append(f"upstreams: {', '.join(pools[:3])}")
                hints["chrony_detail"] = " · ".join(parts)
            except OSError:
                pass
            break

    # NTPd config
    for np in ("/etc/ntpsec/ntp.conf", "/etc/ntp.conf"):
        if os.path.isfile(np):
            try:
                peers = []
                with open(np, "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        s = ln.strip()
                        if s.startswith(("server ", "pool ")) and len(s.split()) >= 2:
                            peers.append(s.split()[1])
                if peers:
                    hints["ntpd_detail"] = f"peers: {', '.join(peers[:4])}"
            except OSError:
                pass
            break

    # Dnsmasq config (DHCP vs DNS)
    dm_files = []
    if os.path.isfile("/etc/dnsmasq.conf"):
        dm_files.append("/etc/dnsmasq.conf")
    if os.path.isdir("/etc/dnsmasq.d"):
        try:
            for fn in sorted(os.listdir("/etc/dnsmasq.d")):
                fp = os.path.join("/etc/dnsmasq.d", fn)
                if os.path.isfile(fp) and not fn.endswith(".dpkg-dist"):
                    dm_files.append(fp)
        except OSError:
            pass
    ranges, servers_up = [], []
    for df in dm_files[:20]:
        try:
            with open(df, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    s = ln.strip()
                    if not s or s.startswith("#"):
                        continue
                    if s.startswith("dhcp-range="):
                        ranges.append(s.split("=", 1)[1][:48])
                    elif s.startswith("server="):
                        servers_up.append(s.split("=", 1)[1][:36])
        except OSError:
            pass
    if ranges:
        hints["dnsmasq_dhcp"] = True
        hints["dnsmasq_detail"] = f"dhcp-range: {', '.join(ranges[:2])}"
    elif servers_up:
        hints["dnsmasq_detail"] = f"upstream: {', '.join(servers_up[:3])}"

    # ISC DHCP config
    for dp in ("/etc/dhcp/dhcpd.conf", "/etc/dhcp3/dhcpd.conf"):
        if os.path.isfile(dp):
            try:
                with open(dp, "r", encoding="utf-8", errors="replace") as f:
                    txt = f.read(65536)
                subs = re.findall(r"subnet\s+([0-9.]+)", txt)
                if subs:
                    hints["dhcpd_detail"] = f"subnets: {', '.join(subs[:4])}"
            except OSError:
                pass
            break

    # Nginx sites
    ngx_files = []
    for nd in ("/etc/nginx/sites-enabled", "/etc/nginx/conf.d"):
        if os.path.isdir(nd):
            try:
                for fn in sorted(os.listdir(nd)):
                    fp = os.path.join(nd, fn)
                    if os.path.isfile(fp) or os.path.islink(fp):
                        ngx_files.append(fp)
            except OSError:
                pass
    ngx_sites = []
    for nf in ngx_files[:15]:
        try:
            with open(nf, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read(32768)
            proxies = re.findall(r"proxy_pass\s+([^;\s]+)", txt)
            snames = re.findall(r"server_name\s+([^;]+)", txt)
            for p in proxies[:4]:
                if p not in ngx_sites:
                    ngx_sites.append(f"proxy->{p}")
            for sn in snames[:2]:
                clean_sn = sn.strip()
                if clean_sn and clean_sn != "_" and clean_sn not in ngx_sites:
                    ngx_sites.append(clean_sn[:40])
        except OSError:
            pass
    hints["nginx_sites"] = ngx_sites[:8]

    # Apache mod_wsgi & vhosts
    if os.path.isfile("/etc/apache2/mods-enabled/wsgi.load"):
        hints["apache_wsgi"].append("mod_wsgi enabled")
    for ad in ("/etc/apache2/sites-enabled", "/etc/httpd/conf.d"):
        if os.path.isdir(ad):
            try:
                for fn in sorted(os.listdir(ad))[:15]:
                    fp = os.path.join(ad, fn)
                    if not (os.path.isfile(fp) or os.path.islink(fp)):
                        continue
                    with open(fp, "r", encoding="utf-8", errors="replace") as f:
                        txt = f.read(32768)
                    for m_ws in re.findall(r"WSGIScriptAlias\s+\S+\s+(\S+)", txt):
                        hints["apache_wsgi"].append(m_ws)
                    for m_sn in re.findall(r"ServerName\s+(\S+)", txt):
                        if m_sn not in hints["apache_sites"]:
                            hints["apache_sites"].append(m_sn)
            except OSError:
                pass
    hints["apache_wsgi"] = hints["apache_wsgi"][:6]
    hints["apache_sites"] = hints["apache_sites"][:6]

    # NFS Server exports (/etc/exports, /etc/exports.d/*.exports, exportfs -s)
    nfs_files = []
    if os.path.isfile("/etc/exports"):
        nfs_files.append("/etc/exports")
    if os.path.isdir("/etc/exports.d"):
        try:
            for fn in sorted(os.listdir("/etc/exports.d")):
                if fn.endswith(".exports"):
                    nfs_files.append(os.path.join("/etc/exports.d", fn))
        except OSError:
            pass
    exp_lines = []
    exp_paths = []
    for ef in nfs_files[:15]:
        try:
            with open(ef, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    s = ln.strip()
                    if not s or s.startswith("#"):
                        continue
                    toks = s.split()
                    if toks:
                        epath = toks[0]
                        clients = toks[1:]
                        if epath not in exp_paths:
                            exp_paths.append(epath)
                        cli_txt = clients[0].split("(", 1)[0] if clients else "*"
                        if len(clients) > 1:
                            cli_txt += f" (+{len(clients) - 1})"
                        exp_lines.append(f"{epath}->{cli_txt}")
        except OSError:
            pass
    if not exp_lines and _which("exportfs"):
        rc_ex, out_ex, _ = _run_text(["exportfs", "-s"], timeout=3)
        if rc_ex == 0 and out_ex:
            for ln in out_ex.splitlines():
                toks = ln.strip().split()
                if toks:
                    if toks[0] not in exp_paths:
                        exp_paths.append(toks[0])
                    cli_txt = toks[1].split("(", 1)[0] if len(toks) > 1 else "*"
                    exp_lines.append(f"{toks[0]}->{cli_txt}")
    hints["nfs_exports"] = exp_lines[:12]
    hints["nfs_export_paths"] = exp_paths[:12]

    _INFRA_HINTS_CACHE["ts"] = now
    _INFRA_HINTS_CACHE["data"] = hints
    return hints


def _extract_python_env_and_target(cmdline):
    env_name = ""
    m_conda = re.search(r"/(?:mini|ana)conda[^/]*/envs/([^/]+)/bin/", cmdline)
    if m_conda:
        env_name = m_conda.group(1)
    else:
        m_venv = re.search(r"/([^/]*(?:venv|env)[^/]*)/bin/python", cmdline, re.I)
        if m_venv:
            env_name = m_venv.group(1)

    app_target = ""
    try:
        toks = shlex.split(cmdline)
    except ValueError:
        toks = cmdline.split()

    # Check WSGI/ASGI target (e.g. module:app, pkg.wsgi:application)
    for t in reversed(toks):
        if t.startswith("-"):
            continue
        if ":" in t and not t.startswith(("/", "http:", "https:")) and not re.match(r"^\d+\.\d+\.\d+\.\d+:\d+$", t) and not re.match(r"^\[::\]:\d+$", t) and not re.match(r"^0\.0\.0\.0:\d+$", t):
            app_target = t[:100]
            break

    if not app_target:
        # Look for -m <module> or script.py
        for idx, t in enumerate(toks):
            if t == "-m" and idx + 1 < len(toks):
                app_target = toks[idx + 1][:100]
                break
        if not app_target:
            for t in toks:
                if t.endswith(".py") and not t.endswith(("/gunicorn", "/uvicorn", "/uwsgi", "/flask")):
                    app_target = t[:120]
                    break
    return env_name, app_target


def _detect_python_framework_for_proc(pid, cmdline, cwd, env_vars, unit_def=None):
    cache_key = (pid, cmdline[:220], cwd)
    now = time.monotonic()
    cached = _FRAMEWORK_DETECT_CACHE.get(cache_key)
    if cached and (now - cached["ts"]) < 300:
        return cached["res"]

    env_name, app_target = _extract_python_env_and_target(cmdline)
    if not env_name:
        env_name = env_vars.get("CONDA_DEFAULT_ENV") or (os.path.basename(env_vars["VIRTUAL_ENV"]) if env_vars.get("VIRTUAL_ENV") else "")

    base_dir = cwd if cwd and cwd not in _GENERIC_CWDS and os.path.isdir(cwd) else ""
    if not base_dir and unit_def and unit_def.get("working_dir"):
        wd = unit_def["working_dir"]
        if wd not in _GENERIC_CWDS and os.path.isdir(wd):
            base_dir = wd

    low_cmd = cmdline.lower()
    unit_env = (unit_def.get("env", "") if unit_def else "").lower()

    # Fast exact signals
    framework = ""
    if "manage.py" in low_cmd or env_vars.get("DJANGO_SETTINGS_MODULE") or "django_settings_module" in unit_env or "daphne" in low_cmd:
        framework = "Django"
    elif env_vars.get("FLASK_APP") or "flask_app" in unit_env or "flask run" in low_cmd or " -m flask " in low_cmd:
        framework = "Flask"
    elif "vllm" in low_cmd and ("api_server" in low_cmd or "serve" in low_cmd):
        framework = "FastAPI / vLLM"

    # Candidate source files to inspect when framework not yet resolved or needs confirmation
    candidates = []
    if app_target:
        if app_target.endswith(".py"):
            p_cand = app_target if os.path.isabs(app_target) else (os.path.join(base_dir, app_target) if base_dir else "")
            if p_cand:
                candidates.append(p_cand)
                if not base_dir and os.path.dirname(p_cand) not in _GENERIC_CWDS:
                    base_dir = os.path.dirname(p_cand)
        elif base_dir:
            mod_part = app_target.split(":", 1)[0].replace(".", "/")
            candidates.append(os.path.join(base_dir, f"{mod_part}.py"))
            candidates.append(os.path.join(base_dir, mod_part, "__init__.py"))

    if base_dir and os.path.isdir(base_dir):
        for name in ("wsgi.py", "asgi.py", "manage.py", "app.py", "main.py", "server.py", "server_main.py", "application.py", "run.py", "__init__.py"):
            candidates.append(os.path.join(base_dir, name))
        candidates.append(os.path.join(base_dir, "app", "__init__.py"))
        candidates.append(os.path.join(base_dir, "routes.py"))
        candidates.append(os.path.join(base_dir, "requirements.txt"))

    if not framework:
        seen_c = set()
        dj_re = re.compile(r"(DJANGO_SETTINGS_MODULE|django\.core\.(?:wsgi|asgi)|get_wsgi_application|get_asgi_application|(?:^|\n)\s*(?:from\s+django\b|import\s+django\b))")
        fl_re = re.compile(r"((?:^|\n)\s*(?:from\s+flask\b|import\s+flask\b|from\s+apiflask\b|from\s+flask_)|Flask\s*\(__name__|APIFlask\s*\(|==\s*Flask\b|^flask\b)", re.M)
        fa_re = re.compile(r"((?:^|\n)\s*(?:from\s+fastapi\b|import\s+fastapi\b)|FastAPI\s*\()")
        tor_re = re.compile(r"(?:^|\n)\s*(?:import\s+tornado\b|from\s+tornado\b)")
        aio_re = re.compile(r"(?:^|\n)\s*(?:from\s+aiohttp\b|import\s+aiohttp\b)")

        checked = 0
        local_pkg_re = re.compile(r"(?:from|import)\s+([A-Za-z_][A-Za-z0-9_]*)\b")
        i_c = 0
        while i_c < len(candidates):
            cp = candidates[i_c]
            i_c += 1
            if not cp or cp in seen_c or not os.path.isfile(cp):
                continue
            seen_c.add(cp)
            checked += 1
            if checked > 10:
                break
            try:
                if os.path.getsize(cp) > 300000:
                    continue
                with open(cp, "r", encoding="utf-8", errors="replace") as f:
                    txt = f.read(98304)
            except OSError:
                continue
            if dj_re.search(txt):
                framework = "Django"
                break
            if fl_re.search(txt):
                framework = "Flask"
                break
            if fa_re.search(txt):
                framework = "FastAPI"
                break
            if tor_re.search(txt):
                framework = "Tornado"
                break
            if aio_re.search(txt):
                framework = "aiohttp"
                break
            # Follow 1-level local package imports (e.g. from myapp import create_app)
            if base_dir and cp.endswith(".py"):
                for m_pkg in local_pkg_re.finditer(txt[:8192]):
                    pkg = m_pkg.group(1)
                    pkg_init = os.path.join(base_dir, pkg, "__init__.py")
                    if os.path.isfile(pkg_init) and pkg_init not in seen_c:
                        candidates.append(pkg_init)

    # Safe secondary clue if entrypoint files aren't readable but target/env explicitly reveals Django/Flask
    if not framework:
        if ".wsgi:application" in low_cmd or ".asgi:application" in low_cmd or "django" in low_cmd:
            framework = "Django"
        elif "werkzeug" in low_cmd or "flask" in low_cmd or (env_name and "flask" in env_name.lower() and ("gunicorn" in low_cmd or "uwsgi" in low_cmd or "app.py" in low_cmd)):
            framework = "Flask"
        elif "uvicorn" in low_cmd and "fastapi" in low_cmd:
            framework = "FastAPI"

    res = {
        "framework": framework,
        "env_name": env_name,
        "app_target": app_target,
        "project_dir": base_dir,
    }
    if len(_FRAMEWORK_DETECT_CACHE) > 400:
        _FRAMEWORK_DETECT_CACHE.clear()
    _FRAMEWORK_DETECT_CACHE[cache_key] = {"ts": now, "res": res}
    return res


def _inspect_docker_stacks():
    now = time.monotonic()
    if (now - _DOCKER_STACKS_CACHE["ts"]) < 60:
        return _DOCKER_STACKS_CACHE["data"]
    if not _which("docker"):
        _DOCKER_STACKS_CACHE["ts"] = now
        _DOCKER_STACKS_CACHE["data"] = []
        return []
    items = []
    rc, out, _ = _run_text(
        ["docker", "ps", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}\t{{.Command}}"],
        timeout=3,
    )
    if rc == 0 and out:
        rules = [
            (r"\bnginx\b", "web", "Web Server", "nginx", "Nginx", "Docker Reverse Proxy / Web", True),
            (r"\b(?:httpd|apache2)\b", "web", "Web Server", "apache2", "Apache HTTP Server", "Docker Web Server", True),
            (r"\bapache/apisix\b", "web", "Web Server", "apache_apisix", "Apache APISIX", "Docker API Gateway", True),
            (r"\bcaddy\b", "web", "Web Server", "caddy", "Caddy", "Docker Web Proxy", True),
            (r"\bhaproxy\b", "web", "Web Server", "haproxy", "HAProxy", "Docker Load Balancer", True),
            (r"\btraefik\b", "web", "Web Server", "traefik", "Traefik", "Docker Reverse Proxy", True),
            (r"\b(?:postgres(?:ql)?|postgis|timescale)\b", "database", "Database", "postgresql", "PostgreSQL", "Docker DB", True),
            (r"\b(?:mysql|mariadb)\b", "database", "Database", "mysql", "MySQL / MariaDB", "Docker DB", True),
            (r"\bmongo(?:db)?\b", "database", "Database", "mongodb", "MongoDB", "Docker NoSQL DB", True),
            (r"\b(?:redis|keydb)\b", "database", "Database", "redis", "Redis", "Docker Cache / DB", True),
            (r"\bchrony\b", "ntp", "NTP / Time", "chrony", "Chrony NTP", "Docker NTP", True),
            (r"\bdnsmasq\b", "dns", "DNS Server", "dnsmasq_dns", "Dnsmasq", "Docker DNS/DHCP", True),
            (r"(?:^|/|\s)(?:bind9|isc/bind|coredns|unbound|powerdns|pdns)\b", "dns", "DNS Server", "bind9", "DNS Server (Container)", "Docker DNS", True),
            (r"(?:^|/|\s)gunicorn\b", "wsgi", "WSGI / ASGI Server", "gunicorn", "Gunicorn", "Docker WSGI", False),
            (r"(?:^|/|\s)uvicorn\b", "wsgi", "WSGI / ASGI Server", "uvicorn", "Uvicorn", "Docker ASGI", False),
            (r"(?:^|/|\s)uwsgi\b", "wsgi", "WSGI / ASGI Server", "uwsgi", "uWSGI", "Docker WSGI", False),
            (r"\bdjango\b", "framework", "Python Web App", "django", "Django", "Docker Django App", False),
            (r"\bflask\b", "framework", "Python Web App", "flask", "Flask", "Docker Flask App", False),
        ]
        for ln in out.splitlines():
            parts = ln.split("\t")
            if len(parts) < 5:
                continue
            cid, cname, image, cports, cstatus = parts[:5]
            ccmd = parts[5] if len(parts) > 5 else ""
            img_blob = f"{cname} {image}"
            cmd_blob = f"{image} {ccmd}"
            port_list = []
            for m_p in re.findall(r":(\d+)->(\d+)/(tcp|udp)", cports):
                p_lbl = f"{m_p[2]}:{m_p[0]}"
                if p_lbl not in port_list:
                    port_list.append(p_lbl)
            for pat, cat, cat_lbl, skey, sname, role, match_img_only in rules:
                target_blob = image if (match_img_only and skey != "nginx") else (img_blob if match_img_only else cmd_blob)
                if match_img_only and re.search(pat, image, re.I):
                    hit = True
                elif not match_img_only and re.search(pat, cmd_blob, re.I):
                    hit = True
                else:
                    hit = False
                if hit:
                    fw = "Django" if "django" in cmd_blob.lower() else ("Flask" if "flask" in cmd_blob.lower() else ("FastAPI" if "fastapi" in cmd_blob.lower() else ""))
                    items.append({
                        "category": cat,
                        "category_label": cat_lbl,
                        "service_key": skey,
                        "service_name": sname,
                        "engine": skey,
                        "framework": fw,
                        "runtime": f"Docker ({image.split('/')[-1][:36]})",
                        "status": "running",
                        "role": role,
                        "ports": port_list,
                        "port_numbers": sorted({int(x.split(":")[1]) for x in port_list if ":" in x}),
                        "pids": [],
                        "worker_count": 1,
                        "unit": f"docker:{cname}",
                        "cwd": "",
                        "env_name": "",
                        "app_target": image[:60],
                        "command": f"container {cname} ({image}) {ccmd}".strip()[:200],
                        "source": "docker",
                        "details": f"{cstatus} · Ports: {', '.join(port_list) or 'internal'}",
                    })
                    break
    _DOCKER_STACKS_CACHE["ts"] = now
    _DOCKER_STACKS_CACHE["data"] = items
    return items


def _collect_service_stacks(ports=None, services=None):
    """Deep discovery of Web, DB, NTP, DHCP, DNS, WSGI/ASGI, Flask & Django stacks."""
    sock_rows, _ = _parse_listening_sockets_detail()
    pid_sockets = {}
    for sr in sock_rows:
        for pid in sr["pids"]:
            pid_sockets.setdefault(pid, []).append(sr)

    unit_defs = _inspect_systemd_unit_defs()
    infra_hints = _inspect_infra_role_hints()

    # Read full process list safely (master + workers + idle daemons)
    proc_map = {}
    try:
        for p in psutil.process_iter(["pid", "name", "username", "cmdline"]):
            try:
                info = p.info
                pid = int(info["pid"])
                cmd_list = info.get("cmdline") or []
                cmdline = " ".join(cmd_list).strip() if cmd_list else (info.get("name") or "")
                proc_map[pid] = {
                    "pid": pid,
                    "ppid": _read_proc_ppid(pid),
                    "name": (info.get("name") or "").strip(),
                    "user": (info.get("username") or "?").strip(),
                    "cmdline": cmdline[:400],
                }
            except (psutil.NoSuchProcess, psutil.AccessDenied, ValueError, TypeError):
                pass
    except Exception:
        pass

    def _find_root_pid(pid, engine_match):
        cur = pid
        for _ in range(5):
            ppid = (proc_map.get(cur) or {}).get("ppid", 0)
            p_info = proc_map.get(ppid)
            if not p_info:
                break
            p_blob = f"{p_info['name']} {p_info['cmdline']}".lower()
            if engine_match in p_blob:
                cur = ppid
            else:
                break
        return cur

    stacks = []
    grouped = {}  # key -> entry dict

    def _add_grouped(gkey, entry_init, pid, sock_list):
        if gkey not in grouped:
            grouped[gkey] = entry_init
        item = grouped[gkey]
        if pid and pid not in item["pids"]:
            item["pids"].append(pid)
        item["_proc_count"] += 1
        cat = item["category"]
        for sr in sock_list:
            # Skip ephemeral random UDP sockets (>1024) on web/db/wsgi/python services
            if cat not in ("dns", "dhcp", "ntp") and sr["proto"].startswith("udp") and sr["port_num"] > 1024:
                continue
            pl = f"{sr['proto']}:{sr['port']}"
            if pl not in item["ports"]:
                item["ports"].append(pl)
            if sr["port_num"] and sr["port_num"] not in item["port_numbers"]:
                item["port_numbers"].append(sr["port_num"])

    ignore_python_pat = re.compile(r"(/opt/server-agent/agent\.py|debugpy|unattended-upgrade|update-manager|fail2ban-server|networkd-dispatcher|cloud-init|apport)")

    for pid, pinfo in proc_map.items():
        pname = pinfo["name"]
        pcmd = pinfo["cmdline"]
        low_name = pname.lower()
        low_cmd = pcmd.lower()
        psocks = pid_sockets.get(pid, [])
        has_tcp_listen = any(s["proto"].startswith("tcp") for s in psocks)
        has_any_listen = bool(psocks)

        # 1. Special handling: Dnsmasq can serve DNS (:53), DHCP (:67/:547), or both
        if low_name == "dnsmasq" or "/dnsmasq" in low_cmd:
            root_pid = _find_root_pid(pid, "dnsmasq")
            unit = _read_proc_systemd_unit(root_pid) or "dnsmasq"
            listen_ports = {s["port_num"] for s in pid_sockets.get(pid, [])} | {s["port_num"] for s in pid_sockets.get(root_pid, [])}
            serves_dns = (53 in listen_ports) or (not listen_ports)
            serves_dhcp = (67 in listen_ports) or (547 in listen_ports) or infra_hints["dnsmasq_dhcp"]
            if serves_dns:
                _add_grouped(
                    ("dnsmasq_dns", root_pid),
                    {
                        "category": "dns", "category_label": "DNS Server",
                        "service_key": "dnsmasq_dns", "service_name": "Dnsmasq (DNS)",
                        "engine": "dnsmasq", "framework": "", "runtime": "dnsmasq",
                        "status": "running", "role": "DNS Forwarder / Resolver",
                        "ports": [], "port_numbers": [], "pids": [], "_proc_count": 0,
                        "unit": unit, "cwd": "", "env_name": "", "app_target": "",
                        "command": pcmd[:200], "source": "process+socket",
                        "details": infra_hints["dnsmasq_detail"],
                    },
                    pid,
                    [s for s in psocks if s["port_num"] == 53] or psocks,
                )
            if serves_dhcp:
                _add_grouped(
                    ("dnsmasq_dhcp", root_pid),
                    {
                        "category": "dhcp", "category_label": "DHCP Server",
                        "service_key": "dnsmasq_dhcp", "service_name": "Dnsmasq (DHCP)",
                        "engine": "dnsmasq", "framework": "", "runtime": "dnsmasq",
                        "status": "running", "role": "DHCP Address Server",
                        "ports": [], "port_numbers": [], "pids": [], "_proc_count": 0,
                        "unit": unit, "cwd": "", "env_name": "", "app_target": "",
                        "command": pcmd[:200], "source": "process+socket",
                        "details": infra_hints["dnsmasq_detail"] or "DHCP port 67",
                    },
                    pid,
                    [s for s in psocks if s["port_num"] in (67, 547)] or psocks,
                )
            continue

        # 2. systemd-resolved: only include if serving non-stub LAN IP (strip %iface suffix on Ubuntu/systemd)
        if low_name.startswith("systemd-resolve"):
            non_stub = [
                s for s in psocks
                if s["address"].split("%", 1)[0] not in ("127.0.0.53", "127.0.0.54", "127.0.0.1", "::1")
            ]
            if non_stub:
                _add_grouped(
                    ("systemd_resolved", pid),
                    {
                        "category": "dns", "category_label": "DNS Server",
                        "service_key": "systemd_resolved", "service_name": "systemd-resolved",
                        "engine": "systemd-resolved", "framework": "", "runtime": "systemd-resolved",
                        "status": "running", "role": "Network DNS Listener",
                        "ports": [], "port_numbers": [], "pids": [], "_proc_count": 0,
                        "unit": "systemd-resolved", "cwd": "", "env_name": "", "app_target": "",
                        "command": pcmd[:200], "source": "process+socket", "details": "",
                    },
                    pid, non_stub,
                )
            continue

        # 3. Java / Apache Tomcat
        if "org.apache.catalina" in low_cmd or "tomcat" in low_cmd:
            unit = _read_proc_systemd_unit(pid)
            _add_grouped(
                ("tomcat", unit or pid),
                {
                    "category": "web", "category_label": "Web Server",
                    "service_key": "tomcat", "service_name": "Apache Tomcat",
                    "engine": "tomcat", "framework": "Java Servlet", "runtime": "JVM / Tomcat",
                    "status": "running", "role": "Java Web Container",
                    "ports": [], "port_numbers": [], "pids": [], "_proc_count": 0,
                    "unit": unit, "cwd": "", "env_name": "", "app_target": "",
                    "command": pcmd[:200], "source": "process+socket", "details": "",
                },
                pid, psocks,
            )
            continue

        # 4. Exact daemon / WSGI server matches
        matched_spec = _STACK_DAEMON_SPECS.get(low_name)
        match_token = low_name
        if not matched_spec:
            for tok in ("gunicorn", "uvicorn", "uwsgi", "waitress-serve", "daphne", "hypercorn", "nginx", "apache2", "httpd", "caddy", "haproxy", "traefik", "postgres", "mongod", "redis-server", "chronyd", "ntpd", "dhcpd", "kea-dhcp4", "kea-dhcp6", "unbound", "coredns"):
                if re.search(rf"(?:^|[/\s]){re.escape(tok)}(?:\s|$)", low_cmd):
                    matched_spec = _STACK_DAEMON_SPECS.get(tok)
                    match_token = tok
                    break

        if matched_spec:
            cat, cat_lbl, skey, sname, role = matched_spec
            # Skip desktop KDE Akonadi embedded per-user mysql daemon
            if skey == "mysql" and "akonadi/mysql.conf" in low_cmd:
                continue
            # Filter out child pg connection sessions so they group into the postmaster
            if skey == "postgresql" and ("idle" in low_cmd or "checkpointer" in low_cmd or "background writer" in low_cmd or "walwriter" in low_cmd or "autovacuum" in low_cmd or "replication" in low_cmd):
                root_pid = _find_root_pid(pid, "postgres")
                if root_pid != pid and root_pid in proc_map:
                    continue
            else:
                root_pid = _find_root_pid(pid, match_token)

            unit = _read_proc_systemd_unit(root_pid)
            unit_def = unit_defs.get(unit)
            root_cmd = (proc_map.get(root_pid) or pinfo)["cmdline"]
            details = ""
            fw = ""
            env_name = ""
            app_target = ""
            cwd = ""

            if cat in ("wsgi", "framework"):
                try:
                    cwd = os.readlink(f"/proc/{root_pid}/cwd")
                except OSError:
                    cwd = ""
                ev = _read_proc_environ_keys(root_pid, {"FLASK_APP", "FLASK_ENV", "DJANGO_SETTINGS_MODULE", "VIRTUAL_ENV", "CONDA_DEFAULT_ENV", "PORT"})
                fd = _detect_python_framework_for_proc(root_pid, root_cmd, cwd, ev, unit_def)
                fw = fd["framework"]
                env_name = fd["env_name"]
                app_target = fd["app_target"]
                cwd = fd["project_dir"] or cwd
            elif skey == "chrony":
                role = "NTP Time Server" if (infra_hints["chrony_server"] or has_any_listen) else "NTP Time Client"
                details = infra_hints["chrony_detail"]
            elif skey == "ntpd":
                details = infra_hints["ntpd_detail"]
            elif skey == "isc_dhcp":
                details = infra_hints["dhcpd_detail"]
            elif skey == "nginx":
                if infra_hints["nginx_sites"]:
                    details = ", ".join(infra_hints["nginx_sites"][:4])
            elif skey == "apache2":
                parts_det = []
                if infra_hints["apache_sites"]:
                    parts_det.append(f"sites: {', '.join(infra_hints['apache_sites'][:3])}")
                if infra_hints["apache_wsgi"]:
                    parts_det.append(f"mod_wsgi: {', '.join(infra_hints['apache_wsgi'][:2])}")
                    fw = fw or "WSGI (mod_wsgi)"
                details = " · ".join(parts_det)
            elif skey == "postgresql":
                m_ver = re.search(r"/postgresql/(\d+)/", root_cmd)
                if m_ver:
                    sname = f"PostgreSQL {m_ver.group(1)}"
                m_dd = re.search(r"-D\s+(\S+)", root_cmd)
                if m_dd:
                    details = f"data: {m_dd.group(1)}"

            gkey = (skey, root_pid if cat == "wsgi" else (unit or root_pid))
            _add_grouped(
                gkey,
                {
                    "category": cat, "category_label": cat_lbl,
                    "service_key": skey, "service_name": sname,
                    "engine": match_token, "framework": fw, "runtime": sname,
                    "status": "running", "role": role,
                    "ports": [], "port_numbers": [], "pids": [], "_proc_count": 0,
                    "unit": unit, "cwd": cwd, "env_name": env_name, "app_target": app_target,
                    "command": root_cmd[:200], "source": "process+socket", "details": details,
                },
                pid, psocks,
            )
            continue

        # 5. Python Web / Framework processes (Flask, Django, FastAPI, Tornado, listening Python HTTP)
        is_python = low_name.startswith("python") or "/bin/python" in low_cmd
        if is_python and not ignore_python_pat.search(low_cmd):
            root_pid = _find_root_pid(pid, "python")
            root_cmd = (proc_map.get(root_pid) or pinfo)["cmdline"]
            if ignore_python_pat.search(root_cmd):
                continue
            unit = _read_proc_systemd_unit(root_pid)
            unit_def = unit_defs.get(unit)
            root_socks = pid_sockets.get(root_pid, []) or psocks
            root_tcp = any(s["proto"].startswith("tcp") for s in root_socks) or has_tcp_listen
            might_be_web = (
                root_tcp
                or "manage.py" in low_cmd
                or "flask" in low_cmd
                or "django" in low_cmd
                or "fastapi" in low_cmd
                or "runserver" in low_cmd
                or (unit and unit in unit_defs)
            )
            if not might_be_web:
                continue
            try:
                cwd = os.readlink(f"/proc/{root_pid}/cwd")
            except OSError:
                cwd = ""
            ev = _read_proc_environ_keys(root_pid, {"FLASK_APP", "FLASK_ENV", "DJANGO_SETTINGS_MODULE", "VIRTUAL_ENV", "CONDA_DEFAULT_ENV", "PORT"})
            fd = _detect_python_framework_for_proc(root_pid, root_cmd, cwd, ev, unit_def)
            fw = fd["framework"]
            if not fw and not root_tcp:
                continue
            skey = fw.lower().split()[0] if fw else "python_web"
            if skey not in ("flask", "django", "fastapi", "tornado", "aiohttp"):
                skey = "python_web"
            sname = fw if fw else "Python HTTP / WSGI"
            runtime_lbl = "Werkzeug / Python" if fw == "Flask" else ("Django Dev / Python" if fw == "Django" else "Python")
            _add_grouped(
                ("py_web", root_pid),
                {
                    "category": "framework", "category_label": "Python Web App",
                    "service_key": skey, "service_name": sname,
                    "engine": "python", "framework": fw or "Python HTTP", "runtime": runtime_lbl,
                    "status": "running", "role": f"{fw} Application" if fw else "Listening Python Service",
                    "ports": [], "port_numbers": [], "pids": [], "_proc_count": 0,
                    "unit": unit, "cwd": fd["project_dir"] or cwd, "env_name": fd["env_name"], "app_target": fd["app_target"],
                    "command": root_cmd[:200], "source": "process+socket", "details": "",
                },
                pid, psocks,
            )

    for gval in grouped.values():
        cnt = gval.pop("_proc_count", 1)
        gval["worker_count"] = max(1, cnt - 1) if gval["category"] in ("wsgi", "web") and cnt > 1 else cnt
        if not gval["ports"] and gval.get("command"):
            cmd_fb = gval["command"]
            m_b = re.findall(r"(?:-b|--bind|--port|--http)\s*(?:[0-9.*]+:)?(\d+)", cmd_fb)
            if not m_b and gval["service_key"] in ("redis", "postgresql", "mysql", "mongodb"):
                m_b = re.findall(r"(?:0\.0\.0\.0|127\.0\.0\.1):(\d+)", cmd_fb)
            for p_str in m_b[:3]:
                if p_str.isdigit() and 1 <= int(p_str) <= 65535:
                    gval["ports"].append(f"tcp:{p_str}")
                    gval["port_numbers"].append(int(p_str))
        gval["ports"] = sorted(set(gval["ports"]))
        gval["port_numbers"] = sorted(set(gval["port_numbers"]))
        gval["pids"] = sorted(gval["pids"])[:20]
        stacks.append(gval)

    # 6. Merge Dockerized Web/DB/DNS/Python stacks
    for d_item in _inspect_docker_stacks():
        stacks.append(d_item)

    # 7. Surface FAILED systemd units from our target categories so broken DB/Web/App units are visible
    seen_units = {s["unit"].lower() for s in stacks if s.get("unit")}
    for svc in (services or []):
        uname = str(svc.get("name") or "")
        u_act = str(svc.get("active") or "")
        if u_act != "failed" or uname.lower() in seen_units:
            continue
        low_u = uname.lower()
        spec = None
        for k, sp in _STACK_DAEMON_SPECS.items():
            if low_u == k or low_u.startswith(f"{k}@") or k in low_u:
                spec = sp
                break
        if spec:
            cat, cat_lbl, skey, sname, role = spec
            ud = unit_defs.get(uname, {})
            stacks.append({
                "category": cat, "category_label": cat_lbl,
                "service_key": skey, "service_name": sname,
                "engine": skey, "framework": "", "runtime": uname,
                "status": "failed", "role": role,
                "ports": [], "port_numbers": [], "pids": [], "worker_count": 0,
                "unit": uname, "cwd": ud.get("working_dir", ""), "env_name": "", "app_target": "",
                "command": ud.get("exec_start", "")[:200], "source": "systemd",
                "details": f"Unit failed: {svc.get('description') or uname}",
            })
        elif svc.get("is_custom"):
            ud = unit_defs.get(uname, {})
            exc = ud.get("exec_start", "")
            wd = ud.get("working_dir", "")
            blob_u = f"{exc} {ud.get('env','')}".lower()
            is_web_exec = any(kw in blob_u for kw in ("gunicorn", "uvicorn", "uwsgi", "waitress", "daphne", "flask", "django", "fastapi", "wsgi", "asgi", "nginx", "apache2", "caddy"))
            if is_web_exec or (".py" in blob_u and any(kw in low_u for kw in ("api", "server", "portal", "app", "web", "backend", "gateway"))):
                fd = _detect_python_framework_for_proc(0, exc, wd, {}, ud) if exc else {"framework": "", "env_name": "", "app_target": "", "project_dir": wd}
                fw = fd["framework"]
                wsgi_eng = next((w for w in ("gunicorn", "uvicorn", "uwsgi", "waitress", "daphne") if w in blob_u), "")
                stacks.append({
                    "category": "wsgi" if wsgi_eng else "framework",
                    "category_label": "WSGI / ASGI Server" if wsgi_eng else "Python Web App",
                    "service_key": wsgi_eng or (fw.lower().split()[0] if fw else "python_web"),
                    "service_name": wsgi_eng.title() if wsgi_eng else (fw or uname),
                    "engine": wsgi_eng or "systemd", "framework": fw or "Python App", "runtime": wsgi_eng.title() if wsgi_eng else "systemd",
                    "status": "failed", "role": "Failed Unit (Custom App)",
                    "ports": [], "port_numbers": [], "pids": [], "worker_count": 0,
                    "unit": uname, "cwd": wd, "env_name": fd["env_name"], "app_target": fd["app_target"],
                    "command": exc[:200], "source": "systemd",
                    "details": svc.get("description") or "Failed systemd unit",
                })

    # 8. NFS Server detection (distinguished from pure NFS clients via nfs-server/nfsd/port 2049)
    nfs_unit_rec = None
    for svc in (services or []):
        un_l = str(svc.get("name") or "").lower()
        if un_l in ("nfs-server", "nfs-kernel-server", "nfs-ganesha") and svc.get("active") in ("active", "failed"):
            nfs_unit_rec = svc
            if un_l in ("nfs-server", "nfs-kernel-server"):
                break
    nfs_port_rows = [sr for sr in sock_rows if sr["port_num"] == 2049]
    nfs_mountd_rows = [sr for sr in sock_rows if sr["port_num"] == 20048]
    nfs_procs = [
        pinfo for pinfo in proc_map.values()
        if pinfo["name"].lower().strip("[]") in ("nfsd", "rpc.mountd", "rpc.nfsd", "ganesha.nfsd")
    ]
    if nfs_unit_rec or nfs_port_rows or nfs_procs:
        nfs_st = "failed" if (nfs_unit_rec and nfs_unit_rec.get("active") == "failed" and not nfs_port_rows and not nfs_procs) else "running"
        nfs_ports = sorted({f"{sr['proto']}:{sr['port']}" for sr in (nfs_port_rows + nfs_mountd_rows)})
        nfs_pids = sorted({p["pid"] for p in nfs_procs if p["name"].lower().strip("[]") != "nfsd"})[:10]
        if not nfs_pids:
            nfs_pids = sorted({p["pid"] for p in nfs_procs})[:10]
        nfsd_cnt = sum(1 for p in nfs_procs if p["name"].lower().strip("[]") == "nfsd")
        exps = infra_hints.get("nfs_exports") or []
        exp_paths = infra_hints.get("nfs_export_paths") or []
        stacks.append({
            "category": "nfs",
            "category_label": "NFS Server",
            "service_key": "nfs_server",
            "service_name": "NFS Server",
            "engine": "nfsd",
            "framework": "",
            "runtime": "Kernel nfsd / nfs-server",
            "status": nfs_st,
            "role": f"NFS File Server ({len(exps)} export(s))" if exps else "NFS Server (no active exports)",
            "ports": nfs_ports,
            "port_numbers": sorted({sr["port_num"] for sr in (nfs_port_rows + nfs_mountd_rows) if sr["port_num"]}),
            "pids": nfs_pids,
            "worker_count": nfsd_cnt or 1,
            "unit": (nfs_unit_rec or {}).get("name") or "nfs-server",
            "cwd": "",
            "env_name": "",
            "app_target": ", ".join(exp_paths[:4]),
            "command": f"nfsd ({nfsd_cnt} threads)" if nfsd_cnt else f"{(nfs_unit_rec or {}).get('name') or 'nfs-server'}",
            "source": "process+socket" if (nfs_ports or nfs_procs) else "systemd",
            "details": f"Exports ({len(exps)}): {', '.join(exps[:6])}" if exps else "No entries configured in /etc/exports",
        })

    # Attach standardized app_name (geoentity / ridam / service name) cleanly
    for item in stacks:
        if "app_name" not in item:
            item["app_name"] = _derive_stack_app_name(item)

    stacks.sort(key=lambda x: (0 if x["status"] == "running" else 1, x["category"], x["service_name"], x["unit"] or x["app_target"]))
    return stacks[:180]


def _derive_stack_app_name(item):
    cat = str(item.get("category") or "").lower()
    skey = str(item.get("service_key") or "").lower()
    if cat not in ("wsgi", "framework") and skey not in (
        "gunicorn", "uvicorn", "uwsgi", "waitress", "daphne", "hypercorn",
        "flask", "django", "fastapi", "tornado", "aiohttp", "python_web",
    ):
        return ""
    unit = str(item.get("unit") or "").strip()
    target = str(item.get("app_target") or "").strip()
    cwd = str(item.get("cwd") or "").strip()
    env_name = str(item.get("env_name") or "").strip()
    cmd = str(item.get("command") or "").strip()

    primary_blob = f"{unit} {target} {cwd}".lower()
    full_blob = f"{unit} {target} {cwd} {env_name} {cmd}".lower()

    if re.search(r"geo[-_ ]?entit(?:y|i)|geoenity", full_blob):
        return "geoentity"

    ridam_pat = r"rds[-_ ]?map[-_ ]?server|rds[-_ ]?server|vedas[-_ ]?raster[-_ ]?map[-_ ]?server|ridam"
    generic_units = {"", "user@1000", "gunicorn", "uvicorn", "uwsgi", "python", "python3"}
    if re.search(ridam_pat, primary_blob):
        return "ridam"
    if unit.lower() in generic_units and re.search(r"rds[-_ ]?map|vedas[-_ ]?raster[-_ ]?map|ridam", full_blob):
        return "ridam"

    if unit and unit.lower() not in generic_units:
        return unit
    if cwd and cwd not in _GENERIC_CWDS and not (cwd.startswith("/home/") and cwd.strip("/").count("/") == 1):
        return os.path.basename(cwd.rstrip("/")) or cwd
    if target:
        stem = target.split(":", 1)[0]
        if stem.endswith(".py"):
            stem = os.path.basename(stem)[:-3]
        if stem not in ("app", "main", "run", "server", "server_main", "wsgi", "asgi", "application"):
            return stem
    return env_name or ""


def collect():
    m = {}

    # ── CPU ──────────────────────────────────────────────────────────
    try:
        m["cpu"] = psutil.cpu_percent(interval=1)
        m["cpu_count"] = psutil.cpu_count()
        m["cpu_per_core"] = psutil.cpu_percent(percpu=True)
        freq = psutil.cpu_freq()
        m["cpu_freq"] = freq._asdict() if freq else None
    except Exception:
        m["cpu"] = None

    # ── Memory ───────────────────────────────────────────────────────
    try:
        v = psutil.virtual_memory()
        s = psutil.swap_memory()
        m["memory"] = {
            "total": v.total,
            "used": v.used,
            "free": v.available,
            "actual_used": v.used,
            "buffers": getattr(v, "buffers", 0),
            "cached": getattr(v, "cached", 0),
            "percent": v.percent,
            "usage_percent": v.percent,
        }
        m["swap"] = {"total": s.total, "used": s.used, "free": s.free, "percent": s.percent}
    except Exception:
        m["memory"] = None

    # ── Disks + Mounts Analysis ──────────────────────────────────────
    try:
        disks, root_pct = _collect_storage_bounded()
        m["storage"] = disks
        m["root_disk_percent"] = root_pct
    except Exception:
        m["storage"] = []

    try:
        mounts_report = analyze_mounts()
        m["mounts_analysis"] = mounts_report
        # Also re-attach any live network mounts if df dropped them on timeout
        seen_mps = {d["mountpoint"] for d in m["storage"]}
        for mt in mounts_report.get("mounts", []):
            mp = mt.get("mount_point")
            if mp and mp not in seen_mps and mt.get("is_mounted") and mt.get("total_bytes", 0) > 0:
                m["storage"].append({
                    "mountpoint": mp,
                    "device": mt.get("active_device") or mt.get("expected_device") or "",
                    "filesystem": mt.get("active_device") or "",
                    "fstype": mt.get("active_fs_type") or mt.get("expected_fs_type") or "",
                    "total": mt["total_bytes"],
                    "size": mt["total_bytes"],
                    "used": mt["used_bytes"],
                    "free": mt["avail_bytes"],
                    "available": mt["avail_bytes"],
                    "percent": mt["usage_pct"],
                })
    except Exception as e:
        log.debug(f"mounts_analysis error: {e}")
        m["mounts_analysis"] = {"mounts": [], "total_mounts": 0}

    # ── Network per interface & TCP states ───────────────────────────
    try:
        net_io = psutil.net_io_counters(pernic=True)
        net_addr = psutil.net_if_addrs()
        ifaces = []
        for iface, addrs in net_addr.items():
            if iface == "lo":
                continue
            ips = [a.address for a in addrs if a.family == socket.AF_INET]
            io = net_io.get(iface)
            ifaces.append({
                "name": iface,
                "ip": ips[0] if ips else "",
                "bytes_sent": io.bytes_sent if io else 0,
                "bytes_recv": io.bytes_recv if io else 0,
                "packets_sent": io.packets_sent if io else 0,
                "packets_recv": io.packets_recv if io else 0,
                "errin": io.errin if io else 0,
                "errout": io.errout if io else 0,
            })
        m["network_interfaces"] = ifaces
        n = psutil.net_io_counters()
        m["network"] = {"bytes_sent": n.bytes_sent, "bytes_recv": n.bytes_recv}
    except Exception:
        m["network_interfaces"] = []

    try:
        ports, conn_states = _collect_network_ports()
        m["listening_ports"] = ports
        m["network_connections"] = conn_states
    except Exception:
        m["listening_ports"] = []
        m["network_connections"] = {}

    # ── Additional params (IO rates, NFS, IPMI/sensor temp) ──────────
    try:
        m["additional_params"] = _collect_additional_params()
    except Exception:
        m["additional_params"] = {}

    # ── GPU ──────────────────────────────────────────────────────────
    try:
        m["gpu"] = _collect_gpu()
    except Exception:
        m["gpu"] = None

    # ── Processes (top 30 CPU + top 10 CPU + top 10 MEM) ─────────────
    try:
        procs = []
        for p in psutil.process_iter(["pid", "name", "username", "cpu_percent", "memory_percent", "status", "cmdline", "num_threads"]):
            try:
                info = p.info
                cmd = " ".join(info["cmdline"] or [])[:120] if info["cmdline"] else info["name"]
                procs.append({
                    "pid": info["pid"],
                    "name": info["name"],
                    "user": info["username"] or "?",
                    "cpu": round(info["cpu_percent"] or 0, 1),
                    "mem": round(info["memory_percent"] or 0, 1),
                    "status": info["status"],
                    "threads": info["num_threads"],
                    "cmd": cmd,
                    "command": cmd,
                })
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
        by_cpu = sorted(procs, key=lambda x: x["cpu"], reverse=True)
        by_mem = sorted(procs, key=lambda x: x["mem"], reverse=True)
        m["processes"] = by_cpu[:30]
        m["top_cpu_processes"] = by_cpu[:10]
        m["top_mem_processes"] = by_mem[:10]
        m["process_count"] = len(procs)
    except Exception:
        m["processes"] = []
        m["top_cpu_processes"] = []
        m["top_mem_processes"] = []

    # ── Systemd services + failed reasons (prioritize custom /etc/systemd/system units) ──
    try:
        custom_unit_names = set()
        for cdir in ("/etc/systemd/system", "/usr/local/lib/systemd/system"):
            if os.path.isdir(cdir):
                try:
                    for fn in os.listdir(cdir):
                        if not fn.endswith(".service"):
                            continue
                        fp = os.path.join(cdir, fn)
                        if not (os.path.isfile(fp) or os.path.islink(fp)):
                            continue
                        real_fp = os.path.realpath(fp)
                        if real_fp == "/dev/null":
                            continue
                        if not real_fp.startswith(("/lib/systemd/", "/usr/lib/systemd/")):
                            custom_unit_names.add(fn[:-8])
                except Exception:
                    pass

        result = subprocess.run(
            ["systemctl", "list-units", "--type=service", "--all", "--no-pager", "--no-legend", "--output=json"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        services = []
        failed_services = []
        if result.returncode == 0:
            try:
                for u in json.loads(result.stdout):
                    svc_name = u.get("unit", "").replace(".service", "")
                    act = u.get("active", "")
                    is_custom = svc_name in custom_unit_names or svc_name.split("@", 1)[0] + "@" in custom_unit_names
                    entry = {
                        "name": svc_name,
                        "load": u.get("load", ""),
                        "active": act,
                        "sub": u.get("sub", ""),
                        "description": u.get("description", ""),
                        "is_custom": is_custom,
                    }
                    services.append(entry)
                    if act == "failed":
                        failed_services.append({"name": svc_name, "status": "failed", "reason": u.get("description", "Failed")})
            except Exception:
                for line in result.stdout.strip().splitlines():
                    parts = line.split(None, 4)
                    if len(parts) >= 4:
                        svc_name = parts[0].replace(".service", "")
                        act = parts[2]
                        is_custom = svc_name in custom_unit_names
                        services.append({
                            "name": svc_name,
                            "load": parts[1],
                            "active": act,
                            "sub": parts[3],
                            "description": parts[4] if len(parts) > 4 else "",
                            "is_custom": is_custom,
                        })
                        if act == "failed":
                            failed_services.append({"name": svc_name, "status": "failed", "reason": parts[4] if len(parts) > 4 else "Failed"})
        services.sort(key=lambda x: (0 if x.get("is_custom") else 1, 0 if x.get("active") == "failed" else (1 if x.get("active") == "active" else 2), x.get("name", "")))
        m["services"] = services[:250]
        m["failed_services"] = failed_services
    except Exception:
        m["services"] = []
        m["failed_services"] = []

    # ── Web / DB / NTP / DHCP / DNS / WSGI / Flask / Django Service Stacks ──
    try:
        m["service_stacks"] = _collect_service_stacks(ports=m.get("listening_ports"), services=m.get("services"))
    except Exception as e:
        log.debug(f"service_stacks error: {e}")
        m["service_stacks"] = []

    # ── SSH Sessions ─────────────────────────────────────────────────
    try:
        sessions = {}
        active = []
        for line in _run(["who"]):
            parts = line.split()
            if len(parts) >= 4:
                user = parts[0]
                tty = parts[1]
                dt = parts[2] + " " + parts[3]
                host = parts[4].strip("()") if len(parts) >= 5 else "local"
                pid = None
                try:
                    r2 = subprocess.run(["ps", "-t", tty, "-o", "pid=", "--no-header"], capture_output=True, text=True, timeout=3)
                    pids = r2.stdout.strip().split()
                    pid = int(pids[0]) if pids else None
                except Exception:
                    pass
                active.append({"user": user, "tty": tty, "from": host, "login_at": dt, "pid": pid, "active": True})
        sessions["active"] = active

        history = []
        for line in _run(["last", "-n", "50", "--time-format=iso"]):
            if not line or line.startswith("wtmp") or line.startswith("reboot"):
                continue
            parts = line.split()
            if len(parts) < 4:
                continue
            user = parts[0]
            tty = parts[1]
            host = parts[2] if not parts[2].startswith("2") else "local"
            duration = ""
            if "(" in line and ")" in line:
                duration = line[line.rfind("(") + 1 : line.rfind(")")]
            login_at = ""
            still_in = "still logged in" in line
            for p in parts:
                if "T" in p and ":" in p:
                    login_at = p
                    break
            history.append({"user": user, "tty": tty, "from": host, "login_at": login_at, "duration": duration, "active": still_in})
        sessions["history"] = history[:50]

        user_counts = Counter(h["user"] for h in history if h["user"] not in ("", "reboot", "shutdown"))
        sessions["user_summary"] = [{"user": u, "sessions": c} for u, c in user_counts.most_common(20)]
        m["sessions"] = sessions
    except Exception as e:
        m["sessions"] = {"active": [], "history": [], "user_summary": [], "error": str(e)}

    m["storage_scan_results"] = dict(_du_scan_cache)

    # ── Load & Uptime & Boot Time ────────────────────────────────────
    try:
        la = os.getloadavg()
        m["load_avg"] = {"1m": la[0], "5m": la[1], "15m": la[2]}
    except Exception:
        m["load_avg"] = None

    try:
        bt = psutil.boot_time()
        m["uptime_seconds"] = time.time() - bt
        m["boot_time"] = datetime.fromtimestamp(bt, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        m["uptime_seconds"] = None
        m["boot_time"] = None

    hw = _collect_hardware_info()
    m["hardware"] = hw
    m["system"] = {
        "hostname": socket.gethostname(),
        "ip": local_ip(),
        "platform": hw.get("os_pretty") or platform.platform(),
        "kernel": platform.release(),
        "architecture": platform.machine(),
        "serial_number": hw.get("serial_number"),
    }
    m["agent_version"] = AGENT_VERSION
    m["agent_hash"] = _local_script_sha256()
    return m


# ═══════════════════════════════════════════════════════════════════════
#  PUSH & COMMAND EXECUTION
# ═══════════════════════════════════════════════════════════════════════

def push_metrics(cfg):
    aid, tok = cfg.get("agent_id"), cfg.get("token")
    if not aid or not tok:
        return False
    url = cfg["central_url"].rstrip("/") + f"/api/agents/{aid}/metrics"
    try:
        r = requests.post(
            url,
            json={"agent_id": aid, "timestamp": time.time(), "metrics": collect()},
            headers={"Authorization": f"Bearer {tok}"},
            timeout=20,
        )
        if r.status_code == 401:
            log.warning("Token rejected — reinstall agent from app UI")
            return False
        r.raise_for_status()
        log.info("Metrics pushed OK")
        return True
    except requests.ConnectionError:
        log.warning("Central unreachable")
    except Exception as e:
        log.error(f"Push error: {e}")
    return False


def post_command_result(cfg, cmd_id, action, result_data, status="completed"):
    if not cmd_id:
        return
    aid, tok = cfg.get("agent_id"), cfg.get("token")
    if not aid or not tok:
        return
    url = cfg["central_url"].rstrip("/") + f"/api/agents/{aid}/command-result"
    try:
        requests.post(
            url,
            json={"cmd_id": cmd_id, "action": action, "status": status, "result": result_data},
            headers={"Authorization": f"Bearer {tok}"},
            timeout=15,
        )
    except Exception as e:
        log.warning(f"Failed posting command-result {cmd_id}: {e}")


def _fmt_bytes(b):
    if not b:
        return "0 B"
    for unit in ["B", "KB", "MB", "GB", "TB", "PB"]:
        if b < 1024:
            return f"{b:.2f} {unit}"
        b /= 1024
    return f"{b:.2f} PB"


_DU_VIRTUAL_SKIPS = {"/proc", "/sys", "/dev", "/run", "/tmp", "/snap", "/dev/pts", "/dev/shm"}


def _get_nested_mount_excludes(mountpoint):
    """Return sorted mount paths strictly beneath `mountpoint` so du/find skip hung/separate FS."""
    mp_norm = os.path.normpath(mountpoint or "/")
    prefix = "/" if mp_norm == "/" else mp_norm + "/"
    excludes = set()
    for vp in _DU_VIRTUAL_SKIPS:
        if vp != mp_norm and (mp_norm == "/" or vp.startswith(prefix)):
            excludes.add(vp)
    if os.path.exists("/proc/mounts"):
        try:
            with open("/proc/mounts", "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    parts = line.strip().split()
                    if len(parts) < 3:
                        continue
                    m_mp = os.path.normpath(_decode_mount_path(parts[1]))
                    if m_mp == mp_norm:
                        continue
                    if mp_norm == "/" or m_mp.startswith(prefix):
                        excludes.add(m_mp)
        except OSError:
            pass
    return sorted(excludes)


def _run_du_bounded(target, excludes=None, max_depth=3, timeout_sec=35):
    """Run `du -x -k` with mounted-subpath exclusions and preserve streamed partial output on timeout."""
    t_norm = os.path.normpath(target or "/")
    t_prefix = "/" if t_norm == "/" else t_norm + "/"
    rel_excludes = [ex for ex in (excludes or ()) if ex == t_norm or ex.startswith(t_prefix)]

    cmd = []
    if shutil.which("timeout"):
        cmd.extend(["timeout", "-k", "2", str(int(timeout_sec))])
    if shutil.which("stdbuf"):
        cmd.extend(["stdbuf", "-oL"])
    cmd.extend(["du", "-x", "-k"])
    if max_depth is not None:
        cmd.append(f"--max-depth={int(max_depth)}")
    for ex in rel_excludes:
        cmd.append(f"--exclude={ex}")
    cmd.extend(["--", target])

    env = os.environ.copy()
    env["LC_ALL"] = "C"
    timed_out = False
    out_txt = ""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout_sec + 4)
        out_txt = r.stdout or ""
        if r.returncode in (124, 137):
            timed_out = True
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        raw_out = exc.stdout or ""
        out_txt = raw_out.decode("utf-8", errors="replace") if isinstance(raw_out, bytes) else raw_out
    except Exception:
        return [], False

    parsed = []
    for line in out_txt.splitlines():
        parts = line.split("\t", 1)
        if len(parts) != 2:
            continue
        try:
            size_kb = int(parts[0])
        except ValueError:
            continue
        p = parts[1].rstrip("/") or "/"
        parsed.append((size_kb * 1024, p))
    return parsed, timed_out


def _execute_du_debug(mountpoint):
    excludes = _get_nested_mount_excludes(mountpoint)
    excl_set = set(excludes)
    child_results = {}
    try:
        children = [
            os.path.join(mountpoint, n)
            for n in sorted(os.listdir(mountpoint))
            if os.path.isdir(os.path.join(mountpoint, n)) and not os.path.islink(os.path.join(mountpoint, n))
        ]
        for child in children:
            c_norm = os.path.normpath(child)
            if c_norm in _DU_VIRTUAL_SKIPS:
                child_results[child] = "skipped (virtual)"
                continue
            if c_norm in excl_set:
                child_results[child] = "skipped (separate mount)"
                continue
            parsed, timed_out = _run_du_bounded(c_norm, excludes=excludes, max_depth=0, timeout_sec=20)
            if timed_out:
                child_results[child] = "TIMED OUT"
            elif parsed:
                child_results[child] = f"{parsed[-1][0] // (1024 * 1024)} MB"
            else:
                child_results[child] = "0 MB (empty or unreadable)"
    except Exception as e:
        child_results["_error"] = str(e)

    _du_scan_cache["__debug__"] = {
        "scanned_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "mountpoint": mountpoint,
        "results": {
            "per_dir_du_sk": child_results,
            "mountpoint_info": {
                "exists": os.path.exists(mountpoint),
                "isdir": os.path.isdir(mountpoint),
                "readable": os.access(mountpoint, os.R_OK),
                "children": len(child_results),
            },
        },
    }


def _execute_du_scan(cfg, mountpoint, cmd_id=None):
    """
    Deep storage scan:
      - Parallel directory scan excluding nested/virtual mounts so hung NFS never stalls / or /home
      - Automatic shallow subdirectory fallback if any huge directory (/home, /var) still hits timeout
      - Largest files (`top_files`) and top file extensions (`file_types`) via bounded pruned find
    """
    def _run_scan():
        log.info(f"Starting deep storage scan on {mountpoint}")
        entries_by_path = {}
        top_files = []
        file_types = []
        total_files = 0
        total_bytes = 0
        warnings = []
        partial = False

        def _put_entry(path, size_bytes, depth, size_human=None, error=None):
            p_norm = path.rstrip("/") or "/"
            cur = entries_by_path.get(p_norm)
            if cur is None or (cur.get("error") and not error) or size_bytes > cur.get("size_bytes", 0):
                rec = {
                    "path": p_norm,
                    "size_bytes": int(size_bytes),
                    "size_human": size_human or _fmt_bytes(size_bytes),
                    "depth": depth,
                }
                if error:
                    rec["error"] = error
                entries_by_path[p_norm] = rec

        try:
            mp_norm = os.path.normpath(mountpoint or "/")
            mount_depth = mp_norm.rstrip("/").count("/") if mp_norm != "/" else 0
            excludes = _get_nested_mount_excludes(mp_norm)
            exclude_set = set(excludes)

            children = []
            for name in sorted(os.listdir(mp_norm)):
                cpath = os.path.normpath(os.path.join(mp_norm, name))
                if not os.path.isdir(cpath) or os.path.islink(cpath):
                    continue
                if cpath in exclude_set:
                    continue
                children.append(cpath)

            def _scan_top_child(child):
                parsed, timed_out = _run_du_bounded(child, excludes=excludes, max_depth=3, timeout_sec=35)
                return child, parsed, timed_out

            timed_out_children = []
            if children:
                with ThreadPoolExecutor(max_workers=min(4, len(children))) as ex:
                    for child, parsed, timed_out in ex.map(_scan_top_child, children):
                        saw_child_total = False
                        for sz_b, p in parsed:
                            if p == mp_norm:
                                continue
                            if p == child:
                                saw_child_total = True
                            _put_entry(p, sz_b, p.count("/") - mount_depth)
                        if timed_out and not saw_child_total:
                            timed_out_children.append(child)

            # Fallback for huge dirs (/home, /var) that still hit 35s: fan out across immediate subdirs
            timed_out_zero = []
            for child in timed_out_children:
                partial = True
                try:
                    direct_file_bytes = 0
                    subchildren = []
                    for sname in sorted(os.listdir(child)):
                        sp = os.path.normpath(os.path.join(child, sname))
                        if os.path.islink(sp):
                            continue
                        if os.path.isdir(sp):
                            if sp not in exclude_set:
                                subchildren.append(sp)
                        else:
                            try:
                                direct_file_bytes += os.lstat(sp).st_size
                            except OSError:
                                pass

                    capped = len(subchildren) > 40
                    sub_targets = subchildren[:40]
                    sub_sum = direct_file_bytes
                    sub_timeouts = []

                    def _scan_sub(sc):
                        sp_parsed, sp_to = _run_du_bounded(sc, excludes=excludes, max_depth=2, timeout_sec=20)
                        return sc, sp_parsed, sp_to

                    if sub_targets:
                        with ThreadPoolExecutor(max_workers=min(4, len(sub_targets))) as ex:
                            for sc, sp_parsed, sp_to in ex.map(_scan_sub, sub_targets):
                                sc_total = None
                                for sz_b, p in sp_parsed:
                                    if p == sc:
                                        sc_total = sz_b
                                    _put_entry(p, sz_b, p.count("/") - mount_depth)
                                if sc_total is not None:
                                    sub_sum += sc_total
                                elif sp_to:
                                    sub_timeouts.append(sc)
                                    # Sum whatever partial depth-3 rows came through before timeout
                                    part_sc = sum(sz_b for sz_b, p in sp_parsed if p.count("/") == sc.count("/") + 1)
                                    if part_sc > 0:
                                        sub_sum += part_sc
                                        _put_entry(sc, part_sc, sc.count("/") - mount_depth, f"~{_fmt_bytes(part_sc)} (partial)", error="partial")
                                    else:
                                        _put_entry(sc, 0, sc.count("/") - mount_depth, "timeout", error="timed out")

                    if sub_sum > 0:
                        if sub_timeouts or capped:
                            _put_entry(child, sub_sum, 1, f"~{_fmt_bytes(sub_sum)} (partial)", error="partial")
                            detail = ", ".join(sub_timeouts[:3]) + ("…" if len(sub_timeouts) > 3 else "")
                            warnings.append(
                                f"{child}: scanned ~{_fmt_bytes(sub_sum)} across subdirectories"
                                + (f" (timed out on: {detail})" if sub_timeouts else " (subdir limit reached)")
                            )
                        else:
                            _put_entry(child, sub_sum, 1)
                    else:
                        timed_out_zero.append(child)
                        warnings.append(f"du timed out on {child}")
                except Exception:
                    timed_out_zero.append(child)
                    warnings.append(f"du timed out on {child}")

            # Find largest files & extensions (pruning nested/virtual mounts cleanly, bounded 25s)
            safe_mp = shlex.quote(mp_norm)
            prune_parts = " ".join(f"-path {shlex.quote(ex)} -prune -o" for ex in excludes)
            find_cmd = f"LC_ALL=C timeout -k 2 25 find -H {safe_mp} -xdev {prune_parts} -type f -printf '%s\\t%p\\n' 2>/dev/null"
            frc, fout, _ = _run_text(find_cmd, timeout=29, shell=True)
            if frc in (124, 137):
                partial = True
                warnings.append("File scan hit 25s time limit; showing partial file results.")

            find_child_bytes = Counter()
            if fout:
                raw_files = []
                ext_counts = Counter()
                ext_bytes = Counter()
                mp_clean = "" if mp_norm == "/" else mp_norm.rstrip("/")
                for line in fout.splitlines():
                    p = line.split("\t", 1)
                    if len(p) != 2:
                        continue
                    try:
                        sz = int(p[0])
                    except ValueError:
                        continue
                    fpath = p[1]
                    total_files += 1
                    total_bytes += sz
                    raw_files.append((sz, fpath))

                    rel = fpath[1:] if mp_norm == "/" else (fpath[len(mp_clean) + 1:] if fpath.startswith(mp_clean + "/") else "")
                    if "/" in rel:
                        top_seg = rel.split("/", 1)[0]
                        top_child = f"/{top_seg}" if mp_norm == "/" else f"{mp_clean}/{top_seg}"
                        find_child_bytes[top_child] += sz

                    fname = os.path.basename(fpath)
                    if "." in fname and not fname.startswith("."):
                        ext = fname.rsplit(".", 1)[-1]
                        if len(ext) <= 20:
                            ext_l = ext.lower()
                            ext_counts[ext_l] += 1
                            ext_bytes[ext_l] += sz
                    else:
                        ext_counts["(no ext)"] += 1
                        ext_bytes["(no ext)"] += sz
                raw_files.sort(reverse=True)
                top_files = [{"size": _fmt_bytes(s), "size_bytes": s, "path": p} for s, p in raw_files[:60]]
                file_types = [
                    {
                        "extension": k,
                        "count": ext_counts[k],
                        "size_bytes": ext_bytes[k],
                        "size_human": _fmt_bytes(ext_bytes[k]),
                    }
                    for k, _ in ext_bytes.most_common(16)
                ]

            for child in timed_out_zero:
                fb = find_child_bytes.get(child, 0)
                if fb > 0:
                    partial = True
                    _put_entry(child, fb, 1, f"~{_fmt_bytes(fb)} (scanned)", error="partial")
                else:
                    _put_entry(child, 0, 1, "timeout", error="timed out")

        except Exception as e:
            err_res = {"scanned_at": time.strftime("%Y-%m-%dT%H:%M:%S"), "error": str(e), "entries": []}
            _du_scan_cache[mountpoint] = err_res
            if cmd_id:
                post_command_result(cfg, cmd_id, "du_scan", err_res, status="error")
            return

        entries = sorted(entries_by_path.values(), key=lambda x: x["size_bytes"], reverse=True)
        # Keep all depth-1 entries plus top nested folders up to 300 total
        top_lvl = [e for e in entries if e.get("depth") == 1]
        nested = [e for e in entries if e.get("depth", 1) > 1][: max(0, 300 - len(top_lvl))]
        entries = sorted(top_lvl + nested, key=lambda x: x["size_bytes"], reverse=True)
        res = {
            "scanned_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "mountpoint": mountpoint,
            "entries": entries,
            "count": len(entries),
            "top_directories": [{"size": e["size_human"], "size_bytes": e["size_bytes"], "path": e["path"]} for e in entries[:20]],
            "top_files": top_files,
            "file_types": file_types,
            "total_files_scanned": total_files,
            "total_bytes_scanned": total_bytes,
            "partial": partial,
            "warnings": warnings,
        }
        _du_scan_cache[mountpoint] = res
        if cmd_id:
            post_command_result(cfg, cmd_id, "du_scan", res, status="completed")
        log.info(f"du scan done: {mountpoint} -> {len(entries)} dirs, {len(top_files)} top files")

    threading.Thread(target=_run_scan, daemon=True).start()


def _execute_kick(pid, tty, user, ip=None):
    killed = False
    if ip:
        try:
            valid_ip = str(ipaddress.ip_address(str(ip).strip()))
            r = subprocess.run(f"who | grep -F '({valid_ip})' | awk '{{print $2}}' | xargs -r pkill -9 -t", shell=True, capture_output=True, timeout=6)
            if r.returncode == 0:
                killed = True
        except Exception as e:
            log.warning(f"Kick by IP failed: {e}")

    if not killed and pid:
        try:
            os.kill(int(pid), signal.SIGKILL)
            log.info(f"Kicked session pid={pid} user={user}")
            killed = True
        except Exception as e:
            log.warning(f"Kill by PID failed: {e}")

    if not killed and tty:
        try:
            result = subprocess.run(["pkill", "-KILL", "-t", tty.replace("/dev/", "")], capture_output=True, timeout=5)
            if result.returncode == 0:
                log.info(f"Kicked session tty={tty} user={user}")
                killed = True
        except Exception as e:
            log.warning(f"Kill by TTY failed: {e}")

    return {"ok": killed, "pid": pid, "tty": tty, "ip": ip}


TMP_BACKUP_ROOT = "/tmp/mount_backup"
TMP_BACKUP_INDEX = os.path.join(TMP_BACKUP_ROOT, ".mount_relocations.json")
_tmp_du_cache = {}
_hidden_under_cache = {"ts": 0.0, "data": {}}


def _fmt_size_bytes(num_bytes):
    try:
        n = float(num_bytes)
    except (TypeError, ValueError):
        return "0B"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(n) < 1024.0:
            return f"{int(n)}B" if unit == "B" else f"{n:.1f}{unit}"
        n /= 1024.0
    return f"{n:.1f}PB"


def _inspect_dir_ls_du(dir_path, max_items=15):
    """Collect du -sh total + ls/du breakdown for items inside dir_path (cached 60s for tmp backup paths)."""
    out = {"du_human": "0B", "item_count": 0, "ls_items": [], "ls_preview": ""}
    if not dir_path or not os.path.isdir(dir_path):
        return out
    try:
        names = sorted(os.listdir(dir_path))
    except OSError:
        return out
    out["item_count"] = len(names)
    if not names:
        return out
    rc_du, du_out, _ = _run_text(["du", "-sh", dir_path], timeout=4)
    if rc_du == 0 and du_out.strip():
        out["du_human"] = du_out.split()[0]

    items = []
    for name in names[:max_items]:
        full = os.path.join(dir_path, name)
        is_dir = os.path.isdir(full)
        sz = ""
        if not is_dir:
            try:
                sz = _fmt_size_bytes(os.path.getsize(full))
            except OSError:
                sz = "?"
        else:
            rc_c, c_out, _ = _run_text(["du", "-sh", full], timeout=2)
            sz = c_out.split()[0] if (rc_c == 0 and c_out.strip()) else "dir"
        items.append({"name": name, "type": "dir" if is_dir else "file", "size_human": sz})
    out["ls_items"] = items
    preview = ", ".join(f"{it['name']} ({it['size_human']})" for it in items[:4])
    if len(names) > 4:
        preview += f", +{len(names) - 4} more"
    out["ls_preview"] = preview
    return out


def _get_cached_hidden_under_mounted(expected_mounts, active_mounts, force=False):
    """Periodically inspect underlying local directories beneath already-mounted fstab paths via RO bind mount."""
    now_m = time.monotonic()
    if not force and (now_m - _hidden_under_cache["ts"]) < 300.0:
        return _hidden_under_cache["data"]

    mounted_fps = [os.path.normpath(e["mount_point"]) for e in (expected_mounts or []) if os.path.normpath(e["mount_point"]) in active_mounts]
    if not mounted_fps or (hasattr(os, "geteuid") and os.geteuid() != 0):
        _hidden_under_cache["ts"] = now_m
        _hidden_under_cache["data"] = {}
        return {}

    import tempfile
    base_dir = "/mnt" if os.path.isdir("/mnt") and os.access("/mnt", os.W_OK) else "/tmp"
    temp_root = None
    found = {}
    try:
        temp_root = tempfile.mkdtemp(prefix=".temp_under_chk_", dir=base_dir)
        rc, _, _ = _run_text(["mount", "--bind", "/", temp_root], timeout=8)
        if rc == 0:
            _run_text(["mount", "-o", "remount,ro,bind", temp_root], timeout=6)
            for mp in mounted_fps:
                under = os.path.join(temp_root, mp.lstrip("/"))
                if os.path.isdir(under):
                    try:
                        if os.listdir(under):
                            info = _inspect_dir_ls_du(under, max_items=10)
                            info["has_data"] = True
                            found[mp] = info
                    except OSError:
                        pass
    except Exception:
        pass
    finally:
        if temp_root:
            if temp_root in parse_proc_mounts() or os.path.ismount(temp_root):
                rc_u, _, _ = _run_text(["umount", temp_root], timeout=8)
                if rc_u != 0:
                    _run_text(["umount", "-l", temp_root], timeout=8)
            try:
                if not os.path.ismount(temp_root):
                    os.rmdir(temp_root)
            except OSError:
                pass

    _hidden_under_cache["ts"] = time.monotonic()
    _hidden_under_cache["data"] = found
    return found


def _load_tmp_backup_index():
    try:
        if os.path.exists(TMP_BACKUP_INDEX):
            with open(TMP_BACKUP_INDEX, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, dict) else {}
    except Exception:
        pass
    return {}


def _save_tmp_backup_index(idx):
    try:
        os.makedirs(TMP_BACKUP_ROOT, exist_ok=True)
        with open(TMP_BACKUP_INDEX, "w", encoding="utf-8") as f:
            json.dump(idx, f, indent=2)
    except Exception:
        pass


def _get_tmp_backup_note(mp):
    idx = _load_tmp_backup_index()
    entry = idx.get(os.path.normpath(mp))
    if isinstance(entry, dict) and entry.get("tmp_path") and os.path.isdir(entry["tmp_path"]):
        tp = entry["tmp_path"]
        now_m = time.monotonic()
        cached = _tmp_du_cache.get(tp)
        if cached and (now_m - cached["ts"]) < 60.0:
            ls_du = cached["data"]
        else:
            ls_du = _inspect_dir_ls_du(tp, max_items=15)
            _tmp_du_cache[tp] = {"ts": now_m, "data": ls_du}
        merged = dict(entry)
        merged.update({
            "du_human": ls_du["du_human"],
            "ls_items": ls_du["ls_items"],
            "ls_preview": ls_du["ls_preview"],
            "item_count": ls_du["item_count"] or entry.get("item_count", 0),
        })
        return merged
    return None


def _prepare_mount_point_tmp_backup(mp, expected_device=""):
    """
    Before mounting onto `mp`, check whether `mp` is empty. If `mp` is NOT currently
    mounted and contains local files/folders, bind-mount `mp` to a `/tmp/mount_backup/...`
    location (`mount --bind <mp> <tmp_dir>`) — falling back to moving files if bind-mount
    is unavailable — and log clearly that the mount location was not empty.
    """
    mp = os.path.normpath(mp or "")
    protected = {"/", "/proc", "/sys", "/dev", "/tmp", "/var", "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/run", "/opt"}
    if not mp or mp in protected or not os.path.isdir(mp):
        return None

    active = parse_proc_mounts()
    if mp in active:
        return None

    try:
        entries = sorted(os.listdir(mp))
    except OSError:
        return None

    if not entries:
        return None

    # Reuse an existing active /tmp bind-mount for this mountpoint if one is already in place
    existing_note = _get_tmp_backup_note(mp)
    if existing_note and existing_note.get("method") == "bind_mount" and existing_note.get("tmp_path") in active:
        log.warning(
            f"Mount location '{mp}' is not empty ({len(entries)} item(s)); "
            f"reusing active tmp bind-mount at '{existing_note['tmp_path']}' before mounting '{expected_device or mp}'."
        )
        return existing_note

    os.makedirs(TMP_BACKUP_ROOT, exist_ok=True)
    safe_name = re.sub(r"[^a-zA-Z0-9_.-]+", "_", mp.strip("/")) or "mount"
    ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    dest_dir = os.path.join(TMP_BACKUP_ROOT, f"{safe_name}_{ts}")
    suffix = 1
    while os.path.exists(dest_dir):
        suffix += 1
        dest_dir = os.path.join(TMP_BACKUP_ROOT, f"{safe_name}_{ts}_{suffix}")
    os.makedirs(dest_dir, exist_ok=True)

    sample_preview = ", ".join(entries[:5]) + ("…" if len(entries) > 5 else "")
    rc_bind, _, err_bind = _run_text(["mount", "--bind", mp, dest_dir], timeout=10)
    active_after_bind = parse_proc_mounts()
    if rc_bind == 0 and dest_dir in active_after_bind:
        method = "bind_mount"
        ls_du = _inspect_dir_ls_du(dest_dir, max_items=15)
        desc = (
            f"Mount location '{mp}' was NOT empty ({ls_du['item_count']} item(s), DU: {ls_du['du_human']}: {ls_du['ls_preview'] or sample_preview}); "
            f"bind-mounted '{mp}' at tmp location '{dest_dir}' and then mounted '{expected_device or 'filesystem'}' at '{mp}'."
        )
        log.warning(f"Mount location '{mp}' was not empty ({ls_du['item_count']} item(s), DU: {ls_du['du_human']}); mounted at tmp '{dest_dir}' before mounting.")
        record = {
            "had_data": True,
            "method": method,
            "mount_point": mp,
            "expected_device": expected_device or "",
            "tmp_path": dest_dir,
            "item_count": ls_du["item_count"],
            "du_human": ls_du["du_human"],
            "ls_items": ls_du["ls_items"],
            "ls_preview": ls_du["ls_preview"],
            "sample_items": entries[:10],
            "errors": [],
            "moved_at": datetime.now(timezone.utc).isoformat(),
            "description": desc,
        }
    else:
        moved = []
        errors = [f"bind_mount skipped: {err_bind}"] if err_bind else []
        for name in entries:
            src = os.path.join(mp, name)
            dst = os.path.join(dest_dir, name)
            try:
                shutil.move(src, dst)
                moved.append(name)
            except Exception as exc:
                errors.append(f"{name}: {exc}")
        try:
            with open(os.path.join(dest_dir, "MOUNT_BACKUP_INFO.txt"), "w", encoding="utf-8") as info_f:
                info_f.write(
                    f"Original Mount Point: {mp}\n"
                    f"Target Share/Device: {expected_device or '(fstab entry)'}\n"
                    f"Relocated At (UTC): {datetime.now(timezone.utc).isoformat()}\n"
                    f"Items Moved ({len(moved)}): {', '.join(moved[:25])}\n"
                )
        except OSError:
            pass
        method = "relocated_move"
        desc = (
            f"Mount location '{mp}' was NOT empty ({len(moved)} item(s): {sample_preview}); "
            f"moved contents to tmp location '{dest_dir}' before mounting '{expected_device or 'filesystem'}' at '{mp}'."
        )
        log.warning(f"Mount location '{mp}' was not empty ({len(moved)} item(s)); moved to tmp '{dest_dir}' before mounting.")
        record = {
            "had_data": True,
            "method": method,
            "mount_point": mp,
            "expected_device": expected_device or "",
            "tmp_path": dest_dir,
            "item_count": len(moved),
            "sample_items": moved[:10],
            "errors": errors,
            "moved_at": datetime.now(timezone.utc).isoformat(),
            "description": desc,
        }

    idx = _load_tmp_backup_index()
    idx[mp] = record
    _save_tmp_backup_index(idx)
    return record


def _check_tcp_port(host, port, timeout=2.5):
    if not host or not port:
        return None
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except Exception:
        return False


def _extract_mount_issues(mount_point, expected_device, host_ok, port, port_ok, in_fstab, is_active, diag_text, cmd_err=""):
    issues = []
    remote_host = _extract_remote_host(expected_device)
    if remote_host and host_ok is False:
        issues.append(f"Remote storage server {remote_host} is unreachable (ping failed).")
    if remote_host and port and port_ok is False:
        proto = "SMB/CIFS" if int(port) == 445 else "NFS"
        issues.append(f"{proto} port {port} on {remote_host} refused connection or timed out.")
    if not in_fstab:
        issues.append(f"Mount point '{mount_point}' has no matching entry in /etc/fstab.")
    combined = f"{cmd_err}\n{diag_text}".lower()
    patterns = [
        ("permission denied", "Authentication / export permission denied by remote share."),
        ("access denied", "Access denied by remote storage server."),
        ("no route to host", "Network error: No route to host."),
        ("connection timed out", "Network timeout contacting remote storage server."),
        ("connection refused", "Remote storage service refused connection."),
        ("stale file handle", "Stale NFS file handle detected — force umount/remount required."),
        ("host is down", "Remote host appears down."),
        ("name or service not known", "DNS hostname resolution failed for remote storage server."),
        ("mount error(", "CIFS/SMB kernel mount error reported in dmesg."),
        ("wrong fs type", "Wrong filesystem type, bad mount option, or missing helper (nfs-common / cifs-utils)."),
        ("bad option", "Invalid mount option in /etc/fstab."),
        ("does not exist", "Remote share path or local mount directory does not exist."),
        ("busy", "Mount point directory is currently busy or locked by an open process."),
    ]
    for needle, desc in patterns:
        if needle in combined and desc not in issues:
            issues.append(desc)
    if not issues and not is_active:
        issues.append(f"'{mount_point}' failed to mount and is absent from /proc/mounts — verify NAS availability, credentials, and fstab syntax.")
    return issues


def _execute_mount_repair(mount_point, strategy="standard_mount"):
    safe_mp = shlex.quote(mount_point)
    fstab_list = scan_etc_fstab(include_local=True).get("mounts", [])
    fstab_map = {os.path.normpath(x["mount_point"]): x for x in fstab_list}
    tmp_backups = []

    if strategy in ("standard_mount", "force_remount"):
        exp = fstab_map.get(os.path.normpath(mount_point), {})
        bkp = _prepare_mount_point_tmp_backup(mount_point, exp.get("device", ""))
        if bkp:
            tmp_backups.append(bkp)
    elif strategy == "mount_all":
        active = parse_proc_mounts()
        for mp_key, exp in fstab_map.items():
            if not exp.get("is_network") and mp_key == "/":
                continue
            if mp_key not in active:
                bkp = _prepare_mount_point_tmp_backup(mp_key, exp.get("device", ""))
                if bkp:
                    tmp_backups.append(bkp)

    if strategy == "standard_mount":
        cmd = f"mkdir -p {safe_mp} && mount {safe_mp}"
    elif strategy == "force_remount":
        cmd = f"umount -fl {safe_mp} 2>/dev/null || true; sleep 1; mkdir -p {safe_mp} && mount {safe_mp}"
    elif strategy == "remount_rw":
        cmd = f"mount -o remount,rw {safe_mp}"
    elif strategy == "mount_all":
        cmd = "mount -a"
    elif strategy == "unmount_only":
        cmd = f"umount {safe_mp} || umount -fl {safe_mp}"
    else:
        return {"repair_status": "FAILED", "exit_code": 1, "command_output": f"Unknown strategy {strategy}", "mounts_analysis": analyze_mounts()}

    code, out, err = _run_text(cmd, timeout=25, shell=True)
    status = "SUCCESS" if code == 0 else "FAILED"
    details = out or err or f"Executed '{strategy}' (exit code {code})"
    active_after = parse_proc_mounts()
    descriptions = []
    for bkp in tmp_backups:
        mp_b = bkp["mount_point"]
        action_phrase = "mounted at tmp location" if bkp.get("method") == "bind_mount" else "moved to tmp location"
        if mp_b in active_after:
            bkp["mounted"] = True
            bkp["description"] = (
                f"Mount location '{mp_b}' was not empty ({bkp['item_count']} item(s)); {action_phrase} '{bkp['tmp_path']}', "
                f"and '{bkp['expected_device'] or active_after[mp_b].get('active_device', 'filesystem')}' is now mounted at '{mp_b}'."
            )
        else:
            bkp["mounted"] = False
            bkp["description"] = (
                f"Mount location '{mp_b}' was not empty ({bkp['item_count']} item(s)); {action_phrase} '{bkp['tmp_path']}', "
                f"but mounting '{mp_b}' failed (exit {code})."
            )
        descriptions.append(bkp["description"])

    if descriptions:
        details = "\n".join(descriptions) + ("\n" + details if details else "")

    updated = analyze_mounts()
    return {
        "repair_status": status,
        "exit_code": code,
        "command_output": details,
        "tmp_backups": tmp_backups,
        "description": " | ".join(descriptions),
        "mounts_analysis": updated,
    }


def _execute_mount_diagnose(mount_point, expected_device=""):
    mp_norm = os.path.normpath(mount_point or "/")
    fstab_list = scan_etc_fstab(include_local=True).get("mounts", [])
    fstab_match = next((x for x in fstab_list if os.path.normpath(x["mount_point"]) == mp_norm), None)
    if not expected_device and fstab_match:
        expected_device = fstab_match.get("device", "")

    remote_host = _extract_remote_host(expected_device) or ""
    host_ok, ping_lat = _ping_host(remote_host, count=2, timeout=2) if remote_host else (None, None)

    port = None
    if remote_host:
        fs_l = (fstab_match or {}).get("fs_type", "").lower()
        if expected_device.startswith("//") or "cifs" in fs_l or "smb" in fs_l:
            port = 445
        else:
            port = 2049
    port_ok = _check_tcp_port(remote_host, port) if (remote_host and port) else None

    safe_mp = shlex.quote(mp_norm)
    ping_cmd = f"ping -c 2 -W 2 {shlex.quote(remote_host)}" if remote_host else "echo 'Local device'"
    port_txt = f"TCP {port}: {'OPEN' if port_ok else 'CLOSED/TIMEOUT'}" if port else "TCP port: N/A"
    diag_cmd = (
        f"echo '=== FSTAB ENTRY ==='; grep -F {safe_mp} /etc/fstab || echo 'No entry in /etc/fstab'; "
        f"echo '\n=== NETWORK REACHABILITY ({remote_host or 'N/A'}) ==='; {ping_cmd} 2>&1; echo '{port_txt}'; "
        f"echo '\n=== ACTIVE KERNEL MOUNT ENTRY ==='; grep -F {safe_mp} /proc/mounts || echo 'Not in /proc/mounts'; "
        f"echo '\n=== LOCAL MOUNTPOINT CONTENTS ==='; ls -la {safe_mp} 2>&1 | head -n 15; "
        f"echo '\n=== RECENT KERNEL / DMESG MOUNT LOGS ==='; dmesg | grep -iE 'nfs|cifs|smb|mount|I/O error|timeout|denied' | tail -n 40 2>&1; "
        f"echo '\n=== RECENT SYSTEMD JOURNAL ERRORS ==='; journalctl -n 20 -p err --no-pager 2>&1 | tail -n 20"
    )
    _, out, err = _run_text(diag_cmd, timeout=18, shell=True)
    diag_output = out or err or "No diagnostic output returned."
    active = parse_proc_mounts()
    issues = _extract_mount_issues(
        mp_norm, expected_device, host_ok, port, port_ok, bool(fstab_match), mp_norm in active, diag_output
    )
    bnote = _get_tmp_backup_note(mp_norm)
    if bnote:
        diag_output += f"\n\n=== TMP BACKUP HISTORY ===\n{bnote.get('description', bnote.get('tmp_path'))}"
    return {
        "mount_point": mp_norm,
        "expected_device": expected_device,
        "remote_host": remote_host,
        "host_reachable": host_ok,
        "ping_latency_ms": ping_lat,
        "port": port,
        "port_open": port_ok,
        "issues": issues,
        "tmp_backup": bnote,
        "diagnostics_output": diag_output,
    }


def _execute_auto_mount(cfg, mount_point="ALL", max_attempts=5, retry_delay=60.0, auto_reboot=False):
    """
    Attempt automounting all (or specified) unmounted/stale network mounts up to
    `max_attempts` (default 5) rounds spaced by `retry_delay` seconds (default 60s = 1 min).
    Before mounting an unmounted target whose directory is not empty, bind-mounts it to
    `/tmp/mount_backup/<name>_<ts>` (falling back to move) and logs clearly. If still
    unmounted after `max_attempts`, runs full diagnostics, extracts issues, and optionally
    schedules a server reboot.
    """
    try:
        attempts_limit = max(1, min(int(max_attempts or 5), 10))
    except (TypeError, ValueError):
        attempts_limit = 5
    try:
        delay_s = max(1.0, min(float(retry_delay if retry_delay is not None else 60.0), 300.0))
    except (TypeError, ValueError):
        delay_s = 60.0

    mp_filter = (mount_point or "ALL").strip()
    is_all = mp_filter.upper() in ("", "ALL", "/")

    fstab_mounts = scan_etc_fstab(include_local=False).get("mounts", [])
    current_analysis = analyze_mounts()
    status_by_mp = {os.path.normpath(m["mount_point"]): m for m in current_analysis.get("mounts", [])}
    active = parse_proc_mounts()

    targets = []
    for exp in fstab_mounts:
        mp = os.path.normpath(exp["mount_point"])
        if not is_all and mp != os.path.normpath(mp_filter):
            continue
        cur_status = (status_by_mp.get(mp) or {}).get("status", "")
        if mp not in active or cur_status in ("UNMOUNTED", "STALE", "ERROR"):
            targets.append({
                "mount_point": mp,
                "device": exp.get("device", ""),
                "fs_type": exp.get("fs_type", ""),
                "options": exp.get("options", ""),
                "current_status": cur_status or "UNMOUNTED",
            })

    if not targets:
        return {
            "status": "ALREADY_MOUNTED",
            "attempts_limit": attempts_limit,
            "retry_delay_sec": delay_s,
            "targets_checked": len(fstab_mounts),
            "mounted_count": 0,
            "failed_count": 0,
            "mounted": [],
            "failed": [],
            "tmp_backups": [],
            "reboot_scheduled": False,
            "summary": f"All {len(fstab_mounts)} configured network mount(s) are already active.",
            "mounts_analysis": current_analysis,
        }

    # Pre-check each target: if mount directory is not empty, bind-mount to /tmp first
    tmp_backups = []
    state_by_mp = {}
    for tgt in targets:
        mp = tgt["mount_point"]
        exp_dev = tgt["device"]
        bkp = _prepare_mount_point_tmp_backup(mp, exp_dev)
        if bkp:
            tmp_backups.append(bkp)
        state_by_mp[mp] = {
            "tgt": tgt,
            "bkp": bkp,
            "attempts_log": [],
            "last_err": "",
            "success": False,
        }

    def _verify_mount_responsive(mp_path):
        """Return (ok, reason) after verifying mount is in /proc/mounts AND responds to statvfs/listdir within timeout."""
        active_chk = parse_proc_mounts()
        if mp_path not in active_chk:
            return False, "Not present in /proc/mounts"
        try:
            proc = subprocess.run(
                [sys.executable, os.path.abspath(__file__), "--probe-mount", mp_path],
                capture_output=True,
                text=True,
                timeout=MOUNT_STAT_TIMEOUT,
            )
            if proc.returncode == 0:
                return True, "Mounted and responsive"
            err_txt = (proc.stderr or proc.stdout or "Probe failed").strip().splitlines()
            return False, f"Mount error: {(err_txt[-1] if err_txt else 'failed')[:140]}"
        except subprocess.TimeoutExpired:
            return False, f"Mount still STALE (hung / timed out after {MOUNT_STAT_TIMEOUT}s on statvfs/listdir)"

    # Round-robin retry rounds spaced by `delay_s` (60s default = 1 minute between rounds)
    remaining = [t["mount_point"] for t in targets]
    for attempt in range(1, attempts_limit + 1):
        if not remaining:
            break
        next_remaining = []
        for mp in remaining:
            st = state_by_mp[mp]
            tgt = st["tgt"]
            safe_mp = shlex.quote(mp)
            active_pre = parse_proc_mounts()
            # If currently STALE or still wedged in /proc/mounts (including x-systemd.automount layers), force-detach before mounting
            if tgt["current_status"] == "STALE" or mp in active_pre:
                rc_esc, unit_base, _ = _run_text(["systemd-escape", "--path", mp], timeout=3)
                stop_cmd = ""
                if rc_esc == 0 and unit_base:
                    u = shlex.quote(unit_base.strip())
                    stop_cmd = f"systemctl stop {u}.mount 2>/dev/null || true; "
                _run_text(
                    f"{stop_cmd}umount -f {safe_mp} 2>/dev/null || true; umount -fl {safe_mp} 2>/dev/null || true; umount -fl {safe_mp} 2>/dev/null || true; sleep 1.5",
                    timeout=16,
                    shell=True,
                )
                if not st["bkp"]:
                    bkp_after = _prepare_mount_point_tmp_backup(mp, tgt["device"])
                    if bkp_after:
                        st["bkp"] = bkp_after
                        tmp_backups.append(bkp_after)
                if "x-systemd.automount" in (tgt.get("options") or "") and rc_esc == 0 and unit_base:
                    _run_text(f"systemctl daemon-reload 2>/dev/null || true; systemctl restart {shlex.quote(unit_base.strip())}.automount 2>/dev/null || true", timeout=10, shell=True)
            cmd = f"mkdir -p {safe_mp} && mount {safe_mp}"

            rc, out, err = _run_text(cmd, timeout=20, shell=True)
            is_healthy, probe_reason = _verify_mount_responsive(mp)
            msg = (err or out or "").strip()
            st["attempts_log"].append({
                "attempt": attempt,
                "exit_code": rc,
                "mounted": is_healthy,
                "output": (msg or probe_reason)[:240],
            })
            if is_healthy:
                st["success"] = True
            else:
                # If mount landed in /proc/mounts but is still STALE, ensure next attempt detaches it again
                if mp in parse_proc_mounts():
                    tgt["current_status"] = "STALE"
                    st["last_err"] = f"{probe_reason}" + (f" ({msg})" if msg else "")
                else:
                    st["last_err"] = msg or probe_reason or f"mount exited with code {rc}"
                next_remaining.append(mp)
        remaining = next_remaining
        if remaining and attempt < attempts_limit:
            time.sleep(delay_s)

    mounted_results = []
    failed_results = []
    active_final = parse_proc_mounts()
    for tgt in targets:
        mp = tgt["mount_point"]
        exp_dev = tgt["device"]
        st = state_by_mp[mp]
        bkp = st["bkp"]
        attempts_log = st["attempts_log"]
        if st["success"]:
            act_info = active_final.get(mp, {})
            active_dev = act_info.get("active_device") or exp_dev
            if bkp:
                action_phrase = "bind-mounted at tmp" if bkp.get("method") == "bind_mount" else "moved to tmp"
                desc = (
                    f"Mount location '{mp}' was NOT empty ({bkp['item_count']} item(s)); {action_phrase} '{bkp['tmp_path']}', "
                    f"and '{active_dev}' is now mounted at '{mp}' (attempt {len(attempts_log)}/{attempts_limit})."
                )
                bkp["mounted"] = True
                bkp["description"] = desc
            else:
                desc = f"Successfully mounted '{active_dev}' at '{mp}' on attempt {len(attempts_log)}/{attempts_limit}."
            mounted_results.append({
                "mount_point": mp,
                "expected_device": active_dev,
                "attempts_used": len(attempts_log),
                "tmp_backup": bkp,
                "description": desc,
            })
        else:
            diag = _execute_mount_diagnose(mp, exp_dev)
            issues = _extract_mount_issues(
                mp,
                exp_dev,
                diag.get("host_reachable"),
                diag.get("port"),
                diag.get("port_open"),
                True,
                False,
                diag.get("diagnostics_output", ""),
                st["last_err"],
            )
            if bkp:
                action_phrase = "bind-mounted at tmp" if bkp.get("method") == "bind_mount" else "moved to tmp"
                bkp["mounted"] = False
                bkp["description"] = (
                    f"Mount location '{mp}' was NOT empty ({bkp['item_count']} item(s)); {action_phrase} '{bkp['tmp_path']}', "
                    f"but mounting '{exp_dev}' at '{mp}' failed after {attempts_limit} attempts ({int(delay_s)}s interval)."
                )
            failed_results.append({
                "mount_point": mp,
                "expected_device": exp_dev,
                "attempts_used": attempts_limit,
                "last_error": st["last_err"],
                "issues": issues,
                "tmp_backup": bkp,
                "attempts_log": attempts_log,
                "diagnostics_output": diag.get("diagnostics_output", ""),
            })

    updated_analysis = analyze_mounts()
    reboot_scheduled = False
    if failed_results and auto_reboot:
        reboot_scheduled = True

        def _delayed_reboot():
            time.sleep(3.0)
            log.warning("Auto-mount failed after retries — executing requested server reboot!")
            subprocess.Popen(["systemctl", "reboot"])

        threading.Thread(target=_delayed_reboot, daemon=True).start()

    interval_lbl = f"{int(delay_s)}s" if delay_s == int(delay_s) else f"{delay_s}s"
    if not failed_results:
        overall = "SUCCESS"
        summary = f"Mounted {len(mounted_results)} mount(s) cleanly (up to {attempts_limit} attempts @ {interval_lbl})."
    elif mounted_results:
        overall = "PARTIAL"
        summary = f"Mounted {len(mounted_results)} share(s), but {len(failed_results)} failed after {attempts_limit} attempts (@ {interval_lbl})."
    else:
        overall = "FAILED"
        summary = f"All {len(failed_results)} mount(s) remained UNMOUNTED after {attempts_limit} attempts (@ {interval_lbl}) — diagnostics attached."
    if tmp_backups:
        summary += f" Non-empty mountpoint(s) mounted at /tmp for {len(tmp_backups)} path(s)."
    if reboot_scheduled:
        summary += " Server reboot scheduled in 3s."

    return {
        "status": overall,
        "attempts_limit": attempts_limit,
        "retry_delay_sec": delay_s,
        "targets_checked": len(targets),
        "mounted_count": len(mounted_results),
        "failed_count": len(failed_results),
        "mounted": mounted_results,
        "failed": failed_results,
        "tmp_backups": tmp_backups,
        "reboot_scheduled": reboot_scheduled,
        "summary": summary,
        "mounts_analysis": updated_analysis,
    }


def _execute_inspect_hidden_mounts(mount_point=None, include_local=False):
    """Bind-mount / read-only to inspect /etc/fstab mount directories for hidden underlying data and verify unbind."""
    import tempfile
    fstab = scan_etc_fstab(include_local=bool(include_local)).get("mounts", [])
    if mount_point and str(mount_point).upper() != "ALL":
        norm_tgt = os.path.normpath(str(mount_point))
        fstab = [m for m in fstab if os.path.normpath(m["mount_point"]) == norm_tgt]

    base_dir = "/mnt" if os.path.isdir("/mnt") and os.access("/mnt", os.W_OK) else "/tmp"
    temp_root = tempfile.mkdtemp(prefix=".temp_root_inspect_", dir=base_dir)
    sub_bind = None
    unbind_verified = False
    unbind_note = ""
    results = []

    def _safe_umount_verify(path):
        if not path:
            return True, ""
        active = parse_proc_mounts()
        if path in active or os.path.ismount(path):
            rc, out, err = _run_text(["umount", path], timeout=12)
            if rc != 0:
                _run_text(["umount", "-l", path], timeout=12)
        active_after = parse_proc_mounts()
        still_mounted = path in active_after or os.path.ismount(path)
        if not still_mounted:
            try:
                os.rmdir(path)
            except OSError:
                pass
            return True, f"Verified unmounted & removed {path}"
        return False, f"Mount still active at {path}"

    try:
        rc, out, err = _run_text(["mount", "--bind", "/", temp_root], timeout=12)
        if rc != 0:
            return {
                "error": f"Failed to bind-mount /: {(err or out or '').strip()}",
                "temp_root": temp_root,
                "unbind_verified": _safe_umount_verify(temp_root)[0],
                "results": [],
            }
        _run_text(["mount", "-o", "remount,ro,bind", temp_root], timeout=10)
        active_now = parse_proc_mounts()

        for entry in fstab:
            mp = os.path.normpath(entry["mount_point"])
            live_mounted = mp in active_now
            inspect_path = os.path.join(temp_root, mp.lstrip("/"))
            sub_bind = None

            if not os.path.isdir(inspect_path):
                # Check if mount point lives on a separate local filesystem (e.g. /home)
                parent = os.path.dirname(mp)
                while parent and parent != "/" and not os.path.exists(parent):
                    parent = os.path.dirname(parent)
                rc_df, df_out, _ = _run_text(["df", "-P", parent or "/"], timeout=6)
                local_root = "/"
                if rc_df == 0 and len(df_out.splitlines()) >= 2:
                    local_root = df_out.splitlines()[1].split()[-1]
                if local_root and local_root != "/" and local_root != mp and mp.startswith(local_root.rstrip("/") + "/"):
                    sub_bind = tempfile.mkdtemp(prefix=".temp_sub_inspect_", dir=base_dir)
                    rc_sb, _, _ = _run_text(["mount", "--bind", local_root, sub_bind], timeout=10)
                    if rc_sb == 0:
                        _run_text(["mount", "-o", "remount,ro,bind", sub_bind], timeout=8)
                        rel_sub = mp[len(local_root.rstrip("/")):].lstrip("/")
                        inspect_path = os.path.join(sub_bind, rel_sub)

            rec = {
                "mount_point": mp,
                "device": entry.get("device", ""),
                "fs_type": entry.get("fs_type", ""),
                "live_state": "MOUNTED" if live_mounted else "UNMOUNTED",
                "du_human": "0B",
                "du_bytes": 0,
                "item_count": 0,
                "sample_items": [],
                "status": "CLEAN",
            }
            try:
                if os.path.isdir(inspect_path):
                    entries = sorted(os.listdir(inspect_path))
                    rec["item_count"] = len(entries)
                    rec["sample_items"] = entries[:10]
                    if entries:
                        rc_du, du_out, _ = _run_text(["du", "-sh", inspect_path], timeout=8)
                        rc_dub, dub_out, _ = _run_text(["du", "-sb", inspect_path], timeout=8)
                        if rc_du == 0 and du_out.strip():
                            rec["du_human"] = du_out.split()[0]
                        if rc_dub == 0 and dub_out.strip():
                            try:
                                rec["du_bytes"] = int(dub_out.split()[0])
                            except ValueError:
                                pass
                        rec["status"] = "HIDDEN_DATA_UNDER_MOUNT" if live_mounted else "NON_EMPTY_BEFORE_MOUNT"
                else:
                    rec["status"] = "DIR_MISSING"
            except Exception as ex:
                rec["status"] = "ERROR"
                rec["error"] = str(ex)
            finally:
                if sub_bind:
                    _safe_umount_verify(sub_bind)
                    sub_bind = None
            results.append(rec)
    finally:
        if sub_bind:
            _safe_umount_verify(sub_bind)
        unbind_verified, unbind_note = _safe_umount_verify(temp_root)

    return {
        "hostname": socket.gethostname(),
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "total_checked": len(results),
        "hidden_mounted_count": sum(1 for r in results if r["status"] == "HIDDEN_DATA_UNDER_MOUNT"),
        "nonempty_unmounted_count": sum(1 for r in results if r["status"] == "NON_EMPTY_BEFORE_MOUNT"),
        "total_hidden_bytes": sum(r.get("du_bytes", 0) for r in results),
        "unbind_verified": unbind_verified,
        "unbind_note": unbind_note,
        "results": results,
    }


def _parse_dd_throughput(text):
    if not text:
        return None, None
    m = re.search(r"([\d.]+)\s*(B|kB|KB|KiB|MB|MiB|GB|GiB|TB|TiB)/s", text)
    if not m:
        return None, None
    val, unit = float(m.group(1)), m.group(2)
    scale = {
        "B": 1.0 / (1024 * 1024),
        "kB": 1.0 / 1024, "KB": 1.0 / 1024, "KiB": 1.0 / 1024,
        "MB": 1.0, "MiB": 1.0,
        "GB": 1024.0, "GiB": 1024.0,
        "TB": 1024.0 * 1024.0, "TiB": 1024.0 * 1024.0,
    }
    return round(val * scale.get(unit, 1.0), 2), f"{val} {unit}/s"


def _execute_mount_speed_test(mountpoint, count_mb=256):
    res = {"tx_mbps": None, "rx_mbps": None, "tx_raw": None, "rx_raw": None, "cache_dropped": None, "error": None}
    if not mountpoint or not os.path.isdir(mountpoint):
        res["error"] = f"Mountpoint does not exist or is not a directory: {mountpoint}"
        return res
    try:
        st = os.statvfs(mountpoint)
        avail = st.f_bavail * st.f_frsize
        if avail < (count_mb + 16) * 1024 * 1024:
            res["error"] = f"Insufficient free space on {mountpoint}: {_fmt_bytes(avail)} available, need {count_mb + 16}MB"
            return res
    except Exception as e:
        res["error"] = f"Cannot stat {mountpoint}: {e}"
        return res

    safe_mp = shlex.quote(mountpoint.rstrip("/") or "/")
    script = f"""
mp={safe_mp}
test_file="$mp/.monitor_speedtest_$$_$(date +%s).bin"
trap 'rm -f -- "$test_file" >/dev/null 2>&1 || true' EXIT
tx_out=$(LC_ALL=C dd if=/dev/zero of="$test_file" bs=1M count={int(count_mb)} conv=fsync 2>&1)
tx_rc=$?
if [ "$tx_rc" -ne 0 ]; then
    echo "__TX_ERR__=$tx_out"
    exit 0
fi
sync
cache_dropped=0
if sh -c 'sync && echo 3 > /proc/sys/vm/drop_caches' >/dev/null 2>&1; then
    cache_dropped=1
    rx_out=$(LC_ALL=C dd if="$test_file" of=/dev/null bs=1M 2>&1)
    rx_rc=$?
else
    rx_out=$(LC_ALL=C dd if="$test_file" of=/dev/null bs=1M iflag=direct 2>&1)
    rx_rc=$?
    if [ "$rx_rc" -eq 0 ]; then
        cache_dropped=1
    else
        rx_out=$(LC_ALL=C dd if="$test_file" of=/dev/null bs=1M 2>&1)
        rx_rc=$?
    fi
fi
echo "__CACHE_DROPPED__=$cache_dropped"
echo "__RX_RC__=$rx_rc"
echo "$tx_out"
echo "---SPLIT---"
echo "$rx_out"
"""
    rc, out, err = _run_text(["bash", "-c", script], timeout=140)
    if rc == 124:
        res["error"] = "Speed test timed out after 140s"
        return res
    if "__TX_ERR__=" in out:
        res["error"] = "Write test failed: " + out.split("__TX_ERR__=", 1)[1].strip()
        return res
    if "---SPLIT---" not in out:
        res["error"] = out or err or "Speed test failed"
        return res

    meta_tx, rx_out = out.split("---SPLIT---", 1)
    tx_lines = []
    for line in meta_tx.splitlines():
        if line.startswith("__CACHE_DROPPED__="):
            res["cache_dropped"] = line.split("=", 1)[1].strip() == "1"
        elif line.startswith("__RX_RC__="):
            pass
        else:
            tx_lines.append(line)
    res["tx_mbps"], res["tx_raw"] = _parse_dd_throughput("\n".join(tx_lines))
    res["rx_mbps"], res["rx_raw"] = _parse_dd_throughput(rx_out)
    if res["tx_mbps"] is None and res["rx_mbps"] is None:
        res["error"] = "Could not parse dd output"
    return res


def _execute_network_mesh_ping(targets):
    def _ping_one(t):
        ip = t.get("ip", "")
        rc, out, err = _run_text(["ping", "-c", "5", "-W", "2", str(ip)], timeout=16)
        if not out:
            return {"name": t.get("name"), "ip": ip, "reachable": False, "latency_ms": None, "jitter_ms": None, "packet_loss_pct": None, "hops": None, "error": err or "Ping failed"}
        loss_m = re.search(r"([\d.]+)%\s*packet loss", out)
        loss = float(loss_m.group(1)) if loss_m else None
        rtt_m = re.search(r"(?:rtt|round-trip)\s+min/avg/max/\w+\s*=\s*([\d.]+)/([\d.]+)/([\d.]+)/([\d.]+)", out)
        lat = round(float(rtt_m.group(2)), 2) if rtt_m else None
        jit = round(float(rtt_m.group(4)), 2) if rtt_m else None
        ttl_m = re.search(r"ttl=(\d+)", out, re.IGNORECASE)
        hops = None
        if ttl_m:
            ttl = int(ttl_m.group(1))
            hops = (256 - ttl) if ttl > 128 else ((129 - ttl) if ttl > 64 else (65 - ttl))
        reachable = loss is not None and loss < 100
        return {
            "name": t.get("name"),
            "ip": ip,
            "reachable": reachable,
            "latency_ms": lat,
            "jitter_ms": jit,
            "packet_loss_pct": loss,
            "hops": hops,
            "error": None if reachable else "100% packet loss",
        }

    results = []
    if targets:
        with ThreadPoolExecutor(max_workers=min(10, len(targets))) as ex:
            futs = [ex.submit(_ping_one, t) for t in targets]
            for f in as_completed(futs):
                results.append(f.result())
    results.sort(key=lambda r: (not r["reachable"], r["latency_ms"] if r["latency_ms"] is not None else float("inf")))
    return {"results": results, "tested_at": datetime.now(timezone.utc).isoformat()}


def _execute_server_logs(lines=200):
    lines = max(1, min(int(lines or 200), 1000))
    cmds = [
        f"journalctl -n {lines} --no-pager -p err 2>&1 || journalctl -n {lines} --no-pager 2>&1",
        f"tail -n {lines} /var/log/syslog 2>&1 || tail -n {lines} /var/log/messages 2>&1",
    ]
    for c in cmds:
        rc, out, _ = _run_text(c, timeout=15, shell=True)
        if out and "No such file" not in out and "command not found" not in out.lower():
            log_lines = [ln.strip() for ln in out.splitlines() if ln.strip()][-lines:]
            return {"logs": log_lines, "count": len(log_lines)}
    return {"logs": ["No logs available or journalctl not accessible"], "count": 1}


def _execute_journalctl(opts):
    """Safe, structured journalctl runner supporting all standard options and fallback grep."""
    opts = opts or {}
    mode = opts.get("mode", "logs")
    argv = ["journalctl", "--no-pager"]

    if mode == "list_boots":
        argv.append("--list-boots")
        rc, out, err = _run_text(argv, timeout=15)
        lines = out.splitlines() if out else ([err] if err else ["No boot records found"])
        return {"command": " ".join(argv), "logs": lines, "count": len(lines), "mode": mode, "error": err if rc != 0 and not out else None}

    if mode == "disk_usage":
        argv.append("--disk-usage")
        rc, out, err = _run_text(argv, timeout=10)
        lines = out.splitlines() if out else ([err] if err else [])
        return {"command": " ".join(argv), "logs": lines, "count": len(lines), "mode": mode, "error": err if rc != 0 and not out else None}

    if mode == "list_units":
        units = set()
        rc1, out1, _ = _run_text(["systemctl", "list-units", "--type=service", "--all", "--no-legend", "--no-pager", "--plain"], timeout=8)
        if rc1 == 0 and out1:
            for ln in out1.splitlines():
                toks = ln.strip().split()
                if toks and toks[0].endswith(".service"):
                    units.add(toks[0])
        rc2, out2, _ = _run_text(["journalctl", "-F", "_SYSTEMD_UNIT"], timeout=8)
        if rc2 == 0 and out2:
            for ln in out2.splitlines():
                u = ln.strip()
                if u:
                    units.add(u)
        sorted_units = sorted(units)
        return {"command": "systemctl list-units + journalctl -F _SYSTEMD_UNIT", "units": sorted_units, "logs": sorted_units, "count": len(sorted_units), "mode": mode, "error": None}

    lines_val = str(opts.get("lines") or "200").strip()
    if lines_val.lower() != "all":
        try:
            n_lines = max(1, min(int(lines_val), 5000))
        except ValueError:
            n_lines = 200
        argv.extend(["-n", str(n_lines)])

    unit = (opts.get("unit") or "").strip()
    if unit:
        for u in unit.split(","):
            u = u.strip()
            if u:
                argv.extend(["-u", u])

    user_unit = (opts.get("user_unit") or "").strip()
    if user_unit:
        argv.extend(["--user-unit", user_unit])

    priority = (opts.get("priority") or "").strip()
    if priority:
        argv.extend(["-p", priority])

    boot = (opts.get("boot") or "").strip()
    if boot:
        argv.extend(["-b", boot])

    since = (opts.get("since") or "").strip()
    if since:
        argv.extend(["--since", since])

    until = (opts.get("until") or "").strip()
    if until:
        argv.extend(["--until", until])

    identifier = (opts.get("identifier") or "").strip()
    if identifier:
        argv.extend(["-t", identifier])

    output_fmt = (opts.get("output") or "").strip()
    if output_fmt in {"short", "short-iso", "short-iso-precise", "short-precise", "short-monotonic", "short-unix", "verbose", "export", "json", "json-pretty", "cat"}:
        argv.extend(["-o", output_fmt])

    if opts.get("kernel"):
        argv.append("-k")
    if opts.get("reverse"):
        argv.append("-r")
    if opts.get("catalog"):
        argv.append("-x")
    if opts.get("utc"):
        argv.append("--utc")
    if opts.get("no_hostname"):
        argv.append("--no-hostname")

    grep_pat = (opts.get("grep") or "").strip()
    if grep_pat:
        argv.extend(["-g", grep_pat])
        if opts.get("case_sensitive") is True:
            argv.append("--case-sensitive=true")
        elif opts.get("case_sensitive") is False:
            argv.append("--case-sensitive=false")

    field_match = (opts.get("field_match") or "").strip()
    if field_match:
        for token in field_match.split():
            if re.match(r"^[A-Za-z0-9_]+=.+$", token):
                argv.append(token)

    cmd_str = " ".join(shlex.quote(a) for a in argv)
    rc, out, err = _run_text(argv, timeout=20)

    # Older systemd builds lack -g/--grep; retry without -g and filter in Python
    if rc != 0 and grep_pat and ("unrecognized option" in (err or "").lower() or "invalid option" in (err or "").lower() or "grep" in (err or "").lower()):
        argv_no_grep = []
        skip_next = False
        for a in argv:
            if skip_next:
                skip_next = False
                continue
            if a == "-g":
                skip_next = True
                continue
            if a.startswith("--case-sensitive="):
                continue
            argv_no_grep.append(a)
        rc, out, err = _run_text(argv_no_grep, timeout=20)
        if out:
            flags = 0 if opts.get("case_sensitive") else re.IGNORECASE
            try:
                rx = re.compile(grep_pat, flags)
                out = "\n".join(ln for ln in out.splitlines() if rx.search(ln))
            except re.error:
                low = grep_pat.lower()
                out = "\n".join(ln for ln in out.splitlines() if low in ln.lower())

    log_lines = [ln for ln in (out or "").splitlines() if ln.strip()]
    if rc != 0 and not log_lines:
        return {"command": cmd_str, "logs": [], "count": 0, "error": err or f"journalctl exited with {rc}", "mode": mode}
    return {"command": cmd_str, "logs": log_lines, "count": len(log_lines), "error": None, "mode": mode}


def _execute_dmesg(opts):
    """Safe, structured dmesg runner supporting all standard options + filtering."""
    opts = opts or {}
    argv = ["dmesg"]

    ts_mode = (opts.get("timestamp_mode") or "ctime").strip()
    if ts_mode == "ctime":
        argv.append("-T")
    elif ts_mode == "reltime":
        argv.append("--reltime")
    elif ts_mode == "delta":
        argv.append("-d")
    elif ts_mode == "iso":
        argv.append("--time-format=iso")
    elif ts_mode == "notime":
        argv.append("-t")
    elif ts_mode == "raw":
        argv.append("-r")

    level = (opts.get("level") or "").strip()
    if level:
        argv.extend(["-l", level])

    facility = (opts.get("facility") or "").strip()
    if facility:
        argv.extend(["-f", facility])

    if opts.get("kernel"):
        argv.append("-k")
    if opts.get("userspace"):
        argv.append("-u")
    if opts.get("decode"):
        argv.append("-x")
    if opts.get("human"):
        argv.append("-H")

    since = (opts.get("since") or "").strip()
    if since:
        argv.extend(["--since", since])
    until = (opts.get("until") or "").strip()
    if until:
        argv.extend(["--until", until])

    cmd_str = " ".join(shlex.quote(a) for a in argv)
    rc, out, err = _run_text(argv, timeout=15)

    # Fallback if dmesg doesn't support --since/--until or --time-format
    if rc != 0 and ("unrecognized option" in (err or "").lower() or "invalid option" in (err or "").lower()):
        argv = ["dmesg", "-T"]
        if level:
            argv.extend(["-l", level])
        if facility:
            argv.extend(["-f", facility])
        if opts.get("decode"):
            argv.append("-x")
        cmd_str = " ".join(shlex.quote(a) for a in argv)
        rc, out, err = _run_text(argv, timeout=15)

    if rc != 0 and not out:
        return {"command": cmd_str, "logs": [], "count": 0, "error": err or f"dmesg exited with {rc}"}

    log_lines = [ln for ln in (out or "").splitlines() if ln.strip()]
    grep_pat = (opts.get("grep") or "").strip()
    if grep_pat:
        flags = re.IGNORECASE if opts.get("grep_ignore_case", True) else 0
        try:
            rx = re.compile(grep_pat, flags)
            log_lines = [ln for ln in log_lines if rx.search(ln)]
        except re.error:
            needle = grep_pat.lower() if opts.get("grep_ignore_case", True) else grep_pat
            log_lines = [ln for ln in log_lines if needle in (ln.lower() if opts.get("grep_ignore_case", True) else ln)]

    if opts.get("reverse"):
        log_lines.reverse()

    try:
        limit = max(1, min(int(opts.get("lines") or 300), 5000))
    except ValueError:
        limit = 300

    total_matched = len(log_lines)
    if opts.get("reverse"):
        log_lines = log_lines[:limit]
    else:
        log_lines = log_lines[-limit:]

    return {
        "command": cmd_str,
        "logs": log_lines,
        "count": len(log_lines),
        "total_matched": total_matched,
        "error": None,
    }


def _execute_gpu_smi():
    if not _which("nvidia-smi"):
        pci = _detect_pci_gpus()
        msg = "nvidia-smi is not installed on this server (CPU-only or NVIDIA driver not installed)."
        if pci:
            msg += " Detected PCI display/accelerator device(s): " + "; ".join(pci)
        return {"available": False, "no_gpu": True, "gpu_count": 0, "pci_gpus": pci, "error": msg}
    rc, out, err = _run_text(["nvidia-smi"], timeout=10)
    if rc != 0 or not out:
        return {"available": False, "gpu_count": 0, "error": err or "nvidia-smi failed"}
    gpu_info = _collect_gpu() or {}
    gpus = gpu_info.get("gpus", [])
    return {
        "available": True,
        "output": out,
        "gpu_count": len(gpus),
        "gpus": gpus,
        "processes": gpu_info.get("processes", []),
    }


def _execute_user_services():
    # Map active SSH users + TTYs + client IPs from `who`
    ssh_sessions = []
    rc_w, who_out, _ = _run_text(["who"], timeout=5)
    if rc_w == 0 and who_out:
        for ln in who_out.splitlines():
            parts = ln.split()
            if len(parts) >= 4:
                ip = parts[4].strip("()") if len(parts) >= 5 else "local"
                ssh_sessions.append({
                    "user": parts[0],
                    "tty": parts[1],
                    "login_date": parts[2],
                    "login_time": parts[3],
                    "ip": ip,
                })

    by_tty = {s["tty"]: s for s in ssh_sessions}
    by_user = {}
    for s in ssh_sessions:
        by_user.setdefault(s["user"], s)

    rc_p, ps_out, _ = _run_text(
        ["ps", "-eo", "user:32=,tty:16=,pid=,pcpu=,pmem=,args="],
        timeout=6,
    )
    procs = []
    seen_pids = set()
    if rc_p == 0 and ps_out:
        for ln in ps_out.splitlines():
            parts = ln.split(None, 5)
            if len(parts) < 6:
                continue
            usr, tty, pid, pcpu, pmem, cmd = parts
            sess = by_tty.get(tty) or by_user.get(usr)
            if not sess:
                continue
            if pid in seen_pids:
                continue
            seen_pids.add(pid)
            cwd = ""
            try:
                cwd = os.readlink(f"/proc/{pid}/cwd")
            except OSError:
                pass
            procs.append({
                "user": usr,
                "ip": sess["ip"],
                "login_date": sess["login_date"],
                "login_time": sess["login_time"],
                "tty": tty,
                "pid": pid,
                "cpu": pcpu,
                "mem": pmem,
                "cwd": cwd,
                "cmd": cmd[:180],
            })
    return {"processes": procs[:200]}


def _execute_process_detail(pid_val):
    try:
        pid = int(pid_val)
        if pid <= 0:
            return {"ok": False, "error": "Invalid PID"}
    except (TypeError, ValueError):
        return {"ok": False, "error": "Invalid PID"}

    proc_dir = f"/proc/{pid}"
    if not os.path.isdir(proc_dir):
        return {"ok": False, "error": f"Process PID {pid} is no longer running"}

    cwd = ""
    exe = ""
    try:
        cwd = os.readlink(f"{proc_dir}/cwd")
    except OSError:
        cwd = "Permission denied / unavailable"
    try:
        exe = os.readlink(f"{proc_dir}/exe")
    except OSError:
        exe = ""

    cmdline = ""
    try:
        with open(f"{proc_dir}/cmdline", "rb") as f:
            raw_cmd = f.read().split(b"\x00")
            cmdline = " ".join(part.decode("utf-8", errors="replace") for part in raw_cmd if part)
    except OSError:
        pass

    env_list = []
    env_map = {}
    secret_tokens = ("PASS", "SECRET", "TOKEN", "API_KEY", "PRIVATE", "CREDENTIAL")
    try:
        with open(f"{proc_dir}/environ", "rb") as f:
            raw_env = f.read().split(b"\x00")
            for item in raw_env:
                if not item or b"=" not in item:
                    continue
                k_b, v_b = item.split(b"=", 1)
                k = k_b.decode("utf-8", errors="replace")
                v = v_b.decode("utf-8", errors="replace")
                if any(st in k.upper() for st in secret_tokens):
                    v = "***masked***"
                env_map[k] = v
                env_list.append({"key": k, "value": v})
        env_list.sort(key=lambda x: x["key"])
    except OSError:
        pass

    meta = {}
    try:
        with open(f"{proc_dir}/status", "r", encoding="utf-8", errors="replace") as f:
            for ln in f:
                if ":" in ln:
                    k, v = ln.split(":", 1)
                    meta[k.strip()] = v.strip()
    except OSError:
        pass

    rss_mb = None
    if "VmRSS" in meta:
        try:
            rss_kb = int(meta["VmRSS"].split()[0])
            rss_mb = round(rss_kb / 1024.0, 2)
        except Exception:
            pass

    ps_info = {"user": "", "ppid": meta.get("PPid", ""), "cpu": "", "mem": "", "elapsed": "", "started": "", "stat": meta.get("State", "")}
    rc_ps, ps_out, _ = _run_text(["ps", "-p", str(pid), "-o", "user=,ppid=,pcpu=,pmem=,etime=,stat=,lstart="], timeout=4)
    if rc_ps == 0 and ps_out:
        p = ps_out.strip().split(None, 6)
        if len(p) >= 6:
            ps_info["user"] = p[0]
            ps_info["ppid"] = p[1]
            ps_info["cpu"] = p[2]
            ps_info["mem"] = p[3]
            ps_info["elapsed"] = p[4]
            ps_info["stat"] = p[5]
            if len(p) >= 7:
                ps_info["started"] = p[6]

    open_files = []
    fd_dir = f"{proc_dir}/fd"
    try:
        for fd_name in sorted(os.listdir(fd_dir), key=lambda x: int(x) if x.isdigit() else 9999)[:40]:
            try:
                target = os.readlink(f"{fd_dir}/{fd_name}")
                open_files.append({"fd": fd_name, "target": target})
            except OSError:
                pass
    except OSError:
        pass

    venv = env_map.get("VIRTUAL_ENV") or env_map.get("CONDA_PREFIX") or env_map.get("CONDA_DEFAULT_ENV") or ""
    if not venv and exe and ("/venv/" in exe or "/conda" in exe or "/envs/" in exe):
        venv = os.path.dirname(os.path.dirname(exe))

    return {
        "ok": True,
        "pid": pid,
        "name": meta.get("Name", ""),
        "cwd": cwd,
        "exe": exe,
        "cmdline": cmdline,
        "threads": meta.get("Threads", ""),
        "rss_mb": rss_mb,
        "user": ps_info["user"],
        "ppid": ps_info["ppid"],
        "cpu": ps_info["cpu"],
        "mem": ps_info["mem"],
        "elapsed": ps_info["elapsed"],
        "started": ps_info["started"],
        "state": ps_info["stat"],
        "environment_summary": {
            "virtual_env": venv,
            "pythonpath": env_map.get("PYTHONPATH", ""),
            "cuda_visible_devices": env_map.get("CUDA_VISIBLE_DEVICES", ""),
            "shell": env_map.get("SHELL", ""),
            "pwd": env_map.get("PWD", ""),
            "path": env_map.get("PATH", ""),
            "user": env_map.get("USER", ps_info["user"]),
        },
        "environ": env_list[:150],
        "open_files": open_files[:30],
    }


def _execute_crash_analysis():
    """Scan previous boot (-b -1) and current boot logs for OOM, kernel panic, hardware errors, segfaults, failed units."""
    evidence = {}
    _, prev_j, _ = _run_text("journalctl -b -1 -p err..emerg -n 80 --no-pager 2>/dev/null || journalctl -b -p err..emerg -n 80 --no-pager 2>/dev/null", timeout=10, shell=True)
    _, oom_j, _ = _run_text("journalctl -b -1 -n 400 --no-pager 2>/dev/null | grep -iE 'out of memory|oom-killer|killed process' | tail -n 20", timeout=8, shell=True)
    if not oom_j:
        _, oom_j, _ = _run_text("dmesg -T 2>/dev/null | grep -iE 'out of memory|oom-killer|killed process' | tail -n 20", timeout=6, shell=True)
    _, panic_j, _ = _run_text("journalctl -b -1 -n 400 --no-pager 2>/dev/null | grep -iE 'kernel panic|oops:|bug:|rip:|hardware error|mce:|i/o error' | tail -n 20", timeout=8, shell=True)
    _, seg_j, _ = _run_text("journalctl -b -1 -n 400 --no-pager 2>/dev/null | grep -iE 'segfault|core dumped' | tail -n 15", timeout=8, shell=True)
    _, last_rb, _ = _run_text("last -x -n 10 reboot shutdown 2>/dev/null", timeout=5, shell=True)
    _, failed_u, _ = _run_text("systemctl list-units --type=service --state=failed --no-legend --no-pager --plain 2>/dev/null", timeout=5, shell=True)

    evidence["journal_errors"] = prev_j.splitlines()[-40:] if prev_j else []
    evidence["oom_lines"] = oom_j.splitlines() if oom_j else []
    evidence["kernel_lines"] = panic_j.splitlines() if panic_j else []
    evidence["segfault_lines"] = seg_j.splitlines() if seg_j else []
    evidence["last_reboots"] = last_rb.splitlines() if last_rb else []
    evidence["failed_units"] = failed_u.splitlines() if failed_u else []

    cause = "unknown"
    culprit = None
    summary = "No explicit crash signature found in previous boot logs."

    if evidence["oom_lines"]:
        cause = "oom"
        m = re.search(r"Killed process \d+ \(([^)]+)\)", evidence["oom_lines"][-1])
        culprit = m.group(1) if m else "OOM Killer"
        summary = f"Out-of-Memory killer terminated {culprit}"
    elif evidence["kernel_lines"]:
        txt = "\n".join(evidence["kernel_lines"]).lower()
        cause = "hardware" if ("hardware error" in txt or "mce:" in txt or "i/o error" in txt) else "kernel_panic"
        culprit = "kernel / hardware"
        summary = evidence["kernel_lines"][-1][:200]
    elif evidence["segfault_lines"]:
        cause = "segfault"
        m = re.search(r"(\S+)\[\d+\]: segfault", evidence["segfault_lines"][-1])
        culprit = m.group(1) if m else "process segfault"
        summary = evidence["segfault_lines"][-1][:200]
    elif evidence["failed_units"]:
        cause = "service_failure"
        culprit = evidence["failed_units"][0].split()[0]
        summary = f"Failed systemd unit: {culprit}"
    elif evidence["last_reboots"] and "crash" in "\n".join(evidence["last_reboots"]).lower():
        cause = "unclean_shutdown"
        summary = "Unclean shutdown / power loss detected in wtmp"
    elif evidence["last_reboots"]:
        cause = "planned_reboot"
        summary = "Clean reboot recorded in wtmp"

    return {
        "cause": cause,
        "culprit": culprit,
        "summary": summary,
        "evidence": evidence,
        "scanned_at": datetime.now(timezone.utc).isoformat(),
    }


def _execute_service_control(unit, sub_action):
    unit = (unit or "").strip()
    sub_action = (sub_action or "").strip().lower()
    if not unit or not re.match(r"^[a-zA-Z0-9_.@-]+$", unit):
        return {"ok": False, "error": "Invalid service unit name"}
    if sub_action not in {"start", "stop", "restart", "reload", "enable", "disable", "status"}:
        return {"ok": False, "error": f"Unsupported action '{sub_action}'"}
    if not unit.endswith(".service"):
        unit = f"{unit}.service"
    if sub_action == "status":
        rc, out, err = _run_text(["systemctl", "status", unit, "--no-pager", "-n", "30"], timeout=10)
        return {"ok": rc in (0, 3), "unit": unit, "action": sub_action, "output": out or err}
    rc, out, err = _run_text(["systemctl", sub_action, unit], timeout=20)
    _, st_out, _ = _run_text(["systemctl", "is-active", unit], timeout=5)
    return {
        "ok": rc == 0,
        "unit": unit,
        "action": sub_action,
        "active_state": st_out.strip() if st_out else "unknown",
        "output": out or err or f"systemctl {sub_action} {unit} exit={rc}",
        "error": None if rc == 0 else (err or f"exit {rc}"),
    }


def _execute_kill_process(pid, sig_name="SIGTERM"):
    try:
        pid_int = int(pid)
    except (TypeError, ValueError):
        return {"ok": False, "error": "Invalid PID"}
    if pid_int <= 1 or pid_int == os.getpid():
        return {"ok": False, "error": "Refusing to kill system PID 1 or monitor-agent itself"}
    sig = signal.SIGKILL if str(sig_name).upper() in ("KILL", "SIGKILL", "9") else signal.SIGTERM
    try:
        os.kill(pid_int, sig)
        return {"ok": True, "pid": pid_int, "signal": "SIGKILL" if sig == signal.SIGKILL else "SIGTERM"}
    except Exception as e:
        return {"ok": False, "pid": pid_int, "error": str(e)}


def _execute_power_action(cfg, cmd_id, action_type):
    action_type = (action_type or "").strip().lower()
    if action_type not in ("reboot", "shutdown"):
        post_command_result(cfg, cmd_id, "power_action", {"ok": False, "error": f"Invalid power action: {action_type}"}, status="error")
        return
    post_command_result(cfg, cmd_id, "power_action", {"ok": True, "action": action_type, "status": f"{action_type} scheduled in 2s"})

    def _do_power():
        time.sleep(1.5)
        log.warning(f"Executing authenticated {action_type} command from central server!")
        if action_type == "reboot":
            subprocess.Popen(["systemctl", "reboot"])
        else:
            subprocess.Popen(["systemctl", "poweroff"])

    threading.Thread(target=_do_power, daemon=True).start()


def _perform_ota_update(cfg, expected_sha256):
    """Download new agent.py from central, verify SHA-256 + Python compile, atomically replace and execv."""
    tok = cfg.get("token")
    if not tok:
        return False
    url = cfg["central_url"].rstrip("/") + "/api/agents/script"
    try:
        r = requests.get(url, headers={"Authorization": f"Bearer {tok}"}, timeout=20)
        if r.status_code != 200:
            log.warning(f"OTA download failed: HTTP {r.status_code}")
            return False
        content = r.content
        actual_sha = hashlib.sha256(content).hexdigest()
        if expected_sha256 and actual_sha != expected_sha256:
            log.error(f"OTA checksum mismatch (expected {expected_sha256[:12]}, got {actual_sha[:12]})")
            return False
        # Verify valid Python syntax before replacing running script
        compile(content.decode("utf-8"), "<ota_agent>", "exec")

        script_path = os.path.abspath(__file__)
        tmp_path = script_path + ".ota.tmp"
        with open(tmp_path, "wb") as f:
            f.write(content)
        os.chmod(tmp_path, 0o755)
        os.replace(tmp_path, script_path)
        log.info(f"OTA update applied ({actual_sha[:12]}) — restarting agent process...")
        os.execv(sys.executable, [sys.executable, script_path] + sys.argv[1:])
    except Exception as e:
        log.error(f"OTA update failed: {e}")
    return False


def poll_pending_commands(cfg):
    aid, tok = cfg.get("agent_id"), cfg.get("token")
    if not aid or not tok:
        return
    try:
        r = requests.get(
            cfg["central_url"].rstrip("/") + f"/api/agents/{aid}/pending-commands",
            headers={"Authorization": f"Bearer {tok}"},
            timeout=8,
        )
        if r.status_code != 200:
            return
        cmds = r.json().get("commands", [])
        for cmd in cmds:
            action = cmd.get("action")
            cmd_id = cmd.get("cmd_id")
            if action == "kick":
                res = _execute_kick(cmd.get("pid"), cmd.get("tty"), cmd.get("user", "?"), cmd.get("ip"))
                post_command_result(cfg, cmd_id, action, res)
            elif action == "du_scan":
                _execute_du_scan(cfg, cmd.get("mountpoint", "/"), cmd_id=cmd_id)
            elif action == "du_debug":
                _execute_du_debug(cmd.get("mountpoint", "/"))
                post_command_result(cfg, cmd_id, action, _du_scan_cache.get("__debug__", {}))
            elif action == "fstab_scan":
                fstab = scan_etc_fstab(include_local=bool(cmd.get("include_local", False)))
                analysis = analyze_mounts()
                post_command_result(cfg, cmd_id, action, {"fstab": fstab, "mounts_analysis": analysis})
            elif action == "mount_sync":
                analysis = analyze_mounts()
                post_command_result(cfg, cmd_id, action, {"mounts_analysis": analysis})
            elif action == "mount_repair":
                res = _execute_mount_repair(cmd.get("mount_point", "/"), cmd.get("strategy", "standard_mount"))
                post_command_result(cfg, cmd_id, action, res)
            elif action == "mount_diagnose":
                res = _execute_mount_diagnose(cmd.get("mount_point", "/"), cmd.get("expected_device", ""))
                post_command_result(cfg, cmd_id, action, res)
            elif action == "inspect_hidden_mounts":
                def _run_ih(c=cmd, cid=cmd_id):
                    res = _execute_inspect_hidden_mounts(
                        mount_point=c.get("mount_point"),
                        include_local=bool(c.get("include_local", False)),
                    )
                    st = "error" if res.get("error") else "completed"
                    post_command_result(cfg, cid, "inspect_hidden_mounts", res, status=st)
                threading.Thread(target=_run_ih, daemon=True).start()
            elif action == "auto_mount":
                def _run_am(c=cmd, cid=cmd_id):
                    res = _execute_auto_mount(
                        cfg,
                        mount_point=c.get("mount_point", "ALL"),
                        max_attempts=c.get("max_attempts", 5),
                        retry_delay=c.get("retry_delay", 60.0),
                        auto_reboot=bool(c.get("auto_reboot", False)),
                    )
                    st = "error" if res.get("status") == "FAILED" else "completed"
                    post_command_result(cfg, cid, "auto_mount", res, status=st)
                threading.Thread(target=_run_am, daemon=True).start()
            elif action == "mount_speed_test":
                def _run_st(c=cmd, cid=cmd_id):
                    res = _execute_mount_speed_test(c.get("mountpoint", "/"), int(c.get("count_mb", 256)))
                    post_command_result(cfg, cid, "mount_speed_test", res, status="error" if res.get("error") else "completed")
                threading.Thread(target=_run_st, daemon=True).start()
            elif action == "network_mesh_ping":
                def _run_mp(c=cmd, cid=cmd_id):
                    res = _execute_network_mesh_ping(c.get("targets", []))
                    post_command_result(cfg, cid, "network_mesh_ping", res)
                threading.Thread(target=_run_mp, daemon=True).start()
            elif action == "server_logs":
                res = _execute_server_logs(cmd.get("lines", 200))
                post_command_result(cfg, cmd_id, action, res)
            elif action == "journalctl_query":
                res = _execute_journalctl(cmd.get("options") or cmd)
                post_command_result(cfg, cmd_id, action, res)
            elif action == "dmesg_query":
                res = _execute_dmesg(cmd.get("options") or cmd)
                post_command_result(cfg, cmd_id, action, res)
            elif action == "service_control":
                res = _execute_service_control(cmd.get("unit"), cmd.get("sub_action"))
                post_command_result(cfg, cmd_id, action, res, status="completed" if res.get("ok") else "error")
            elif action == "kill_process":
                res = _execute_kill_process(cmd.get("pid"), cmd.get("signal", "SIGTERM"))
                post_command_result(cfg, cmd_id, action, res, status="completed" if res.get("ok") else "error")
            elif action == "power_action":
                _execute_power_action(cfg, cmd_id, cmd.get("action_type"))
            elif action == "update_agent":
                target_sha = cmd.get("script_sha256") or poll_config(cfg, check_ota=False, return_meta=True).get("script_sha256")
                post_command_result(cfg, cmd_id, action, {"ok": True, "status": "applying OTA update"})
                _perform_ota_update(cfg, target_sha)
            elif action == "gpu_smi":
                res = _execute_gpu_smi()
                post_command_result(cfg, cmd_id, action, res)
            elif action == "crash_analysis":
                res = _execute_crash_analysis()
                post_command_result(cfg, cmd_id, action, res)
            elif action == "user_services":
                res = _execute_user_services()
                post_command_result(cfg, cmd_id, action, res)
            elif action == "process_detail":
                res = _execute_process_detail(cmd.get("pid"))
                post_command_result(cfg, cmd_id, action, res, status="completed" if res.get("ok") else "error")
            elif action == "service_stack_scan":
                res = {"service_stacks": _collect_service_stacks(), "agent_version": AGENT_VERSION}
                post_command_result(cfg, cmd_id, action, res)
    except Exception as e:
        log.debug(f"Pending commands poll: {e}")


def poll_config(cfg, check_ota=True, return_meta=False):
    aid, tok = cfg.get("agent_id"), cfg.get("token")
    if not aid or not tok:
        return {} if return_meta else None
    try:
        r = requests.get(
            cfg["central_url"].rstrip("/") + f"/api/agents/{aid}/config",
            headers={"Authorization": f"Bearer {tok}"},
            timeout=8,
        )
        if r.status_code == 200:
            d = r.json()
            if check_ota and d.get("auto_update") and d.get("script_sha256"):
                local_sha = _local_script_sha256()
                if local_sha and d["script_sha256"] != local_sha:
                    log.info(f"New agent.py detected on central ({d['script_sha256'][:12]} != {local_sha[:12]})")
                    _perform_ota_update(cfg, d["script_sha256"])
            if return_meta:
                return d
            if not d.get("enabled", True):
                log.info("Agent disabled — sleeping 60s")
                time.sleep(60)
                return None
            return int(d.get("poll_interval", cfg["poll_interval"]))
    except Exception as e:
        log.debug(f"Config poll: {e}")
    return {} if return_meta else None


def heartbeat(cfg):
    aid, tok = cfg.get("agent_id"), cfg.get("token")
    if not aid or not tok:
        return
    try:
        requests.post(
            cfg["central_url"].rstrip("/") + f"/api/agents/{aid}/heartbeat",
            headers={"Authorization": f"Bearer {tok}"},
            timeout=5,
        )
    except Exception:
        pass


def reload_config_if_changed(cfg):
    try:
        with open(CONFIG_PATH) as f:
            fresh = json.load(f)
        if fresh.get("token") != cfg.get("token"):
            log.info("Config changed — reloading")
            return fresh
    except Exception:
        pass
    return cfg


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--probe-mount":
        probe_single_mount(sys.argv[2])
        sys.exit(0)

    log.info(f"═══ Server Monitor Agent v{AGENT_VERSION} starting (psutil={'yes' if _HAS_PSUTIL else 'stdlib'}, requests={'yes' if _HAS_REQUESTS else 'stdlib'}) ═══")
    cfg = load_config()
    log.info(f"Central: {cfg['central_url']}")
    if not cfg.get("agent_id"):
        retry = 0
        while not register(cfg):
            retry += 1
            wait = min(30 * retry, 300)
            log.info(f"Retry in {wait}s")
            time.sleep(wait)
        cfg = load_config()
    log.info(f"Agent ID: {cfg['agent_id']}")
    interval = max(5, int(cfg.get("poll_interval", 30)))
    push_count = 0

    # Immediate OTA check on startup
    poll_config(cfg, check_ota=True)

    while True:
        try:
            push_metrics(cfg)
            push_count += 1
            if push_count % 2 == 0:
                ni = poll_config(cfg, check_ota=True)
                if ni and ni != interval:
                    log.info(f"Interval {interval}s -> {ni}s")
                    interval = max(5, ni)
                    cfg["poll_interval"] = interval
                    save_config(cfg)
            heartbeat(cfg)
            cfg = reload_config_if_changed(cfg)

            # Sleep in 5s slices so pending interactive commands execute within <= 5s
            slept = 0
            while slept < interval:
                poll_pending_commands(cfg)
                step = min(5, interval - slept)
                time.sleep(step)
                slept += step
        except KeyboardInterrupt:
            sys.exit(0)
        except Exception as e:
            log.error(f"Loop error: {e}")
            time.sleep(5)


if __name__ == "__main__":
    main()
