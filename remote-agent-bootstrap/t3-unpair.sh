#!/usr/bin/env bash
# t3-unpair.sh — Drop the local T3 Code link and tear down the remote T3 surface.
#
# Runs on the CONTROL machine. For each target it:
#   1. Tears down the REMOTE (if still reachable): stops the t3code service
#      and turns off its Tailscale Serve mapping — scripts/t3-unpair.sh,
#      delivered by transport_run_script.
#   2. Drops the LOCAL link: `t3 environment unlink <environment-id>` —
#      rb_t3_unlink in lib/t3.sh.
#
# The local link is the important half. Destroying a machine (e.g. via the
# Instabox API) removes the server but not the link record, so the operator's
# T3 Code keeps an environment that can never answer. Destroying the machine
# and forgetting the link are one operation.
#
# Idempotent: a remote that was already deleted is skipped, and the local
# link is still removed.
#
# This is the counterpart to t3-pair.sh. `deploy.sh --uninstall` runs both
# halves as part of a full teardown, so a complete removal is one command.
# This script stays separate for the cases that are not a deploy teardown:
# the remote is already gone and only the local link survives, or the
# operator wants to sweep every unreachable link with --prune-dead. See
# docs/ADR-004-user-surface.md.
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
#   Host list: resolved by ADR-014: declared machines, then the API, then
#   ~/.config/remote-agent-bootstrap/ssh_config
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
# shellcheck source=lib/t3.sh
source "$DIR/lib/t3.sh"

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

# A flag that takes a separate value must have one. Without this guard,
# `shift 2` on a trailing flag fails under `set -u` (this script runs
# without `set -e`), $1 is never consumed, and the loop below never ends.
need_value() {
  if [ "$2" -lt 2 ]; then
    echo "ERROR: $1 requires a value." >&2
    usage >&2
    exit 1
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)            need_value "$1" "$#"; TARGETS+=("$2"); EXPLICIT_TARGETS=true; shift 2 ;;
    --host=*)          TARGETS+=("${1#*=}"); EXPLICIT_TARGETS=true; shift ;;
    --id)              need_value "$1" "$#"; ENV_ID="$2"; shift 2 ;;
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

# `--host=` (an empty value) would otherwise be treated as a real target.
for t in ${TARGETS[@]+"${TARGETS[@]}"}; do
  if [ -z "$t" ]; then
    echo "ERROR: empty target name." >&2
    usage >&2
    exit 1
  fi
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

# The link table, one TSV row per environment: id, label, status, urls.
#
# Read once and cached (rb_t3_list_links in lib/t3.sh). LINKS_LISTED records
# whether the listing actually produced a table, so "no match" can be told
# apart from "could not ask".
LINKS_TSV=""
LINKS_LISTED=false

read_links() {
  LINKS_TSV="$(rb_t3_list_links)"
  [ -n "$LINKS_TSV" ] && LINKS_LISTED=true
  return 0
}

# unlink_locally ID [LABEL] — drop one local link, with the fallback note.
#
# A target with no usable local t3 CLI cannot be unlinked programmatically;
# the manual command is printed instead, and the caller continues.
unlink_locally() {
  local id="$1" label="${2:-$1}"
  if [ -z "$id" ]; then
    return 0
  fi
  if [ "$(rb_t3_cli)" = "" ]; then
    echo "    [!] No local 't3' CLI. Finish manually: t3 environment unlink $id"
    return 0
  fi
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] t3 environment unlink $id   ($label)"
    return 0
  fi
  if rb_t3_unlink "$id"; then
    echo "    [OK] unlinked $label ($id)"
    return 0
  else
    echo "    [!] unlink of $label ($id) failed; check: t3 environment list"
    return 1
  fi
}

# teardown_remote HOST — the remote half, on the target.
#
# scripts/t3-unpair.sh stops the t3code service and turns off the Tailscale
# Serve mapping. A host that is unreachable is skipped without failing:
# "already deleted" is the normal case here, not an error.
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
  if transport_run_script "$host" "$DIR/scripts/t3-unpair.sh" 2>&1 | sed 's/^/    /'; then
    echo "    [OK] remote T3 surface torn down on $host."
  else
    echo "    [FAIL] remote T3 teardown failed on $host." >&2
    return 1
  fi
}

# unpair_host HOST — both halves for one host.
unpair_host() {
  local host="$1" ids id id_count candidates remote_names
  # Resolve locally first: ambiguity must fail before remote teardown.
  candidates="$(rb_t3_alias_candidates "$host")"
  # shellcheck disable=SC2046  # word splitting into candidate aliases is intended
  ids="$(rb_t3_resolve_ids $candidates)"
  id_count="$(printf '%s\n' "$ids" | grep -c . || true)"
  if [ "$id_count" -eq 0 ] && [ "$LOCAL_ONLY" = false ] && [ "$DRY_RUN" = false ]; then
    # The SSH alias need not be the peer's Tailscale DNS name, so the link
    # table may hold this host under a name the alias never matches. Ask the
    # target for its tailnet identity and resolve again before tearing the
    # remote down; otherwise the remote is destroyed and the local link is
    # left orphaned.
    remote_names="$(transport_run "$host" 'tailscale status --json 2>/dev/null' 2>/dev/null |
      python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    sys.exit(0)
s = d.get("Self") or {}
for key in ("DNSName", "HostName"):
    v = s.get(key)
    if isinstance(v, str) and v.strip():
        v = v.strip().rstrip(".")
        print(v)
        print(v.split(".")[0])
' 2>/dev/null)"
    if [ -n "$remote_names" ]; then
      candidates="$(printf '%s\n%s\n' "$candidates" "$remote_names")"
      # shellcheck disable=SC2046  # word splitting into candidate aliases is intended
      ids="$(rb_t3_resolve_ids $candidates)"
      id_count="$(printf '%s\n' "$ids" | grep -c . || true)"
    fi
  fi
  if [ "$id_count" -gt 1 ]; then
    echo "    [FAIL] '$host' matches $id_count local links; refusing to guess." >&2
    printf '%s\n' "$ids" | sed 's/^/        /'
    echo "        Re-run with --id <environmentId> to pick one." >&2
    return 1
  fi
  id="$(printf '%s\n' "$ids" | head -1)"
  # --local-only is what deploy.sh --uninstall passes when the remote
  # teardown has already run, and what an operator passes to drop only the
  # link. Anything else tears the remote surface down too.
  if [ "$LOCAL_ONLY" = false ]; then
    teardown_remote "$host" || return 1
  fi
  if [ -n "$id" ]; then
    unlink_locally "$id" "$host" || return 1
  elif [ "$(rb_t3_cli)" = "" ]; then
    : # Already reported: no local CLI, so no link can be resolved.
  elif [ "$LINKS_LISTED" = false ]; then
    echo "    [!] Could not read the local link table ('t3 environment list')."
    echo "        Finish by hand: t3 environment list"
  else
    echo "    No linked environment matched '$host'."
  fi
}

# prune_dead — unlink every link whose peer is unreachable or expired.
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

FAILED=0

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
      unpair_host "$host" || FAILED=$((FAILED + 1))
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
if [ "$FAILED" -ne 0 ]; then
  echo "  $FAILED target(s) failed; see the [FAIL] lines above." >&2
  exit 1
fi
