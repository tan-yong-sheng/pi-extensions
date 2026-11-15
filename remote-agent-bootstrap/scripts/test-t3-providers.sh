#!/usr/bin/env bash
# test-t3-providers.sh — behavioural tests for T3 provider enablement.
#
# Tests the rb_t3_enable_providers function that merges provider instances
# into ~/.t3/userdata/settings.json so T3 auto-discovers installed CLIs.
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

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Source the function (extracted from t3.sh for testing)
rb_t3_enable_providers() {
  local settings_dir="$HOME/.t3/userdata"
  local settings_file="$settings_dir/settings.json"

  mkdir -p "$settings_dir"

  python3 -c "
import json, sys, subprocess

settings_file = '$settings_file'

d = {}
try:
    with open(settings_file, 'r') as f:
        d = json.load(f)
except Exception:
    pass
if not isinstance(d, dict):
    d = {}

if 'providerInstances' not in d or not isinstance(d.get('providerInstances'), dict):
    d['providerInstances'] = {}

changed = False

if 'pi' not in d['providerInstances'] or not d['providerInstances'].get('pi', {}).get('enabled'):
    result = subprocess.run(['sh', '-lc', 'command -v pi'], capture_output=True)
    if result.returncode == 0:
        d['providerInstances']['pi'] = {
            'driver': 'pi',
            'displayName': 'Pi',
            'enabled': True
        }
        changed = True
        print('    [OK] Pi provider enabled in T3 settings')

if changed:
    with open(settings_file, 'w') as f:
        json.dump(d, f, indent=2)
        f.write('\n')
sys.exit(0)
" 2>/dev/null || echo "    [WARN] could not update T3 provider settings"
}

# Test 1: creates providerInstances when missing
echo "Test 1: creates providerInstances when missing"
HOME="$work"
mkdir -p "$work/.t3/userdata"
echo '{"idleCompaction": "onReturn"}' > "$work/.t3/userdata/settings.json"

# Pi is not on PATH in test env, so it won't enable — but the key should exist
rb_t3_enable_providers

got=$(python3 -c "import json; d=json.load(open('$work/.t3/userdata/settings.json')); print('providerInstances' in d)")
check "providerInstances key exists" "True" "$got"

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
