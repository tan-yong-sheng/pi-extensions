#!/usr/bin/env bash
# status.sh — Check fleet health from the control machine.
#
# Usage:
#   ./status.sh                         # compact overview for all hosts
#   ./status.sh <host>...               # compact overview for specific hosts
#   ./status.sh magpie [host...]        # magpie drill-down (provider/daemon/agents/sync)
#   ./status.sh tailscale [host...]     # tailscale drill-down
#   ./status.sh t3 [host...]            # t3 drill-down
#   ./status.sh --all                   # all hosts in vms.txt or ssh_config
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config or vms.txt
#   Override: SSH_CONFIG_FILE=... VMS_FILE=... ./status.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"
MODE="overview"
SERVICE=""
TARGETS=()

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --all)
      shift
      ;;
    magpie|tailscale|t3)
      MODE="service"
      SERVICE="$1"
      shift
      TARGETS+=("$@")
      break
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      TARGETS+=("$1")
      shift
      ;;
  esac
done

load_targets() {
  if [ ${#TARGETS[@]} -ne 0 ]; then
    return
  fi
  if [ -r "$VMS_FILE" ]; then
    while IFS= read -r line; do
      line="${line%%#*}"; line="$(echo "$line" | xargs)"
      [ -n "$line" ] && TARGETS+=("$line")
    done < "$VMS_FILE"
  elif [ -r "$SSH_CONFIG_FILE" ]; then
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
}

load_targets
if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "No targets configured." >&2
  exit 1
fi

SSH_BASE_OPTS=()
if [ -r "$SSH_CONFIG_FILE" ]; then
  SSH_BASE_OPTS=(-F "$SSH_CONFIG_FILE")
fi

parse_target() {
  local raw="$1" port="" suffix=""
  SSH_OPTS=("${SSH_BASE_OPTS[@]}")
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
  DISPLAY_HOST="$raw"
}

ssh_ok() {
  ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=5 "$TARGET_HOST" 'echo ok' >/dev/null 2>&1
}

probe_remote() {
  local mode="$1"
  ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=10 "$TARGET_HOST" "bash -s -- '$mode'" <<'REMOTE_EOF'
set -euo pipefail
mode="${1:-overview}"
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

safe() { printf '%s' "${1:-}" | tr '\n\r\t|' '    ' | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//'; }

magpie_present=0
if command -v magpie >/dev/null 2>&1; then magpie_present=1; fi
t3_present=0
if command -v t3 >/dev/null 2>&1; then t3_present=1; fi
ts_present=0
if command -v tailscale >/dev/null 2>&1; then ts_present=1; fi

prov="MISSING"; daemon="MISSING"; agents="0"; magpie_ver=""; sync_sig=""
if [ "$magpie_present" -eq 1 ]; then
  magpie_ver="$(safe "$(magpie --version 2>/dev/null | head -1)")"
  if magpie provider test hub >/dev/null 2>&1; then prov="OK"; else prov="FAIL"; fi
  if magpie daemon status >/dev/null 2>&1; then daemon="OK"; else daemon="DOWN"; fi
  agents="$(magpie ls 2>/dev/null | grep -c 'hub/' || echo 0)"
  agents="$(printf '%s' "$agents" | tr -d '[:space:]')"
  sync_sig="$(magpie library status 2>&1 | head -1 || true)"
  if [ -z "$sync_sig" ]; then sync_sig="$(magpie daemon status 2>&1 | head -1 || true)"; fi
  sync_sig="$(safe "$sync_sig")"
fi

t3_ver=""; t3_svc=""; t3_mode=""
if [ "$t3_present" -eq 1 ]; then
  t3_ver="$(safe "$(t3 --version 2>/dev/null | head -1)")"
  # Check for running T3 process (daemon or GUI)
  if pgrep -f 't3 serve' >/dev/null 2>&1; then
    t3_svc="active"
  elif pgrep -x t3 >/dev/null 2>&1; then
    t3_svc="active"
  else
    t3_svc="inactive"
  fi
  # Detect mode: daemon (no GUI) vs GUI
  if [ "$t3_svc" = "active" ]; then
    if pgrep -f 't3 serve' >/dev/null 2>&1; then
      t3_mode="daemon"
    elif pgrep -x t3 >/dev/null 2>&1 && ! pgrep -f 't3 serve' >/dev/null 2>&1; then
      # T3 running but not 't3 serve' -> likely GUI mode
      t3_mode="gui"
    else
      t3_mode="unknown"
    fi
  else
    t3_mode="-"
  fi
fi

ts_state=""; ts_ip=""; ts_ver=""
if [ "$ts_present" -eq 1 ]; then
  ts_ver="$(safe "$(tailscale version 2>/dev/null | head -1)")"
  ts_ip="$(safe "$(tailscale ip -4 2>/dev/null | head -1)")"
  if command -v python3 >/dev/null 2>&1; then
    ts_state="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(d.get("BackendState",""))
except Exception:
  pass' 2>/dev/null || true)"
  fi
  if [ -z "$ts_state" ]; then
    ts_state="$(tailscale status --peers=false 2>&1 | head -1 || true)"
  fi
  ts_state="$(safe "$ts_state")"
fi

case "$mode" in
  overview)
    magpie_col="MISSING"
    if [ "$magpie_present" -eq 1 ]; then
      if [ "$prov" = "OK" ] && [ "$daemon" = "OK" ]; then magpie_col="OK"; else magpie_col="FAIL"; fi
    fi
    t3_col="MISSING"; [ "$t3_present" -eq 1 ] && t3_col="OK"
    ts_col="MISSING"
    if [ "$ts_present" -eq 1 ]; then
      case "$ts_state" in
        Running|Connected|active|"" ) ts_col="OK" ;;
        *NeedsLogin*|*Stopped*|*Logged* ) ts_col="AUTH" ;;
        * ) ts_col="OK" ;;
      esac
    fi
    echo "$magpie_col|$t3_col|$ts_col"
    ;;
  magpie)
    echo "$magpie_present|$prov|$daemon|${agents:-0}|$magpie_ver|$sync_sig"
    ;;
  tailscale)
    echo "$ts_present|$ts_state|$ts_ip|$ts_ver"
    ;;
  t3)
    echo "$t3_present|$t3_ver|$t3_svc|$t3_mode"
    ;;
  *)
    echo "UNKNOWN_MODE"
    ;;
esac
REMOTE_EOF
}

print_summary() {
  echo "============================================================"
  echo "  $ONLINE online, $OFFLINE offline, ${#TARGETS[@]} total"
  echo "============================================================"
}

ONLINE=0
OFFLINE=0

if [ "$MODE" = "overview" ]; then
  echo "============================================================"
  echo "  Fleet Status — $(date '+%Y-%m-%d %H:%M:%S')"
  echo "============================================================"
  printf "%-18s %-8s %-9s %-8s %-10s\n" "HOST" "SSH" "MAGPIE" "T3" "TAILSCALE"
  printf "%-18s %-8s %-9s %-8s %-10s\n" "------------------" "--------" "---------" "--------" "----------"
  for host in "${TARGETS[@]}"; do
    parse_target "$host"
    if ! ssh_ok; then
      printf "%-18s %-8s %-9s %-8s %-10s\n" "$DISPLAY_HOST" "DOWN" "-" "-" "-"
      OFFLINE=$((OFFLINE + 1))
      continue
    fi
    out="$(probe_remote overview 2>/dev/null || echo '?|?|?')"
    IFS='|' read -r magpie_col t3_col ts_col <<< "$out"
    printf "%-18s %-8s %-9s %-8s %-10s\n" "$DISPLAY_HOST" "UP" "${magpie_col:--}" "${t3_col:--}" "${ts_col:--}"
    ONLINE=$((ONLINE + 1))
  done
  print_summary
  echo "  Hint: ./status.sh magpie|tailscale|t3 [host...] for service details"
  echo "============================================================"
  exit 0
fi

echo "============================================================"
echo "  Service Status: $SERVICE — $(date '+%Y-%m-%d %H:%M:%S')"
echo "============================================================"

case "$SERVICE" in
  magpie)
    printf "%-18s %-9s %-9s %-8s %-24s %s\n" "HOST" "PROVIDER" "DAEMON" "AGENTS" "VERSION" "SYNC/MODEL"
    printf "%-18s %-9s %-9s %-8s %-24s %s\n" "------------------" "---------" "---------" "--------" "------------------------" "----------"
    for host in "${TARGETS[@]}"; do
      parse_target "$host"
      if ! ssh_ok; then
        printf "%-18s %-9s %-9s %-8s %-24s %s\n" "$DISPLAY_HOST" "-" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote magpie 2>/dev/null || echo '0|?|?|?|?|?')"
      IFS='|' read -r present prov daemon agents ver sync_sig <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-9s %-9s %-8s %-24s %s\n" "$DISPLAY_HOST" "MISSING" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-9s %-9s %-8s %-24s %s\n" "$DISPLAY_HOST" "${prov:--}" "${daemon:--}" "${agents:--}" "${ver:--}" "${sync_sig:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  tailscale)
    printf "%-18s %-10s %-16s %-20s %s\n" "HOST" "PRESENT" "TAILSCALE_IP" "STATE" "VERSION"
    printf "%-18s %-10s %-16s %-20s %s\n" "------------------" "----------" "----------------" "--------------------" "-------"
    for host in "${TARGETS[@]}"; do
      parse_target "$host"
      if ! ssh_ok; then
        printf "%-18s %-10s %-16s %-20s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote tailscale 2>/dev/null || echo '0|||')"
      IFS='|' read -r present state ip ver <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-16s %-20s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-10s %-16s %-20s %s\n" "$DISPLAY_HOST" "OK" "${ip:--}" "${state:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  t3)
    printf "%-18s %-10s %-12s %-8s %s\n" "HOST" "PRESENT" "SERVICE" "MODE" "VERSION"
    printf "%-18s %-10s %-12s %-8s %s\n" "------------------" "----------" "------------" "--------" "-------"
    for host in "${TARGETS[@]}"; do
      parse_target "$host"
      if ! ssh_ok; then
        printf "%-18s %-10s %-12s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote t3 2>/dev/null || echo '0||||')"
      IFS='|' read -r present ver svc mode <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-12s %-8s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-10s %-12s %-8s %s\n" "$DISPLAY_HOST" "OK" "${svc:--}" "${mode:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  *)
    echo "Unknown service: $SERVICE" >&2
    exit 1
    ;;
esac

print_summary
