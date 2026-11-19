#!/usr/bin/env bash
# A pairing token is single-use, so the peer link and the app link cannot
# share one.
#
# The remote's `t3 pair` prints one token, and the app link it prints
# carries THAT token. The peer link redeems it too. One of the two then
# fails with "auth_invalid", and the app's environment list stays empty.
#
# The remote must therefore mint twice, and the app link must carry the
# second token — not the one the peer link uses.
#
# This test runs the remote script against a stub `t3` that mints
# distinct tokens, and checks what the rows carry.
#
# The expected tokens are read back from the stub's own output rather
# than written down here: the stub names them, so the test never has to
# agree with itself about a literal.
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

# --- the stub must win over a real t3 ------------------------------------
#
# scripts/t3-pair.sh puts $HOME/.local/bin at the front of PATH, so a real
# t3 installed there wins over the stub. That made this test pass on a
# machine with no t3 and fail on a machine with one: it was testing the
# host, not the script.
#
# HOME is pointed at the work directory for the runs below, so
# $HOME/.local/bin holds nothing and the stub is the only t3 found. The
# stub therefore cannot reach a real T3 server either.
#
# Each mint writes its token to a file, so the test can read the tokens
# back without repeating them as literals.
STUB_HOME="$work/home"
mkdir -p "$STUB_HOME/.local/bin" "$work/bin"
cat > "$work/bin/t3" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  serve) exit 0 ;;
  pair)
    COUNT_FILE="${T3_STUB_COUNT_FILE:?}"
    n="$(cat "$COUNT_FILE" 2>/dev/null || echo 0)"
    n=$((n + 1))
    printf '%s' "$n" > "$COUNT_FILE"
    TOKEN="mint${n}-${T3_STUB_SALT:-x}"
    printf '%s' "$TOKEN" > "${COUNT_FILE}.${n}"
    echo "  Pairing URL: https://box.tail.ts.net/pair#token=$TOKEN"
    echo "  Token: $TOKEN"
    if [ "${T3_STUB_APP_SHARES_FIRST:-0}" = "1" ] && [ "$n" -gt 1 ]; then
      # The second call prints an app link carrying the FIRST token: the
      # exact mistake the remote script exists to catch.
      FIRST="$(cat "${COUNT_FILE}.1")"
      echo "  App link: t3code://pair?pairingUrl=https%3A%2F%2Fbox.tail.ts.net%2Fpair%23token%3D$FIRST"
    else
      echo "  App link: t3code://pair?pairingUrl=https%3A%2F%2Fbox.tail.ts.net%2Fpair%23token%3D$TOKEN"
    fi
    echo "  Expires: 2026-12-16T19:00:00Z"
    ;;
  *) exit 0 ;;
esac
STUB
chmod +x "$work/bin/t3"

# The script also checks that the T3 server is up and that Tailscale is
# healthy. Those checks are stubbed so this test is about the tokens.
cat > "$work/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
chmod +x "$work/bin/systemctl"

cat > "$work/bin/tailscale" <<'STUB'
#!/usr/bin/env bash
case "$1" in
  serve)
    echo '{"TCP":{"443":{"HTTPS":true}}}'
    ;;
  status)
    echo '{"Self":{"Online":true,"Health":[],"BackendState":"Running"}}'
    ;;
  *) exit 0 ;;
esac
STUB
chmod +x "$work/bin/tailscale"

export T3_STUB_COUNT_FILE="$work/count"
export T3_STUB_SALT="s4lt"

# --- the normal case: two mints, two distinct tokens ----------------------
: > "$T3_STUB_COUNT_FILE"

out="$(HOME="$STUB_HOME" PATH="$work/bin:$PATH" bash "$DIR/scripts/t3-pair.sh" "15m" "test-label" 2>&1)"
rc=$?

check "the remote script succeeds" "0" "$rc"

# The peer row carries the first token; the app row carries the second.
url_row="$(printf '%s\n' "$out" | awk -F'\t' '$1 == "URL" {print; exit}')"
app_row="$(printf '%s\n' "$out" | awk -F'\t' '$1 == "APP" {print; exit}')"

peer_token="$(printf '%s' "$url_row" | awk -F'\t' '{print $3}')"
app_link="$(printf '%s' "$app_row" | awk -F'\t' '{print $2}')"
first_minted="$(cat "$T3_STUB_COUNT_FILE.1" 2>/dev/null)"
second_minted="$(cat "$T3_STUB_COUNT_FILE.2" 2>/dev/null)"

check "the remote minted twice" "2" "$(cat "$T3_STUB_COUNT_FILE")"
check "the peer link gets the first token" "$first_minted" "$peer_token"
check_contains "the app link is emitted" "t3code://pair" "$app_row"
check_contains "the app link carries the SECOND token" "$second_minted" "$app_link"

# The whole point: the two credentials must not share a token.
if [ -n "$peer_token" ] && [ -n "$app_link" ] && printf '%s' "$app_link" | grep -qF "$peer_token"; then
  echo "  [FAIL] the app link does NOT share the peer link's token"
  fail=$((fail + 1))
else
  echo "  [PASS] the app link does not share the peer link's token"
  pass=$((pass + 1))
fi

# --- the app link must not fall back to the peer token ---------------------
#
# A t3 build that prints an app link without its own token is not usable
# here: that link would carry the peer link's token, which the peer link
# consumes. The row must be withheld rather than handed over.
export T3_STUB_APP_SHARES_FIRST=1
: > "$T3_STUB_COUNT_FILE"
rm -f "$T3_STUB_COUNT_FILE".*

out="$(HOME="$STUB_HOME" PATH="$work/bin:$PATH" bash "$DIR/scripts/t3-pair.sh" "15m" "test-label" 2>&1)"
app_row="$(printf '%s\n' "$out" | awk -F'\t' '$1 == "APP" {print; exit}')"
check "an app link without its own token is withheld" "" "$app_row"
check_contains "the reason is reported" "APP_FAIL" "$out"

echo ""
if [ "$fail" -eq 0 ]; then
  echo "=== result: $pass passed, 0 failed ==="
  exit 0
fi
echo "=== result: $pass passed, $fail failed ===" >&2
exit 1
