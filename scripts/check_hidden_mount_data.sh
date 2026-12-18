#!/usr/bin/env bash
# check_hidden_mount_data.sh
# Inspects /etc/fstab mount point directories BEFORE/UNDER active mounts using a
# read-only bind mount of / (mount --bind + remount,ro,bind) to detect hidden files
# consuming local disk space underneath mounted filesystems or non-empty dirs before mount.
# Always verifies clean umount (unbind) on exit.

set -u

FSTAB_PATH="/etc/fstab"
TEMP_BASE="/mnt"
TEMP_ROOT=""
SUB_BIND=""
INCLUDE_LOCAL=0
TARGET_MP=""

usage() {
  cat <<'EOF'
Usage: sudo check_hidden_mount_data.sh [OPTIONS]

Options:
  --fstab PATH        Path to fstab file (default: /etc/fstab)
  --mount-point MP    Check only a specific mount point from fstab
  --all               Include local partition fstab entries too (default: network mounts)
  --temp-base DIR     Base directory for temporary bind mount (default: /mnt)
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fstab)
      FSTAB_PATH="${2:-/etc/fstab}"; shift 2 ;;
    --mount-point)
      TARGET_MP="${2:-}"; shift 2 ;;
    --all)
      INCLUDE_LOCAL=1; shift ;;
    --temp-base)
      TEMP_BASE="${2:-/mnt}"; shift 2 ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "[ERROR] Must run as root (use: sudo $0 $*)" >&2
  exit 1
fi

if [[ ! -f "$FSTAB_PATH" ]]; then
  echo "[ERROR] fstab file not found: $FSTAB_PATH" >&2
  exit 1
fi

is_mounted_exact() {
  local mp="$1"
  awk -v target="$mp" '$2 == target { found=1; exit 0 } END { exit !found }' /proc/mounts 2>/dev/null
}

cleanup() {
  local rc=$?
  echo ""
  echo "=== Verifying Unbind / Cleanup ==="
  if [[ -n "$SUB_BIND" ]]; then
    if mountpoint -q "$SUB_BIND" 2>/dev/null || is_mounted_exact "$SUB_BIND"; then
      umount "$SUB_BIND" 2>/dev/null || umount -l "$SUB_BIND" 2>/dev/null || true
    fi
    if mountpoint -q "$SUB_BIND" 2>/dev/null || is_mounted_exact "$SUB_BIND"; then
      echo "[WARN] Sub bind mount still mounted: $SUB_BIND" >&2
    else
      rmdir "$SUB_BIND" 2>/dev/null || true
      echo "[UNBIND OK] Verified unmounted & removed: $SUB_BIND"
    fi
  fi

  if [[ -n "$TEMP_ROOT" ]]; then
    if mountpoint -q "$TEMP_ROOT" 2>/dev/null || is_mounted_exact "$TEMP_ROOT"; then
      if ! umount "$TEMP_ROOT" 2>/dev/null; then
        umount -l "$TEMP_ROOT" 2>/dev/null || true
      fi
    fi
    if mountpoint -q "$TEMP_ROOT" 2>/dev/null || is_mounted_exact "$TEMP_ROOT"; then
      echo "[ERROR] CRITICAL: Failed to unbind $TEMP_ROOT — please check manually with 'mount | grep $TEMP_ROOT'" >&2
      exit 1
    else
      rmdir "$TEMP_ROOT" 2>/dev/null || true
      echo "[UNBIND OK] Verified unmounted & removed: $TEMP_ROOT (confirming via 'mount | grep' returns empty)"
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM HUP

TEMP_ROOT="${TEMP_BASE%/}/.temp_root_inspect_$$"
if [[ -e "$TEMP_ROOT" ]]; then
  echo "[ERROR] Temp path already exists: $TEMP_ROOT" >&2
  exit 1
fi
mkdir -p "$TEMP_ROOT"

echo "=== Creating Read-Only Bind Mount of / ==="
if ! mount --bind / "$TEMP_ROOT"; then
  echo "[ERROR] Failed: mount --bind / $TEMP_ROOT" >&2
  exit 1
fi
if ! mount -o remount,ro,bind "$TEMP_ROOT"; then
  echo "[WARN] remount,ro,bind did not apply; proceeding read-only inspection carefully"
fi
echo "[BIND OK] / bound read-only at $TEMP_ROOT"
echo ""

decode_octal() {
  printf '%b' "${1//\\0/\\0}" | sed 's/\\040/ /g; s/\\011/\t/g; s/\\134/\\/g'
}

total_checked=0
hidden_under_mounted=0
nonempty_unmounted=0
clean_count=0
missing_dir_count=0

printf "%-38s %-34s %-10s %-11s %-12s %s\n" "MOUNT_POINT" "SOURCE_DEVICE" "FSTYPE" "LIVE_STATE" "HIDDEN_DU" "STATUS_&_ITEMS"
printf "%-38s %-34s %-10s %-11s %-12s %s\n" "--------------------------------------" "----------------------------------" "----------" "-----------" "------------" "------------------------------------"

while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
  line="${raw_line%%#*}"
  line="$(echo "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  [[ -z "$line" ]] && continue

  read -r dev_raw mp_raw fstype opts _rest <<<"$line"
  [[ -z "${dev_raw:-}" || -z "${mp_raw:-}" || -z "${fstype:-}" ]] && continue

  dev="$(decode_octal "$dev_raw")"
  mp="$(decode_octal "$mp_raw")"
  mp="${mp%/}"
  [[ -z "$mp" ]] && mp="/"

  fs_lc="$(echo "$fstype" | tr '[:upper:]' '[:lower:]')"
  case "$fs_lc" in
    swap|proc|sysfs|devpts|tmpfs|devtmpfs|cgroup|cgroup2|pstore|efivarfs|autofs) continue ;;
  esac
  [[ "$mp" == "/" || "$mp" == "none" || "$mp" == "swap" ]] && continue
  if [[ ",${opts:-}," == *",noauto,"* ]]; then
    continue
  fi

  is_net=0
  case "$fs_lc" in
    nfs|nfs4|cifs|smbfs|smb3|glusterfs|ceph|lustre|fuse.sshfs|sshfs|davfs|ncpfs) is_net=1 ;;
  esac
  if [[ "$dev" == *:* || "$dev" == //* || ",${opts:-}," == *"_netdev"* ]]; then
    is_net=1
  fi
  if [[ $INCLUDE_LOCAL -eq 0 && $is_net -eq 0 ]]; then
    continue
  fi
  if [[ -n "$TARGET_MP" && "$mp" != "${TARGET_MP%/}" ]]; then
    continue
  fi

  total_checked=$((total_checked + 1))

  # Live mount status in /proc/mounts
  if awk -v target="$mp" '$2 == target { found=1; exit 0 } END { exit !found }' /proc/mounts; then
    live_state="MOUNTED"
  else
    live_state="UNMOUNTED"
  fi

  # Determine underlying inspect path: use TEMP_ROOT directly if parent resides on /,
  # otherwise bind-mount the parent local partition read-only so separate /home or /var mounts are inspected accurately.
  inspect_path=""
  if [[ -d "${TEMP_ROOT}${mp}" ]]; then
    inspect_path="${TEMP_ROOT}${mp}"
  else
    parent_dir="$(dirname "$mp")"
    while [[ "$parent_dir" != "/" && ! -d "$parent_dir" ]]; do
      parent_dir="$(dirname "$parent_dir")"
    done
    local_root="/"
    if [[ -d "$parent_dir" ]]; then
      local_root="$(df -P "$parent_dir" 2>/dev/null | awk 'NR==2 {print $6}')"
    fi
    if [[ -n "$local_root" && "$local_root" != "/" && "$local_root" != "$mp" ]]; then
      SUB_BIND="${TEMP_BASE%/}/.temp_sub_inspect_$$"
      mkdir -p "$SUB_BIND"
      if mount --bind "$local_root" "$SUB_BIND" 2>/dev/null; then
        mount -o remount,ro,bind "$SUB_BIND" 2>/dev/null || true
        rel_sub="${mp#"$local_root"}"
        [[ -d "${SUB_BIND}${rel_sub}" ]] && inspect_path="${SUB_BIND}${rel_sub}"
      fi
    fi
  fi

  if [[ -z "$inspect_path" || ! -d "$inspect_path" ]]; then
    missing_dir_count=$((missing_dir_count + 1))
    printf "%-38s %-34s %-10s %-11s %-12s %s\n" "$mp" "${dev:0:34}" "$fstype" "$live_state" "—" "DIR_MISSING (no underlying dir)"
    if [[ -n "$SUB_BIND" ]]; then
      umount "$SUB_BIND" 2>/dev/null || umount -l "$SUB_BIND" 2>/dev/null || true
      rmdir "$SUB_BIND" 2>/dev/null || true
      SUB_BIND=""
    fi
    continue
  fi

  item_count="$(find "$inspect_path" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
  if [[ "${item_count:-0}" -eq 0 ]]; then
    clean_count=$((clean_count + 1))
    printf "%-38s %-34s %-10s %-11s %-12s %s\n" "$mp" "${dev:0:34}" "$fstype" "$live_state" "0B" "CLEAN (empty)"
  else
    du_size="$(timeout 8s du -sh "$inspect_path" 2>/dev/null | awk '{print $1}')"
    [[ -z "$du_size" ]] && du_size="N/A"
    sample_items="$(ls -A "$inspect_path" 2>/dev/null | head -n 6 | paste -sd ',' -)"
    if [[ "$live_state" == "MOUNTED" ]]; then
      hidden_under_mounted=$((hidden_under_mounted + 1))
      flag="HIDDEN_DATA_UNDER_MOUNT"
    else
      nonempty_unmounted=$((nonempty_unmounted + 1))
      flag="NON_EMPTY_BEFORE_MOUNT"
    fi
    printf "%-38s %-34s %-10s %-11s %-12s %s (%s item(s): %s)\n" \
      "$mp" "${dev:0:34}" "$fstype" "$live_state" "$du_size" "$flag" "$item_count" "$sample_items"
  fi

  if [[ -n "$SUB_BIND" ]]; then
    umount "$SUB_BIND" 2>/dev/null || umount -l "$SUB_BIND" 2>/dev/null || true
    rmdir "$SUB_BIND" 2>/dev/null || true
    SUB_BIND=""
  fi
done < "$FSTAB_PATH"

echo ""
echo "=== Summary ==="
echo "Total fstab entries checked : $total_checked"
echo "Clean (empty underlying dir): $clean_count"
echo "Missing local dir           : $missing_dir_count"
echo "Hidden data under MOUNTED   : $hidden_under_mounted"
echo "Non-empty while UNMOUNTED   : $nonempty_unmounted"
