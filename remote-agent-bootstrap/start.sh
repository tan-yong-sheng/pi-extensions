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
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/transport.sh
source "$DIR/lib/transport.sh"
# transport_run_script dispatches to the backend modules; without them an
# InstaBox probe dies with "instabox_run_script: command not found" and an
# SSH one with "ssh_run_script: command not found", which start.sh reports
# as a wedged Tailscale node.
# shellcheck source=lib/ssh.sh
source "$DIR/lib/ssh.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"

ensure_config_parsed() {
  rb_config_require_python || exit 1
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  fi
}

ALL=false
PASS_ARGS=()
TARGETS=()
# Each entry is "<target>|<named|discovered>": the target and whether the
# operator named it. A named target may be created when it does not
# exist; a discovered one never is (ADR-004: the provisioning amendment).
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
    *)           TARGETS+=("$1|named") ;;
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
    [ -n "$line" ] && TARGETS+=("$line|discovered")
  done <<< "$discovered"
fi

if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "Usage: $0 [--all] [target...]" >&2
  echo "  Resume paused, or start stopped, InstaBox sandboxes." >&2
  echo "  Run '$0 --help' for the long form." >&2
  exit 2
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
for record in "${TARGETS[@]}"; do
  target="${record%%|*}"
  may_provision="no"
  [ "${record#*|}" = "named" ] && may_provision="yes"
  case "$target" in
    instabox:*) name="${target#instabox:}" ;;
    *)          name="$target" ;;
  esac

  # Does the machine exist? An absent machine is a different case from a
  # paused one, and the answer decides what happens next:
  #
  #   - The operator NAMED this target. An absent machine is then a
  #     machine the operator asked for and does not have yet, so it is
  #     provisioned: deploy.sh creates it, installs the stack and pairs
  #     it (ADR-013 decision 1). Naming a machine is an instruction;
  #     creating it is what that instruction means.
  #   - Fleet discovery found this target. An absent machine is then a
  #     machine that is in the account's list but was never created (or
  #     was deleted behind the kit's back). Creating it would spend money
  #     nobody asked to spend during a batch operation, so it is REPORTED
  #     and left alone. ADR-013 decision 2 draws the line: creating a
  #     machine as a side effect of a fleet command is not allowed.
  #
  # The check itself is three-valued: exists, absent, or "cannot tell"
  # (a bad key, a network failure). "Cannot tell" is not "absent" — the
  # kit does not create a machine it could not look up.
  exists_state=""
  ib_exists "$name"
  exists_rc=$?
  case "$exists_rc" in
    0) exists_state="yes" ;;
    1) exists_state="absent" ;;
    *) exists_state="unknown" ;;
  esac

  if [ "$exists_state" = "absent" ]; then
    if [ "$may_provision" != "yes" ]; then
      echo "  [SKIP] $name is not created. It is in the fleet but does not exist." >&2
      echo "         Creating it costs money; create it deliberately:" >&2
      echo "         $DIR/start.sh instabox:$name" >&2
      FAILED=$((FAILED + 1))
      continue
    fi

    echo "  $name does not exist yet. Provisioning it (create + deploy + pair)..."
    if ! "$DIR/deploy.sh" "$target" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; then
      echo "  [FAIL] could not provision $name." >&2
      FAILED=$((FAILED + 1))
      continue
    fi
    if [ "${PASS_ARGS[*]:-}" != *"--dry-run"* ]; then
      # A dry-run deploy changed nothing, so the machine is still absent
      # and there is nothing to resume. Saying so is the honest result;
      # resuming it anyway would print a not_found error.
      if ! ib_exists "$name"; then
        echo "  [dry-run] $name would be created and deployed; nothing was changed." >&2
        continue
      fi
    fi
  elif [ "$exists_state" = "unknown" ]; then
    echo "  [WARN] could not determine whether $name exists; leaving it alone." >&2
    FAILED=$((FAILED + 1))
    continue
  fi

  if ! "$DIR/providers/instabox.sh" resume "$name" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; then
    FAILED=$((FAILED + 1))
    continue
  fi

  # The sandbox answers again. Now check the tailnet directly: probe.sh's
  # group:tailscale row is pipe-delimited (present|state|ip|version|online|
  # health), so no padded-table column math can mis-split a multi-word
  # state. Report-only, same as before: a wedge is flagged, not repaired.
  echo "  Checking the Tailscale control connection..."
  probe_out="$(transport_run_script "$name" "$DIR/scripts/probe.sh" group:tailscale 2>/dev/null)" || probe_out=""
  if [ -z "$probe_out" ]; then
    echo "  [WARN] could not probe $name's Tailscale state." >&2
    FAILED=$((FAILED + 1))
    continue
  fi
  IFS='|' read -r ts_present ts_state ts_ip ts_ver ts_online ts_health <<< "$probe_out"
  # probe.sh reports presence as 1/0 (the same convention status.sh reads),
  # not as yes/no.
  if [ "${ts_present:-0}" != "1" ] || [ "$ts_online" != "true" ] || [ -n "$(printf '%s' "$ts_health" | tr -d ' ' | tr -d '-')" ]; then
    echo "  [WARN] Tailscale on $name is up but wedged (present=$ts_present online=$ts_online state=$ts_state health=$ts_health)." >&2
    echo "         Fix it there: ssh -F ~/.config/remote-agent-bootstrap/ssh_config $name 'sudo systemctl restart tailscaled'" >&2
    FAILED=$((FAILED + 1))
  fi
done

[ "$FAILED" -eq 0 ]
