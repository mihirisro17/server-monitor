#!/usr/bin/env bash
set -euo pipefail

# install.sh — Deploy Server Monitor Agent to a remote Linux host via SSH
# Usage: ./install.sh <ssh_user> <host_ip> <central_url> <token> [poll_interval]

if [ "$#" -lt 4 ]; then
  echo "Usage: $0 <ssh_user> <host_ip> <central_url> <token> [poll_interval]"
  exit 1
fi

SSH_USER="$1"
HOST="$2"
CENTRAL_URL="${3%/}"
TOKEN="$4"
INTERVAL="${5:-30}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if [ -f "$ROOT_DIR/agent.py" ]; then
  AGENT_SRC="$ROOT_DIR/agent.py"
elif [ -f "$SCRIPT_DIR/agent.py" ]; then
  AGENT_SRC="$SCRIPT_DIR/agent.py"
else
  echo "ERROR: agent.py not found in $ROOT_DIR or $SCRIPT_DIR"
  exit 1
fi

SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ConnectTimeout=10)
if [ -n "${SSHPASS:-}" ]; then
  SSH_CMD=(sshpass -e ssh "${SSH_OPTS[@]}" "${SSH_USER}@${HOST}")
  SCP_CMD=(sshpass -e scp "${SSH_OPTS[@]}")
else
  SSH_CMD=(ssh "${SSH_OPTS[@]}" "${SSH_USER}@${HOST}")
  SCP_CMD=(scp "${SSH_OPTS[@]}")
fi

run_remote_sudo() {
  local cmd="$1"
  if [ -n "${SUDO_PASS:-}" ]; then
    "${SSH_CMD[@]}" "printf '%s\n' $(printf '%q' "$SUDO_PASS") | sudo -S -p '' bash -c $(printf '%q' "$cmd")"
  else
    "${SSH_CMD[@]}" "sudo bash -c $(printf '%q' "$cmd")"
  fi
}

echo "[1/5] Checking SSH connectivity to ${SSH_USER}@${HOST}..."
if ! "${SSH_CMD[@]}" "echo ok" >/dev/null; then
  echo "ERROR: Could not connect to ${SSH_USER}@${HOST}"
  exit 1
fi
echo "✓ SSH connection established"

echo "[2/5] Uploading agent.py to /tmp/server-monitor-agent.py..."
"${SCP_CMD[@]}" "$AGENT_SRC" "${SSH_USER}@${HOST}:/tmp/server-monitor-agent.py"
echo "✓ Uploaded agent.py"

echo "[3/5] Checking Python environment on ${HOST}..."
run_remote_sudo "
set -e
if ! command -v python3 >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq -o Acquire::http::Timeout=5 -o Acquire::Retries=1 && apt-get install -y -qq python3
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q python3
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q python3
  fi
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo 'ERROR: python3 is required on ${HOST} and could not be installed.'
  exit 1
fi

if ! python3 -c 'import psutil, requests' 2>/dev/null; then
  set +e
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq -o Acquire::http::Timeout=5 -o Acquire::Retries=1 >/dev/null 2>&1 && \
      apt-get install -y -qq python3-psutil python3-requests >/dev/null 2>&1
  fi
  if ! python3 -c 'import psutil, requests' 2>/dev/null && command -v pip3 >/dev/null 2>&1; then
    pip3 install --quiet --timeout 5 --retries 1 --break-system-packages psutil requests >/dev/null 2>&1 || \
      pip3 install --quiet --timeout 5 --retries 1 psutil requests >/dev/null 2>&1
  fi
  set -e
fi

python3 -c 'import json, urllib.request, os, subprocess, socket' >/dev/null 2>&1
if python3 -c 'import psutil, requests' 2>/dev/null; then
  echo '✓ Python dependencies (psutil, requests) ready'
else
  echo '⚠ Offline/no-DNS server detected — using built-in Python stdlib collector in agent.py'
fi
"
echo "✓ Python runtime ready"

echo "[4/5] Configuring /etc/monitor-agent/config.json and /opt/server-agent/agent.py..."
FALLBACK_JSON=$(python3 - "${FALLBACK_URLS:-}" <<'PY'
import json, sys
urls = [u.strip().rstrip("/") for u in sys.argv[1].split(",") if u.strip()]
print(json.dumps(urls))
PY
)
CONFIG_JSON=$(cat <<EOF
{
  "central_url": "${CENTRAL_URL}",
  "fallback_urls": ${FALLBACK_JSON},
  "token": "${TOKEN}",
  "poll_interval": ${INTERVAL}
}
EOF
)

run_remote_sudo "
set -e
mkdir -p /opt/server-agent /etc/monitor-agent /var/lib/monitor-agent
mv /tmp/server-monitor-agent.py /opt/server-agent/agent.py
chmod 755 /opt/server-agent/agent.py

cat > /etc/monitor-agent/config.json <<'CFG_EOF'
${CONFIG_JSON}
CFG_EOF
chmod 600 /etc/monitor-agent/config.json

cat > /etc/systemd/system/monitor-agent.service <<'SVC_EOF'
[Unit]
Description=Server Monitor Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/server-agent
Environment=AGENT_CONFIG=/etc/monitor-agent/config.json
ExecStart=/usr/bin/python3 /opt/server-agent/agent.py
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
SVC_EOF
"
echo "✓ Configuration and systemd unit installed"

echo "[5/5] Starting monitor-agent service..."
run_remote_sudo "
set -e
if systemctl list-unit-files | grep -q '^server-agent.service'; then
  systemctl stop server-agent 2>/dev/null || true
  systemctl disable server-agent 2>/dev/null || true
fi
systemctl daemon-reload
systemctl enable monitor-agent
systemctl restart monitor-agent
sleep 2
if ! systemctl is-active --quiet monitor-agent; then
  echo 'ERROR: monitor-agent failed to stay active:'
  journalctl -u monitor-agent -n 15 --no-pager || true
  exit 1
fi
"
echo "✓ monitor-agent service is active and running"
