#!/usr/bin/env bash
# test-pairing-report.sh — a failed pairing must say why, and keep saying it.
#
# What is under test: the pairing phase of deploy.sh records what
# happened to every host and ends with a summary that repeats the cause.
#
# The failure this file exists to prevent: a deploy printed
# "pairing failed (see above)" and nothing else. The cause was in the
# scrollback, and the summary at the bottom of the run — the part an
# operator actually reads, and the part that survives being piped to a
# file — said nothing. A live deploy that failed both pairings was
# diagnosed as "stuck" for want of that line.
#
# The properties under test:
#
#   1. A host the target could not pair reports the remote's own reason.
#   2. A host whose local link failed reports the CLI's error line.
#   3. A host that linked reports success.
#   4. The summary names the cause of every host, and counts the outcomes.
#   5. The summary survives on its own: the cause is in the summary, not
#      only in the detail lines above it.
#
# The two functions are extracted from deploy.sh rather than sourced from
# it, because sourcing deploy.sh would run its argument parsing and its
# config loading.
#
# Usage: scripts/test-pairing-report.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

pass=0
fail=0

check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    pass=$((pass + 1))
    echo "  ok   $label"
  else
    fail=$((fail + 1))
    echo "  FAIL $label"
    echo "       want: $(printf '%s' "$want" | tr '\n' '|')"
    echo "       got:  $(printf '%s' "$got" | tr '\n' '|')"
  fi
}

check_contains() {
  local label="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*)
      pass=$((pass + 1))
      echo "  ok   $label"
      ;;
    *)
      fail=$((fail + 1))
      echo "  FAIL $label"
      echo "       want to contain: $needle"
      echo "       got: $(printf '%s' "$haystack" | tr '\n' '|')"
      ;;
  esac
}

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# --- extract the two functions under test -----------------------------------
sed -n '/^pair_host() {/,/^}/p' "$DIR/deploy.sh" > "$work/pair_host.sh"
sed -n '/^pair_phase() {/,/^}/p' "$DIR/deploy.sh" > "$work/pair_phase.sh"
sed -n '/^report_link_expiry() {/,/^}/p' "$DIR/deploy.sh" > "$work/report_link_expiry.sh"
sed -n '/^rb_t3_offer_app_link() {/,/^}/p' "$DIR/lib/t3.sh" > "$work/rb_t3_offer_app_link.sh"
for f in pair_host pair_phase report_link_expiry rb_t3_offer_app_link; do
  if [ ! -s "$work/$f.sh" ]; then
    echo "FAIL: could not extract $f() from deploy.sh" >&2
    exit 1
  fi
done

# The state the functions under test rely on.
PAIR_TTL="15m"
PAIR_ACCESS="full-access"
RB_OPEN_APP_LINKS=true
SCRIPTS_DIR="$DIR/scripts"
TARGETS=()
TRANSPORT_TARGET=""
DEPLOYED_HOSTS=()

# The pairing outcome. deploy.sh declares these at file scope; the test
# declares them too, because it runs the functions on their own.
PAIR_RESULT=""
PAIR_REASON=""
PAIR_NOTE=""
PAIR_APP_PENDING=false

# The stubs. The behaviour is keyed on the TARGET, so one run can mix a
# host that pairs and a host that does not.
#
# FAKE_PAIR_OUT is what the remote pairing script "printed".
# FAKE_LINK_RC is the exit status of the local link, and FAKE_LINK_OUT
# is what the CLI printed when it failed.
# FAKE_RESOLVED_ID is the id of an existing local link, or empty.
FAKE_PAIR_OUT=""
FAKE_LINK_RC=0
FAKE_LINK_OUT=""
FAKE_RESOLVED_ID=""
FAKE_EXPIRY=""
# FAKE_APP_RUNNING — 0 means the T3 Code desktop app appears to be running
# (the default), 1 means it does not, which triggers the app-pending
# warning.
FAKE_APP_RUNNING=0

# shellcheck source=/dev/null
source "$work/pair_host.sh"
# shellcheck source=/dev/null
source "$work/pair_phase.sh"
# shellcheck source=/dev/null
source "$work/report_link_expiry.sh"
# shellcheck source=/dev/null
source "$work/rb_t3_offer_app_link.sh"

host_deployed() {
  local h
  for h in "${DEPLOYED_HOSTS[@]:-}"; do
    [ "$h" = "$1" ] && return 0
  done
  return 1
}

transport_resolve() { :; }
remote_run_script() { printf '%s\n' "$FAKE_PAIR_OUT"; }
rb_t3_resolve_id() { printf '%s' "$FAKE_RESOLVED_ID"; }
rb_t3_alias_candidates() { printf '%s\n' "$1"; }
rb_t3_link_expiry() { printf '%s' "$FAKE_EXPIRY"; }
rb_t3_link() {
  [ "$FAKE_LINK_RC" -eq 0 ] || { printf '%s\n' "$FAKE_LINK_OUT"; return "$FAKE_LINK_RC"; }
  echo "linked"
  return 0
}
rb_t3_desktop_app_running() { return "$FAKE_APP_RUNNING"; }
# The real opener would launch the desktop app; here it always succeeds.
rb_t3_open_app_link() { return 0; }
# pair_host turns the Labs gate on before it links. The real function
# would write the operator's own settings.json, so it is stubbed here.
rb_t3_enable_local_links() { :; }

# pair_host_to FILE — run pair_host, writing its output to FILE.
#
# The output goes to a file rather than a command substitution: the
# command substitution would run pair_host in a subshell, and the
# outcome it records in PAIR_RESULT and PAIR_REASON would be lost with
# the subshell. The test asserts on those variables directly.
pair_host_to() {
  local out_file="$1" host="$2"
  TARGET="$host"
  pair_host "$host" > "$out_file" 2>&1
}

# --- 1. the target could not mint a token ----------------------------------
#
# The remote script names the cause on its PAIR_FAIL line and the state
# on its SERVE_STATE line. The report has to carry the cause, not just
# the state.
FAKE_PAIR_OUT="SERVE_STATE: DEGRADED
PAIR_FAIL: tailscale control connection is unhealthy"
FAKE_RESOLVED_ID=""
FAKE_LINK_RC=0
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check "a wedged target reports the remote's reason" \
  "tailscale control connection is unhealthy" "$PAIR_REASON"
check "the outcome is recorded as failed" "failed" "$PAIR_RESULT"
check_contains "the detail line names the cause" "tailscale control connection is unhealthy" "$out"

# --- 2. the local link failed ----------------------------------------------
#
# The CLI prints the reason and then a stack trace. The report keeps the
# first meaningful line: the reason is what the operator acts on, and
# the stack trace is noise.
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z"
FAKE_LINK_RC=1
FAKE_LINK_OUT="PeerLinkError: https://box-1.tail.ts.net did not answer (ECONNREFUSED).
    at async Object.link (/app/server/link.js:88:11)"
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check "a failed link reports the CLI's reason" \
  "PeerLinkError: https://box-1.tail.ts.net did not answer (ECONNREFUSED)." "$PAIR_REASON"
check "the outcome is recorded as failed" "failed" "$PAIR_RESULT"
check_contains "the manual command is still printed" "t3 environment link" "$out"

# --- 2b. the link failed because the Labs gate is off -------------------------
#
# The server refuses with "Linked environments is off on this machine"
# when the beta is off and the kit could not turn it on. That is a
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

# --- 3b. an already peer-linked host still gets an app link -----------------
#
# The peer link and the app's environment catalog are two different
# credentials. A host that is already peer-linked can still be missing
# from the app, and the reason it was missing is that the deploy
# short-circuited on the peer link and never minted an app link.
#
# So the app link is minted and offered every time. The peer link is
# left alone: replacing a working one would be the wrong kind of fix.
FAKE_RESOLVED_ID="env-already-linked"
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z
APP	t3code://pair/fresh	2026-12-16T19:00:00Z"
FAKE_LINK_RC=0
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check "an already linked host is recorded as already linked" \
  "already linked" "$PAIR_RESULT"
check_contains "the existing peer link is named" "env-already-linked" "$out"
check_contains "a fresh app link is still minted" "t3code://pair/fresh" "$out"
check_contains "the app link is offered to the operator" "click Allow" "$out"

# The peer link must not be re-made. rb_t3_link would print "linked";
# the stub records that it was called.
FAKE_RESOLVED_ID="env-already-linked"
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z
APP	t3code://pair/fresh	2026-12-16T19:00:00Z"
FAKE_LINK_RC=0
LINK_CALLS=0
rb_t3_link() { LINK_CALLS=$((LINK_CALLS + 1)); echo "linked"; }
pair_host_to "$work/out" "instabox:box-1"
check "the existing peer link is not replaced" "0" "$LINK_CALLS"

# --- 3c. an already linked host whose target minted no app link -------------
#
# The peer link is there and works, so this is not a failure. But the
# app's environment list will not show the host, and the operator has
# to be told that, with the way to fix it.
FAKE_RESOLVED_ID="env-already-linked"
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE"
FAKE_LINK_RC=0
pair_host_to "$work/out" "instabox:box-1"
out="$(cat "$work/out")"
check "an already linked host with no app link is not a failure" \
  "already linked" "$PAIR_RESULT"
check_contains "the missing app link is named" "environment list will not show" "$out"
check_contains "the way to mint one by hand is given" "t3-pair.sh" "$out"

# --- 4. the summary carries the cause ---------------------------------------
#
# This is the property the whole file exists for: the cause has to be in
# the summary, not only in the detail lines above it.
#
# box-1 is wedged; box-2 pairs. The summary has to count both and name
# the cause of the one that failed.
FAKE_RESOLVED_ID=""
FAKE_LINK_RC=0
FAKE_PAIR_OUT=""
TARGETS=("instabox:box-1" "instabox:box-2")
DEPLOYED_HOSTS=("instabox:box-1" "instabox:box-2")
remote_run_script() {
  case "$TARGET" in
    *box-1) printf 'SERVE_STATE: DEGRADED\nPAIR_FAIL: tailscale control connection is unhealthy' ;;
    *)      printf 'SERVE_STATE: ACTIVE\nURL\thttps://box-2.tail.ts.net\tTOKEN123\t2026-12-16T19:00:00Z' ;;
  esac
}
summary="$(printf 'y\ny\n' | pair_phase 2>&1)"
check_contains "the summary reports the pairing counts" "1 linked, 0 awaiting Allow in the app, 1 failed, 0 skipped" "$summary"
check_contains "the summary names the failed host" "instabox:box-1" "$summary"
check_contains "the summary repeats the cause" "tailscale control connection is unhealthy" "$summary"
check_contains "the summary names the linked host" "instabox:box-2" "$summary"

# --- 5. the summary survives on its own --------------------------------------
#
# The cause is checked in the summary alone, so a reader of the summary
# — and not the scrollback above it — learns why the pairing failed.
summary_only="$(printf '%s\n' "$summary" | sed -n '/^  Pairing:/,$p')"
check_contains "the cause is in the summary block itself" \
  "tailscale control connection is unhealthy" "$summary_only"

# --- 6. a skipped host is counted, with its own reason ----------------------
FAKE_RESOLVED_ID=""
TARGETS=("instabox:box-1")
DEPLOYED_HOSTS=("instabox:box-1")
summary="$(printf 'n\n' | pair_phase 2>&1)"
check_contains "a skipped host is counted as skipped" "0 linked, 0 awaiting Allow in the app, 0 failed, 1 skipped" "$summary"
check_contains "the summary names the skipped host" "instabox:box-1" "$summary"

# --- 7. a host that did not deploy is reported ------------------------------
TARGETS=("instabox:box-1")
DEPLOYED_HOSTS=()
summary="$(printf 'y\n' | pair_phase 2>&1)"
check_contains "a host that did not deploy is counted as skipped" \
  "0 linked, 0 awaiting Allow in the app, 0 failed, 1 skipped" "$summary"
check_contains "the summary says it was not deployed" "not deployed" "$summary"

# --- 8. the peer link's expiry is reported ---------------------------------
#
# A peer link does not last forever. The CLI records an expiresAt, and
# when it passes the environment stops being reachable — with no
# explanation anywhere else. An operator who has not seen the date will
# find out by the environment going dark.
FAKE_RESOLVED_ID=""
FAKE_EXPIRY="2026-12-17T16:30:13.177Z"
TARGETS=("instabox:box-1")
DEPLOYED_HOSTS=("instabox:box-1")
remote_run_script() {
  printf 'SERVE_STATE: ACTIVE\nURL\thttps://box-1.tail.ts.net\tTOKEN123\t2026-12-16T19:00:00Z\nAPP\tt3code://pair/abc\tTOKEN456\t2026-12-16T19:00:00Z\n'
}
summary="$(printf 'y\n' | pair_phase 2>&1)"
check_contains "the expiry is in the summary" "2026-12-17T16:30:13.177Z" "$summary"
check_contains "the expiry names the host" "instabox:box-1" "$summary"
check_contains "the summary says when to re-pair" "re-pair" "$summary"
check_contains "the re-pair command is given" "./t3-pair.sh" "$summary"
# The APP row means the app link still needs a human Allow: the host is
# reported as its own state, not as plain "linked".
check_contains "a pending app approval is its own state" "peer-linked, app pending" "$summary"

# The expiry is a note, not a failure: a link with no readable expiry
# still pairs, and the summary does not claim one.
FAKE_EXPIRY=""
summary="$(printf 'y\n' | pair_phase 2>&1)"
check "a link with no readable expiry still pairs" "1 linked, 1 awaiting Allow in the app, 0 failed, 0 skipped" \
  "$(printf '%s\n' "$summary" | grep -o '[0-9]* linked, [0-9]* awaiting Allow in the app, [0-9]* failed, [0-9]* skipped' | head -1)"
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

# --- 8b. the app-not-running warning ----------------------------------------
#
# The app can only show the Allow prompt while it runs, so a host paired
# while it is off ends up peer-linked with the app side never set up.
# The kit cannot read the app's catalog back, so the warning is the one
# early signal it can give.
FAKE_APP_RUNNING=1
FAKE_RESOLVED_ID=""
FAKE_LINK_RC=0
FAKE_PAIR_OUT="SERVE_STATE: ACTIVE
URL\thttps://box-1.tail.ts.net\tTOKEN123\t2026-12-16T19:00:00Z
APP\tt3code://pair/abc\tTOKEN456\t2026-12-16T19:00:00Z
"
pair_host_to "$work/warn.out" "instabox:box-1"
check_contains "a missing desktop app is warned about" \
  "the T3 Code desktop app does not appear to be running" "$(cat "$work/warn.out")"
FAKE_APP_RUNNING=0

# --- 9. the expiry report works on its own ---------------------------------
#
# A deploy that skips pairing still leaves links on a deadline, so the
# report has to be usable without the pairing phase.
FAKE_EXPIRY="2026-12-17T16:30:13.177Z"
out="$(report_link_expiry instabox:box-1 2>&1)"
check_contains "the standalone report names the expiry" "2026-12-17T16:30:13.177Z" "$out"
check_contains "the standalone report names the host" "instabox:box-1" "$out"
check_contains "the standalone report says when to re-pair" "re-pair" "$out"

FAKE_EXPIRY=""
out="$(report_link_expiry instabox:box-1 2>&1)"
check "the standalone report says nothing without an expiry" "" "$out"

echo ""
if [ "$fail" -eq 0 ]; then
  echo "=== result: $pass passed, 0 failed ==="
  exit 0
fi
echo "=== result: $pass passed, $fail failed ===" >&2
exit 1
