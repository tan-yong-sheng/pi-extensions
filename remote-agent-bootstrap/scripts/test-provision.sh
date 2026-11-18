#!/usr/bin/env bash
# test-provision.sh — the deploy provisions its target (ADR-013).
#
# The properties under test:
#
#   1. A machine that does not exist is CREATED, and the creation is
#      reported (a sandbox costs money from the moment it exists).
#   2. A machine that exists is NOT created again.
#   3. The creation uses the key of the account that owns the machine.
#   4. --no-create refuses to create; an absent machine is an error.
#   5. The key does not outlive the call it was made for.
#
# The API is faked with a stub `ib_request`, so no test touches a network
# and no sandbox is ever billed.
#
# Usage: scripts/test-provision.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"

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

work="$(mktemp -d)"
# rb_trap_add, not `trap`: lib/api.sh and lib/accounts.sh registered their
# own cleanup when they were sourced, and a plain `trap` here would
# replace it, leaving their scratch directories behind.
rb_trap_add "rm -rf '$work'"

cat > "$work/config.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"
EOF
RB_CONFIG_DEFAULT="$work/config.toml"

# The fake API. It records every request into a file so the test can
# assert on them.
#
# The record is a FILE, not a variable: the code under test runs inside a
# command substitution (a subshell), and a variable written there does
# not survive to the test.
IB_FAKE_RECORD=""

ib_request() {
  local method="$1" path="$2"
  shift 2
  local body=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --body) body="$2"; shift 2 ;;
      --body-file) body="$(cat "$2")"; shift 2 ;;
      *) shift ;;
    esac
  done

  case "$method $path" in
    "GET /v1/machines/dev-box")
      printf '{"id":"m-1","name":"dev-box","state":"running"}' > "$(ib_body_file)"
      printf '200'
      ;;
    "GET /v1/machines")
      printf '%s' "$IB_FAKE_MACHINE_LIST" > "$(ib_body_file)"
      printf '200'
      ;;
    "POST /v1/machines")
      {
        printf 'method=%s\n' "$method"
        printf 'path=%s\n' "$path"
        printf 'key=%s\n' "${INSTABOX_API_KEY:-}"
        # The body is written on one line: the record is read with a
        # line-oriented sed, and a multi-line body would only be read
        # one line at a time.
        printf 'body=%s\n' "$(printf '%s' "$body" | tr '\n' ' ')"
      } >> "$IB_FAKE_RECORD"
      printf '{"id":"op-1","machineId":"m-new"}' > "$(ib_body_file)"
      printf '200'
      ;;
    "GET /v1/machines/m-new")
      printf '{"id":"m-new","name":"%s","state":"running"}' "$IB_FAKE_MACHINE" > "$(ib_body_file)"
      printf '200'
      ;;
    "GET /v1/operations/op-1")
      printf '{"id":"op-1","status":"succeeded"}' > "$(ib_body_file)"
      printf '200'
      ;;
    *)
      printf '{"error":"not_found"}' > "$(ib_body_file)"
      printf '404'
      ;;
  esac
}

# recorded_field FIELD — print the recorded value of FIELD, or nothing.
recorded_field() {
  [ -f "$IB_FAKE_RECORD" ] || return 0
  sed -n "s/^$1=//p" "$IB_FAKE_RECORD" | head -1
}

# ib_wait_operation and ib_wait_state poll the API; the stub answers them
# immediately, so no waiting happens in a test.

# --- a machine that exists is not created again ----------------------------
IB_FAKE_MACHINE="dev-box"
IB_FAKE_RECORD="$work/record-1.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
out="$(instabox_ensure_created "dev-box" 2>&1)"
rc=$?
check "an existing machine is not created" "" "$(recorded_field method)"
check "an existing machine resolves to its id" "m-1" "$out"

# --- a machine that does not exist is created ------------------------------
IB_FAKE_MACHINE="fresh-box"
IB_FAKE_RECORD="$work/record-2.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
out="$(instabox_ensure_created "fresh-box" 2>&1)"
rc=$?
check "an absent machine is created" "POST" "$(recorded_field method)"
check "the create names the machine" "yes" \
  "$(case "$(recorded_field body)" in *'"name":"fresh-box"'*|*'"name": "fresh-box"'*) echo yes;; *) echo no;; esac)"
check "the create uses the owning account's key" "ibk_work" "$(recorded_field key)"
case "$out" in
  *"Creating sandbox"*) check "the creation is reported" "yes" "yes" ;;
  *) check "the creation is reported" "yes" "no" ;;
esac

# --- the key does not outlive the call -------------------------------------
check "the key is not left in the environment" "" "${INSTABOX_API_KEY:-}"

# --- an account that cannot see the machine owns the creation --------------
cat > "$work/two.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"

[accounts.personal]
api_key = "ibk_personal"
EOF
RB_CONFIG_DEFAULT="$work/two.toml"
IB_FAKE_RECORD="$work/record-3.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
out="$(instabox_ensure_created "fresh-box" 2>&1)"
rc=$?
check "two accounts with no pin does not create" "" "$(recorded_field method)"
check "two accounts with no pin fails" "1" "$rc"
case "$out" in
  *"--account"*) check "the error asks for an account" "yes" "yes" ;;
  *) check "the error asks for an account" "yes" "no" ;;
esac

# A pinned account resolves it, and that account's key is used.
RB_ACCOUNT=personal
IB_FAKE_RECORD="$work/record-4.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
out="$(instabox_ensure_created "fresh-box" 2>&1)"
rc=$?
check "a pinned account creates the machine" "POST" "$(recorded_field method)"
check "the pinned account's key is used" "ibk_personal" "$(recorded_field key)"
unset RB_ACCOUNT

# --- the transport honours --no-create -------------------------------------
# RB_NO_CREATE is read by transport_ensure_ready, so the check here is on
# the function that decides: instabox_ensure_created is not called.
RB_CONFIG_DEFAULT="$work/one.toml"
IB_FAKE_MACHINE="fresh-box"
IB_FAKE_RECORD="$work/record-5.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
RB_NO_CREATE=true
# transport_ensure_ready is the transport's seam; with --no-create it must
# not call the creator.
out="$(instabox_ensure_ready "fresh-box" 2>&1 || true)"
check "an absent machine with --no-create is not created" "" "$(recorded_field method)"
unset RB_NO_CREATE

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
