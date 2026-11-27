#!/usr/bin/env bash
# test-verify-fleet-restore.sh — verify-fleet.sh restores the T3 peer link.
#
# The fleet verifier deploys with --no-pair (pairing is interactive), then
# runs uninstall.sh, which tears the peer link down. Before the fix the
# restore deploy also used --no-pair, so a target that was paired at the
# start of the run came out unpaired. The verifier now records whether the
# target had a peer link and re-pairs it after the restore deploy.
#
# This test is hermetic: it builds a fake kit whose transport returns canned
# component-state answers, whose deploy.sh/uninstall.sh are no-ops, and whose
# t3 CLI is a stub on PATH. It never touches a real target, the network, or
# the real t3 binary.
#
# Two scenarios:
#   linked    the target has a peer link -> t3-pair.sh must run during restore
#   unlinked  the target has no peer link -> t3-pair.sh must not run
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

pass=0
fail=0
ok()  { pass=$((pass+1)); printf '  ok   %s\n' "$1"; }
bad() { fail=$((fail+1)); printf '  FAIL %s\n' "$1"; }

# --- build the fake kit -------------------------------------------------
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

KIT="$WORK/kit"
BIN="$WORK/bin"
mkdir -p "$KIT/scripts" "$KIT/lib" "$BIN"

# The real verifier, registry, and T3 library. The T3 library is the one
# piece that must be real: the fix's whole job is to ask it whether a peer
# link exists, and to parse the stub CLI's answer the way production does.
cp "$DIR/scripts/verify-fleet.sh" "$KIT/scripts/verify-fleet.sh"
cp "$DIR/lib/components.tsv"  "$KIT/lib/components.tsv"
cp "$DIR/lib/t3.sh"           "$KIT/lib/t3.sh"
cp "$DIR/lib/cleanup.sh"      "$KIT/lib/cleanup.sh"
cp "$DIR/lib/verify-fleet-pair.sh" "$KIT/lib/verify-fleet-pair.sh"
cp "$DIR/lib/verify-fleet-state.sh" "$KIT/lib/verify-fleet-state.sh"

# Stub libraries: only transport.sh and config.sh do anything.
for name in ssh instabox api targets accounts; do
  printf '# stub\n' > "$KIT/lib/$name.sh"
done

# config.sh — the verifier refuses to start without a readable config, so
# the stub parses to an empty table instead of doing nothing.
cat > "$KIT/lib/config.sh" <<'STUB'
rb_config_require_python() { return 0; }
rb_config_parse() { printf '{}\n'; }
STUB

# transport.sh — transport_run_script returns canned component-state per call.
# capture_state runs exactly three times, in order: before deploy, after
# deploy, after uninstall. A counter picks which canned answer to give.
cat > "$KIT/lib/transport.sh" <<'STUB'
source "$(dirname "${BASH_SOURCE[0]}")/cleanup.sh"
transport_run_script() {
  local n
  n="$(cat "$RB_VFR_N" 2>/dev/null || echo 0)"
  n=$((n+1))
  echo "$n" > "$RB_VFR_N"
  case "$n" in
    1) cat "$RB_VFR_BEFORE" ;;
    2) cat "$RB_VFR_DEPLOYED" ;;
    3) cat "$RB_VFR_UNINSTALLED" ;;
    *) cat "$RB_VFR_DEPLOYED" ;;
  esac
}
STUB

# deploy.sh / uninstall.sh / t3-pair.sh — record what ran, change nothing.
cat > "$KIT/deploy.sh" <<'STUB'
#!/usr/bin/env bash
echo "deploy $*" >> "$RB_VFR_CALLS"
exit 0
STUB
cat > "$KIT/uninstall.sh" <<'STUB'
#!/usr/bin/env bash
echo "uninstall $*" >> "$RB_VFR_CALLS"
exit 0
STUB
cat > "$KIT/t3-pair.sh" <<'STUB'
#!/usr/bin/env bash
echo "t3-pair $*" >> "$RB_VFR_CALLS"
exit 0
STUB
chmod +x "$KIT/deploy.sh" "$KIT/uninstall.sh" "$KIT/t3-pair.sh"

# t3 stub — answers --version and `environment list --json` from RB_VFR_LINKED.
cat > "$BIN/t3" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  --version)
    echo "t3 0.0.0-test"
    exit 0
    ;;
  environment)
    if [ "$2" = "list" ]; then
      if [ "${RB_VFR_LINKED:-0}" = "1" ]; then
        printf '%s\n' '[{"environmentId":"env-1","label":"testbox","status":"connected","urls":["https://testbox.example.ts.net"],"expiresAt":"2099-01-01T00:00:00Z"}]'
      else
        printf '%s\n' '[]'
      fi
      exit 0
    fi
    ;;
esac
exit 0
STUB
chmod +x "$BIN/t3"

# --- canned component-state answers ------------------------------------
# Keys are the components.tsv keys; state_for() reads the first token after '='.
#
# The list is read from the registry instead of being written out here: the
# verifier checks every deployable component in the registry, so a hardcoded
# list falls behind the moment a component is added and the test then fails
# for a reason that has nothing to do with the restore (the component was
# never reported, so phase 4 rejected the target).
COMPONENTS="$(awk -F'|' '$1 !~ /^#/ && $1 != "" && $5 == "deploy" {print $1}' "$DIR/lib/components.tsv" | tr '\n' ' ')"
MARKERS=".rb-installed-tailscale .rb-installed-pi .rb-installed-ext-deps .rb-dotfiles-manifest"

state_lines() { # state -> key=value lines for every component
  local state="$1" key
  for key in $COMPONENTS; do
    printf '%s=%s (probe)\n' "$key" "$state"
  done
}

BEFORE="$WORK/before.txt"
DEPLOYED="$WORK/deployed.txt"
UNINSTALLED="$WORK/uninstalled.txt"
{ state_lines absent;  printf 'markers=\n'; } > "$BEFORE"
{ state_lines installed; printf 'markers=%s\n' "$MARKERS"; } > "$DEPLOYED"
{ state_lines absent;  printf 'markers=\n'; } > "$UNINSTALLED"

run_scenario() { # linked(0|1) -> runs verify-fleet, sets SCEN_RC
  local linked="$1"
  : > "$WORK/calls.txt"
  echo 0 > "$WORK/n.txt"
  RB_VFR_LINKED="$linked" \
  RB_VFR_N="$WORK/n.txt" \
  RB_VFR_BEFORE="$BEFORE" \
  RB_VFR_DEPLOYED="$DEPLOYED" \
  RB_VFR_UNINSTALLED="$UNINSTALLED" \
  RB_VFR_CALLS="$WORK/calls.txt" \
  CONFIG_FILE="$WORK/config.toml" \
  PATH="$BIN:$PATH" \
    bash "$KIT/scripts/verify-fleet.sh" "instabox:testbox" >/dev/null 2>&1
  return $?
}

pair_calls() { grep -c '^t3-pair ' "$WORK/calls.txt" 2>/dev/null || true; }

# --- scenario 1: linked target -----------------------------------------
echo "scenario: linked target"
run_scenario 1
SCEN_RC=$?
if [ "$SCEN_RC" -eq 0 ]; then
  ok "verify-fleet exits 0 for a linked target"
else
  bad "verify-fleet exits $SCEN_RC for a linked target (expected 0)"
fi
if [ "$(pair_calls)" -ge 1 ]; then
  ok "t3-pair.sh ran during the restore (found $(pair_calls) call(s))"
else
  bad "t3-pair.sh did not run during the restore; the peer link was lost"
fi
if grep -qE '^t3-pair instabox:testbox --label testbox --ttl [0-9]+s$' "$WORK/calls.txt"; then
  ok "t3-pair.sh was called with the target spelling, the link's own label, and a ttl derived from expiresAt"
else
  bad "t3-pair.sh was not called with 'instabox:testbox --label testbox --ttl <n>s'"
fi

# --- scenario 2: unlinked target ---------------------------------------
echo "scenario: unlinked target"
run_scenario 0
SCEN_RC=$?
if [ "$SCEN_RC" -eq 0 ]; then
  ok "verify-fleet exits 0 for an unlinked target"
else
  bad "verify-fleet exits $SCEN_RC for an unlinked target (expected 0)"
fi
if [ "$(pair_calls)" -eq 0 ]; then
  ok "t3-pair.sh did not run for an unlinked target"
else
  bad "t3-pair.sh ran $(pair_calls) time(s) for an unlinked target; nothing to restore"
fi

# --- scenario 3: the old behaviour must fail this test -----------------
# A verifier that restores with --no-pair and never re-pairs leaves the
# linked target unpaired. Simulate it by pointing the fake kit at a copy of
# the verifier with the re-pair block removed, and confirm the test catches
# the regression.
echo "scenario: regression guard (re-pair block removed)"
KIT_OLD="$WORK/kit-old"
mkdir -p "$KIT_OLD/scripts" "$KIT_OLD/lib"
cp "$KIT/scripts/verify-fleet.sh" "$KIT_OLD/scripts/verify-fleet.sh"
cp "$KIT/lib/components.tsv"  "$KIT_OLD/lib/components.tsv"
cp "$KIT/lib/t3.sh"           "$KIT_OLD/lib/t3.sh"
cp "$KIT/lib/cleanup.sh"      "$KIT_OLD/lib/cleanup.sh"
cp "$KIT/lib/verify-fleet-pair.sh" "$KIT_OLD/lib/verify-fleet-pair.sh"
cp "$KIT/lib/verify-fleet-state.sh" "$KIT_OLD/lib/verify-fleet-state.sh"
for name in transport ssh instabox api targets config accounts; do
  cp "$KIT/lib/$name.sh" "$KIT_OLD/lib/$name.sh"
done
cp "$KIT/deploy.sh" "$KIT/uninstall.sh" "$KIT/t3-pair.sh" "$KIT_OLD/"
# Strip the pairing calls: the verifier keeps its structure but never
# records the link and never restores it.
python3 - "$KIT_OLD/scripts/verify-fleet.sh" <<'PY'
import re
import sys
path = sys.argv[1]
src = open(path).read()
src = re.sub(r"^.*rb_fleet_pair_capture.*\n", "", src, flags=re.M)
src = re.sub(r"^.*rb_fleet_pair_restore.*\n", "", src, flags=re.M)
open(path, "w").write(src)
PY
: > "$WORK/calls.txt"
echo 0 > "$WORK/n.txt"
RB_VFR_LINKED=1 \
RB_VFR_N="$WORK/n.txt" \
RB_VFR_BEFORE="$BEFORE" \
RB_VFR_DEPLOYED="$DEPLOYED" \
RB_VFR_UNINSTALLED="$UNINSTALLED" \
RB_VFR_CALLS="$WORK/calls.txt" \
PATH="$BIN:$PATH" \
  bash "$KIT_OLD/scripts/verify-fleet.sh" "instabox:testbox" >/dev/null 2>&1
OLD_RC=$?
if [ "$(pair_calls)" -eq 0 ] && [ "$OLD_RC" -eq 0 ]; then
  ok "without the fix, a linked target ends the run unpaired (regression caught)"
else
  bad "regression guard inconclusive: pair_calls=$(pair_calls) rc=$OLD_RC"
fi

echo
echo "=== $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
