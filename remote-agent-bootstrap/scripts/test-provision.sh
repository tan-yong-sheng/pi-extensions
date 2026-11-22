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
# shellcheck source=lib/transport.sh
source "$DIR/lib/transport.sh"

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

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
# rb_trap_add, not `trap`: lib/api.sh and lib/accounts.sh registered their
# own cleanup when they were sourced, and a plain `trap` here would
# replace it, leaving their scratch directories behind.
rb_trap_add "rm -rf $(printf '%q' "$work")"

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
      if [ "${IB_FAKE_LIST_STATUS:-200}" = "200" ]; then
        printf '%s' "${IB_FAKE_MACHINE_LIST:-}" > "$(ib_body_file)"
        printf '200'
      else
        printf '{"error":"upstream_unavailable"}' > "$(ib_body_file)"
        printf '%s' "$IB_FAKE_LIST_STATUS"
      fi
      ;;
    # ib_account_list_machines lists with a query string; without this arm
    # the call fell through to the 404 default and every account looked
    # unreachable.
    "GET /v1/machines?limit=200")
      if [ "${IB_FAKE_LIST_STATUS:-200}" = "200" ]; then
        printf '%s' "${IB_FAKE_MACHINE_LIST:-}" > "$(ib_body_file)"
        printf '200'
      else
        printf '{"error":"upstream_unavailable"}' > "$(ib_body_file)"
        printf '%s' "$IB_FAKE_LIST_STATUS"
      fi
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
    # The operation's terminal field is `state`, not `status`: the code
    # under test reads `.state`, and a fake that answered with `status`
    # left the wait loop with no way to finish, so the create failed
    # after the nominal 600s timeout and the checks below still passed.
    "GET /v1/operations/op-1")
      printf '{"id":"op-1","state":"succeeded"}' > "$(ib_body_file)"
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
check "the creation succeeds" "0" "$rc"
case "$out" in
  *"Created 'fresh-box' (machine m-new)."*) check "the creation is reported" "yes" "yes" ;;
  *) check "the creation is reported" "yes" "no" ;;
esac

# --- the key does not outlive the call -------------------------------------
# transport_resolve_key exports INSTABOX_API_KEY for the target's work and
# transport_release_key drops it. The calls run in this shell (not a
# command substitution), so the export is visible to the checks: the
# earlier version of this test asserted on a variable that was only ever
# set inside subshells and could never fail.
# The fake does not remember the POST it answered, so the list is stated
# explicitly for this resolve: the work account sees fresh-box.
IB_FAKE_MACHINE_LIST='{"machines":[{"name":"fresh-box"}],"nextCursor":null}'
ib_account_cache_reset
transport_resolve_key "fresh-box" >/dev/null 2>&1
check "resolve exports the owning account's key" "ibk_work" "${INSTABOX_API_KEY:-}"
transport_release_key
unset IB_FAKE_MACHINE_LIST
check "the key is not left in the environment" "" "${INSTABOX_API_KEY:-}"

# --- an account that cannot see the machine owns the creation --------------
cat > "$work/two.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"

[accounts.personal]
api_key = "[REDACTED-INSTABOX-KEY]"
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
check "the pinned account's key is used" "[REDACTED-INSTABOX-KEY]" "$(recorded_field key)"
unset RB_ACCOUNT

# --- the transport honours --no-create -------------------------------------
# RB_NO_CREATE is read by transport_ensure_ready, the function deploy.sh
# calls: with it set, the create step is skipped and an absent machine is
# an error, not a silent spend. The earlier version pointed
# RB_CONFIG_DEFAULT at a file that was never written and called
# instabox_ensure_ready directly, so it exercised neither the config nor
# the no-create seam.
cat > "$work/one.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"
EOF
RB_CONFIG_DEFAULT="$work/one.toml"
IB_FAKE_MACHINE="fresh-box"
IB_FAKE_RECORD="$work/record-5.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
RB_NO_CREATE=true
rc=0
out="$(transport_ensure_ready "instabox:fresh-box" 2>&1)" || rc=$?
check "an absent machine with --no-create fails" "1" "$rc"
check "an absent machine with --no-create is not created" "" "$(recorded_field method)"
case "$out" in
  *"fresh-box"*|*"InstaBox"*|*"not_found"*) check "the failure is reported" "yes" "yes" ;;
  *) check "the failure is reported" "yes" "no" ;;
esac
unset RB_NO_CREATE

# --- a failed machine list is not proof the machine is absent -------------
#
# ib_account_for_machine answers "no account owns it" both when the API
# lists no match AND when the list call itself fails: the list's non-zero
# status is swallowed before the grep sees its output. transport_resolve
# must not read that as "new machine, safe to create" — with the fleet
# list down the create decision cannot be verified, so the resolve has to
# fail and export no key. The resolve runs in THIS shell (not a command
# substitution) so an exported key would be visible to the check.
IB_FAKE_LIST_STATUS=500
IB_FAKE_RECORD="$work/record-6.txt"
: > "$IB_FAKE_RECORD"
ib_account_cache_reset
unset INSTABOX_API_KEY RB_ACCOUNT
rc=0
transport_resolve "instabox:brand-new-box" >"$work/resolve-500.out" 2>&1 || rc=$?
out="$(cat "$work/resolve-500.out")"
IB_FAKE_LIST_STATUS=200
key_after="${INSTABOX_API_KEY:-}"
transport_release_key
check "a failed machine list fails transport_resolve" "1" "$rc"
check "a failed resolve exports no key" "" "$key_after"
check "a failed resolve creates nothing" "" "$(recorded_field method)"
case "$out" in
  *"brand-new-box"*) check "the failure names the machine" "yes" "yes" ;;
  *) check "the failure names the machine" "yes" "no" ;;
esac

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
