#!/usr/bin/env bash
# The manual pairer must surface the app link.
#
# t3-pair.sh is what the deploy tells an operator to run when they skip
# pairing at the prompt, and what they run to re-pair a host. It mints
# two credentials: the peer-link token and the t3code:// app link. Only
# the app link puts a host in the desktop app's "Environments" catalog.
#
# So a manual pair that drops the app link leaves a host that is
# peer-linked and missing from the app — the state that makes a host
# look like it has vanished.
#
# The functions under test are extracted from t3-pair.sh and run on
# their own, so the test asserts on behaviour rather than on the text
# of the script.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pass=0
fail=0

check() {
  local what="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    echo "  [PASS] $what"
    pass=$((pass + 1))
  else
    echo "  [FAIL] $what"
    echo "         wanted: $want"
    echo "         got:    $got"
    fail=$((fail + 1))
  fi
}

check_contains() {
  local what="$1" needle="$2" hay="$3"
  if printf '%s' "$hay" | grep -qF -- "$needle"; then
    echo "  [PASS] $what"
    pass=$((pass + 1))
  else
    echo "  [FAIL] $what"
    echo "         missing: $needle"
    echo "         in: $hay"
    fail=$((fail + 1))
  fi
}

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# --- extract the two functions under test -----------------------------------
sed -n '/^pair_app_link() {/,/^}/p' "$DIR/t3-pair.sh" > "$work/fns.sh"
sed -n '/^pair_offer_app_link() {/,/^}/p' "$DIR/t3-pair.sh" >> "$work/fns.sh"
if [ ! -s "$work/fns.sh" ]; then
  echo "FAIL: could not extract the app-link functions from t3-pair.sh" >&2
  exit 1
fi

# The opener is stubbed: a real one would launch the desktop app.
OPENED_LINK=""
rb_t3_open_app_link() { OPENED_LINK="$1"; return 0; }

# The desktop-app check is stubbed too: a real one scans for the app's
# process. 0 means it appears to be running (the default), 1 means not.
FAKE_APP_RUNNING=0
rb_t3_desktop_app_running() { return "$FAKE_APP_RUNNING"; }

# shellcheck source=/dev/null
source "$work/fns.sh"

# --- 1. the app link is read out of the remote's output ---------------------
#
# The remote prints SERVE_STATE, the URL row and the APP row. The APP row
# has to be found among them, not only the first match.
remote_out="SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z
APP	t3code://pair?pairingUrl=abc	2026-12-16T19:00:00Z"

check "the app link is read from the remote output" \
  "t3code://pair?pairingUrl=abc" "$(pair_app_link "$remote_out")"

# --- 2. no app link means no app link ---------------------------------------
check "no app link in the output means no app link" \
  "" "$(pair_app_link "SERVE_STATE: ACTIVE
URL	https://box-1.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z")"

# --- 3. the app link is printed and opened ----------------------------------
#
# The output goes to a file, not a command substitution: a command
# substitution runs in a subshell, and the stub's record of the link
# would be lost with it. The test asserts on that record directly.
OPENED_LINK=""
pair_offer_app_link "t3code://pair?pairingUrl=abc" > "$work/out" 2>&1
out="$(cat "$work/out")"
check_contains "the app link is printed" "t3code://pair?pairingUrl=abc" "$out"
check_contains "the operator is told to click Allow" "click Allow" "$out"
check "the app link is handed to the app" "t3code://pair?pairingUrl=abc" "$OPENED_LINK"

# --- 4. when nothing can open it, the link is still printed -----------------
#
# The opener consumes the link. If opening fails, the operator has to be
# able to open it by hand, so the printed link must survive.
OPENED_LINK=""
rb_t3_open_app_link() { return 1; }
pair_offer_app_link "t3code://pair?pairingUrl=xyz" > "$work/out" 2>&1
out="$(cat "$work/out")"
check_contains "a link that could not be opened is still printed" \
  "t3code://pair?pairingUrl=xyz" "$out"
check_contains "the operator is told to open it by hand" "open it by hand" "$out"
check_contains "the operator is told the app will not show the host" \
  "will not show this host" "$out"

# --- 5. a build with no app link says so ------------------------------------
pair_offer_app_link "" > "$work/out" 2>&1
out="$(cat "$work/out")"
check_contains "a missing app link is named" "minted no app link" "$out"
check_contains "the consequence is named" "will not show this host" "$out"

# --- 6. a missing desktop app is warned about -------------------------------
#
# The app can only show the Allow prompt while it runs, so a host paired
# while it is off ends up peer-linked with the app side never set up.
# The catalog cannot be read back, so the warning is the one early
# signal the kit can give.
FAKE_APP_RUNNING=1
pair_offer_app_link "t3code://pair?pairingUrl=warn" > "$work/out" 2>&1
out="$(cat "$work/out")"
check_contains "a missing desktop app is warned about" \
  "the T3 Code desktop app does not appear to be running" "$out"
check_contains "the operator is told to start it" "start it" "$out"
FAKE_APP_RUNNING=0

echo ""
if [ "$fail" -eq 0 ]; then
  echo "=== result: $pass passed, 0 failed ==="
  exit 0
fi
echo "=== result: $pass passed, $fail failed ===" >&2
exit 1
