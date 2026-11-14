#!/usr/bin/env bash
# t3-unpair.sh — Drop the local T3 Code link and tear down the remote T3 surface.
#
# Runs on the CONTROL machine. For each target it:
#   1. Tears down the REMOTE (if still reachable): stops the t3code service
#      and turns off its Tailscale Serve mapping.
#   2. Drops the LOCAL link: `t3 environment unlink <environment-id>`.
#
# The local link is the important half. Destroying a machine (e.g. via the
# Instabox API) removes the server but not the link record, so the operator's
# T3 Code keeps an environment that can never answer. Destroying the machine
# and forgetting the link are one operation.
#
# Idempotent: a remote that was already deleted is skipped, and the local
# link is still removed.
#
# This is the counterpart to t3-pair.sh. `deploy.sh --uninstall <target>` runs
# this script's local-link step as part of a full teardown, so a complete
# removal is one command. This script stays separate for the cases that are
# not a deploy teardown: the remote is already gone and only the local link
# survives, or the operator wants to sweep every unreachable link with
# --prune-dead. See docs/ADR-004-user-surface.md.
#
# Usage:
#   ./t3-unpair.sh                     Unpair every configured host
#   ./t3-unpair.sh instabox-1          Unpair one host
#   ./t3-unpair.sh --local-only        Drop the local link, leave the remote alone
#   ./t3-unpair.sh --prune-dead        Unlink every unreachable/expired link
#   ./t3-unpair.sh --id <env-id>       Unlink one environment by id (local only)
#   ./t3-unpair.sh --dry-run           Print what would happen, change nothing
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config
#   Override: SSH_CONFIG_FILE=... ./t3-unpair.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/transport.sh
source "$DIR/lib/transport.sh"
# shellcheck source=lib/ssh.sh
source "$DIR/lib/ssh.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"

ENV_ID=""
PRUNE_DEAD=false
DRY_RUN=false
LOCAL_ONLY=false
EXPLICIT_TARGETS=false
TARGETS=()

# ---------------------------------------------------------------------------
# Load config.toml — parsed, never sourced (ADR-009 decision 6).
# Unpairing needs no credentials unless a link must be resolved against the
# provider, and that resolution reads the account key by name when it does.
# ---------------------------------------------------------------------------
ensure_config_parsed() {
  rb_config_require_python || exit 1
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  fi
}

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
    --local-only)      LOCAL_ONLY=true; shift ;;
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
  # Unlike the other entrypoints, this one does not fail when there is
  # nothing to unpair: it falls back to pruning dead links, so an empty
  # result is used as-is.
  #
  # ADR-014 decision 2: declared fleet, then the API, then ssh_config.
  local discovered
  ensure_config_parsed
  discovered="$(rb_discover_targets)" || return 0
  if [ -n "$discovered" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && TARGETS+=("$line")
    done <<< "$discovered"
  fi
}

# ---------------------------------------------------------------------------
# Local T3 Code CLI
#
# The same resolution t3-pair.sh uses: PATH first, then ~/.local/bin/t3.
# ---------------------------------------------------------------------------
T3_CMD=""
if command -v t3 >/dev/null 2>&1; then
  T3_CMD="t3"
elif [ -x "$HOME/.local/bin/t3" ]; then
  T3_CMD="$HOME/.local/bin/t3"
fi

# The CLI can be present but not runnable: a sandbox that denies execution of
# ~/.t3, a file without the execute bit, a broken launcher. `command -v` says
# nothing about that, so ask the CLI itself once.
if [ -n "$T3_CMD" ]; then
  if ! "$T3_CMD" --version >/dev/null 2>&1; then
    echo "WARNING: found '$T3_CMD' but it cannot be run." >&2
    echo "         The local T3 Code CLI is needed to list and unlink links." >&2
    T3_CMD=""
  fi
fi

if [ -z "$T3_CMD" ]; then
  if [ "$LOCAL_ONLY" = true ]; then
    echo "[!] No local 't3' CLI found, so no local link can be resolved."
  else
    echo "[!] No local 't3' CLI found. Remote teardown still runs, but local"
    echo "    links cannot be resolved."
  fi
  echo "    Finish by hand with:"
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
#
# The JSON shape is confirmed against the real CLI (t3 0.1.9):
#   [{"environmentId":"<uuid>","label":"...","urls":["..."],
#     "access":"...","linkedAt":"...","expiresAt":"...",
#     "lastReachedAt":"...","lastError":null,"status":"reachable"}]
#
# Note the id is a UUID, not an "env_..." token.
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
if not isinstance(items, list):
    sys.exit(0)
for i in items:
    if not isinstance(i, dict):
        continue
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
#
# Several spellings of the same host are tried, because the toolkit uses a
# provider prefix ("instabox:dev-box") while the T3 link records the machine
# by its own label ("instabox-dev-box") or by the host component of its URL
# ("dev-box" inside dev-box.tailnet.ts.net).
resolve_id() {
  local alias="$1"
  printf '%s\n' "$LINKS_TSV" | python3 -c '
import sys

aliases = [a for a in sys.argv[1:] if a]

def url_host(url):
    if "//" not in url:
        return ""
    return url.split("//", 1)[1].split("/", 1)[0].split(":")[0]

def matches(alias, label, hosts):
    if label == alias:
        return True
    return any(h == alias or alias in h.split(".") for h in hosts)

for line in sys.stdin:
    parts = line.rstrip("\n").split("\t")
    if len(parts) < 4:
        continue
    eid, label, urls = parts[0], parts[1], parts[3]
    hosts = [url_host(u) for u in urls.split(",") if u]
    for alias in aliases:
        if matches(alias, label, hosts):
            print(eid)
            break
    else:
        continue
    break' "$@"
}

# The alias spellings to try for one target.
#
# "instabox:dev-box" also has to match a link labelled "instabox-dev-box",
# and the sandbox's own hostname has that form.
alias_candidates() {
  local host="$1"
  printf '%s\n' "$host"
  case "$host" in
    *:*) printf '%s\n' "${host##*:}"; printf '%s\n' "${host%%:*}-${host##*:}" ;;
  esac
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
  if $T3_CMD environment unlink "$id" 2>&1 | grep -avE "^\s*'" | tail -3; then
    :
  else
    echo "    [!] unlink failed for $id"
  fi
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
  if ! transport_run "$host" 'true' >/dev/null 2>&1; then
    echo "    $host is unreachable or already deleted; skipping remote teardown."
    return 0
  fi
  echo "    Tearing down T3 on $host..."
  transport_run "$host" '
    export PATH="$HOME/.local/bin:$PATH"
    systemctl --user stop t3code 2>/dev/null || true
    systemctl --user disable t3code 2>/dev/null || true
    tailscale serve --https=443 --set-path=/ off 2>/dev/null || true
  ' >/dev/null 2>&1 || true
  echo "    [OK] remote T3 surface torn down on $host."
}

unpair_host() {
  local host="$1" id
  # shellcheck disable=SC2046  # word splitting into candidate aliases is intended
  id="$(resolve_id $(alias_candidates "$host") | head -1)"
  # --local-only is what deploy.sh --uninstall uses: the remote teardown has
  # already run, and this step only drops the local link.
  if [ "$LOCAL_ONLY" = false ]; then
    teardown_remote "$host"
  fi
  if [ -n "$id" ]; then
    unlink_locally "$id" "$host"
  elif [ -z "$T3_CMD" ]; then
    : # Already reported: no local CLI, so no link can be resolved.
  elif [ "$LINKS_LISTED" = false ]; then
    echo "    [!] Could not read the local link table ('t3 environment list')."
    echo "        Finish by hand: t3 environment list"
  else
    echo "    No linked environment matched '$host'."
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
