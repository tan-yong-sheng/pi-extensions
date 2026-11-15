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
# and stays a separate, explicit command
# (providers/instabox.sh delete <name> --yes).
#
# Usage:
#   ./uninstall.sh <target> [target...]    Uninstall specific targets
#   ./uninstall.sh --all                   Uninstall every configured target
#   ./uninstall.sh --dry-run <target>      Show what would happen, change nothing
#   ./uninstall.sh --account <name>        Pin the account for target resolution
#   ./uninstall.sh --no-create             Never create a machine (passed through)
#
# Everything else deploy.sh --uninstall understands is accepted too: this
# script hands its arguments to deploy.sh unchanged, so the two can never
# disagree about what an uninstall does.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "This is deploy.sh --uninstall. Delegating..."
exec "$DIR/deploy.sh" --uninstall "$@"
