#!/usr/bin/env bash
# test-t3-expiry.sh — the pairing summary can name the link's expiry date.
#
# What is under test: rb_t3_link_expiry, the lookup that reads the CLI's
# own environment list and returns the expiresAt of the link that matches
# a host alias.
#
# The failure this file exists to prevent: a peer link that expires
# silently. The CLI records an expiresAt, the app's environment list
# shows an error once it passes, and nothing anywhere tells the operator
# when that will happen. The expiry has to be read out of the CLI's JSON
# and put in front of the operator.
#
# The properties under test:
#
#   1. The expiry of the matching link is returned.
#   2. A host that matches by label matches.
#   3. A host that matches by URL hostname matches.
#   4. A host that matches nothing returns nothing.
#   5. A link with no expiresAt returns nothing rather than a blank line.
#   6. Malformed JSON returns nothing rather than failing.
#   7. The provider-prefixed spelling and the bare spelling both match.
#
# The test drives the real function against a stub `t3` on PATH that
# prints a captured environment list, so the JSON parsing is exercised
# exactly as it runs in production.
#
# Usage: scripts/test-t3-expiry.sh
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
trap 'rm -rf "$work"' EXIT

# The captured shape of `t3 environment list --json` (t3 0.1.9).
cat > "$work/envlist.json" <<'JSON'
[{"environmentId":"678514d5-c330-4c36-86e7-1f69ae6041ef","label":"instabox-work-box-01","urls":["https://instabox-work-box-01.tail3260f2.ts.net"],"access":"full-access","linkedAt":"2026-11-17T16:30:13.177Z","expiresAt":"2026-12-17T16:30:13.177Z","lastReachedAt":"2026-11-17T16:30:13.177Z","lastError":null,"status":"reachable"},{"environmentId":"9f60c38f-d8d4-4ecc-bc71-93cdb1569262","label":"instabox-work-box-02","urls":["https://instabox-work-box-02.tail3260f2.ts.net"],"access":"full-access","linkedAt":"2026-11-17T16:37:03.151Z","expiresAt":"2026-12-17T16:37:03.151Z","lastReachedAt":"2026-11-17T16:37:03.151Z","lastError":null,"status":"reachable"}]
JSON

# A stub t3 that prints the captured list.
mkdir -p "$work/bin"
cat > "$work/bin/t3" <<EOF
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then
  echo "t3 version 0.1.9"
  exit 0
fi
if [ "\$1" = "environment" ] && [ "\$2" = "list" ]; then
  cat "\${FAKE_T3_JSON:-$work/envlist.json}"
  exit 0
fi
exit 0
EOF
chmod +x "$work/bin/t3"

# An isolated HOME, so the stub is found on PATH and the real t3 is not.
mkdir -p "$work/home"
PATH="$work/bin:/usr/bin:/bin" HOME="$work/home"
export PATH HOME

# shellcheck source=/dev/null
. "$DIR/lib/t3.sh"

# --- 1. the expiry of the matching link is returned -------------------------
got="$(rb_t3_link_expiry instabox-work-box-01)"
check "the expiry of a matching link is returned" "2026-12-17T16:30:13.177Z" "$got"

# --- 2. a host that matches by label matches -------------------------------
got="$(rb_t3_link_expiry instabox-work-box-02)"
check "the second link's expiry is returned" "2026-12-17T16:37:03.151Z" "$got"

# --- 3. a host that matches by URL hostname matches ------------------------
#
# The kit spells a target "instabox:work-box-01" and the link records the
# machine as "instabox-work-box-01", so the label form is the one that
# usually matches. A link whose URL host is the alias is the other route
# in: the machine was renamed in InstaBox, but the Tailscale URL still
# carries the old name.
cat > "$work/renamed.json" <<'JSON'
[{"environmentId":"11111111-2222-3333-4444-555555555555","label":"renamed-in-instabox","urls":["https://box-alias.tail3260f2.ts.net"],"access":"full-access","linkedAt":"2026-11-17T16:30:13.177Z","expiresAt":"2026-12-20T09:00:00.000Z","lastError":null,"status":"reachable"}]
JSON
got="$(FAKE_T3_JSON="$work/renamed.json" rb_t3_link_expiry box-alias)"
check "a host matching by URL hostname matches" "2026-12-20T09:00:00.000Z" "$got"

# --- 4. a host that matches nothing returns nothing ------------------------
got="$(rb_t3_link_expiry no-such-host)"
check "an unmatched host returns nothing" "" "$got"

# --- 5. a link with no expiresAt returns nothing ---------------------------
cat > "$work/no-expiry.json" <<'JSON'
[{"environmentId":"abc","label":"instabox-no-expiry","urls":["https://instabox-no-expiry.tail.ts.net"],"access":"full-access","linkedAt":"2026-11-17T16:30:13.177Z","lastError":null,"status":"reachable"}]
JSON
got="$(FAKE_T3_JSON="$work/no-expiry.json" rb_t3_link_expiry instabox-no-expiry)"
check "a link with no expiresAt returns nothing" "" "$got"

# --- 6. malformed JSON returns nothing rather than failing ------------------
printf 'not json at all' > "$work/bad.json"
got="$(FAKE_T3_JSON="$work/bad.json" rb_t3_link_expiry instabox-work-box-01)"
rc=$?
check "malformed JSON returns nothing" "" "$got"
check "malformed JSON does not fail the caller" "0" "$rc"

# --- 7. both spellings of the same host match ------------------------------
#
# The kit tries the provider-prefixed target and the bare label. Whichever
# the link recorded, one of them has to land.
got="$(rb_t3_link_expiry instabox:work-box-01 instabox-work-box-01)"
check "the provider-prefixed spelling matches" "2026-12-17T16:30:13.177Z" "$got"

echo ""
if [ "$fail" -eq 0 ]; then
  echo "=== result: $pass passed, 0 failed ==="
  exit 0
fi
echo "=== result: $pass passed, $fail failed ===" >&2
exit 1
