#!/usr/bin/env bash
# test-machine-decl.sh — behavioural tests for the machine-declaration
# writer in providers/instabox.sh.
#
# The property under test (ADR-014 decision 3): a declared machine is the
# operator's stated fleet. `providers/instabox.sh create` adds the
# declaration and `delete` removes it, and the writer must leave every
# other declaration, every account table and the operator's own tables
# untouched.
#
# Usage: scripts/test-machine-decl.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/markedfile.sh
source "$DIR/lib/markedfile.sh"

CONFIG_FILE="$work/config.toml"

# The writer is a function in the provider. The provider's main body
# would run on a plain source, so the function is lifted out of it. The
# range ends at the first top-level `}` — the function's own close — so
# neighbouring functions (cmd_sync sits between it and cmd_auth) stay out
# of the eval.
eval "$(sed -n '/^# rb_config_write_machine ACCOUNT NAME \[FILE\]/,/^}/p' \
  "$DIR/providers/instabox.sh")"

# If the lift above matched nothing (the function moved or was renamed),
# rb_config_write_machine is undefined and every call below dies under
# `set -u` with a confusing error. Fail loudly here instead.
if ! declare -F rb_config_write_machine >/dev/null; then
  echo "FAIL: could not lift rb_config_write_machine from providers/instabox.sh" >&2
  exit 1
fi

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

# machines ACCOUNT — print the declared machine names of ACCOUNT.
machines() {
  python3 -c '
import sys, tomllib
d = tomllib.load(open(sys.argv[1], "rb"))
acct = d.get("accounts", {}).get(sys.argv[2], {})
print(",".join(m["name"] for m in acct.get("machines", [])))
' "$CONFIG_FILE" "$1"
}

# The starting config: two accounts, one declaration each, and a table
# of the operator's own outside the managed region.
cat > "$CONFIG_FILE" << 'EOF'
# remote-agent-bootstrap configuration

# remote-agent-bootstrap: managed — do not edit
[accounts.work]
provider = "instabox"
api_key = "ibk_work"

[[accounts.work.machines]]
name = "work-box"

[accounts.personal]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"

[[accounts.personal.machines]]
name = "personal-box"
# remote-agent-bootstrap: end

[control]
magpie_gateway_key = "sk-test"
EOF

# --- an addition ---
rb_config_write_machine work new-box add "$CONFIG_FILE"
check "the machine is declared" "work-box,new-box" "$(machines work)"
check "the other account is untouched" "personal-box" "$(machines personal)"

# --- an addition is idempotent ---
rb_config_write_machine work new-box add "$CONFIG_FILE"
check "adding twice declares it once" "work-box,new-box" "$(machines work)"

# --- a removal ---
rb_config_write_machine work work-box remove "$CONFIG_FILE"
check "the named machine is removed" "new-box" "$(machines work)"
check "the other account survives the removal" "personal-box" "$(machines personal)"

# --- a removal from the other account ---
rb_config_write_machine personal personal-box remove "$CONFIG_FILE"
check "the other account's machine is removed" "" "$(machines personal)"
check "this account is unaffected" "new-box" "$(machines work)"

# --- a machine declared under two accounts: only ours is removed ---
# The same name under two accounts is not a mistake — machine names are
# unique fleet-wide, so it cannot happen through the API — but the writer
# must still touch only the account it was asked about.
cat > "$CONFIG_FILE" << 'EOF'
# remote-agent-bootstrap: managed — do not edit
[accounts.work]
provider = "instabox"
api_key = "ibk_work"

[[accounts.work.machines]]
name = "shared-box"

[accounts.personal]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"

[[accounts.personal.machines]]
name = "shared-box"
# remote-agent-bootstrap: end

[control]
magpie_gateway_key = "sk-test"
EOF
rb_config_write_machine work shared-box remove "$CONFIG_FILE"
check "only this account's declaration is removed" "" "$(machines work)"
check "the other account keeps its declaration" "shared-box" "$(machines personal)"

rb_config_write_machine work shared-box add "$CONFIG_FILE"
check "adding back is idempotent across accounts" "shared-box" "$(machines work)"
check "the other account is still declared" "shared-box" "$(machines personal)"

# --- the operator's own tables survive ---
check "the operator's table survives" "sk-test" \
  "$(python3 -c '
import sys, tomllib
d = tomllib.load(open(sys.argv[1], "rb"))
print(d.get("control", {}).get("magpie_gateway_key", ""))
' "$CONFIG_FILE")"

check "the account key survives" "ibk_work" \
  "$(python3 -c '
import sys, tomllib
d = tomllib.load(open(sys.argv[1], "rb"))
print(d["accounts"]["work"]["api_key"])
' "$CONFIG_FILE")"

# --- a config that does not parse is not overwritten ---
cat > "$work/broken.toml" << 'EOF'
this is not toml = = =
EOF
before="$(cat "$work/broken.toml")"
broken_rc=0
rb_config_write_machine work new-box add "$work/broken.toml" 2>/dev/null || broken_rc=$?
check "an unparseable config write fails" "1" "$broken_rc"
check "an unparseable config is left alone" "$before" "$(cat "$work/broken.toml")"

echo ""
echo "=== result ==="
echo "OK: $pass test(s) passed"
[ "$fail" -eq 0 ] || { echo "FAILED: $fail test(s)"; exit 1; }
