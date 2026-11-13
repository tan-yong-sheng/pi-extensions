#!/usr/bin/env bash
# status.sh — Check fleet health: SSH reachability, Magpie provider, agent routing.
#
# Runs on the CONTROL machine. Reads targets from vms.txt or arguments.
#
# Usage:
#   ./status.sh                  # all hosts in vms.txt
#   ./status.sh <ssh-host>...    # specific hosts
#   ./status.sh --all            # same as no args
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/vms.txt
#   Override: VMS_FILE=/path/to/vms.txt ./status.sh
#
# Output: one line per host with status, plus a summary.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"
TARGETS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --all|-h|--help)
      if [ "$1" = "--help" ] || [ "$1" = "-h" ]; then
        grep '^# ' "$0" | cut -c 3-
        exit 0
      fi
      shift
      ;;
    *) TARGETS+=("$1"); shift ;;
  esac
done

# Default: read vms.txt or parse ssh_config Host entries
if [ ${#TARGETS[@]} -eq 0 ]; then
  if [ -f "$VMS_FILE" ]; then
    while IFS= read -r line; do
      line="${line%%#*}"; line="$(echo "$line" | xargs)"
      [ -n "$line" ] && TARGETS+=("$line")
    done < "$VMS_FILE"
  elif [ -f "$SSH_CONFIG_FILE" ]; then
    while IFS= read -r line; do
      case "$line" in
        Host\ *|host\ *)
          for h in ${line#*[Hh][Oo][Ss][Tt] }; do
            [ "$h" != "*" ] && [[ "$h" != *"*"* ]] && TARGETS+=("$h")
          done ;;
      esac
    done < "$SSH_CONFIG_FILE"
  else
    echo "No targets. Create $SSH_CONFIG_FILE, $VMS_FILE, or pass hosts as arguments." >&2
    exit 1
  fi
fi

if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "No targets configured." >&2
  exit 1
fi

echo "============================================================"
echo "  Fleet Status — $(date '+%Y-%m-%d %H:%M:%S')"
echo "============================================================"
printf "%-20s %-10s %-10s %-10s %-10s\n" "HOST" "SSH" "MAGPIE" "PROVIDER" "AGENTS"
printf "%-20s %-10s %-10s %-10s %-10s\n" "--------------------" "----------" "----------" "----------" "----------"

ONLINE=0
OFFLINE=0

SSH_OPTS=()
if [ -f "$SSH_CONFIG_FILE" ]; then
  SSH_OPTS=(-F "$SSH_CONFIG_FILE")
fi
parse_target() {
  local raw="$1" port="" suffix=""
  SSH_OPTS=()
  if [ -f "$SSH_CONFIG_FILE" ]; then
    SSH_OPTS=(-F "$SSH_CONFIG_FILE")
  fi
  case "$raw" in
    *@*:*)
      suffix="${raw##*:}"
      if [[ "$suffix" =~ ^[0-9]+$ ]]; then port="$suffix"; raw="${raw%:*}"; fi ;;
    *:*)
      suffix="${raw##*:}"
      if [[ "$suffix" =~ ^[0-9]+$ ]]; then port="$suffix"; raw="${raw%:*}"; fi ;;
  esac
  if [ -n "$port" ]; then SSH_OPTS+=(-p "$port"); fi
  TARGET_HOST="$raw"
}

for host in "${TARGETS[@]}"; do
  parse_target "$host"
  host="$TARGET_HOST"
  # SSH check
  if ! ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=5 "$TARGET_HOST" 'echo ok' >/dev/null 2>&1; then
    printf "%-20s %-10s %-10s %-10s %-10s\n" "$host" "DOWN" "-" "-" "-"
    OFFLINE=$((OFFLINE + 1))
    continue
  fi

  # Magpie + provider check
  remote_status="$(ssh "${SSH_OPTS[@]}" -o BatchMode=yes "$TARGET_HOST" '
    command -v magpie >/dev/null 2>&1 || { echo "NO_MAGPIE"; exit 0; }
    magpie provider test hub >/dev/null 2>&1 && echo "PROVIDER_OK" || echo "PROVIDER_FAIL"
  ' 2>/dev/null || echo "SSH_FAIL")"

  case "$remote_status" in
    PROVIDER_OK)    magpie_st="OK"; prov_st="OK" ;;
    PROVIDER_FAIL)  magpie_st="OK"; prov_st="FAIL" ;;
    NO_MAGPIE)      magpie_st="MISSING"; prov_st="-" ;;
    *)              magpie_st="?"; prov_st="?" ;;
  esac

  # Agent routing check (count agents with hub/ models)
  agents_st="$(ssh "${SSH_OPTS[@]}" -o BatchMode=yes "$TARGET_HOST" '
    magpie ls 2>/dev/null | grep -c "hub/" || echo "0"
  ' 2>/dev/null | tr -d '[:space:]')"
  agents_st="${agents_st:-0}"

  printf "%-20s %-10s %-10s %-10s %-10s\n" "$host" "UP" "$magpie_st" "$prov_st" "$agents_st"
  ONLINE=$((ONLINE + 1))
done

echo "============================================================"
echo "  $ONLINE online, $OFFLINE offline, ${#TARGETS[@]} total"
echo "============================================================"
