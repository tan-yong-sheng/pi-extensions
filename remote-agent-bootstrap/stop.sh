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
#   ./stop.sh --dry-run <target>          Show what would happen
#   ./stop.sh --account <name> <target>   Pin the account for key resolution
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

if [ $# -eq 0 ]; then
  echo "Usage: $0 <target> [target...]" >&2
  echo "  Pause InstaBox sandboxes (programs kept; resume with ./start.sh)." >&2
  echo "  Run '$0 --help' for the long form." >&2
  exit 2
fi

PASS_ARGS=()
TARGETS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)   usage; exit 0 ;;
    --dry-run)   PASS_ARGS+=(--dry-run) ;;
    --account)   PASS_ARGS+=(--account "${2:-}"); shift ;;
    --account=*) PASS_ARGS+=("--account=${1#*=}") ;;
    -*)          echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    *)           TARGETS+=("$1") ;;
  esac
  shift
done

FAILED=0
for target in "${TARGETS[@]}"; do
  case "$target" in
    instabox:*)
      # The provider CLI takes the bare name.
      name="${target#instabox:}"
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
