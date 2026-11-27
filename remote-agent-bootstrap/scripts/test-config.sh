#!/usr/bin/env bash
# test-config.sh — behavioural tests for lib/config.sh.
#
# The guarantee under test: the file is parsed, never sourced. A [target]
# value must be readable by name yet provably absent from the environment,
# and an [accounts.<name>] key must resolve only for a real account — no
# fallback chain (ADR-011 decision 1).
#
# Usage: scripts/test-config.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"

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
trap 'rm -rf "${work:-/nonexistent}"' EXIT

cat > "$work/config.toml" << 'EOF'
# operator's own comment

[accounts.work]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"

[[accounts.work.machines]]
name = "dev-box"

[[accounts.work.machines]]
name = "build-box"

[accounts.personal]
instabox_api_key = "[REDACTED-INSTABOX-KEY]_key"

[control]
magpie_gateway_key = "sk-abc"
magpie_gateway_url = "http://[REDACTED-TAILSCALE-IP]:3425"
# A key under [control] must never leak into account-key resolution:
# rb_config_account_key has no fallback chain (ADR-011 decision 1).
api_key = "sk_control_must_not_leak"

[target]
GH_TOKEN = "ghp_secret_value"
EOF

# --- python present ----------------------------------------------------------
rb_config_require_python && check "tomllib-capable python found" "ok" "ok"

# --- accounts are listed generically ------------------------------------------
check "account names are listed" "work|personal" \
  "$(rb_config_accounts "$work/config.toml" | tr '\n' '|' | sed 's/|$//')"

# --- account key resolution ----------------------------------------------------
check "work's key resolves" "[REDACTED-INSTABOX-KEY]" "$(rb_config_account_key work "$work/config.toml")"
check "personal's key resolves" "[REDACTED-INSTABOX-KEY]_key" "$(rb_config_account_key personal "$work/config.toml")"
check "an absent account has no key" "" "$(rb_config_account_key nope "$work/config.toml")"

# --- no fallback chain ---------------------------------------------------------
# personal's key must not leak into work's resolution; grep -c prints 0 for
# no match, so the absence assertion is "0".
check "no account sees another's key" "0" \
  "$(rb_config_account_key work "$work/config.toml" | grep -c personal || true)"
check "no [control] fallback for an account key" "" \
  "$(rb_config_account_key nope "$work/config.toml")"

# --- dotted account names ------------------------------------------------------
# An account named "team.work" written as a quoted TOML key is ONE table
# under .accounts. The key/provider lookups must treat the name literally,
# the same way rb_config_accounts and rb_config_account_machines do —
# splitting on "." would look for a nested accounts.team.work table.
cat > "$work/dotted.toml" << 'EOF'
[accounts."team.work"]
api_key = "[REDACTED-INSTABOX-KEY]"
provider = "instabox"

[accounts."team.work".extra]
api_key = "[REDACTED-INSTABOX-KEY]"
EOF
check "a dotted account name lists" "team.work" \
  "$(rb_config_accounts "$work/dotted.toml")"
check "a dotted account's key resolves literally" "[REDACTED-INSTABOX-KEY]" \
  "$(rb_config_account_key 'team.work' "$work/dotted.toml")"
check "a dotted account's provider resolves literally" "instabox" \
  "$(rb_config_account_provider 'team.work' "$work/dotted.toml")"

# --- machine declarations -------------------------------------------------------
check "declared machines are listed" "dev-box|build-box" \
  "$(rb_config_account_machines work "$work/config.toml" | tr '\n' '|' | sed 's/|$//')"
check "an account may declare no machines" "" \
  "$(rb_config_account_machines personal "$work/config.toml")"

# --- the general layout: provider + api_key (ADR-012) -------------------------
# The config above uses the LEGACY layout (instabox_api_key, no provider).
# The general layout carries the provider in its own field and the key in
# a provider-independent name.
cat > "$work/general.toml" << 'EOF'
[accounts.work]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"

[accounts.legacy]
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF

check "the general layout's key resolves" "[REDACTED-INSTABOX-KEY]" \
  "$(rb_config_account_key work "$work/general.toml")"
check "the legacy layout's key still resolves" "[REDACTED-INSTABOX-KEY]" \
  "$(rb_config_account_key legacy "$work/general.toml")"
check "the provider is read" "instabox" \
  "$(rb_config_account_provider work "$work/general.toml")"
check "an account without a provider has none" "" \
  "$(rb_config_account_provider legacy "$work/general.toml")"

# When both names are present, the current one wins.
cat > "$work/both.toml" << 'EOF'
[accounts.work]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"
instabox_api_key = "[REDACTED-INSTABOX-KEY]"
EOF
check "api_key wins over the legacy name" "[REDACTED-INSTABOX-KEY]" \
  "$(rb_config_account_key work "$work/both.toml")"

# --- control values --------------------------------------------------------------
check "a control value resolves" "sk-abc" \
  "$(rb_config_get control magpie_gateway_key "$work/config.toml")"

# --- control keys are found under the name the caller asks for -----------------
# The bug this pins: deploy.sh asks for MAGPIE_GATEWAY_KEY (the environment
# variable name) while ADR-009 writes the file's key as magpie_gateway_key.
# The lookup missed, the deploy ran with no gateway key, and it prompted
# for one on a machine that had already stored it.
cat > "$work/casing.toml" << 'EOF'
[control]
magpie_gateway_key = "sk-lower"
magpie_gateway_url = "http://lower:3425"
EOF
check "an uppercase name finds the lowercase key" "sk-lower" \
  "$(rb_config_get control MAGPIE_GATEWAY_KEY "$work/casing.toml")"
check "the lowercase name finds it too" "sk-lower" \
  "$(rb_config_get control magpie_gateway_key "$work/casing.toml")"

cat > "$work/casing-upper.toml" << 'EOF'
[control]
MAGPIE_GATEWAY_KEY = "sk-upper"
EOF
check "an uppercase file key still resolves" "sk-upper" \
  "$(rb_config_get control MAGPIE_GATEWAY_KEY "$work/casing-upper.toml")"

# export_control maps the env var name to the file's key either way.
out="$(rb_config_export_control MAGPIE_GATEWAY_KEY "$work/casing.toml")"
check "export_control maps the uppercase name to the lowercase key" \
  'export MAGPIE_GATEWAY_KEY=sk-lower' "$out"
out="$(rb_config_export_control MAGPIE_GATEWAY_KEY "$work/casing-upper.toml")"
check "export_control maps an uppercase file key too" \
  'export MAGPIE_GATEWAY_KEY=sk-upper' "$out"

# --- target values are read by name, never exported ------------------------------
check "a target value resolves by name" "ghp_secret_value" \
  "$(rb_config_get target GH_TOKEN "$work/config.toml")"

# The mechanism: export the [control] values the way deploy.sh will, then
# prove the [target] value is not in the environment. The environment is
# scrubbed first — a session may legitimately carry its own GH_TOKEN, and
# the assertion is about what this module exports, not what the session
# already had.
unset GH_TOKEN instabox_api_key magpie_gateway_key magpie_gateway_url
exec 9<&0
env -i PATH="$PATH" HOME="$HOME" bash -c '
  source "'"$DIR"'/lib/config.sh"
  eval "$(rb_config_export_control magpie_gateway_key magpie_gateway_url "'"$work"'/config.toml")"
  export magpie_gateway_key magpie_gateway_url
  echo "exported=${magpie_gateway_key:-missing}"
  if python3 -c "import os,sys; sys.exit(1 if os.environ.get(\"GH_TOKEN\") else 0)" 2>/dev/null; then
    echo "target-clean"
  else
    echo "target-leaked"
  fi
' > "$work/envcheck.out" 2>/dev/null
exec 0<&9 9<&-
check "control value exported for eval" "sk-abc" "$(sed -n 's/exported=//p' "$work/envcheck.out")"
check "target value is absent from the environment" "target-clean" \
  "$(grep -o 'target-clean\|target-leaked' "$work/envcheck.out")"

# eval-safety: a control value with quotes and spaces survives eval.
cat > "$work/quoted.toml" << 'EOF'
[control]
weird_value = 'has "double" quotes and spaces'
EOF
eval "$(rb_config_export_control weird_value "$work/quoted.toml")"
check 'a value with quotes survives eval' 'has "double" quotes and spaces' "${weird_value:-missing}"

# --- an unparseable file is refused, not ignored ----------------------------------
printf 'this is [ not toml\n' > "$work/bad.toml"
rb_config_parse "$work/bad.toml" >/dev/null 2>&1
check "unparseable file returns 2" "2" "$?"
rb_config_parse "$work/nofile.toml" >/dev/null 2>&1
check "missing file returns 1" "1" "$?"
check "the error names the file" "bad.toml" \
  "$(rb_config_parse "$work/bad.toml" 2>&1 >/dev/null | grep -o 'bad.toml' | head -1)"

# --- parse output is valid JSON -----------------------------------------------------
check "parse output is JSON" "object" \
  "$(rb_config_parse "$work/config.toml" | jq -r 'type')"

# --- the [control] manifest (ADR-017) ---------------------------------------------
# RB_CONTROL_KEYS is the single list of [control] keys. Every line must be
# NAME:required|optional:secret|setting, with unique names, so deploy.sh and
# the docs cannot drift from it.
check "the manifest is not empty" "yes" \
  "$([ -n "$(printf '%s' "$RB_CONTROL_KEYS" | grep -m1 . || true)" ] && echo yes || echo no)"
check "the manifest names are unique" \
  "$(printf '%s' "$RB_CONTROL_KEYS" | cut -d: -f1 | sort -u | wc -l | tr -d ' ')" \
  "$(printf '%s' "$RB_CONTROL_KEYS" | cut -d: -f1 | wc -l | tr -d ' ')"
check "every manifest line is NAME:required|optional:secret|setting" "0" \
  "$(printf '%s' "$RB_CONTROL_KEYS" | grep -cvE '^[A-Z][A-Z0-9_]*:(required|optional):(secret|setting)$')"
# rb_control_keys must be the manifest, one name per line, in order — derived
# here from the manifest rather than restated, so a fourth key needs no edit.
check "rb_control_keys lists every manifest name, in order" \
  "$(printf '%s' "$RB_CONTROL_KEYS" | cut -d: -f1)" \
  "$(rb_control_keys)"
check "a required secret key reports required" "required" \
  "$(rb_control_key_attr MAGPIE_GATEWAY_KEY required)"
check "a required secret key reports secret" "secret" \
  "$(rb_control_key_attr MAGPIE_GATEWAY_KEY kind)"
check "an optional setting key reports optional" "optional" \
  "$(rb_control_key_attr MAGPIE_GATEWAY_URL required)"
check "an optional setting key reports setting" "setting" \
  "$(rb_control_key_attr MAGPIE_GATEWAY_URL kind)"
check "an optional secret key reports optional" "optional" \
  "$(rb_control_key_attr TAILSCALE_AUTH_KEY required)"
rb_control_key_attr NO_SUCH_KEY required >/dev/null 2>&1
undeclared_rc=$?
check "an undeclared name returns 1" "1" "$undeclared_rc"
rb_control_key_attr MAGPIE_GATEWAY_KEY bogus >/dev/null 2>&1
unknown_field_rc=$?
check "an unknown field returns 2" "2" "$unknown_field_rc"

# The docs mirror the manifest; a key added to one but not the other is drift.
# The match is anchored to the line that documents the key — the README's
# environment-variable table row and GUIDE's bullet — so a stray mention
# elsewhere cannot stand in for a missing entry.
docs_missing=""
for name in $(rb_control_keys); do
  grep -qE "^\| \`$name\` \|" "$DIR/README.md" ||
    docs_missing="$docs_missing README:$name"
  grep -qE "^- \`$name\` " "$DIR/GUIDE.md" ||
    docs_missing="$docs_missing GUIDE:$name"
done
check "every control key has a README table row and a GUIDE bullet" "" "$docs_missing"

# The other direction: a documented key the manifest no longer declares is
# stale documentation, and it is the direction that misleads an operator.
# GUIDE's bullets are exactly the [control] set, so the check runs there.
# README's table also lists variables that are not [control] keys, so its
# rows cannot be read as the control set.
manifest_names="$(rb_control_keys | sort -u)"
docs_stale=""
for name in $(grep -oE '^- `[A-Z][A-Z0-9_]*` ' "$DIR/GUIDE.md" | sed -e 's/^- `//' -e 's/` $//'); do
  printf '%s\n' "$manifest_names" | grep -qx "$name" ||
    docs_stale="$docs_stale GUIDE:$name"
done
check "no documented control key is missing from the manifest" "" "$docs_stale"

# --- the export follows the manifest (ADR-017) ----------------------------------
# rb_control_export is the production path the deploy uses to fill the
# environment from [control]. A key declared in the manifest is exported;
# a value already in the environment wins; nothing but [control] is
# exported.
cat > "$work/export.toml" << 'EOF'
[control]
magpie_gateway_key = "sk-from-file"
declared_key = "value-from-file"
GH_TOKEN = "ghp_target_must_not_leak"
EOF
export_out="$(env -u DECLARED_KEY -u MAGPIE_GATEWAY_KEY -u GH_TOKEN \
  bash -c 'source "$1/lib/config.sh"
RB_CONTROL_KEYS="MAGPIE_GATEWAY_KEY:required:secret
DECLARED_KEY:optional:setting"
rb_control_export "$2"' _ "$DIR" "$work/export.toml")"
check "a manifest key is exported from the file" "value-from-file" \
  "$(printf '%s\n' "$export_out" | sed -n 's/^export DECLARED_KEY=//p' | tr -d "'\"")"
check "a declared key is exported" "sk-from-file" \
  "$(printf '%s\n' "$export_out" | sed -n 's/^export MAGPIE_GATEWAY_KEY=//p' | tr -d "'\"")"
check "a key already in the environment is not taken from the file" "" \
  "$(MAGPIE_GATEWAY_KEY=value-from-env bash -c 'source "$1/lib/config.sh"; rb_control_export "$2"' _ "$DIR" "$work/export.toml" | grep -c '^export MAGPIE_GATEWAY_KEY=' | grep -v '^0$')"
check "a key the manifest does not declare is not exported" "" \
  "$(printf '%s\n' "$export_out" | grep -c 'GH_TOKEN' | grep -v '^0$')"

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
