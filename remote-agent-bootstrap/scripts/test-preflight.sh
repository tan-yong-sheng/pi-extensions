#!/usr/bin/env bash
# test-preflight.sh — the deploy validates its credentials before it
# spends money (ADR-015).
#
# Every check runs against a mock curl on PATH fed by fixture files, so
# no test touches a real API. The mock answers from the file named by
# MOCK_STATUS, and records the last URL it was called with in MOCK_LAST_URL.
#
# Usage: scripts/test-preflight.sh
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PASS=0
FAIL=0

mock_bin="$(mktemp -d /tmp/rb-preflight-test.XXXXXX)" || exit 1
[ -n "$mock_bin" ] && [ -d "$mock_bin" ] || exit 1
work="$(mktemp -d /tmp/rb-preflight-test.XXXXXX)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${mock_bin:-/nonexistent}" "${work:-/nonexistent}"' EXIT

# The mock curl: prints the JSON fixture, exits with the HTTP code in
# MOCK_STATUS.
#
# It records every URL it was called with, so a test can assert not only
# which URL came last but which URLs were called at all.
cat > "$mock_bin/curl" <<MOCK
#!/usr/bin/env bash
out=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    -o) out="\$2"; shift 2 ;;
    http*) echo "\$1" >> "$work/urls.log"; echo "\$1" > "$work/last_url"; shift ;;
    *) shift ;;
  esac
done
printf '%s\n' "\${MOCK_STATUS:-200}"
[ -n "\${MOCK_BODY:-}" ] && cat "\$MOCK_BODY"
exit 0
MOCK
chmod +x "$mock_bin/curl"

check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    PASS=$((PASS + 1))
    echo "  ok   $label"
  else
    FAIL=$((FAIL + 1))
    echo "  FAIL $label: want [$want] got [$got]"
  fi
}

source "$DIR/lib/config.sh"
source "$DIR/lib/accounts.sh"
source "$DIR/lib/api.sh"
source "$DIR/lib/instabox.sh"
source "$DIR/lib/preflight.sh"

RB_CONFIG_DEFAULT="$work/config.toml"
export RB_CONFIG_DEFAULT

# Synthetic fixtures, built from pieces so the file holds no key-shaped
# literal that could be mistaken for a real credential.
ts_auth_fixture="$(printf '%s-%s-%s' tskey auth fixture0000)"

# A config with one account and no control section (control values are
# passed as variables by the tests).
cat > "$RB_CONFIG_DEFAULT" <<EOF
[accounts.work1]
provider = "instabox"
api_key = "[REDACTED-INSTABOX-KEY]"

[control]
magpie_gateway_key = "sk-test"
magpie_gateway_url = "http://gw.test:3425"
tailscale_auth_key = "$ts_auth_fixture"
EOF

PATH="$mock_bin:$PATH"
export MOCK_STATUS=200 MOCK_BODY=/dev/null
GATEWAY_URL="http://gw.test:3425"
MAGPIE_GATEWAY_KEY="sk-test"
TAILSCALE_AUTH_KEY="$ts_auth_fixture"

# --- rb_preflight_instabox_key -------------------------------------------
out="$(rb_preflight_instabox_key work1 >/dev/null 2>/dev/null && echo ok)"
check "instabox key passes when API says 200" "ok" "$out"
check "the account key is in the config" "[REDACTED-INSTABOX-KEY]" "$(rb_config_get accounts.work1 api_key)"
# The preflight sets INSTABOX_API_KEY for its own request and restores the
# previous value. Run it in THIS shell — a $(...) subshell cannot leak a
# variable, so the old assertion compared a fallback to itself.
unset INSTABOX_API_KEY
rb_preflight_instabox_key work1 >/dev/null 2>&1 || true
check "preflight does not leave the key in the caller's env" "no" \
  "$([ "${INSTABOX_API_KEY:-}" = "[REDACTED-INSTABOX-KEY]" ] && echo yes || echo no)"

MOCK_STATUS=401
out="$(rb_preflight_instabox_key work1 >/dev/null 2>&1 && echo ok || echo fail)"
check "instabox key fails on 401" "fail" "$out"
grep -q "expired or revoked" <(
  rb_preflight_instabox_key work1 2>&1 >/dev/null
) && out=ok || out=no
check "401 message names the fix" "ok" "$out"

MOCK_STATUS=503
out="$(rb_preflight_instabox_key work1 >/dev/null 2>&1; echo $?)"
check "503 is a WARN, not a FAIL (rc=2)" "2" "$out"

# --- rb_preflight_gateway -------------------------------------------------
MOCK_STATUS=200
out="$(rb_preflight_gateway http://gw.test:3425 sk-test >/dev/null 2>&1 && echo ok)"
check "gateway passes on 200" "ok" "$out"
check "gateway probed /v1/models" "http://gw.test:3425/v1/models" "$(cat "$work/last_url")"

MOCK_STATUS=401
out="$(rb_preflight_gateway http://gw.test:3425 sk-bad >/dev/null 2>&1 && echo ok || echo fail)"
check "gateway fails on 401" "fail" "$out"

MOCK_STATUS=000
out="$(rb_preflight_gateway http://gw.test:3425 sk-test >/dev/null 2>&1 && echo ok || echo fail)"
check "gateway fails when unreachable (000)" "fail" "$out"

out="$(rb_preflight_gateway http://gw.test:3425 "" >/dev/null 2>&1 && echo ok || echo fail)"
check "gateway fails on empty key" "fail" "$out"

# --- rb_preflight_tailscale_key -------------------------------------------
# The Tailscale auth key is NOT checked: no endpoint validates an auth
# key, and the Admin API cannot prove that a configured secret matches
# the record it would look up. Target registration is the only real
# test. The function is gone; calling it must fail.
out="$(type rb_preflight_tailscale_key >/dev/null 2>&1 && echo present || echo absent)"
check "there is no tailscale auth key check" "absent" "$out"

# --- rb_preflight_deploy (aggregate) --------------------------------------
MOCK_STATUS=200
out="$(rb_preflight_deploy >/dev/null 2>&1 && echo ok || echo fail)"
check "full preflight passes with good fixture keys" "ok" "$out"

MOCK_STATUS=401
out="$(rb_preflight_deploy >/dev/null 2>&1 && echo ok || echo fail)"
check "full preflight fails when account key is rejected" "fail" "$out"

# A malformed Tailscale key does NOT stop the deploy: the preflight does
# not look at the key at all, so there is nothing for it to reject.
MOCK_STATUS=200
TAILSCALE_AUTH_KEY="not-a-tskey"
out="$(rb_preflight_deploy >/dev/null 2>&1 && echo ok || echo fail)"
check "full preflight ignores a malformed tailscale key" "ok" "$out"

# The preflight must not call the Tailscale API at all.
TAILSCALE_AUTH_KEY="$ts_auth_fixture"
rm -f "$work/urls.log"
rb_preflight_deploy >/dev/null 2>&1
if grep -q "tailscale" "$work/urls.log" 2>/dev/null; then out=hit; else out=none; fi
check "the preflight never calls the tailscale API" "none" "$out"

# Missing tailscale key is a warning, not a failure.
TAILSCALE_AUTH_KEY=""
out="$(rb_preflight_deploy >/dev/null 2>&1 && echo ok || echo fail)"
check "missing tailscale key warns but passes" "ok" "$out"

# Explicit account list narrows the check.
# The API answers 200 here, so the failure can only come from the
# unknown account — with a leftover 401 it could be auth instead.
MOCK_STATUS=200
out="$(rb_preflight_deploy nonexistent-account 2>&1; echo "rc=$?")"
check "explicit unknown account fails the preflight" "1" \
  "$(printf '%s\n' "$out" | sed -n 's/^rc=//p')"
check "the failure names the unknown account" "yes" \
  "$(printf '%s\n' "$out" | grep -q 'nonexistent-account' && echo yes || echo no)"

echo ""
echo "=== result: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
