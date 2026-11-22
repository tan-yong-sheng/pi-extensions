#!/usr/bin/env bash
# uninstall.sh — remove what a deploy installed, from one or more targets.
#
# The inverse of deploy.sh, as a command of its own. deploy.sh --uninstall
# does the same thing; this script exists for the operator who wants to
# type one word. See docs/ADR-004-user-surface.md: the inverse lives beside
# the command, and two names for one operation must not drift, so this is
# a thin dispatcher over deploy.sh --uninstall rather than a second copy of
# the teardown.
#
# What it does, per target (all of it is deploy.sh --uninstall):
#   1. tears down the remote T3 pairing surface first (scripts/t3-unpair.sh:
#      stop t3code, Tailscale Serve off), because the next step logs
#      Tailscale out and a Serve mapping cannot be cleared by a logged-out
#      tailscaled
#   2. runs scripts/teardown.sh on the target: removes Magpie (agents back
#      to their own settings), the Pi runtime, the synced extensions and
#      dotfiles trees, the t3code unit, and Tailscale
#   3. drops the local T3 Code link (lib/t3.sh)
#   4. removes the managed SSH entry from the kit's config directory
#
# It stops at the sandbox: deleting an InstaBox sandbox destroys its disk
# and stays a separate, explicit command (./delete.sh <target>).
#
# Usage:
#   ./uninstall.sh <target> [target...]    Uninstall specific targets
#   ./uninstall.sh --all                   Uninstall every configured target
#   ./uninstall.sh --dry-run <target>      Show what would happen, change nothing
#   ./uninstall.sh --account <name>        Pin the account for target resolution
#   ./uninstall.sh --no-create             Never create a machine (passed through)
#
# A bare invocation is refused on purpose. deploy.sh and status.sh default
# to the whole fleet because a deploy is convergent and a status is
# read-only; an uninstall is neither. It tears down the remote T3 surface,
# removes the components and drops the local links — fleet-wide by
# accident is the one mistake this script must not make. Name the targets,
# or type --all.
#
# Everything else deploy.sh --uninstall understands is accepted too: this
# script hands its arguments to deploy.sh unchanged, so the two can never
# disagree about what an uninstall does.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"

# The guard needs the fleet count only when it refuses, so the lib sources
# and the parse run on that path alone — --help and named targets must not
# require a parseable config (deploy.sh will report its own config errors).
#
# "No arguments" is not the only dangerous call: ./uninstall.sh --account
# prod passes deploy.sh --uninstall a flag list with no target, which
# deploy.sh resolves to ALL=true — the whole fleet. Scan the arguments the
# way deploy.sh's parser will and refuse unless a target selector (a bare
# operand, --all, --host, or --help) is present. deploy.sh treats every
# unrecognized word, including unknown dash-flags, as a target; mirroring
# that here would let a typo like --dryrun through, so unknown -words do
# not count as selectors.
uninstall_has_target=false
uninstall_args=("$@")
uninstall_i=0
while [ "$uninstall_i" -lt "${#uninstall_args[@]}" ]; do
  uninstall_word="${uninstall_args[$uninstall_i]}"
  case "$uninstall_word" in
    --all)
      uninstall_has_target=true ;;
    --host)
      # deploy.sh takes the next word unconditionally; a missing or
      # dash-prefixed value leaves HOST bogus/empty and TARGETS empty,
      # which falls through to ALL=true — so --host only counts as a
      # selector when a real hostname follows it.
      if [ $((uninstall_i + 1)) -lt "${#uninstall_args[@]}" ] \
         && [[ "${uninstall_args[$((uninstall_i + 1))]}" != -* ]]; then
        uninstall_has_target=true
        uninstall_i=$((uninstall_i + 1))
      fi ;;
    --host=?*)
      uninstall_has_target=true ;;
    --pair-ttl|--pair-access|--account)
      # These consume the next word as their value in deploy.sh.
      uninstall_i=$((uninstall_i + 1)) ;;
    --pair-ttl=*|--pair-access=*|--account=*|--coding-agent=*)
      ;;
    --coding-agent)
      # deploy.sh consumes the next word only when it is not an option.
      if [ $((uninstall_i + 1)) -lt "${#uninstall_args[@]}" ] \
         && [[ "${uninstall_args[$((uninstall_i + 1))]}" != -* ]]; then
        uninstall_i=$((uninstall_i + 1))
      fi ;;
    -h|--help)
      uninstall_has_target=true ;;
    --dry-run|--uninstall|--no-create|--skip-preflight|--no-pair|--no-open)
      ;;
    *)
      # A bare operand is a target; an unknown dash-word is a typo deploy.sh
      # would misread as one, so it does not count as a selector either.
      [[ "$uninstall_word" != -* ]] && uninstall_has_target=true ;;
  esac
  uninstall_i=$((uninstall_i + 1))
done
unset uninstall_args uninstall_i uninstall_word

if [ "$uninstall_has_target" = false ]; then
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
  echo "Usage: $0 <target> [target...]   Uninstall specific targets" >&2
  echo "       $0 --all                  Uninstall every configured target" >&2
  echo "  Run '$0 --help' for the long form." >&2
  if [ -n "$discovered" ]; then
    echo >&2
    echo "The configured fleet is:" >&2
    printf '  %s\n' $discovered >&2
    echo >&2
    echo "An uninstall is destructive: it tears down the remote T3 surface, removes" >&2
    echo "the deployed components and drops the local T3 links. Name the targets, or" >&2
    echo "type --all to take the whole fleet." >&2
    echo >&2
    echo "The VM itself is not touched by an uninstall. To destroy the sandbox and" >&2
    echo "its disk as well, run './delete.sh <target>'." >&2
  fi
  exit 2
fi

echo "This is deploy.sh --uninstall. Delegating..."
exec "$DIR/deploy.sh" --uninstall "$@"
