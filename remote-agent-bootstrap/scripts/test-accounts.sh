#!/usr/bin/env bash
# test-accounts.sh — behavioural tests for lib/accounts.sh.
#
# The property under test: a machine's account is DISCOVERED from the API,
# not guessed and not read from a default (ADR-011 decision 2). Three
# rules make that safe, and each is pinned here:
#
#   1. The account that lists the machine owns it.
#   2. Two accounts listing the same machine is an error naming both, not
#      a coin flip. Machine names are unique fleet-wide (ADR-006).
#   3. A declaration pins the account, and discovery stops there.
#
# The API is faked with a stub `ib_request`, so no test touches a network.
#
# Usage: scripts/test-accounts.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

RB_CONFIG_DEFAULT="$work/config.toml"

# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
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

# The fake API. It answers GET /v1/machines based on which key was presented.
# This single stub is used for all tests. The test selects the behaviour by
# setting INSTABOX_FAKE_MODE:
#
#   normal      - each account lists its own machines
#   both        - both accounts list dev-box (the conflict case)
#   work-only   - only the work account lists dev-box
#   empty       - no account lists anything
#
INSTABOX_FAKE_MODE="normal"
ib_request() {
  local method="$1" path="$2"
  shift 2
  local resp
  case "$INSTABOX_FAKE_MODE" in
    normal)
      case "${INSTABOX_API_KEY:-}" in
        ibk_work)     resp='{"machines":[{"name":"dev-box"},{"name":"build-box"}],"nextCursor":null}' ;;
        [REDACTED-INSTABOX-KEY]) resp='{"machines":[{"name":"laptop-vm"}],"nextCursor":null}' ;;
        *)            resp='{"machines":[],"nextCursor":null}' ;;
      esac
      ;;
    both)
      resp='{"machines":[{"name":"dev-box"}],"nextCursor":null}'
      ;;
    work-only)
      case "${INSTABOX_API_KEY:-}" in
        ibk_work)     resp='{"machines":[{"name":"dev-box"},{"name":"build-box"}],"nextCursor":null}' ;;
        *)            resp='{"machines":[],"nextCursor":null}' ;;
      esac
      ;;
    empty)
      resp='{"machines":[],"nextCursor":null}'
      ;;
    *)
      echo "ERROR: unknown INSTABOX_FAKE_MODE=$INSTABOX_FAKE_MODE" >&2
      return 1
      ;;
  esac
  printf '%s' "$resp" > "$(ib_body_file)"
  printf '200'
}

# --- normal mode: the config has two accounts, each with its own machines ---
cat > "$work/config.toml" << 'EOF'
[accounts.work]
instabox_api_key = "ibk_work"

[accounts.personal]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/config.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset

check "the owning account is discovered" "work" \
  "$(ib_account_for_machine dev-box)"
check "a machine in another account resolves too" "personal" \
  "$(ib_account_for_machine laptop-vm)"

ib_account_cache_reset
check "the key is the owning account's key" "ibk_work" \
  "$(ib_key_for_machine dev-box)"
ib_account_cache_reset
check "the other account's key is used for its machine" "[REDACTED-INSTABOX-KEY]" \
  "$(ib_key_for_machine laptop-vm)"

# --- a machine no account lists is an error, naming what was searched --------
INSTABOX_FAKE_MODE="empty"
ib_account_cache_reset
out="$(ib_account_for_machine no-such-box 2>&1)"
rc=$?
check "an unknown machine fails" "1" "$rc"
case "$out" in
  *"not found in any configured account"*) check "the error explains the miss" "yes" "yes" ;;
  *) check "the error explains the miss" "yes" "no" ;;
esac
case "$out" in
  *"Searched: work personal"*) check "the error names the searched accounts" "yes" "yes" ;;
  *) check "the error names the searched accounts" "yes" "no" ;;
esac

# --- two accounts claiming one machine is an error, not a coin flip ---------
INSTABOX_FAKE_MODE="both"
ib_account_cache_reset
out="$(ib_account_for_machine dev-box 2>&1)"
rc=$?
# Exit 2, not 1: an ambiguous machine is NOT a "does not exist yet" case.
# Creating a second machine with the same name would be wrong.
check "an ambiguous machine fails" "2" "$rc"
case "$out" in
  *"is listed by both"*) check "the error names the conflict" "yes" "yes" ;;
  *) check "the error names the conflict" "yes" "no" ;;
esac
case "$out" in
  *"'work'"*"'personal'"*) check "the error names both accounts" "yes" "yes" ;;
  *) check "the error names both accounts" "yes" "no" ;;
esac

# --- a declaration pins the account, and discovery stops there --------------
cat > "$work/pinned.toml" << 'EOF'
[accounts.work]
instabox_api_key = "ibk_work"

[[accounts.work.machines]]
name = "dev-box"

[accounts.personal]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/pinned.toml"
INSTABOX_FAKE_MODE="both"
ib_account_cache_reset
check "a declaration pins the account" "work" \
  "$(ib_account_for_machine dev-box)"

# A pinned machine that no account lists still resolves: the pin is the
# answer, and discovery is not consulted.
cat > "$work/pinned2.toml" << 'EOF'
[accounts.work]
instabox_api_key = "ibk_work"

[[accounts.work.machines]]
name = "stopped-box"

[accounts.personal]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/pinned2.toml"
INSTABOX_FAKE_MODE="empty"
ib_account_cache_reset
check "a pinned machine resolves without discovery" "work" \
  "$(ib_account_for_machine stopped-box)"

# --- the transport exports the key for an InstaBox target -------------------
cat > "$work/config.toml" << 'EOF'
[accounts.work]
instabox_api_key = "ibk_work"

[accounts.personal]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/config.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
unset INSTABOX_API_KEY
transport_resolve "instabox:dev-box"
check "transport_resolve exports the owning account's key" "ibk_work" "${INSTABOX_API_KEY:-}"
check "transport_resolve records the key in TRANSPORT_KEY" "ibk_work" "$TRANSPORT_KEY"
transport_release_key
check "transport_release_key drops the key" "" "${INSTABOX_API_KEY:-}"

unset INSTABOX_API_KEY
transport_resolve "ssh:some-host"
check "an ssh target resolves no key" "" "${INSTABOX_API_KEY:-}"

# An unknown InstaBox machine fails the resolve, and exports nothing.
INSTABOX_FAKE_MODE="empty"
ib_account_cache_reset
unset INSTABOX_API_KEY
# The resolve runs in THIS shell, not a command substitution: a key
# exported on the failure path would land in this shell's environment,
# where the check below can see it. In a subshell the assert was vacuous.
rc=0
transport_resolve "instabox:no-such-box" >"$work/resolve-fail.out" 2>&1 || rc=$?
check "an unknown InstaBox machine fails transport_resolve" "1" "$rc"
check "a failed resolve exports no key" "" "${INSTABOX_API_KEY:-}"

# RB_ACCOUNT pins the account, overriding discovery.
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
unset INSTABOX_API_KEY
RB_ACCOUNT=personal transport_resolve "instabox:dev-box"
check "RB_ACCOUNT pins the account over discovery" "[REDACTED-INSTABOX-KEY]" "${INSTABOX_API_KEY:-}"
unset RB_ACCOUNT
transport_release_key

# --- an explicit account wins over discovery --------------------------------
RB_CONFIG_DEFAULT="$work/config.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
check "an explicit account is used as given" "[REDACTED-INSTABOX-KEY]" \
  "$(ib_key_for_account personal)"
out="$(ib_key_for_account nosuch 2>&1)"
rc=$?
check "an unknown account fails" "1" "$rc"
case "$out" in
  *"no api_key"*) check "the error explains the miss" "yes" "yes" ;;
  *) check "the error explains the miss" "yes" "no" ;;
esac

# --- the key is not left in the environment ---------------------------------
unset INSTABOX_API_KEY
RB_CONFIG_DEFAULT="$work/config.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
ib_key_for_machine dev-box >/dev/null
check "resolving a key does not export it" "" "${INSTABOX_API_KEY:-}"

# --- the provider field (ADR-012) -------------------------------------------
# The general layout names the provider. An account without one is an
# InstaBox account, so a config written before the field existed works.
cat > "$work/general.toml" << 'EOF'
[accounts.work]
provider = "instabox"
api_key = "ibk_work"

[accounts.legacy]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/general.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
check "the general layout's account resolves" "work" \
  "$(ib_account_for_machine dev-box)"
ib_account_cache_reset
check "the general layout's key resolves" "ibk_work" \
  "$(ib_key_for_machine dev-box)"

RB_CONFIG_DEFAULT="$work/config.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
check "an account without a provider is an InstaBox account" "instabox" \
  "$(ib_account_provider work)"

# An unsupported provider is an error, not a silently skipped field.
cat > "$work/other.toml" << 'EOF'
[accounts.work]
provider = "hetzner"
api_key = "hwk_work"

[accounts.personal]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/other.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
out="$(ib_account_provider work 2>&1)"
rc=$?
check "an unsupported provider fails" "1" "$rc"
case "$out" in
  *"does not support"*) check "the error explains the miss" "yes" "yes" ;;
  *) check "the error explains the miss" "yes" "no" ;;
esac

# An account for an unsupported provider is not searched, so the machine
# it owns is not found — and the error names the accounts that were.
ib_account_cache_reset
out="$(ib_account_for_machine dev-box 2>&1)"
rc=$?
check "a machine only an unsupported provider owns is not found" "1" "$rc"
case "$out" in
  *"Searched: personal"*) check "the error names only the searched accounts" "yes" "yes" ;;
  *) check "the error names only the searched accounts" "yes" "no" ;;
esac

# --- the account that would OWN a new machine (ADR-013) --------------------
# A machine that does not exist cannot be discovered. The account that
# creates it must be known, and the kit does not guess between accounts.
cat > "$work/one.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"
EOF
RB_CONFIG_DEFAULT="$work/one.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
check "one configured account owns the new machine" "work" \
  "$(ib_account_for_new_machine new-box)"

cat > "$work/two.toml" << 'EOF'
[accounts.work]
api_key = "ibk_work"

[accounts.personal]
api_key = "[REDACTED-INSTABOX-KEY]"
EOF
RB_CONFIG_DEFAULT="$work/two.toml"
ib_account_cache_reset
out="$(ib_account_for_new_machine new-box 2>&1)"
rc=$?
check "two accounts with no pin fails" "1" "$rc"
case "$out" in
  *"--account"*) check "the error asks for an account" "yes" "yes" ;;
  *) check "the error asks for an account" "yes" "no" ;;
esac

# A pinned account resolves the ambiguity.
RB_ACCOUNT=personal
ib_account_cache_reset
check "a pinned account owns the new machine" "personal" \
  "$(ib_account_for_new_machine new-box)"
unset RB_ACCOUNT

# No accounts at all cannot own anything.
cat > "$work/none.toml" << 'EOF'
[control]
magpie_gateway_key = "sk-abc"
EOF
RB_CONFIG_DEFAULT="$work/none.toml"
ib_account_cache_reset
out="$(ib_account_for_new_machine new-box 2>&1)"
rc=$?
check "no configured account fails" "1" "$rc"

# --- the API fleet as the target list (ADR-013 decision 6) ------------------
RB_CONFIG_DEFAULT="$work/config.toml"
INSTABOX_FAKE_MODE="normal"
ib_account_cache_reset
got="$(rb_api_target_list 2>/dev/null)"
check "the API fleet is the target list" "dev-box|build-box|laptop-vm" \
  "$(printf '%s' "$got" | tr '\n' '|' | sed 's/|$//')"

# --- an absent machine resolves to the account that would create it -------
# The transport has to reach a machine that does not exist yet, so the key
# comes from the account that would own it, not from a failed lookup.
RB_CONFIG_DEFAULT="$work/one.toml"
INSTABOX_FAKE_MODE="empty"
ib_account_cache_reset
unset INSTABOX_API_KEY
transport_resolve "instabox:brand-new-box"
check "an absent machine resolves the creating account's key" "ibk_work" \
  "${INSTABOX_API_KEY:-}"

# An ambiguous machine does NOT resolve to a creating account: creating a
# second machine with the same name would be wrong.
RB_CONFIG_DEFAULT="$work/two.toml"
INSTABOX_FAKE_MODE="both"
ib_account_cache_reset
unset INSTABOX_API_KEY
out="$(transport_resolve "instabox:dev-box" 2>&1)"
rc=$?
check "an ambiguous machine fails the resolve" "1" "$rc"
check "an ambiguous machine exports no key" "" "${INSTABOX_API_KEY:-}"

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
