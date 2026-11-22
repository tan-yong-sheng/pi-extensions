#!/usr/bin/env bash
# test-t3-providers.sh — behavioural tests for T3 provider enablement.
#
# Tests the rb_t3_enable_providers function that merges provider instances
# into ~/.t3/userdata/settings.json so T3 auto-discovers installed CLIs.
#
# The function is extracted from scripts/t3.sh rather than copied here.
# A copy drifts: this file once carried one that lacked the
# linkedEnvironmentsEnabled write, so it only wrote settings.json when the
# Pi CLI was on PATH. On a machine without Pi the file was never written
# and the providerInstances key never appeared — a failure that only
# showed up where Pi was absent, which is exactly a CI runner. Testing
# the shipped function removes that class of drift.
#
# Usage: scripts/test-t3-providers.sh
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

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# Extract the shipped function from scripts/t3.sh.
#
# scripts/t3.sh cannot be sourced: it installs T3, writes a systemd unit
# and enables a service when it runs. Only the function body is lifted out
# here, so the test exercises the code that ships.
#
# The extraction is a text slice from the definition to its closing brace,
# so it fails loudly if the function moves or changes shape instead of
# silently testing a stale copy.
sed -n '/^rb_t3_enable_providers() {/,/^}/p' "$DIR/scripts/t3.sh" > "$work/function.sh"
if ! grep -q 'rb_t3_enable_providers' "$work/function.sh"; then
  echo "FAIL: could not extract rb_t3_enable_providers from scripts/t3.sh" >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$work/function.sh"

# Test 1: creates providerInstances when missing
echo "Test 1: creates providerInstances when missing"
HOME="$work"
mkdir -p "$work/.t3/userdata"
echo '{"idleCompaction": "onReturn"}' > "$work/.t3/userdata/settings.json"

# Pi is not on PATH in test env, so it won't enable — but the key should exist
rb_t3_enable_providers

got=$(python3 -c "import json; d=json.load(open('$work/.t3/userdata/settings.json')); print('providerInstances' in d)")
check "providerInstances key exists" "True" "$got"

# Test 1b: the linked-environments gate is turned on
#
# A peer without this refuses the registration ("Linked environments is off
# on that machine"), so the deploy cannot pair a fresh box without it.
# This assertion does not depend on whether the Pi CLI is installed.
got=$(python3 -c "import json; d=json.load(open('$work/.t3/userdata/settings.json')); print(d.get('linkedEnvironmentsEnabled'))")
check "linkedEnvironmentsEnabled is set" "True" "$got"

# Test 2: preserves existing settings
echo "Test 2: preserves existing settings"
echo '{"idleCompaction": "onReturn", "projectSettingsFolded": true}' > "$work/.t3/userdata/settings.json"
rb_t3_enable_providers

got=$(python3 -c "import json; d=json.load(open('$work/.t3/userdata/settings.json')); print(d.get('idleCompaction'), d.get('projectSettingsFolded'))")
check "existing keys preserved" "onReturn True" "$got"

# Test 3: idempotent — running twice doesn't break anything
echo "Test 3: idempotent"
rb_t3_enable_providers
rb_t3_enable_providers
got=$?
check "second run succeeds" "0" "$got"

# Test 4: if pi is on PATH, it gets enabled
echo "Test 4: pi on PATH enables the provider"
HOME="$work"
mkdir -p "$work/.local/bin"
echo '#!/bin/sh' > "$work/.local/bin/pi"
echo 'echo pi 0.1.0' >> "$work/.local/bin/pi"
chmod +x "$work/.local/bin/pi"
export PATH="$work/.local/bin:$PATH"

rm -f "$work/.t3/userdata/settings.json"
rb_t3_enable_providers 2>&1 | grep -q "Pi provider enabled" && found=true || found=false

got=$(python3 -c "import json; d=json.load(open('$work/.t3/userdata/settings.json')); print(d.get('providerInstances', {}).get('pi', {}).get('enabled', False))")
check "pi enabled when CLI present" "True" "$got"
check "the enable step reports the Pi provider" "true" "$found"

# Test 5: existing enabled provider is not overwritten
echo "Test 5: existing enabled provider preserved"
echo '{"providerInstances": {"pi": {"driver": "pi", "displayName": "Pi", "enabled": true}}}' > "$work/.t3/userdata/settings.json"
rb_t3_enable_providers

# File should be unchanged (no write because changed=false)
# We can't easily test "no write" but we can verify content is correct
got=$(python3 -c "import json; d=json.load(open('$work/.t3/userdata/settings.json')); print(d.get('providerInstances', {}).get('pi', {}).get('enabled', False))")
check "pi still enabled" "True" "$got"

# Summary
echo
if [ "$fail" -eq 0 ]; then
  echo "All tests passed ($pass)"
  exit 0
else
  echo "FAILED: $fail tests failed, $pass passed"
  exit 1
fi
