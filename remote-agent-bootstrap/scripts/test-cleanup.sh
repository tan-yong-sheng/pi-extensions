#!/usr/bin/env bash
# test-cleanup.sh — behavioural tests for lib/cleanup.sh.
#
# The property under test: a library that cleans up after itself does not
# take the caller's cleanup with it, and does not leave its own temporary
# state behind.
#
# Two defects motivated these tests:
#
#   1. lib/api.sh set `trap 'rm -rf $IB_TMP' EXIT` at source time. That
#      REPLACED the trap, so a script that had already set its own cleanup
#      lost it. Test scripts that sourced lib/api.sh kept their temporary
#      directory forever; hundreds were left in TMPDIR.
#   2. lib/accounts.sh created a temporary cache directory and never
#      removed it. Every command that listed accounts left a directory
#      behind; a long-running fleet accumulated thousands of them.
#
# A note on how these tests observe a trap: an EXIT trap runs when the
# process exits, so its effect cannot be seen from inside that process.
# Each case therefore runs in its own script and is checked from here.
#
# Usage: scripts/test-cleanup.sh

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

# A file the suite creates and does not remove is a leak like any other:
# this one survived every run of the suite, and a validation run must
# leave the scratch directory exactly as it found it.
calls_file="$(mktemp "${TMPDIR:-/tmp}/tmp.calls.XXXXXX")" || exit 1
[ -n "$calls_file" ] && [ -f "$calls_file" ] || exit 1
rb_trap_add "rm -f $(printf '%q' "$calls_file")"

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

# exists PATH — print "yes" when PATH is there, "no" when it is not.
exists() {
  if [ -e "$1" ]; then printf 'yes'; else printf 'no'; fi
}

# --- a trap body survives being read back and re-registered ---------------

# The trap is read back with `trap -p EXIT`, which prints it in
# shell-quoted form. A body that contains a single quote, a double quote
# or a variable must survive that round trip: the body is read as text,
# never executed while it is being read.
cat > "$work/case-roundtrip.sh" << 'CASE'
DIR="$1"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

rb_trap_add "echo 'it'\"'\"'s here'"
rb_trap_add 'echo "marker=$marker"'
# The marker is set AFTER registration on purpose: a body that expanded
# its variables eagerly would capture the unset value and the check below
# would read "marker=" instead of the expanded one.
marker="expanded-at-run-time"
rb_trap_add "echo 'a path with spaces'"
CASE
out="$(bash "$work/case-roundtrip.sh" "$DIR" 2>&1)"
check "a body with a single quote survives" "1" \
  "$(printf '%s' "$out" | grep -o "it's here" | wc -l | tr -d ' ')"
check "a variable in a body expands when the trap runs" "1" \
  "$(printf '%s' "$out" | grep -o 'marker=expanded-at-run-time' | wc -l | tr -d ' ')"
check "a body with spaces survives" "1" \
  "$(printf '%s' "$out" | grep -o 'a path with spaces' | wc -l | tr -d ' ')"

# --- the subshell test works on Bash 3.2 ---------------------------------

# macOS still ships Bash 3.2. BASHPID arrived in Bash 4.0, and its
# fallback ($$) does not change inside a subshell there, so a test based
# on BASHPID would silently never fire. BASH_SUBSHELL exists in 3.2.
cat > "$work/case-bash32.sh" << 'CASE'
DIR="$1"; work="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

parent_state="$work/parent-state"
mkdir -p "$parent_state"
trap 'rm -rf "$parent_state"' EXIT

# Simulate Bash 3.2: no BASHPID.
unset BASHPID

(
  rb_trap_add "rm -rf $(printf '%q' "$work/sub-added")"
  mkdir -p "$work/sub-added"
)

# The parent's state must still be here: the subshell did not run the
# parent's cleanup. And the subshell's own cleanup must have run: the
# directory it registered is gone.
[ -d "$parent_state" ] || exit 1
[ ! -e "$work/sub-added" ] || exit 1
CASE
if bash "$work/case-bash32.sh" "$DIR" "$work"; then
  pass=$((pass + 1))
  echo "  ok   the subshell test works without BASHPID"
else
  fail=$((fail + 1))
  echo "  FAIL the subshell test works without BASHPID"
  echo "       without BASHPID the subshell chained the parent's trap"
fi

# --- the caller's own cleanup still runs ---

# The caller sets its own trap, then rb_trap_add extends it. Both run when
# the script exits: the caller's directory goes, and so does the added one.
cat > "$work/case-caller.sh" << 'CASE'
DIR="$1"; work="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

caller="$work/caller"
added="$work/added"
mkdir -p "$caller" "$added"

trap 'rm -rf "$caller"' EXIT
rb_trap_add "rm -rf $(printf '%q' "$added")"
CASE
bash "$work/case-caller.sh" "$DIR" "$work"
check "the caller's cleanup still runs" "no" "$(exists "$work/caller")"
check "the added cleanup runs" "no" "$(exists "$work/added")"

# --- a subshell does not take the parent's cleanup with it ---

# A subshell inherits the parent's EXIT trap. If it extended that trap, the
# subshell would delete the parent's temporary directory when it exited.
cat > "$work/case-subshell.sh" << 'CASE'
DIR="$1"; work="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

parent_state="$work/parent-state"
mkdir -p "$parent_state"

trap 'rm -rf "$parent_state"' EXIT

(
  # The subshell adds its own cleanup. The parent's state must survive.
  rb_trap_add "rm -rf $(printf '%q' "$work/sub-added")"
  mkdir -p "$work/sub-added"
)

# The parent's state must still be here: the subshell did not run the
# parent's cleanup. And the subshell's own cleanup must have run: the
# directory it registered is gone.
[ -d "$parent_state" ] || exit 1
[ ! -e "$work/sub-added" ] || exit 1
CASE
if bash "$work/case-subshell.sh" "$DIR" "$work"; then
  pass=$((pass + 1))
  echo "  ok   a subshell does not delete the parent's state"
else
  fail=$((fail + 1))
  echo "  FAIL a subshell does not delete the parent's state"
  echo "       the parent's directory was removed by the subshell"
fi

# --- adding the same command twice does not duplicate it ---

cat > "$work/case-dup.sh" << 'CASE'
DIR="$1"; work="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

dup="$work/dup"
rb_trap_add "rm -rf $(printf '%q' "$dup")"
rb_trap_add "rm -rf $(printf '%q' "$dup")"
trap -p EXIT
CASE
body="$(bash "$work/case-dup.sh" "$DIR" "$work")"
# `trap -p EXIT` prints the body in shell-quoted form, so the path in the
# output is quoted differently than it was written. The count is taken on
# the path itself, not on the whole command.
count="$(printf '%s' "$body" | grep -o "dup" | wc -l | tr -d ' ')"
check "the same command is added once" "1" "$count"

# --- lib/api.sh leaves no scratch directory behind ---

# lib/api.sh creates its scratch directory when it is sourced. The
# directory must not survive the command that sourced it.
#
# Only the directories this test creates are counted: the machine may
# already hold leftovers from earlier runs, and those are not this test's
# business.
before="$(ls -d "${TMPDIR:-/tmp}"/ib-api.* 2>/dev/null | wc -l | tr -d ' ')"
(
  # shellcheck source=lib/api.sh
  source "$DIR/lib/api.sh"
)
source_rc=$?
check "lib/api.sh sources cleanly" "0" "$source_rc"
after="$(ls -d "${TMPDIR:-/tmp}"/ib-api.* 2>/dev/null | wc -l | tr -d ' ')"
check "lib/api.sh leaves no scratch directory behind" "$before" "$after"

# --- lib/api.sh does not take the caller's cleanup with it ---

# lib/api.sh used to set its own EXIT trap when it was sourced. That
# REPLACED the trap the caller had already set, and the caller's temporary
# directory was left behind. This is the defect that left hundreds of
# directories in TMPDIR.
cat > "$work/case-api-trap.sh" << 'CASE'
DIR="$1"; work="$2"
caller_state="$work/caller-state"
mkdir -p "$caller_state"

trap 'rm -rf "$caller_state"' EXIT

# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
CASE
bash "$work/case-api-trap.sh" "$DIR" "$work"
check "lib/api.sh does not take the caller's cleanup" "no" "$(exists "$work/caller-state")"

# --- lib/accounts.sh leaves no cache directory behind ---

acc_home="$work/acc"
mkdir -p "$acc_home"
cat > "$acc_home/config.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"
EOF

before="$(ls -d "${TMPDIR:-/tmp}"/rb-accounts.* 2>/dev/null | wc -l | tr -d ' ')"
(
  # shellcheck source=lib/config.sh
  source "$DIR/lib/config.sh"
  # shellcheck source=lib/api.sh
  source "$DIR/lib/api.sh"
  # shellcheck source=lib/accounts.sh
  source "$DIR/lib/accounts.sh"
  RB_CONFIG_DEFAULT="$acc_home/config.toml"

  # A fake API: the account lists one machine.
  ib_request() {
    printf '{"machines":[{"name":"dev-box"}]}' > "$(ib_body_file)"
    printf '200'
  }

  ib_account_list_machines work >/dev/null 2>&1
)
setup_rc=$?
check "the account-cache setup ran cleanly" "0" "$setup_rc"
after="$(ls -d "${TMPDIR:-/tmp}"/rb-accounts.* 2>/dev/null | wc -l | tr -d ' ')"
check "lib/accounts.sh leaves no cache directory behind" "$before" "$after"

# --- the account cache still works: one API call for two lookups ---

# The counter file lives outside the work directory: a subshell inherits the
# parent's EXIT trap, and that trap removes the work directory when the
# subshell ends. It is registered with rb_trap_add, so it is removed when
# this script ends, and not before.
: > "$calls_file"
(
  # shellcheck source=lib/config.sh
  source "$DIR/lib/config.sh"
  # shellcheck source=lib/api.sh
  source "$DIR/lib/api.sh"
  # shellcheck source=lib/accounts.sh
  source "$DIR/lib/accounts.sh"
  RB_CONFIG_DEFAULT="$acc_home/config.toml"

  ib_request() {
    echo x >> "$calls_file"
    printf '{"machines":[{"name":"dev-box"}]}' > "$(ib_body_file)"
    printf '200'
  }

  ib_account_list_machines work >/dev/null 2>&1
  ib_account_list_machines work >/dev/null 2>&1
)
check "the account cache still avoids the second API call" "1" "$(wc -l < "$calls_file" | tr -d ' ')"

# --- two cleanups in one subshell both run ---

# A subshell that registers two cleanups must run BOTH of them. The
# subshell branch used to REPLACE the trap on every registration, so the
# first registration was thrown away and its directory survived. That is
# exactly what happens when a script sources two cleanup-aware libraries:
# lib/api.sh registers its scratch directory, lib/accounts.sh registers its
# cache, and the second replaced the first. The scratch directory was left
# behind in TMPDIR.
#
# The parent's state must still survive: the subshell drops the INHERITED
# trap, not its own registrations.
cat > "$work/case-two-in-subshell.sh" << 'CASE'
DIR="$1"; work="$2"
# shellcheck source=lib/cleanup.sh
source "$DIR/lib/cleanup.sh"

parent_state="$work/parent-state"
first="$work/first"
second="$work/second"
mkdir -p "$parent_state" "$first" "$second"

trap 'rm -rf "$parent_state"' EXIT

(
  rb_trap_add "rm -rf $(printf '%q' "$first")"
  rb_trap_add "rm -rf $(printf '%q' "$second")"
)

# The parent's state must still be here.
[ -d "$parent_state" ] || exit 1
# The subshell's own state must be gone. Both of them.
[ ! -d "$first" ] || exit 1
[ ! -d "$second" ] || exit 1
CASE
if bash "$work/case-two-in-subshell.sh" "$DIR" "$work"; then
  pass=$((pass + 1))
  echo "  ok   two cleanups in one subshell both run"
else
  fail=$((fail + 1))
  echo "  FAIL two cleanups in one subshell both run"
  echo "       the subshell replaced its first cleanup instead of chaining it"
fi

# --- sourcing two cleanup-aware libraries leaves nothing behind ---

# The concrete shape of the defect: lib/api.sh and lib/accounts.sh are
# both sourced, each registering its own temporary directory. Both
# directories must be gone when the subshell ends.
acc_home="$work/acc2"
mkdir -p "$acc_home"
cat > "$acc_home/config.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"
EOF

before="$(ls -d "${TMPDIR:-/tmp}"/ib-api.* 2>/dev/null | wc -l | tr -d ' ')"
(
  # shellcheck source=lib/config.sh
  source "$DIR/lib/config.sh"
  # shellcheck source=lib/api.sh
  source "$DIR/lib/api.sh"
  # shellcheck source=lib/accounts.sh
  source "$DIR/lib/accounts.sh"
  RB_CONFIG_DEFAULT="$acc_home/config.toml"

  ib_request() {
    printf '{"machines":[{"name":"dev-box"}]}' > "$(ib_body_file)"
    printf '200'
  }

  ib_account_list_machines work >/dev/null 2>&1
)
setup_rc=$?
check "sourcing the two libraries ran cleanly" "0" "$setup_rc"
after="$(ls -d "${TMPDIR:-/tmp}"/ib-api.* 2>/dev/null | wc -l | tr -d ' ')"
check "sourcing two libraries leaves no scratch directory behind" "$before" "$after"

echo ""
echo "  $pass passed, $fail failed"
[ "$fail" -eq 0 ] || exit 1
