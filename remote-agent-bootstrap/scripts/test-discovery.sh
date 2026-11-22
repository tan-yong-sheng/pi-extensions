#!/usr/bin/env bash
# test-discovery.sh — behavioural tests for target discovery and the
# "no targets" diagnostics.
#
# The property under test (ADR-014):
#
#   1. config.toml alone is enough. A machine declared under an account,
#      or visible to an account through the API, is a target — with no
#      ssh_config anywhere.
#   2. An InstaBox target carries the `instabox:` prefix, so the deploy
#      reaches it over the API instead of resolving a hostname.
#   3. The three ways "no targets" happens are told apart: no account, a
#      broken account, and an empty fleet.
#
# The API is faked with a stub `ib_request`, so no test touches a network.
#
# Usage: scripts/test-discovery.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=lib/transport.sh
source "$DIR/lib/transport.sh"

# A caller-exported RB_ACCOUNT would pin every bare name to one account
# and make the discovery assertions below pass or fail for the wrong
# reason. The pin is exercised explicitly where the test sets it.
unset RB_ACCOUNT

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

# The fake API. Each account lists its own machines. RB_API_EMPTY makes it
# list nothing, so the ssh_config fallback can be exercised.
INSTABOX_FAKE_MODE="normal"
ib_request() {
  local method="$1" path="$2"
  shift 2
  local resp
  if [ "${RB_API_EMPTY:-}" = "1" ]; then
    resp='{"machines":[],"nextCursor":null}'
  else
    case "${INSTABOX_API_KEY:-}" in
      ibk_work)     resp='{"machines":[{"name":"dev-box"},{"name":"build-box"}],"nextCursor":null}' ;;
      [REDACTED-INSTABOX-KEY]) resp='{"machines":[{"name":"laptop-vm"}],"nextCursor":null}' ;;
      *)            resp='{"machines":[],"nextCursor":null}' ;;
    esac
  fi
  printf '%s' "$resp" > "$(ib_body_file)"
  printf '200'
}

# --- a config with a declared machine and an ssh_config that does not exist ---
mkdir -p "$work/cfg"
cat > "$work/config.toml" << 'EOF'
[accounts.work]
provider = "instabox"
api_key = "ibk_work"

[[accounts.work.machines]]
name = "dev-box"

[accounts.personal]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"
EOF

RB_CONFIG_DEFAULT="$work/config.toml"
SSH_CONFIG_FILE="$work/cfg/ssh_config"   # deliberately does not exist
ib_account_cache_reset

# --- a declared machine is a target, with no ssh_config ---
# The API stub is emptied for this call: dev-box must come from the
# declaration alone, or a broken declaration path would still pass.
check "a declared machine is discovered without an ssh_config" \
  "instabox:dev-box" \
  "$(RB_API_EMPTY=1 rb_discover_targets | head -1)"

# --- the API contributes machines the declarations do not name ---
ib_account_cache_reset
check "a machine only the API knows is discovered" \
  "instabox:laptop-vm" \
  "$(rb_discover_targets | grep laptop-vm)"

# --- a machine in two sources is deployed to once ---
ib_account_cache_reset
check "a machine in two sources appears once" \
  "1" \
  "$(rb_discover_targets | grep -c 'dev-box')"

# --- the ssh_config is consulted only when nothing else found anything ---
cat > "$work/cfg/ssh_config" << 'EOF'
Host traditional-box
  HostName 203.0.113.10
  User ubuntu
EOF
# A config with an account but no declaration: the API finds nothing, so
# the operator's own ssh_config hosts are the remaining source.
cat > "$work/no-decl.toml" << 'EOF'
[accounts.work]
provider = "instabox"
api_key = "ibk_work"
EOF
out="$(bash -c '
  source "'"$DIR"'/lib/config.sh"; RB_CONFIG_DEFAULT="'"$work"'/no-decl.toml"
  source "'"$DIR"'/lib/api.sh"; source "'"$DIR"'/lib/accounts.sh"
  source "'"$DIR"'/lib/targets.sh"
  ib_request() { printf "%s" "{\"machines\":[],\"nextCursor\":null}" > "$(ib_body_file)"; printf "200"; }
  RB_API_EMPTY=1 SSH_CONFIG_FILE="'"$work"'/cfg/ssh_config" rb_discover_targets 2>/dev/null
')"
check "ssh_config hosts are used when nothing else found anything" \
  "traditional-box" \
  "$out"

# --- the diagnostics name the real cause ---
# Case 1: no account at all.
cat > "$work/no-account.toml" << 'EOF'
[control]
magpie_gateway_key = "x"
EOF
out="$(RB_CONFIG_DEFAULT="$work/no-account.toml" bash -c '
  source "'"$DIR"'/lib/config.sh"; RB_CONFIG_DEFAULT="'"$work"'/no-account.toml"
  source "'"$DIR"'/lib/accounts.sh"
  rb_account_diagnostics 2>&1
')"
check "no account is named as such" "1" \
  "$(printf '%s' "$out" | grep -c '^No account is configured')"

# Case 2: an account with no key.
cat > "$work/no-key.toml" << 'EOF'
[accounts.broken]
provider = "instabox"
EOF
out="$(bash -c '
  source "'"$DIR"'/lib/config.sh"; RB_CONFIG_DEFAULT="'"$work"'/no-key.toml"
  source "'"$DIR"'/lib/accounts.sh"
  rb_account_diagnostics 2>&1
')"
check "a broken account is named" "1" \
  "$(printf '%s' "$out" | grep -c "Account 'broken' is not set up correctly")"
check "a broken account says what is missing" "1" \
  "$(printf '%s' "$out" | grep -c 'no api_key')"

# Case 2b: an account naming a provider the kit does not support.
cat > "$work/bad-provider.toml" << 'EOF'
[accounts.weird]
provider = "aws"
api_key = "x"
EOF
out="$(bash -c '
  source "'"$DIR"'/lib/config.sh"; RB_CONFIG_DEFAULT="'"$work"'/bad-provider.toml"
  source "'"$DIR"'/lib/accounts.sh"
  rb_account_diagnostics 2>&1
')"
check "an unsupported provider is named" "1" \
  "$(printf '%s' "$out" | grep -c "the provider 'aws'")"

# Case 3: the accounts are fine, but the fleet is empty.
cat > "$work/empty-fleet.toml" << 'EOF'
[accounts.work]
provider = "instabox"
api_key = "ibk_work"
EOF
out="$(bash -c '
  source "'"$DIR"'/lib/config.sh"; RB_CONFIG_DEFAULT="'"$work"'/empty-fleet.toml"
  source "'"$DIR"'/lib/accounts.sh"
  ib_request() { printf "%s" "{\"machines\":[],\"nextCursor\":null}" > "$(ib_body_file)"; printf "200"; }
  RB_API_EMPTY=1 rb_account_diagnostics 2>&1
')"
check "an empty fleet is named as such" "1" \
  "$(printf '%s' "$out" | grep -c 'have no machines')"
check "an empty fleet says how to fix it" "1" \
  "$(printf '%s' "$out" | grep -c 'deploy.sh instabox:')"

# Case 3b: the key is present, but the machine list cannot be read. That
# is not an empty fleet, and it must not tell the operator to create a
# machine.
out="$(bash -c '
  source "'"$DIR"'/lib/config.sh"; RB_CONFIG_DEFAULT="'"$work"'/empty-fleet.toml"
  source "'"$DIR"'/lib/accounts.sh"
  ib_request() { printf "401"; }
  rb_account_diagnostics 2>&1
')"
check "an unreadable machine list is named as such" "1" \
  "$(printf '%s' "$out" | grep -c 'Could not read the machine list')"
check "an unreadable machine list does not suggest creating one" "0" \
  "$(printf '%s' "$out" | grep -c 'deploy.sh instabox:')"

# --- the display name drops the transport prefix ---
check "the display name is the machine name" "dev-box" \
  "$(transport_display_name 'instabox:dev-box')"
check "a bare name is its own display name" "dev-box" \
  "$(transport_display_name 'dev-box')"

# --- a bare name that is a known machine resolves to the InstaBox transport ---
#
# The operator types the machine name. Without the prefix the kit
# defaulted to SSH and asked the DNS for a host that has no DNS name,
# so the target came back offline and the report never said why.
#
# A bare name is re-read as an InstaBox machine only when the kit knows
# the machine. An unknown bare name stays an SSH host, so a typo is
# still a DNS failure and never a silent attempt to create a machine.
ib_account_cache_reset
transport_resolve 'dev-box' >/dev/null 2>&1
check "a bare name that is a declared machine uses the instabox transport" \
  "instabox" "$TRANSPORT"
check "the bare name is kept as the target" \
  "dev-box" "$TRANSPORT_TARGET"

ib_account_cache_reset
transport_resolve 'laptop-vm' >/dev/null 2>&1
check "a bare name that only the API knows uses the instabox transport" \
  "instabox" "$TRANSPORT"

ib_account_cache_reset
transport_resolve 'no-such-machine' >/dev/null 2>&1
check "a bare name that is not a machine stays an ssh host" \
  "ssh" "$TRANSPORT"

# A pinned account does NOT turn every bare name into an InstaBox
# machine. The pin says which account to use; it says nothing about what
# a bare name is. An unknown bare name must stay an SSH host, or a
# deploy could reach the create path (instabox_ensure_created) and spend
# money on a sandbox the operator never asked for. A machine that does
# not exist yet is created through the explicit `instabox:` prefix.
RB_ACCOUNT=personal
ib_account_cache_reset
transport_resolve 'no-such-machine' >/dev/null 2>&1
check "a pinned account does not make an unknown bare name an instabox machine" \
  "ssh" "$TRANSPORT"

ib_account_cache_reset
transport_resolve 'dev-box' >/dev/null 2>&1
check "a pinned account does not change a known bare name" \
  "instabox" "$TRANSPORT"
unset RB_ACCOUNT

ib_account_cache_reset
transport_resolve 'instabox:dev-box' >/dev/null 2>&1
check "the explicit prefix still means instabox" \
  "instabox" "$TRANSPORT"

ib_account_cache_reset
transport_resolve 'ssh:traditional-box' >/dev/null 2>&1
check "the explicit ssh prefix still means ssh" \
  "ssh" "$TRANSPORT"

# --- an explicit --account wins over an exported INSTABOX_API_KEY ---
# The provider's key resolution, lifted out of its main body.
eval "$(sed -n '/^# ib_api_key — the key for this command/,/^}/p' "$DIR/providers/instabox.sh")"

cat > "$work/two-accounts.toml" << 'EOF'
[accounts.work1]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"

[accounts.work2]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"
EOF

key_for() {
  ( RB_CONFIG_DEFAULT="$work/two-accounts.toml"
    source "$DIR/lib/config.sh"
    RB_CONFIG_DEFAULT="$work/two-accounts.toml"
    ACCOUNT="$1"
    INSTABOX_API_KEY="$2"
    ib_api_key )
}

check "an explicit account wins over the environment" "[REDACTED-INSTABOX-KEY]" \
  "$(key_for work1 [REDACTED-INSTABOX-KEY])"
check "a second account wins over the environment too" "[REDACTED-INSTABOX-KEY]" \
  "$(key_for work2 [REDACTED-INSTABOX-KEY])"
check "the environment is the fallback when no account is named" \
  "[REDACTED-INSTABOX-KEY]" \
  "$(key_for "" [REDACTED-INSTABOX-KEY])"
check "no account and no environment means no key" "" \
  "$(key_for "" "")"

echo ""
echo "=== result ==="
echo "OK: $pass test(s) passed"
[ "$fail" -eq 0 ] || { echo "FAILED: $fail test(s)"; exit 1; }
