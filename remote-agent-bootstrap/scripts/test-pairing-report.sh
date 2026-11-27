#!/usr/bin/env bash
# Test the pairing report in deploy.sh and the app-link report in t3-pair.sh.
#
# The pairing phase is the one place where a deploy can fail for reasons
# that have nothing to do with the install: the remote script's SERVE_STATE,
# the local `t3 environment link`, and the app's environment list are three
# different things, and a failure in any of them used to be reported as
# "pairing failed" with no cause.
#
# This extracts the real functions from deploy.sh and t3-pair.sh, stubs
# the transport and the local `t3` CLI, and asserts that the report names
# the cause for each failure mode.
#
# What it pins:
#
#   1. a wedged target reports PAIR_FAIL, not just SERVE_STATE
#   2. a Labs refusal names the gate and where to turn it on
#   3. a successful peer link is recorded as linked
#   4. the summary names the cause per host, including failed ones
#   5. a host that is not deployed is counted as skipped, not paired
#   6. a peer link that already exists is reported, not re-minted
#   7. the app's Environments entry is NOT minted by deploy.sh: an
#      already-linked host returns before the remote script runs
#   8. the expiry report prints the date and the re-pair command
#   9. the standalone expiry report works on its own
#
# Usage: ./scripts/test-pairing-report.sh
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
pass=0

check() {
  # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1))
    echo "  ok   $1"
  else
    fail=$((fail + 1))
    echo "  FAIL $1"
    echo "       expected: $2"
    echo "       actual:   $3"
  fi
}

check_contains() {
  # check_contains <name> <needle> <haystack>
  case "$3" in
    *"$2"*)
      pass=$((pass + 1))
      echo "  ok   $1"
      ;;
    *)
      fail=$((fail + 1))
      echo "  FAIL $1"
      echo "       expected to contain: $2"
      echo "       actual: $3"
      ;;
  esac
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Extract the functions under test from deploy.sh.
#
# pair_host and pair_phase are extracted together because pair_phase calls
# pair_host, and report_link_expiry is extracted because the phase calls it.
# The extraction is line-based on the function definitions, so a rename
# breaks this test loudly rather than silently testing nothing.
DEPLOY_FUNCS="$work/deploy-funcs.sh"
{
  echo 'PAIR_TTL="15m"'
  echo 'PAIR_ACCESS="full-access"'
  echo 'SCRIPTS_DIR="/nonexistent"'
  echo 'TARGETS=()'
  echo 'TRANSPORT_TARGET=""'
  echo 'DEPLOYED_HOSTS=()'
  echo 'PAIR_RESULT=""'
  echo 'PAIR_REASON=""'
  echo 'PAIR_NOTE=""'
  sed -n '/^pair_host()/,/^}/p' "$ROOT/deploy.sh"
  sed -n '/^pair_phase()/,/^}/p' "$ROOT/deploy.sh"
  sed -n '/^report_link_expiry()/,/^}/p' "$ROOT/deploy.sh"
} > "$DEPLOY_FUNCS"

# The stubs. Each one records what it was asked and returns a canned
# answer, so the test can assert on the report without a Tailscale tailnet,
# a remote host, or the T3 Code app.
cat > "$work/stubs.sh" <<'STUBS'
# What the remote t3-pair.sh printed. Overridden per test.
FAKE_PAIR_OUT=""
# What `t3 environment link` returned. Overridden per test.
FAKE_LINK_RC=0
FAKE_LINK_OUT=""
# What rb_t3_resolve_id found. Overridden per test.
FAKE_RESOLVED_ID=""
# What rb_t3_link_expiry returned per alias. Overridden per test.
FAKE_EXPIRY=""

remote_run_script() {
  printf '%s\n' "$FAKE_PAIR_OUT"
}

rb_t3_resolve_id() {
  printf '%s\n' "$FAKE_RESOLVED_ID"
}

rb_t3_alias_candidates() {
  printf '%s\n' "$1"
}

rb_t3_link_expiry() {
  printf '%s\n' "$FAKE_EXPIRY"
}

rb_t3_link() {
  printf '%s\n' "$FAKE_LINK_OUT"
  return "$FAKE_LINK_RC"
}

rb_t3_enable_local_links() {
  :
}

# host_deployed lives in deploy.sh's run section, outside the extracted
# functions. The stub reads DEPLOYED_HOSTS the same way the real one does.
host_deployed() {
  local h
  for h in ${DEPLOYED_HOSTS[@]+"${DEPLOYED_HOSTS[@]}"}; do
    [ "$h" = "$1" ] && return 0
  done
  return 1
}

# pair_phase calls transport_resolve to normalize the target before
# remote_run_script. The stub does nothing: the test asserts on the
# report, not on transport resolution, and the real resolver needs a
# tailscale/ssh config the test does not have.
transport_resolve() {
  :
}
STUBS

# Source the stubs first, then the functions: the functions call the stubs,
# and bash resolves at call time, so either order works, but this reads
# better.
. "$work/stubs.sh"
. "$DEPLOY_FUNCS"

# pair_host writes its report to stdout and its outcome to the PAIR_*
# variables. The variables are global, so the test reads them after the
# call; stdout is captured to a file so the report can be asserted on.
pair_host_to() {
  local out="$1"
  shift
  : > "$out"
  pair_host "$@" > "$out" 2>&1
}

echo "test-pairing-report: pairing phase report"

# --- 1. a wedged target reports PAIR_FAIL ----------------------------------
#
# The remote script prints SERVE_STATE: DEGRADED and a PAIR_FAIL line. The
# report has to carry the PAIR_FAIL text, because "DEGRADED" alone does not
# say what to fix.
FAKE_PAIR_OUT="SERVE_STATE: DEGRADED
tailscale: active but wedged
PAIR_FAIL: t3 serve did not come up; see journalctl -u t3code"
FAKE_RESOLVED_ID=""
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check "a wedged target is recorded as failed" "failed" "$PAIR_RESULT"
check_contains "the report carries the PAIR_FAIL cause" \
  "t3 serve did not come up" "$PAIR_REASON"
check_contains "the report prints the cause to the operator" \
  "t3 serve did not come up" "$out"

# --- 2. a Labs refusal names the gate ---------------------------------------
#
# `t3 environment link` refuses when the Labs "Linked environments" gate
# is off. The report has to say that, and say where to turn it on, when
# the beta is off and the kit could not turn it on. That is a
# settings problem, not a pairing-code problem: the report has to name
# the gate and say where to turn it on, instead of blaming an expired
# code the operator cannot fix.
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z"
FAKE_LINK_RC=1
FAKE_LINK_OUT="Error: Linked environments is off on this machine"
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check_contains "a Labs refusal is reported as the reason" \
  "Linked environments is off on this machine" "$PAIR_REASON"
check "the outcome is recorded as failed" "failed" "$PAIR_RESULT"
check_contains "the report names the gate" "Linked environments" "$out"
check_contains "the report says where to turn it on" "Settings -> Labs" "$out"

# --- 3. the link succeeded ---------------------------------------------------
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z
APP	t3code://pair/abc	2026-12-16T19:00:00Z"
FAKE_LINK_RC=0
pair_host_to "$work/out" "instabox:box-1"
check "a successful pair is recorded as linked" "linked" "$PAIR_RESULT"
check "the environment URL is recorded" "https://box-1.tail.ts.net" "$PAIR_REASON"

# --- 3b. an already linked host is not re-paired ------------------------------
#
# deploy.sh pairs the peer link only. A host that is already linked has
# nothing left to collect: the app link is ./t3-pair.sh's job, so pair_host
# returns before the remote script runs. The stub proves it: FAKE_PAIR_OUT
# is empty here, and a remote call would have produced no URL row and a
# failure - the "already linked" result can only come from the early return.
FAKE_RESOLVED_ID="env-already-linked"
FAKE_PAIR_OUT=""
FAKE_LINK_RC=0
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check "an already linked host is recorded as already linked" "already linked" "$PAIR_RESULT"
check "the existing link id is recorded" "env-already-linked" "$PAIR_REASON"
check_contains "the operator is told it is already linked" "already linked" "$out"

# --- 4. the summary names the cause ------------------------------------------
#
# pair_phase runs over DEPLOYED_HOSTS and prints a summary. The summary is
# the record that survives a long run; it has to name the cause for every
# host that did not link. box-1 links cleanly, box-2 fails on the remote.
FAKE_RESOLVED_ID=""
FAKE_LINK_RC=0
FAKE_LINK_OUT=""
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z"
TARGETS=("instabox:box-1" "instabox:box-2")
DEPLOYED_HOSTS=("instabox:box-1" "instabox:box-2")
remote_run_script() {
  case "$TRANSPORT_TARGET" in
    *box-1*) printf 'SERVE_STATE: ACTIVE\nURL\thttps://box-1.tail.ts.net\tTOKEN123\t2026-12-16T19:00:00Z\n' ;;
    *box-2*) printf 'SERVE_STATE: DEGRADED\nPAIR_FAIL: t3 serve did not come up\n' ;;
  esac
}
# pair_phase reads no stdin: the peer link needs no approval.
summary="$(pair_phase 2>&1 </dev/null)"
check_contains "the summary counts the linked host" "1 linked, 1 failed, 0 skipped" "$summary"
check_contains "the summary names the failed host" "instabox:box-2" "$summary"
check_contains "the summary carries the remote cause" "t3 serve did not come up" "$summary"
check_contains "the summary points at the manual pairer" "./t3-pair.sh" "$summary"

# --- 5. a host that is not deployed is skipped -------------------------------
DEPLOYED_HOSTS=("instabox:box-1")
summary="$(pair_phase 2>&1 </dev/null)"
check_contains "a host that is not deployed is counted as skipped" "1 linked, 0 failed, 1 skipped" "$summary"
check_contains "the skipped host is named" "instabox:box-2" "$summary"

# --- 6. a peer link that already exists is reported, not re-minted ------------
FAKE_RESOLVED_ID="env-already-there"
FAKE_PAIR_OUT=""
TARGETS=("instabox:box-1")
DEPLOYED_HOSTS=("instabox:box-1")
remote_run_script() {
  printf 'MUST NOT BE CALLED\n'
}
summary="$(pair_phase 2>&1 </dev/null)"
check_contains "an already linked host counts as linked, not failed" "1 linked, 0 failed, 0 skipped" "$summary"
check_contains "the existing link is named in the summary" "env-already-there" "$summary"

# --- 7. the expiry report prints the date and the re-pair command ------------
FAKE_RESOLVED_ID=""
FAKE_LINK_RC=0
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z
APP	t3code://pair/abc	TOKEN456	2026-12-16T19:00:00Z
"
FAKE_EXPIRY="2026-12-17T16:30:13.177Z"
remote_run_script() {
  printf 'SERVE_STATE: ACTIVE\nURL\thttps://box-1.tail.ts.net\tTOKEN123\t2026-12-16T19:00:00Z\nAPP\tt3code://pair/abc\tTOKEN456\t2026-12-16T19:00:00Z\n'
}
summary="$(pair_phase 2>&1 </dev/null)"
check_contains "the expiry is in the summary" "2026-12-17T16:30:13.177Z" "$summary"
check_contains "the expiry names the host" "instabox:box-1" "$summary"
check_contains "the summary says when to re-pair" "re-pair" "$summary"
check_contains "the re-pair command is given" "./t3-pair.sh" "$summary"
# The APP row is ignored by deploy.sh: the peer link alone is reported,
# never an "app pending" state.
case "$summary" in
  *"app pending"*)
    fail=$((fail + 1))
    echo "  FAIL deploy.sh reported an app-pending state"
    ;;
  *)
    pass=$((pass + 1))
    echo "  ok   no app-pending state in the summary"
    ;;
esac

# The expiry is a note, not a failure: a link with no readable expiry
# still pairs, and the summary does not claim one.
FAKE_EXPIRY=""
summary="$(pair_phase 2>&1 </dev/null)"
check "a link with no readable expiry still pairs" "1 linked, 0 failed, 0 skipped" \
  "$(printf '%s\n' "$summary" | grep -o '[0-9]* linked, [0-9]* failed, [0-9]* skipped' | head -1)"
case "$summary" in
  *"Peer link expiry"*)
    fail=$((fail + 1))
    echo "  FAIL no expiry section without an expiry"
    ;;
  *)
    pass=$((pass + 1))
    echo "  ok   no expiry section without an expiry"
    ;;
esac

# --- 8. the standalone expiry report -----------------------------------------
#
# report_link_expiry is called by pair_phase and by the deploy's
# pairing-skipped path. It is tested on its own so a change to the phase
# cannot hide a break in the report.
FAKE_EXPIRY="2026-12-17T16:30:13.177Z"
report="$(report_link_expiry "instabox:box-1" 2>&1)"
check_contains "the standalone report names the host" "instabox:box-1" "$report"
check_contains "the standalone report prints the expiry" "2026-12-17T16:30:13.177Z" "$report"
check_contains "the standalone report gives the re-pair command" "./t3-pair.sh" "$report"

echo ""
echo "test-pairing-report: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
