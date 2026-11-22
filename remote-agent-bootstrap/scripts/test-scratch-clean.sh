#!/usr/bin/env bash
# test-scratch-clean.sh — a run must not leave a scratch directory behind.
#
# The library scratch directories are named:
#   ib-api.*       created by lib/api.sh
#   rb-accounts.*  created by lib/accounts.sh
#
# They are what filled TMPDIR: thousands of them, ~59 MB. The cause was
# a script that sourced a cleanup-aware library and THEN set a plain
# `trap ... EXIT`. That replaces the library's EXIT trap, so the library's
# cleanup never runs and its directory stays.
#
# The failure is invisible from the inside: the offending script's own
# trap still runs, nothing errors, and the directory just accumulates.
#
# This test therefore checks behavior, not source text:
#   1. a script that sets a plain trap after sourcing the library leaves
#      the library's directory behind  -> the defect is reproducible
#   2. a script that uses rb_trap_add instead does not
#   3. the kit's own commands leave nothing behind
#
# Usage: scripts/test-scratch-clean.sh
# Exit: 0 when every check passes, 1 otherwise.

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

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

# count PATTERN -- how many scratch directories of that kind exist now.
count() {
  find "${TMPDIR:-/tmp}" -maxdepth 1 -name "$1" -type d 2>/dev/null | wc -l | tr -d ' '
}

# The suite's own scratch is counted as ANY entry, not only a directory:
# a leaked counter file is a file, and a counter that only looks at
# directories cannot see it.
count_any() {
  find "${TMPDIR:-/tmp}" -maxdepth 1 -name "$1" 2>/dev/null | wc -l | tr -d ' '
}

# The library scratch directory is created with a known prefix. A test
# case gets its own TMPDIR so it cannot see -- or disturb -- the real one.
count_in() {
  local dir="$1" pattern="$2"
  find "$dir" -maxdepth 1 -name "$pattern" -type d 2>/dev/null | wc -l | tr -d ' '
}

# --- 1. the defect reproduces --------------------------------------------
#
# A plain trap set AFTER the source replaces the library's cleanup, so
# the library's scratch directory survives the process.
cat > "$work/case-plain-trap.sh" << 'CASE'
DIR="$1"
TMPROOT="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"

# This trap is set AFTER the library registered its cleanup, so it
# replaces it. The library's directory is now orphaned.
trap 'rm -f "$TMPROOT/plain.txt"' EXIT
echo hi > "$TMPROOT/plain.txt"
CASE

mkdir -p "$work/tmp-plain"
TMPDIR="$work/tmp-plain" bash "$work/case-plain-trap.sh" "$DIR" "$work/tmp-plain" >/dev/null 2>&1
check "a plain trap after the source orphans the library's directory" "1" \
  "$(count_in "$work/tmp-plain" 'ib-api.*')"

# --- 2. rb_trap_add does not orphan it ------------------------------------
#
# The same script, but the caller's cleanup is registered with
# rb_trap_add, so it chains onto the library's cleanup instead of
# replacing it. Both cleanups run.
cat > "$work/case-rb-trap-add.sh" << 'CASE'
DIR="$1"
TMPROOT="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"

rb_trap_add 'rm -f "$TMPROOT/chained.txt"'
echo hi > "$TMPROOT/chained.txt"
CASE

mkdir -p "$work/tmp-chained"
TMPDIR="$work/tmp-chained" bash "$work/case-rb-trap-add.sh" "$DIR" "$work/tmp-chained" >/dev/null 2>&1
check "rb_trap_add keeps the library's cleanup" "0" \
  "$(count_in "$work/tmp-chained" 'ib-api.*')"
check "rb_trap_add still runs the caller's own cleanup" "no" \
  "$([ -e "$work/tmp-chained/chained.txt" ] && echo yes || echo no)"

# --- 3. both libraries together, in one subshell -------------------------
#
# This is the shape that leaked two directories at a time: two
# cleanup-aware libraries sourced into the same subshell.
cat > "$work/case-two-libs.sh" << 'CASE'
DIR="$1"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
echo "loaded"
CASE

mkdir -p "$work/tmp-two"
TMPDIR="$work/tmp-two" bash "$work/case-two-libs.sh" "$DIR" >/dev/null 2>&1
check "two libraries in one shell leave no api scratch directory" "0" \
  "$(count_in "$work/tmp-two" 'ib-api.*')"
check "two libraries in one shell leave no account cache directory" "0" \
  "$(count_in "$work/tmp-two" 'rb-accounts.*')"

# --- 4. the kit's own commands leave nothing behind ----------------------
#
# The real guard: run the kit's commands and count what they left.
#
# Three kinds of scratch are counted, not two. A test script's OWN work
# directory counts as well: a test that set its trap and then sourced a
# library which replaced that trap left its directory behind, and the
# library-level counters could not see it. The suite's own scratch is
# part of the contract.
before_api="$(count 'ib-api.*')"
before_accounts="$(count 'rb-accounts.*')"
before_own="$(count_any 'tmp.*')"

# These are the commands that touch the API and the account cache. They
# are read-only and do not reach the network for the config checks.
./scripts/test-config.sh >/dev/null 2>&1
./scripts/test-accounts.sh >/dev/null 2>&1
./scripts/test-discovery.sh >/dev/null 2>&1
./scripts/test-cleanup.sh >/dev/null 2>&1

check "the kit's commands leave no api scratch directory" "$before_api" "$(count 'ib-api.*')"
check "the kit's commands leave no account cache directory" "$before_accounts" "$(count 'rb-accounts.*')"
check "the kit's commands leave no scratch directory of their own" "$before_own" "$(count_any 'tmp.*')"

echo
if [ "$fail" -eq 0 ]; then
  echo "  $pass passed, 0 failed"
  exit 0
fi
echo "  $pass passed, $fail failed"
exit 1
