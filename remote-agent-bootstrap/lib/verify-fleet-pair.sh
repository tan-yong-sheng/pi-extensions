#!/usr/bin/env bash
# lib/verify-fleet-pair.sh — the T3 peer link across a fleet verification.
#
# verify-fleet.sh uninstalls each target before restoring it. The uninstall
# tears the LOCAL T3 peer link down, and the restore deploy runs with
# --no-pair, so a target that was paired before the run ends the run
# unpaired: the verification leaves the fleet in a worse state than it
# found it.
#
# Pairing is a local credential (`t3 environment link`), not a remote
# component, so the target's component state cannot see it. These helpers
# record the link before the uninstall and put it back after the restore.
#
# Functions:
#   rb_fleet_pair_capture TARGET      record whether TARGET has a peer link
#   rb_fleet_pair_restore TARGET ID DIR  re-pair TARGET after the restore
#
# Dependencies: lib/t3.sh (the local link table) and scripts/t3-pair.sh.

# shellcheck source=./t3.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/t3.sh"

# rb_fleet_pair_capture TARGET — record whether TARGET has a peer link.
#
# The answer is kept in RB_FLEET_PAIRED for the restore phase. A target
# without a link is left alone: pairing one would give the operator a peer
# link the verification did not find.
rb_fleet_pair_capture() {
  local target="$1"
  RB_FLEET_PAIRED=false
  if rb_t3_host_linked "$target"; then
    RB_FLEET_PAIRED=true
    echo "    [note] the target has a T3 peer link; it will be restored after the deploy"
  fi
}

# rb_fleet_pair_restore TARGET ID BASE_DIR — put the peer link back.
#
# t3-pair.sh is non-interactive per target (it mints a fresh token and
# links it), so the restore is the same operation deploy.sh pairing runs.
# A failed re-pair is a verification failure, not a warning: the run
# promised to leave the target as it found it.
#
# Reports through the caller's report_fail when one is available, and
# returns non-zero either way so the caller can count the failure.
rb_fleet_pair_restore() {
  local target="$1" target_id="$2" base_dir="$3"
  local log="$base_dir/$target_id.repair.log"

  [ "${RB_FLEET_PAIRED:-false}" = true ] || return 0

  echo "    restoring the T3 peer link"
  if "$DIR/t3-pair.sh" "$target" > "$log" 2>&1; then
    echo "    the T3 peer link is restored"
    return 0
  fi

  if command -v report_fail >/dev/null 2>&1; then
    report_fail "$target: the T3 peer link was not restored" "see $log"
  fi
  sed 's/^/    /' "$log" | tail -15
  return 1
}
