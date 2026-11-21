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
#   rb_fleet_pair_capture TARGET      record whether TARGET has a peer link,
#                                     and the link's label and remaining
#                                     lifetime so the restore does not
#                                     silently upgrade a restricted link
#   rb_fleet_pair_restore TARGET ID DIR  re-pair TARGET after the restore
#
# Dependencies: lib/t3.sh (the local link table) and scripts/t3-pair.sh.

# shellcheck source=./t3.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/t3.sh"

# rb_fleet_pair_ttl_from_expiry EXPIRES_AT — the remaining link lifetime as
# a --ttl duration, or empty when it cannot be computed.
#
# t3-pair.sh only accepts ^[0-9]+(s|m|h|d)$. The link table's expiresAt is
# an ISO-8601 timestamp; the restore rounds the remainder UP to whole
# seconds so the re-pair never outlives what the operator originally got.
rb_fleet_pair_ttl_from_expiry() {
  local expiry="$1"
  [ -n "$expiry" ] || return 0
  python3 - "$expiry" <<'PY' 2>/dev/null
import sys, time, datetime
try:
    raw = sys.argv[1].strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    exp = datetime.datetime.fromisoformat(raw)
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=datetime.timezone.utc)
    remaining = exp.timestamp() - time.time()
except Exception:
    sys.exit(0)
if remaining <= 0:
    sys.exit(0)
print("%ds" % int(remaining + 0.999))
PY
}

# rb_fleet_pair_capture TARGET — record whether TARGET has a peer link.
#
# The answer is kept in RB_FLEET_PAIRED for the restore phase, with the
# link's label and remaining lifetime alongside it: t3-pair.sh's defaults
# (15m, from-control) would otherwise relabel the link and extend a
# restricted lifetime. A target without a link is left alone: pairing one
# would give the operator a peer link the verification did not find.
rb_fleet_pair_capture() {
  local target="$1" alias link_id label expiry
  RB_FLEET_PAIRED=false
  RB_FLEET_PAIR_LABEL=""
  RB_FLEET_PAIR_TTL=""
  while IFS= read -r alias; do
    [ -n "$alias" ] || continue
    link_id="$(rb_t3_resolve_id "$alias" 2>/dev/null)"
    [ -n "$link_id" ] || continue
    RB_FLEET_PAIRED=true
    label="$(rb_t3_list_links | awk -F '\t' -v id="$link_id" '$1 == id { print $2; exit }')"
    expiry="$(rb_t3_link_expiry "$alias" 2>/dev/null)"
    RB_FLEET_PAIR_LABEL="$label"
    RB_FLEET_PAIR_TTL="$(rb_fleet_pair_ttl_from_expiry "$expiry")"
    break
  done <<< "$(rb_t3_alias_candidates "$target")"
  if [ "$RB_FLEET_PAIRED" = true ]; then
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

  # Re-pair with the label and remaining lifetime the link had, not
  # t3-pair.sh's defaults: the capture recorded them for exactly this.
  local pair_args=()
  [ -n "${RB_FLEET_PAIR_LABEL:-}" ] && pair_args+=(--label "$RB_FLEET_PAIR_LABEL")
  [ -n "${RB_FLEET_PAIR_TTL:-}" ] && pair_args+=(--ttl "$RB_FLEET_PAIR_TTL")

  echo "    restoring the T3 peer link"
  if "$DIR/t3-pair.sh" "$target" ${pair_args[@]+"${pair_args[@]}"} > "$log" 2>&1; then
    echo "    the T3 peer link is restored"
    return 0
  fi

  if command -v report_fail >/dev/null 2>&1; then
    report_fail "$target: the T3 peer link was not restored" "see $log"
  fi
  sed 's/^/    /' "$log" | tail -15
  return 1
}
