#!/usr/bin/env bash
# delete.sh — destroy the InstaBox sandbox and its disk, after uninstalling.
#
# The third lifecycle command (ADR-004, ADR-014). deploy.sh --uninstall
# removes what was installed on the sandbox and drops the local links,
# but deliberately leaves the sandbox and its disk alone. Deleting the
# sandbox destroys its disk and is irreversible.
#
# What it does, per target, in order:
#   1. Runs deploy.sh --uninstall <target> implicitly, first. The remote T3
#      surface teardown, the component removal, the local T3 link drop and
#      the managed SSH entry removal can only run cleanly while the VM is
#      alive. Deleting first would leave stale local links and SSH entries.
#   2. Destroys the sandbox via providers/instabox.sh delete <name> --yes.
#      The confirmation prompt is skipped because this script's own guard
#      is the confirmation.
#
# An absent target is success: a target that does not exist (already deleted,
# never created) is reported and skipped, not a failure.
#
# Usage:
#   ./delete.sh <target> [target...]      Delete specific sandboxes
#   ./delete.sh --all                     Delete every configured sandbox
#   ./delete.sh --dry-run <target>        Show what would happen, change nothing
#   ./delete.sh --account <name> <target> Pin the account for target resolution
#
# A bare invocation is refused on purpose (exit 2). Unlike start.sh/stop.sh,
# there is NO fleet default: deleting a VM is destructive and irreversible.
# Name the targets, or type --all.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"

ALL=false
DRY_RUN=false
PASS_ARGS=()
TARGETS=()
PINNED_ACCOUNT=""
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)   usage; exit 0 ;;
    --all)       ALL=true ;;
    --dry-run)   DRY_RUN=true; PASS_ARGS+=(--dry-run) ;;
    --account)
      if [ $# -lt 2 ] || [ -z "$2" ] || [ "${2#-}" != "$2" ]; then
        echo "--account requires a non-empty account name." >&2
        usage >&2
        exit 2
      fi
      PASS_ARGS+=(--account "$2")
      PINNED_ACCOUNT="$2"
      shift
      ;;
    --account=*)
      acct="${1#*=}"
      if [ -z "$acct" ] || [ "${acct#-}" != "$acct" ]; then
        echo "--account requires a non-empty account name." >&2
        usage >&2
        exit 2
      fi
      PASS_ARGS+=("--account=$acct")
      PINNED_ACCOUNT="$acct"
      ;;
    -*)          echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    *)           TARGETS+=("$1") ;;
  esac
  shift
done

# The guard mirrors uninstall.sh: a bare invocation is refused. Deleting a
# VM is destructive and irreversible — the disk does not come back — so
# targets must be named, or --all typed explicitly.
if [ "$ALL" = false ] && [ ${#TARGETS[@]} -eq 0 ]; then
  discovered=""
  if [ -f "$CONFIG_FILE" ]; then
    # shellcheck source=lib/targets.sh
    source "$DIR/lib/targets.sh"
    # shellcheck source=lib/accounts.sh
    source "$DIR/lib/accounts.sh"
    # shellcheck source=lib/config.sh
    source "$DIR/lib/config.sh"
    if rb_config_require_python 2>/dev/null && rb_config_parse "$CONFIG_FILE" >/dev/null 2>&1; then
      discovered="$(rb_discover_targets 2>/dev/null)" || true
    fi
  fi
  echo "Usage: $0 <target> [target...]   Delete specific sandboxes and their disks" >&2
  echo "       $0 --all                  Delete every configured sandbox and its disk" >&2
  echo "  Run '$0 --help' for the long form." >&2
  if [ -n "$discovered" ]; then
    echo >&2
    echo "The configured fleet is:" >&2
    while IFS= read -r dline; do
      [ -n "$dline" ] && printf '  %s\n' "$dline" >&2
    done <<< "$discovered"
    echo >&2
    echo "A delete is destructive and irreversible: it uninstalls the target, then" >&2
    echo "destroys the sandbox and its disk. To remove the software without losing" >&2
    echo "the disk, run './uninstall.sh' instead. Name the targets, or type --all" >&2
    echo "to delete the whole fleet." >&2
  fi
  exit 2
fi

# Load the helpers for config and target discovery.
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

# Resolve targets when --all is passed.
if [ "$ALL" = true ]; then
  ensure_config_parsed
  discovered="$(rb_discover_targets)" || true
  if [ -z "$discovered" ]; then
    echo "No targets found (no accounts, empty fleet, or no ssh_config hosts)." >&2
    rb_account_diagnostics 2>/dev/null || true
    exit 1
  fi
  other_accounts=0
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    if [ -n "$PINNED_ACCOUNT" ]; then
      # Discovery is fleet-wide, but the account pin scopes what may be
      # deleted: a declared machine owned by another account can never
      # match `exists --account`, so skip it here instead of reporting a
      # misleading "does not exist".
      m="${line#instabox:}"
      owner=""
      owner_rc=0
      if owner="$(rb_account_declaring_machine "$m")"; then
        :
      else
        owner_rc=$?
        owner=""
      fi
      # A double declaration is a config bug, not an ownership answer:
      # skip the machine rather than let the pinned account delete it.
      # The function's ERROR stays on stderr.
      if [ "$owner_rc" -eq 2 ]; then
        other_accounts=$((other_accounts + 1))
        continue
      fi
      if [ -n "$owner" ] && [ "$owner" != "$PINNED_ACCOUNT" ]; then
        other_accounts=$((other_accounts + 1))
        continue
      fi
    fi
    TARGETS+=("$line")
  done <<< "$discovered"
  if [ "$other_accounts" -gt 0 ]; then
    echo "  ($other_accounts machine(s) belong to other accounts and were skipped; --account $PINNED_ACCOUNT is pinned.)" >&2
  fi
fi

FAILED=0
for target in "${TARGETS[@]}"; do
  case "$target" in
    ssh:*)
      echo "ERROR: '$target' is not an InstaBox sandbox (expected instabox:<name>)." >&2
      echo "       A traditional SSH host cannot be deleted by this kit." >&2
      FAILED=$((FAILED + 1))
      continue
      ;;
    instabox:*)
      name="${target#instabox:}"
      deploy_target="$target"
      ;;
    *)
      name="$target"
      deploy_target="instabox:$target"
      ;;
  esac

  case "$name" in
    *[[:space:]]*|"")
      echo "ERROR: '$target' has no usable sandbox name." >&2
      FAILED=$((FAILED + 1))
      continue
      ;;
  esac

  # Does the sandbox exist? An absent target is success (already deleted,
  # never created) and is skipped without error.
  exists_rc=0
  "$DIR/providers/instabox.sh" exists "$name" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"} >/dev/null 2>&1 || exists_rc=$?
  if [ "$exists_rc" -ne 0 ]; then
    case "$exists_rc" in
      1)
        if [ "$DRY_RUN" = true ]; then
          echo "  [dry-run] '$name' does not exist; nothing to delete."
        else
          echo "  [skip] '$name' does not exist; nothing to delete."
        fi
        ;;
      *)
        echo "ERROR: could not determine whether '$name' exists; leaving it alone." >&2
        FAILED=$((FAILED + 1))
        ;;
    esac
    continue
  fi

  # 1. Uninstall runs implicitly, first.
  #
  #    The remote T3 surface teardown, component removal, local T3 link
  #    drop and managed SSH entry removal must happen while the VM is
  #    alive. Deleting first would leave stale links and entries.
  echo "  [*] Uninstalling $name..."
  if ! "$DIR/deploy.sh" --uninstall "$deploy_target" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; then
    echo "  [FAIL] uninstall failed for $name; refusing to delete the sandbox." >&2
    FAILED=$((FAILED + 1))
    continue
  fi

  # 2. Destroy the sandbox. Confirmation prompt is skipped (--yes) because
  #    this script's guard is the confirmation.
  echo "  [*] Deleting InstaBox sandbox '$name'..."
  if ! "$DIR/providers/instabox.sh" delete "$name" --yes ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}; then
    echo "  [FAIL] could not delete sandbox '$name'." >&2
    FAILED=$((FAILED + 1))
    continue
  fi

  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] $name would be uninstalled and deleted"
  else
    echo "  [OK] $name deleted"
  fi
done

[ "$FAILED" -eq 0 ]
