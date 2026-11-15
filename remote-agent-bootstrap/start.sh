#!/usr/bin/env bash
# start.sh — bring paused or stopped targets back, and make sure they answer.
#
# The resume side of the start.sh/stop.sh pair. For an InstaBox target this
# resumes a sandbox paused with ./stop.sh (its programs continue where they
# left off), starts a stopped one (a fresh boot — a stopped sandbox has no
# programs left to resume), and leaves a running one alone. For any other
# target there is nothing to start: a traditional SSH host is the
# operator's machine.
#
# After the sandbox is running, one check runs on it: is its Tailscale
# control connection actually up? A sandbox that comes back from a pause
# can sit with a wedged tailscaled — the process answers `tailscale status`
# while its long-poll to the control plane is dead (observed live
# 2026-11-15: hours of `map response long-poll timed out`, Serve HTTPS
# timing out, everything else looking fine). The check is the same one
# probe.sh makes, and a wedged node is reported, not auto-repaired: the
# fix is `sudo systemctl restart tailscaled` on the target, and restarting
# a daemon is the operator's call.
#
# Usage:
#   ./start.sh <target> [target...]       Resume/start specific targets
#   ./start.sh --all                      Resume/start every configured target
#   ./start.sh --dry-run <target>         Show what would happen
#   ./start.sh --account <name> <target>  Pin the account for key resolution
#
# With no arguments, --all is the default: every machine the kit can
# discover (declarations, then the InstaBox API, then ssh_config hosts —
# the same order as deploy.sh and status.sh, ADR-014 decision 2).
#
# A target is an InstaBox sandbox name ("instabox:dev-box"). Exit 0 only
# when every target is running and its Tailscale control connection
# reports healthy.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"

# Load the discovery helpers (rb_discover_targets, rb_account_diagnostics).
# status.sh does the same; ensure_config_parsed is defined here because
# start.sh is not a lib consumer, it only needs the target list.
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"

ensure_config_parsed() {
  rb_config_require_python || exit 1
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  fi
}

ALL=false
PASS_ARGS=()
TARGETS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)   usage; exit 0 ;;
    --all)       ALL=true ;;
    --dry-run)   PASS_ARGS+=(--dry-run) ;;
    --account)   PASS_ARGS+=(--account "${2:-}"); shift ;;
    --account=*) PASS_ARGS+=("--account=${1#*=}") ;;
    -*)          echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    *)           TARGETS+=("$1") ;;
  esac
  shift
done

# Resolve targets: explicit list, or the discovered fleet when --all.
if [ "$ALL" = true ] || [ ${#TARGETS[@]} -eq 0 ]; then
  ensure_config_parsed
  discovered="$(rb_discover_targets)" || true
  if [ -z "$discovered" ]; then
    echo "No targets found (no accounts, empty fleet, or no ssh_config hosts)." >&2
    rb_account_diagnostics 2>/dev/null || true
    exit 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && TARGETS+=("$line")
  done <<< "$discovered"
fi

if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "Usage: $0 [--all] [target...]" >&2
  echo "  Resume paused, or start stopped, InstaBox sandboxes." >&2
  echo "  Run '$0 --help' for the long form." >&2
  exit 2
fi

FAILED=0
for target in "${TARGETS[@]}"; do
  case "$target" in
    instabox:*) name="${target#instabox:}" ;;
    *)          name="$target" ;;
  esac

  if ! "$DIR/providers/instabox.sh" resume "$name" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; then
    FAILED=$((FAILED + 1))
    continue
  fi

  # The sandbox answers again. Now check the tailnet, through the same
  # drill-down status.sh renders: the row whose first word is the host's
  # display name. awk matches the rendered row, so no quoting tricks here.
  echo "  Checking the Tailscale control connection..."
  out="$("$DIR/status.sh" tailscale "$target" 2>/dev/null | awk -v h="$(printf '%s' "$name" | cut -c1-18)" '$1 == h {print}')"
  if [ -n "$out" ]; then
    echo "$out" | sed 's/^/    /'
    # The drill-down row carries the raw fields, not the overview's cell
    # word: ONLINE=false or a non-empty HEALTH field is the wedge. awk
    # split the row on whitespace, so the fields are compared by position
    # (PRESENT TAILSCALE_IP STATE ONLINE HEALTH).
    online="$(printf '%s\n' "$out" | awk '{print $5}')"
    health="$(printf '%s\n' "$out" | awk '{for (i=6; i<=NF; i++) printf "%s ", $i; print ""}')"
    if [ "$online" != "true" ] || [ -n "$(printf '%s' "$health" | tr -d ' ' | tr -d '-')" ]; then
      echo "  [WARN] Tailscale on $name is up but wedged (control connection unhealthy)." >&2
      echo "         Fix it there: ssh -F ~/.config/remote-agent-bootstrap/ssh_config $name 'sudo systemctl restart tailscaled'" >&2
      FAILED=$((FAILED + 1))
    fi
  else
    echo "  [WARN] could not probe $name's Tailscale state (status.sh tailscale drill-down found no row)." >&2
    FAILED=$((FAILED + 1))
  fi
done

[ "$FAILED" -eq 0 ]
