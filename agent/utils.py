import subprocess, socket
from datetime import datetime

def now_iso():
    return datetime.utcnow().isoformat()

def hostname():
    return socket.gethostname()

def run_cmd(cmd, timeout=10):
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
        return p.stdout.strip() if p.returncode == 0 else None
    except Exception:
        return None

def cpu_usage():
    out = run_cmd(r"top -bn1 | awk '/Cpu\(s\)/{print 100-$8}'")
    try:
        return round(float(out), 1) if out else None
    except:
        return None

def memory_usage():
    out = run_cmd("free -b | awk '/Mem:/ {print $2,$3,$4,$5,$6,$7}'")
    if not out:
        return None
    try:
        total, used, free, shared, buffers, cached = map(int, out.split())
        pct = round((used / total) * 100, 1) if total else 0
        return {
            "total": total,
            "used": used,
            "free": free,
            "shared": shared,
            "buffers": buffers,
            "cached": cached,
            "usage_percent": pct,
        }
    except:
        return None

def storage_usage():
    out = run_cmd("df -B1 -x tmpfs -x devtmpfs")
    if not out:
        return []
    items = []
    for line in out.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 6:
            try:
                total = int(parts[1])
                used = int(parts[2])
                avail = int(parts[3])
                pct = float(parts[4].strip("%"))
                items.append({
                    "filesystem": parts[0],
                    "size": total,
                    "used": used,
                    "available": avail,
                    "percent": pct,
                    "mountpoint": parts[5],
                    "status": "critical" if pct >= 95 else "warning" if pct >= 80 else "normal",
                })
            except:
                pass
    return items

def uptime_info():
    up = run_cmd("uptime -p")
    boot = run_cmd("uptime -s")
    return {"uptime_human": up or "unknown", "boot_time": boot or "unknown"}

def load_average():
    out = run_cmd("cat /proc/loadavg")
    if not out:
        return None
    p = out.split()
    try:
        return {
            "load_1min": float(p[0]),
            "load_5min": float(p[1]),
            "load_15min": float(p[2]),
            "running_processes": int(p[3].split("/")[0]),
            "total_processes": int(p[3].split("/")[1]),
        }
    except:
        return None

def network_stats():
    out = run_cmd("cat /proc/net/dev | tail -n +3")
    interfaces = []
    if out:
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 17:
                iface = parts[0].rstrip(":")
                if iface == "lo":
                    continue
                interfaces.append({
                    "interface": iface,
                    "rx_bytes": int(parts[1]),
                    "rx_packets": int(parts[2]),
                    "tx_bytes": int(parts[9]),
                    "tx_packets": int(parts[10]),
                })
    return interfaces

def who_sessions():
    out = run_cmd("who")
    sessions = []
    if out:
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 5:
                sessions.append({
                    "user": parts[0],
                    "tty": parts[1],
                    "date": " ".join(parts[2:5]),
                })
    return sessions

def ssh_connections():
    out = run_cmd("ss -tnp | grep ':22 '")
    return out.splitlines() if out else []

def running_services():
    out = run_cmd("systemctl list-units --type=service --state=running --no-legend --no-pager | awk '{print $1}'")
    return out.splitlines() if out else []

def failed_services():
    out = run_cmd("systemctl list-units --type=service --state=failed --no-legend --no-pager | awk '{print $1}'")
    return out.splitlines() if out else []

def top_cpu_processes(limit=5):
    out = run_cmd(f"ps aux --sort=-%cpu | head -n {limit + 1} | tail -n {limit}")
    procs = []
    if out:
        for line in out.splitlines():
            parts = line.split(None, 10)
            if len(parts) >= 11:
                try:
                    procs.append({
                        "user": parts[0],
                        "pid": parts[1],
                        "cpu": float(parts[2]),
                        "mem": float(parts[3]),
                        "command": parts[10][:80],
                    })
                except:
                    pass
    return procs

def top_mem_processes(limit=5):
    out = run_cmd(f"ps aux --sort=-%mem | head -n {limit + 1} | tail -n {limit}")
    procs = []
    if out:
        for line in out.splitlines():
            parts = line.split(None, 10)
            if len(parts) >= 11:
                try:
                    procs.append({
                        "user": parts[0],
                        "pid": parts[1],
                        "cpu": float(parts[2]),
                        "mem": float(parts[3]),
                        "command": parts[10][:80],
                    })
                except:
                    pass
    return procs

def installed_packages():
    out = run_cmd("dpkg -l 2>/dev/null | awk 'NR>5 {print $2, $3}' | head -n 50")
    return out.splitlines() if out else []

def collect_metrics():
    return {
        "timestamp": now_iso(),
        "hostname": hostname(),
        "cpu": cpu_usage(),
        "memory": memory_usage(),
        "storage": storage_usage(),
        "uptime": uptime_info(),
        "load_average": load_average(),
        "network": network_stats(),
        "who_sessions": who_sessions(),
        "ssh_connections": ssh_connections(),
        "running_services": running_services(),
        "failed_services": failed_services(),
        "top_cpu_processes": top_cpu_processes(),
        "top_mem_processes": top_mem_processes(),
        "installed_packages": installed_packages(),
    }