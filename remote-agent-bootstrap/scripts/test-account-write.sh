#!/usr/bin/env bash
# test-account-write.sh — the account writer and its migration.
#
# `providers/instabox.sh auth` writes an account into the managed region
# of config.toml. Two properties matter, and both are pinned here:
#
#   1. NEW accounts are written in the general layout: `provider` plus
#      `api_key` (ADR-012 decision 2).
#   2. An account saved in the LEGACY layout (`instabox_api_key`, no
#      provider) is MIGRATED when it is written again — the write replaces
#      the account's whole table, so an account never ends up half
#      migrated.
#
# The operator's own tables, comments, and file mode survive both.
#
# Usage: scripts/test-account-write.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/markedfile.sh
source "$DIR/lib/markedfile.sh"
# shellcheck source=lib/sshconfig.sh
source "$DIR/lib/sshconfig.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"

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
# rb_trap_add, not `trap`: lib/accounts.sh registered its own cache cleanup
# when it was sourced, and a plain `trap` here would replace it.
rb_trap_add "rm -rf $(printf '%q' "$work")"

# rb_config_write_account lives in providers/instabox.sh, whose body also
# runs a command dispatcher. Take just the function.
sed -n '/^rb_config_write_account()/,/^}/p' "$DIR/providers/instabox.sh" > "$work/writer.sh"
# shellcheck source=/dev/null
source "$work/writer.sh"

# --- a new account is written in the general layout -------------------------
cat > "$work/config.toml" << 'EOF'
# remote-agent-bootstrap: managed — do not edit
# remote-agent-bootstrap: end

[control]
magpie_gateway_key = "sk-abc"
EOF

rb_config_write_account work "ibk_work" "$work/config.toml" >/dev/null
got="$(rb_region_extract "$work/config.toml")"
check "a new account is written in the general layout" \
  '[accounts.work]
provider = "instabox"
api_key = "ibk_work"' "$got"

# --- a legacy account is migrated when it is written again ------------------
cat > "$work/legacy.toml" << 'EOF'
# operator comment

# remote-agent-bootstrap: managed — do not edit
[accounts.work]
instabox_api_key = "ibk_old"
# remote-agent-bootstrap: end

[control]
magpie_gateway_key = "sk-abc"
EOF

rb_config_write_account work "ibk_new" "$work/legacy.toml" >/dev/null
got="$(rb_region_extract "$work/legacy.toml")"
check "a legacy account is migrated to the general layout" \
  '[accounts.work]
provider = "instabox"
api_key = "ibk_new"' "$got"

# The operator's own content survives the migration.
got="$(cat "$work/legacy.toml")"
case "$got" in
  *"# operator comment"*) check "the operator's comment survives" "yes" "yes" ;;
  *) check "the operator's comment survives" "yes" "no" ;;
esac
case "$got" in
  *"[control]"*"magpie_gateway_key = \"sk-abc\""*) check "the operator's table survives" "yes" "yes" ;;
  *) check "the operator's table survives" "yes" "no" ;;
esac

# The migrated account reads back through the ordinary accessors.
check "the migrated key reads back" "ibk_new" \
  "$(rb_config_account_key work "$work/legacy.toml")"
check "the migrated provider reads back" "instabox" \
  "$(rb_config_account_provider work "$work/legacy.toml")"

# --- a second account is added, and the first is untouched ------------------
rb_config_write_account second "ibk_second" "$work/legacy.toml" >/dev/null
check "the first account is untouched by a second write" "ibk_new" \
  "$(rb_config_account_key work "$work/legacy.toml")"
check "the second account is written" "ibk_second" \
  "$(rb_config_account_key second "$work/legacy.toml")"

# --- the file still parses --------------------------------------------------
if python3 -c 'import tomllib,sys; tomllib.load(open(sys.argv[1],"rb"))' "$work/legacy.toml" 2>/dev/null; then
  check "the written file parses" "yes" "yes"
else
  check "the written file parses" "yes" "no"
fi

# --- the key is not left in the file in the legacy name ---------------------
if grep -q instabox_api_key "$work/legacy.toml"; then
  check "the legacy key name is gone after migration" "yes" "no"
else
  check "the legacy key name is gone after migration" "yes" "yes"
fi

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
