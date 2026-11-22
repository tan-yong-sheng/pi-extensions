#!/usr/bin/env bash
# test-labs-gate.sh — the control side turns the Labs gate on, and says so.
#
# What is under test: rb_t3_enable_local_links in lib/t3.sh, which writes
# linkedEnvironmentsEnabled into ~/.t3/userdata/settings.json before a peer
# link is attempted. The server refuses `t3 environment link` with "Linked
# environments is off on this machine" while the gate is off.
#
# The failure this file exists to prevent: the kit used to flip the gate
# back on silently. An operator who deliberately turned it off in Labs
# saw a link fail with no explanation, and the code comment claimed the
# operator was "not fought on every deploy" while the code did exactly
# that. The write is still automatic — a link cannot register without
# the gate — but it now reports itself on stderr, and this test pins
# which note each state gets.
#
# The properties under test:
#
#   1. A gate that is already on is left alone and stays silent.
#   2. A gate that is explicitly off is turned back on, and the note says
#      the kit overrode a deliberate opt-out.
#   3. A gate that was never configured is turned on, with the plainer
#      note.
#   4. Other settings in the file are preserved.
#   5. Unreadable JSON is left untouched and silent.
#
# The function is extracted from lib/t3.sh rather than copied here: a
# copy drifts from what ships.
#
# Usage: scripts/test-labs-gate.sh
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

check_contains() {
  local label="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*)
      pass=$((pass + 1))
      echo "  ok   $label"
      ;;
    *)
      fail=$((fail + 1))
      echo "  FAIL $label"
      echo "       want to contain: $needle"
      echo "       got: $(printf '%s' "$haystack" | tr '\n' '|')"
      ;;
  esac
}

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "$work"' EXIT

sed -n '/^rb_t3_enable_local_links() {/,/^}/p' "$DIR/lib/t3.sh" > "$work/function.sh"
if ! grep -q 'rb_t3_enable_local_links' "$work/function.sh"; then
  echo "FAIL: could not extract rb_t3_enable_local_links from lib/t3.sh" >&2
  exit 1
fi
# shellcheck source=/dev/null
source "$work/function.sh"

settings_value() {
  python3 -c "import json,sys; d=json.load(open('$work/.t3/userdata/settings.json')); print(d.get('linkedEnvironmentsEnabled'))" 2>/dev/null
}

# --- 1. already on: silent, untouched --------------------------------------
mkdir -p "$work/.t3/userdata"
echo '{"linkedEnvironmentsEnabled": true, "idleCompaction": "onReturn"}' > "$work/.t3/userdata/settings.json"
HOME="$work"
note="$(rb_t3_enable_local_links 2>&1 >/dev/null)"
check "an enabled gate prints no note" "" "$note"
check "an enabled gate stays enabled" "True" "$(settings_value)"
check "an enabled gate keeps its neighbours" "onReturn" \
  "$(python3 -c "import json; print(json.load(open('$work/.t3/userdata/settings.json')).get('idleCompaction'))")"

# --- 2. explicitly off: turned back on, and the note says so -----------------
echo '{"linkedEnvironmentsEnabled": false, "idleCompaction": "onReturn"}' > "$work/.t3/userdata/settings.json"
note="$(rb_t3_enable_local_links 2>&1 >/dev/null)"
check "a disabled gate is turned back on" "True" "$(settings_value)"
check_contains "the note names the override" "turned it back on" "$note"
check_contains "the note points at Labs" "Linked environments" "$note"

# --- 3. never configured: turned on, with the plainer note -------------------
echo '{"idleCompaction": "onReturn"}' > "$work/.t3/userdata/settings.json"
note="$(rb_t3_enable_local_links 2>&1 >/dev/null)"
check "an absent gate is turned on" "True" "$(settings_value)"
check_contains "the note names the file it wrote" "settings.json" "$note"
check "the plainer note is not the override note" \
  "$(printf '%s' "$note" | grep -c 'turned it back on' || true)" "0"

# --- 4. the file is created when it does not exist ---------------------------
rm -f "$work/.t3/userdata/settings.json"
HOME="$work"
note="$(rb_t3_enable_local_links 2>&1 >/dev/null)"
check "a missing file is created with the gate on" "True" "$(settings_value)"

# --- 5. unreadable JSON: untouched, silent -----------------------------------
echo 'not json at all' > "$work/.t3/userdata/settings.json"
before="$(cat "$work/.t3/userdata/settings.json")"
note="$(rb_t3_enable_local_links 2>&1 >/dev/null)"
check "unreadable JSON prints no note" "" "$note"
check "unreadable JSON is left untouched" "$before" "$(cat "$work/.t3/userdata/settings.json")"

echo ""
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
