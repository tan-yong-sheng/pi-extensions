#!/usr/bin/env bash
# t3-unpair.sh — Remove paired T3 Code environments. Symmetric to t3-pair.sh.
#
# Runs on the CONTROL machine. For each target it:
#   1. Tears down the REMOTE (if still reachable): stops the t3code service
#      and turns off its Tailscale Serve mapping.
#   2. Drops the LOCAL link: `t3 environment unlink <environment-id>`.
#
# The local link is the important half. Destroying a VM (e.g. via the
# Instabox API) removes the server but not the link record, so the operator's
# T3 Code keeps an environment that can never answer. Destroying the machine
# and forgetting the link are one operation.
#
# Idempotent: a remote that was already deleted is skipped, and the local
# link is still removed.
#
# Usage:
#   ./t3-unpair.sh                     Unpair every configured host
#   ./t3-unpair.sh instabox-1          Unpair one host
#   ./t3-unpair.sh --prune-dead        Unlink every unreachable/expired link
#   ./t3-unpair.sh --id <env-id>       Unlink one environment by id (local only)
#   ./t3-unpair.sh --dry-run           Print what would happen, change nothing
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config or vms.txt
#   Override: SSH_CONFIG_FILE=... VMS_FILE=... ./t3-unpair.sh
set -euo pipefail

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"

ENV_ID=""
PRUNE_DEAD=false
DRY_RUN=false
EXPLICIT_TARGETS=false
TARGETS=()

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)            TARGETS+=("${2:-}"); EXPLICIT_TARGETS=true; shift 2 ;;
    --host=*)          TARGETS+=("${1#*=}"); EXPLICIT_TARGETS=true; shift ;;
    --id)              ENV_ID="${2:-}"; shift 2 ;;
    --id=*)            ENV_ID="${1#*=}"; shift ;;
    --prune-dead)      PRUNE_DEAD=true; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    -h|--help)         usage; exit 0 ;;
    --)                shift; TARGETS+=("$@"); EXPLICIT_TARGETS=true; break ;;
    -*)                echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
    *)                 TARGETS+=("$1"); EXPLICIT_TARGETS=true; shift ;;
  esac
done

# ---------------------------------------------------------------------------
# Resolve targets: explicit hosts win, otherwise every configured host.
# ---------------------------------------------------------------------------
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
  fi
}

SSH_BASE_OPTS=(-o BatchMode=yes -o ConnectTimeout=10)
if [ -f "$SSH_CONFIG_FILE" ]; then
  SSH_BASE_OPTS=(-F "$SSH_CONFIG_FILE" "${SSH_BASE_OPTS[@]}")
fi

parse_target() {
  local raw="$1" suffix=""
  SSH_OPTS=("${SSH_BASE_OPTS[@]}")
  case "$raw" in
    *@*:*)
      suffix="${raw##*:}"
      if [[ "$suffix" =~ ^[0-9]+$ ]]; then
        SSH_OPTS+=(-p "$suffix"); raw="${raw%:*}"
      fi ;;
    *:*)
      suffix="${raw##*:}"
      if [[ "$suffix" =~ ^[0-9]+$ ]]; then
        SSH_OPTS+=(-p "$suffix"); raw="${raw%:*}"
      fi ;;
  esac
  TARGET_HOST="$raw"
  DISPLAY_HOST="$raw"
}

# ---------------------------------------------------------------------------
# Local T3 Code CLI
# ---------------------------------------------------------------------------
T3_CMD=""
if command -v t3 >/dev/null 2>&1; then
  T3_CMD="t3"
elif [ -x "$HOME/.local/bin/t3" ]; then
  T3_CMD="$HOME/.local/bin/t3"
fi

if [ -z "$T3_CMD" ]; then
  echo "[!] No local 't3' CLI found. Remote teardown still runs, but local"
  echo "    links cannot be resolved. Finish by hand with:"
  echo "      t3 environment list"
  echo "      t3 environment unlink <environment-id>"
  echo ""
fi

# The link table, one TSV row per environment: id, label, status, urls.
#
# Read once and cached. Tolerates a missing or broken `t3`: the pipeline is
# wrapped so pipefail does not abort the script when the CLI cannot run.
# LINKS_LISTED records whether the listing actually produced a table, so
# "no match" can be told apart from "could not ask".
LINKS_TSV=""
LINKS_LISTED=false

read_links() {
  [ -n "$T3_CMD" ] || return 0
  LINKS_TSV="$({ $T3_CMD environment list --json 2>/dev/null || true; } | python3 -c '
import json, sys
try:
    items = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for i in items:
    print("\t".join([
        i.get("environmentId", ""),
        i.get("label", "") or "",
        i.get("status", "") or "",
        ",".join(i.get("urls") or []),
    ]))')"
  [ -n "$LINKS_TSV" ] && LINKS_LISTED=true
  return 0
}

# Resolve a host alias to an environment id.
#
# The peer is often already gone, so this cannot ask it anything. It matches on
# what the local database kept when the link was made: the peer's own label,
# and the host part of the URL it was linked at. A Tailscale URL is
# https://<alias>.<tailnet>.ts.net, so the alias is a hostname component.
resolve_id() {
  local alias="$1"
  printf '%s\n' "$LINKS_TSV" | python3 -c '
import sys

alias = sys.argv[1]

def url_host(url):
    if "//" not in url:
        return ""
    return url.split("//", 1)[1].split("/", 1)[0].split(":")[0]

for line in sys.stdin:
    parts = line.rstrip("\n").split("\t")
    if len(parts) < 4:
        continue
    eid, label, urls = parts[0], parts[1], parts[3]
    if label == alias:
        print(eid)
        break
    hosts = [url_host(u) for u in urls.split(",") if u]
    if any(h == alias or alias in h.split(".") for h in hosts):
        print(eid)
        break' "$alias"
}

unlink_locally() {
  local id="$1" label="${2:-$1}"
  if [ -z "$id" ]; then
    return 0
  fi
  if [ -z "$T3_CMD" ]; then
    echo "    [!] No local 't3' CLI. Finish manually: t3 environment unlink $id"
    return 0
  fi
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] t3 environment unlink $id   ($label)"
    return 0
  fi
  echo "    [*] Unlinking $label ($id)..."
  $T3_CMD environment unlink "$id" || true
}

# Stop the remote's T3 server and turn off its Tailscale Serve mapping.
#
# The Serve port is 443 (the tailnet HTTPS port T3 Code publishes on) and the
# mount is "/", matching what `t3 pair --tailscale` installs.
teardown_remote() {
  local host="$1"
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would stop t3code and disable Tailscale Serve on $host."
    return 0
  fi
  if ! ssh "${SSH_OPTS[@]}" "$host" 'true' >/dev/null 2>&1; then
    echo "    $host is unreachable or already deleted; skipping remote teardown."
    return 0
  fi
  echo "    Tearing down T3 on $host..."
  ssh "${SSH_OPTS[@]}" "$host" '
    export PATH="$HOME/.local/bin:$PATH"
    systemctl --user stop t3code 2>/dev/null || true
    systemctl --user disable t3code 2>/dev/null || true
    tailscale serve --https=443 --set-path=/ off 2>/dev/null || true
  ' || true
}

unpair_host() {
  local host="$1" id
  parse_target "$host"
  id="$(resolve_id "$DISPLAY_HOST")"
  teardown_remote "$TARGET_HOST"
  if [ -n "$id" ]; then
    unlink_locally "$id" "$DISPLAY_HOST"
  elif [ -z "$T3_CMD" ]; then
    : # Already reported: no local CLI, so no link can be resolved.
  elif [ "$LINKS_LISTED" = false ]; then
    echo "    [!] Could not read the local link table ('t3 environment list')."
    echo "        Finish by hand: t3 environment list"
  else
    echo "    No linked environment matched '$DISPLAY_HOST'."
  fi
}

prune_dead() {
  echo "  [*] Pruning unreachable and expired links..."
  printf '%s\n' "$LINKS_TSV" | awk -F'\t' '$3 == "unreachable" || $3 == "expired" { print $1 "\t" $2 }' |
    while IFS=$'\t' read -r id label; do
      [ -n "$id" ] || continue
      echo "    $label ($id)"
      unlink_locally "$id" "$label"
    done
}

echo "============================================================"
echo "  T3 ENVIRONMENT UNPAIR & TEARDOWN"
echo "============================================================"

read_links

if [ -n "$ENV_ID" ]; then
  unlink_locally "$ENV_ID"
elif [ "$PRUNE_DEAD" = true ] && [ "$EXPLICIT_TARGETS" = false ]; then
  # --prune-dead on its own: repair links whose peer is gone, without
  # touching any remote. Use this when the destroyed host is no longer
  # listed and its alias is unknown.
  prune_dead
else
  load_targets
  if [ ${#TARGETS[@]} -eq 0 ]; then
    echo "No targets configured. Pruning dead links only."
    prune_dead
  else
    for host in "${TARGETS[@]}"; do
      [ -n "$host" ] || continue
      echo "--- $host"
      unpair_host "$host"
    done
    # Sweep whatever is still dead, but only in fleet mode. An explicit host
    # wins: sweeping would also unlink unrelated dead environments.
    if [ "$EXPLICIT_TARGETS" = false ]; then
      prune_dead
    fi
  fi
fi

echo "============================================================"
echo "  UNPAIR COMPLETE"
echo "  Verify with: t3 environment list"
echo "============================================================"
