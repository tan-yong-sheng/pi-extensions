#!/usr/bin/env bash
# stop.sh — pause targets, keeping their running programs.
#
# The pause side of the start.sh/stop.sh pair. For an InstaBox target this
# is the API's suspend: the sandbox is paused where it is, its programs
# resume where they left off on `./start.sh <target>`, and nothing on it is
# shut down — Tailscale, the T3 serve service and the paired environment
# all come back untouched. For any other target there is nothing this
# script can do: a traditional SSH host is the operator's machine, and
# powering it off is not this kit's job.
#
# This is deliberately NOT `providers/instabox.sh stop`: that verb ends the
# sandbox's programs. Pausing is the everyday sleep (an idle box costs
# nothing and loses nothing); stopping is for a box that will be re-deployed.
#
# Usage:
#   ./stop.sh <target> [target...]        Pause specific targets
#   ./stop.sh --all                       Pause every configured target
#   ./stop.sh --dry-run <target>          Show what would happen
#   ./stop.sh --account <name> <target>   Pin the account for key resolution
#
# With no arguments, --all is the default: every machine the kit can
# discover (declarations, then the InstaBox API, then ssh_config hosts —
# the same order as deploy.sh and status.sh, ADR-014 decision 2).
#
# A target is an InstaBox sandbox name ("instabox:dev-box"), as accepted
# by deploy.sh, status.sh and the provider CLI.
#
# The sandbox is left declared and its SSH entry kept, so ./start.sh and
# ./deploy.sh work unchanged afterwards.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"

# Load the discovery helpers (rb_discover_targets, rb_account_diagnostics),
# the same way start.sh loads them.
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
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
ACCOUNT=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)   usage; exit 0 ;;
    --all)       ALL=true ;;
    --dry-run)   PASS_ARGS+=(--dry-run) ;;
    --account)   [ $# -ge 2 ] || { echo "ERROR: --account requires a value." >&2; usage >&2; exit 2; }; ACCOUNT="$2"; PASS_ARGS+=(--account "$2"); shift ;;
    --account=*) ACCOUNT="${1#*=}"; PASS_ARGS+=("--account=${1#*=}") ;;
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

FAILED=0

# ib_exists NAME — three-valued machine lookup that honours --account.
ib_exists() {
  local n="$1"
  if [ -n "$ACCOUNT" ]; then
    "$DIR/providers/instabox.sh" exists --account "$ACCOUNT" "$n" >/dev/null 2>&1
  else
    "$DIR/providers/instabox.sh" exists "$n" >/dev/null 2>&1
  fi
}
for target in "${TARGETS[@]}"; do
  case "$target" in
    instabox:*)
      # The provider CLI takes the bare name.
      name="${target#instabox:}"
      # A machine that does not exist cannot be paused. Saying so is
      # clearer than the provider's "no API key" error, which is what an
      # absent machine used to produce (no account owns it yet).
      ib_exists "$name"
      exists_rc=$?
      if [ "$exists_rc" -ne 0 ]; then
        case "$exists_rc" in
          1)
            echo "ERROR: '$name' does not exist, so there is nothing to pause." >&2
            ;;
          *)
            echo "ERROR: could not determine whether '$name' exists; leaving it alone." >&2
            ;;
        esac
        FAILED=$((FAILED + 1))
        continue
      fi
      if ! "$DIR/providers/instabox.sh" suspend "$name" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; then
        FAILED=$((FAILED + 1))
      fi
      ;;
    *)
      echo "ERROR: '$target' is not an InstaBox sandbox (expected instabox:<name>)." >&2
      echo "       A traditional SSH host cannot be paused by this kit." >&2
      FAILED=$((FAILED + 1))
      ;;
  esac
done

[ "$FAILED" -eq 0 ]
