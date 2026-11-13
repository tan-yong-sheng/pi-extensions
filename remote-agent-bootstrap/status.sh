#!/usr/bin/env bash
# status.sh — Check fleet health: SSH, Magpie, T3, daemons, agent routing.
#
# Runs on the CONTROL machine. Reads targets from vms.txt/ssh_config or args.
#
# Usage:
#   ./status.sh                  # all hosts in vms.txt or ssh_config
#   ./status.sh <ssh-host>...    # specific hosts
#   ./status.sh --all            # same as no args
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config or vms.txt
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
printf "%-18s %-8s %-9s %-9s %-8s %-9s %-8s\n" "HOST" "SSH" "MAGPIE" "PROVIDER" "T3" "MGPDMN" "AGENTS"
printf "%-18s %-8s %-9s %-9s %-8s %-9s %-8s\n" "------------------" "--------" "---------" "---------" "--------" "---------" "--------"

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

# The remote probe: one SSH round trip reports magpie, the hub provider, the
# T3 CLI, the Magpie daemon, and how many agents route through the hub.
# Fields are pipe-separated so a value can never contain the delimiter.
probe_remote() {
  ssh "${SSH_OPTS[@]}" -o BatchMode=yes "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

if ! command -v magpie >/dev/null 2>&1; then
  echo "NO_MAGPIE"
  exit 0
fi

if magpie provider test hub >/dev/null 2>&1; then prov="PROVIDER_OK"; else prov="PROVIDER_FAIL"; fi
if command -v t3 >/dev/null 2>&1; then t3_st="OK"; else t3_st="MISSING"; fi
if magpie daemon status >/dev/null 2>&1; then dmn_st="OK"; else dmn_st="DOWN"; fi
agents="$(magpie ls 2>/dev/null | grep -c 'hub/' || echo 0)"

echo "$prov|$t3_st|$dmn_st|$(printf '%s' "$agents" | tr -d '[:space:]')"
REMOTE_EOF
}

for host in "${TARGETS[@]}"; do
  parse_target "$host"
  host="$TARGET_HOST"
  # SSH check
  if ! ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=5 "$TARGET_HOST" 'echo ok' >/dev/null 2>&1; then
    printf "%-18s %-8s %-9s %-9s %-8s %-9s %-8s\n" "$host" "DOWN" "-" "-" "-" "-" "-"
    OFFLINE=$((OFFLINE + 1))
    continue
  fi

  remote_status="$(probe_remote 2>/dev/null || echo "SSH_FAIL")"

  case "$remote_status" in
    NO_MAGPIE)
      magpie_st="MISSING"; prov_st="-"; t3_st="-"; dmn_st="-"; agents="-" ;;
    *\|*)
      IFS='|' read -r prov t3_st dmn_st agents <<< "$remote_status"
      magpie_st="OK"
      case "$prov" in
        PROVIDER_OK)   prov_st="OK" ;;
        PROVIDER_FAIL) prov_st="FAIL" ;;
        *)             prov_st="?" ;;
      esac
      ;;
    *)
      magpie_st="?"; prov_st="?"; t3_st="?"; dmn_st="?"; agents="?" ;;
  esac

  printf "%-18s %-8s %-9s %-9s %-8s %-9s %-8s\n" "$host" "UP" "$magpie_st" "$prov_st" "$t3_st" "$dmn_st" "$agents"
  ONLINE=$((ONLINE + 1))
done

echo "============================================================"
echo "  $ONLINE online, $OFFLINE offline, ${#TARGETS[@]} total"
echo "============================================================"
