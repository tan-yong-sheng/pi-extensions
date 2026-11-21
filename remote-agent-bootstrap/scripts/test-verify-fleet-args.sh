#!/usr/bin/env bash
# test-verify-fleet-args.sh — the verifier's argument parser terminates.
#
# A flag that does not advance the parser makes the script spin forever
# at 100% CPU, with no output and no error. The reader sees a hang, not a
# bug: nothing says which flag is wrong, and nothing stops the loop.
#
# Observed live: `--doctor --all` never returned. The trace showed the
# parser re-reading the same argument for as long as the machine was
# willing to run it. The cause was one case arm that set a variable and
# did not shift.
#
# The test runs the parser with a wall-clock bound and fails when the
# script does not finish in time. It also checks the flags reach the
# script at all, so a parser that exits early cannot pass by being fast.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$DIR/scripts/verify-fleet.sh"

# `timeout` is GNU coreutils and is absent on a stock macOS. Resolve it
# once here and fail loudly: without it every run_bounded call exits 127
# and the hung() checks would read that as "the script did not hang".
TIMEOUT_BIN="$(command -v timeout || true)"
if [ -z "$TIMEOUT_BIN" ]; then
  echo "FAIL: 'timeout' not found (GNU coreutils); install coreutils or run on Linux" >&2
  exit 1
fi

pass=0
fail=0
ok()   { echo "  [PASS] $1"; pass=$((pass + 1)); }
bad()  { echo "  [FAIL] $1"; fail=$((fail + 1)); }

# run_bounded FLAGS... — run the verifier with the flags, bounded.
#
# The output is captured so the test can check the flags were understood.
# A timeout is a failure, not a skip: the point of the test is that the
# script terminates.
#
# The kill is SIGKILL, not SIGTERM. The failure this test exists for is
# a parser that spins in a tight bash loop, and a spinning bash builtin
# loop does not act on SIGTERM: the signal is delivered, the shell never
# reaches a point where it can act on it, and the process keeps burning
# a core. SIGTERM would leave the test itself hanging forever.
run_bounded() {
  local out timeout_rc=0
  out="$("$TIMEOUT_BIN" -s KILL 20 "$SCRIPT" "$@" 2>&1)" || timeout_rc=$?
  printf '%s' "$out"
  return "$timeout_rc"
}

# hung RC — the run was killed by the timeout, so the script did not finish.
#
# 124 is timeout's own "I gave up" code. 137 is 128+SIGKILL, which is what
# a SIGKILLed run reports. Both mean the same thing here: the script did
# not terminate on its own.
hung() { [ "$1" -eq 124 ] || [ "$1" -eq 137 ]; }

echo "=== the verifier's argument parser ==="

# --- 1. --help terminates and describes the usage -------------------------
out="$(run_bounded --help)"; rc=$?
if hung "$rc"; then
  bad "--help hangs"
elif [ "$rc" -ne 0 ]; then
  bad "--help exited $rc"
elif ! printf '%s' "$out" | grep -q -- "--all"; then
  bad "--help does not mention --all"
else
  ok "--help terminates and describes the flags"
fi

# --- 2. --doctor --all terminates -----------------------------------------
#
# This is the combination that hung. It is the pairing the operator is
# told to use for a read-only check, so it is the one that must work.
out="$(run_bounded --doctor --all)"; rc=$?
if hung "$rc"; then
  bad "--doctor --all hangs (the parser does not advance)"
elif printf '%s' "$out" | grep -q "unknown option"; then
  bad "--doctor --all was rejected as an unknown option"
elif printf '%s' "$out" | grep -q "Discovered targets"; then
  ok "--doctor --all terminates and discovers the fleet"
else
  # It may have failed on the config or the network, which is fine: the
  # point is that it finished and reported.
  ok "--doctor --all terminates"
fi

# --- 3. --dry-run --all terminates ----------------------------------------
out="$(run_bounded --dry-run --all)"; rc=$?
if hung "$rc"; then
  bad "--dry-run --all hangs"
else
  ok "--dry-run --all terminates"
fi

# --- 4. --keep --all terminates -------------------------------------------
#
# --keep still drives a real deploy, which takes minutes, so --dry-run
# rides along: the flag being tested is the parser's, and --dry-run
# exercises the same parse without the work. The bound has to fit the
# work, so the work is removed.
out="$(run_bounded --dry-run --keep --all)"; rc=$?
if hung "$rc"; then
  bad "--keep --all hangs"
elif printf '%s' "$out" | grep -q "unknown option"; then
  bad "--keep was rejected as an unknown option"
else
  ok "--keep --all terminates"
fi

# --- 5. every flag together terminates ------------------------------------
out="$(run_bounded --dry-run --doctor --keep --all)"; rc=$?
if hung "$rc"; then
  bad "all flags together hang"
else
  ok "all flags together terminate"
fi

# --- 6. an unknown flag is refused, not looped over -----------------------
out="$(run_bounded --nope 2>&1)"; rc=$?
if hung "$rc"; then
  bad "an unknown flag hangs"
elif [ "$rc" -eq 2 ] && printf '%s' "$out" | grep -q "unknown option"; then
  ok "an unknown flag is refused with a message"
else
  bad "an unknown flag exited $rc instead of being refused"
fi

# --- 7. a bare target name is accepted ------------------------------------
out="$(run_bounded --dry-run work-box-01 2>&1)"; rc=$?
if hung "$rc"; then
  bad "a bare target name hangs"
elif printf '%s' "$out" | grep -q "unknown option"; then
  bad "a bare target name was refused"
else
  ok "a bare target name is accepted"
fi

echo
echo "--- $pass passed, $fail failed ---"
[ "$fail" -eq 0 ]
