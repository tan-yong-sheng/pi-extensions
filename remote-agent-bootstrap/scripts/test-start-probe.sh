#!/usr/bin/env bash
# test-start-probe.sh — start.sh must read probe.sh's presence flag with the
# convention probe.sh actually writes.
#
# What is under test: start.sh probes a resumed target and decides whether
# its Tailscale node is wedged. The decision reads the presence field of
# probe.sh's group:tailscale row (present|state|ip|version|online|health).
# probe.sh writes presence as 1 or 0. start.sh used to compare that field
# against "yes", so the comparison was always true and a healthy, running
# node (present=1 online=true) was reported as wedged:
#
#   [WARN] Tailscale on work-box-02 is up but wedged (present=1 online=true
#   state=Running health=).
#
# start.sh then exited 1 on a sandbox that was fine. The bug is invisible
# in `bash -n` and in --help; it only shows up against a real target.
#
# The test is behavioural on purpose: it runs the real probe.sh with a fake
# tailscale on PATH, takes the row probe.sh really produces, and evaluates
# start.sh's real condition against it. A static grep for "1" would pass
# even if probe.sh changed its convention again.
#
# Usage: scripts/test-start-probe.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR" || exit 1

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
    echo "       want: $want"
    echo "       got:  $got"
  fi
}

FAKE_BIN="$(mktemp -d "${TMPDIR:-/tmp}/rb-start-probe.XXXXXX")"
trap 'rm -rf "$FAKE_BIN"' EXIT

# A tailscale that answers the way a healthy, online node does.
cat > "$FAKE_BIN/tailscale" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
  version) echo "fake 1.0.0" ;;
  ip)      echo "100.64.0.9" ;;
  status)
    if [ "${2:-}" = "--json" ]; then
      echo '{"BackendState":"Running","Self":{"Online":true,"TailscaleIPs":["100.64.0.9"]},"Health":[]}'
    else
      echo "fake status"
    fi
    ;;
esac
exit 0
FAKE
chmod +x "$FAKE_BIN/tailscale"

row="$(PATH="$FAKE_BIN:$PATH" bash scripts/probe.sh group:tailscale 2>/dev/null)"
check "probe.sh reports a present, online node" "1|Running|100.64.0.9|fake 1.0.0|true|" "$row"

present="${row%%|*}"
check "probe.sh's presence field is 1, not yes" "1" "$present"

# start.sh's condition, taken verbatim from the file: the text between the
# "if " and the trailing "; then".
cond_line="$(grep -E '^[[:space:]]*if .*ts_present' start.sh | head -1)"
cond="${cond_line#*if }"
cond="${cond%%; then*}"
if [ -z "$cond" ]; then
  fail=$((fail + 1))
  echo "  FAIL start.sh's ts_present condition was not found"
else
  pass=$((pass + 1))
  echo "  ok   start.sh's ts_present condition was found"
fi

# Evaluate that condition against the row probe.sh really produced.
ts_present="$present"
ts_state="$(printf '%s' "$row" | cut -d'|' -f2)"
ts_ip="$(printf '%s' "$row" | cut -d'|' -f3)"
ts_ver="$(printf '%s' "$row" | cut -d'|' -f4)"
ts_online="$(printf '%s' "$row" | cut -d'|' -f5)"
ts_health="$(printf '%s' "$row" | cut -d'|' -f6)"
wedged=yes
if eval "$cond"; then wedged=yes; else wedged=no; fi
check "a healthy node is not reported as wedged" "no" "$wedged"

# The negative case still has to be caught: an offline node is wedged.
ts_present="1"; ts_state="Running"; ts_online="false"; ts_health=""
wedged=yes
if eval "$cond"; then wedged=yes; else wedged=no; fi
check "an offline node is reported as wedged" "yes" "$wedged"

ts_present="0"; ts_state="NoState"; ts_online="false"; ts_health=""
wedged=yes
if eval "$cond"; then wedged=yes; else wedged=no; fi
check "a missing node is reported as wedged" "yes" "$wedged"

ts_present="1"; ts_state="Running"; ts_online="true"; ts_health="clock out of sync"
wedged=yes
if eval "$cond"; then wedged=yes; else wedged=no; fi
check "a node with a health warning is reported as wedged" "yes" "$wedged"

echo "test-start-probe: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
