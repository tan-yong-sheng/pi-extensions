#!/usr/bin/env bash
# t3-unpair.sh tears down this host's T3 surface without guessing.
#
# Three behaviours are pinned here:
#   * a unit that exists is stopped even when `systemctl --user` cannot reach a
#     user manager (a non-login SSH session has no user D-Bus), and the report
#     is based on what the host looks like afterwards, not on the exit code of
#     `stop`;
#   * a Tailscale Serve mapping is only removed when the whole 443 surface is
#     T3's own proxy to the T3 port, so a host serving something else on 443
#     keeps working;
#   * the script stays best-effort: it always exits 0 and says what it did.
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"
passed=0
failed=0

ok() { passed=$((passed + 1)); printf '  [PASS] %s\n' "$1"; }
bad() { failed=$((failed + 1)); printf '  [FAIL] %s\n' "$1"; }

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT
mkdir -p "$work/bin" "$work/home"

# Fake systemctl. STUB_UNIT_CAT=0 makes `cat t3code.service` succeed (a user
# manager answered); STUB_IS_ACTIVE=0 makes the unit look alive after stop.
cat > "$work/bin/systemctl" << 'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$STUB_CALLS"
[ "$1" = "--user" ] || exit 1
shift
case "$1" in
  cat) [ "${STUB_UNIT_CAT:-0}" = 0 ] && exit 0; exit 1 ;;
  is-active) [ "${STUB_IS_ACTIVE:-1}" = 0 ] && exit 0; exit 1 ;;
  stop|disable) exit 0 ;;
esac
exit 0
STUB

# Fake tailscale. STUB_SERVE_JSON is what `serve status --json` prints and
# STUB_SERVE_OFF_RC is what `serve ... off` returns.
cat > "$work/bin/tailscale" << 'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$STUB_CALLS"
case "$*" in
  "serve status --json") printf '%s\n' "${STUB_SERVE_JSON:-}"; exit 0 ;;
  "serve status --json-fail") exit 1 ;;
  "serve --https=443 --set-path=/ off") exit "${STUB_SERVE_OFF_RC:-0}" ;;
esac
exit 0
STUB

# A `t3 serve` that never matches, so a real one on the test machine cannot
# change the verdict.
cat > "$work/bin/pgrep" << 'STUB'
#!/bin/sh
[ "${STUB_PGREP:-1}" = 0 ] && exit 0
exit 1
STUB

chmod +x "$work/bin/systemctl" "$work/bin/tailscale" "$work/bin/pgrep"

# run_unpair [ENV=VAL ...] — run the real script against the fakes.
# Sets $out (stdout+stderr) and $rc.
run_unpair() {
  : > "$work/calls"
  out="$(env "$@" \
    HOME="$work/home" \
    PATH="$work/bin:$PATH" \
    STUB_CALLS="$work/calls" \
    bash "$DIR/scripts/t3-unpair.sh" 2>&1)"
  rc=$?
}

calls() { cat "$work/calls"; }
has_call() { calls | grep -q -- "$1"; }

# --- 1. reachable user manager: unit stopped, report is factual ------------
mkdir -p "$work/home/.config/systemd/user"
: > "$work/home/.config/systemd/user/t3code.service"
run_unpair STUB_UNIT_CAT=0 STUB_IS_ACTIVE=1 STUB_SERVE_JSON='{}'
case "$out" in
  *"T3_STATE: stopped t3code service"*) ok "running unit is reported stopped" ;;
  *) bad "running unit not reported stopped: $out" ;;
esac
has_call 'stop t3code' && ok "stop was issued" || bad "stop was not issued"
has_call 'disable t3code' && ok "disable was issued" || bad "disable was not issued"

# --- 2. no unit at all -----------------------------------------------------
rm -f "$work/home/.config/systemd/user/t3code.service"
run_unpair STUB_UNIT_CAT=1 STUB_SERVE_JSON='{}'
case "$out" in
  *"T3_STATE: no t3code service"*) ok "absent unit is reported absent" ;;
  *) bad "absent unit reported wrongly: $out" ;;
esac
has_call 'stop t3code' && bad "stop was issued with no unit" || ok "no stop with no unit"

# --- 3. no user D-Bus, but the unit file is on disk ------------------------
# This is the non-login SSH case: every `systemctl --user` call fails, yet the
# service was installed and is running. The old check then said "no t3code
# service" and left `t3 serve` listening.
: > "$work/home/.config/systemd/user/t3code.service"
run_unpair STUB_UNIT_CAT=1 STUB_SERVE_JSON='{}'
case "$out" in
  *"stopped t3code service"*) ok "unit file is enough when the user manager is unreachable" ;;
  *) bad "unit file ignored without a user manager: $out" ;;
esac

# --- 4. stop did not take --------------------------------------------------
run_unpair STUB_UNIT_CAT=0 STUB_IS_ACTIVE=0 STUB_SERVE_JSON='{}'
case "$out" in
  *"still active after stop"*) ok "a unit that survives stop is reported" ;;
  *) bad "surviving unit not reported: $out" ;;
esac

# --- 5. stop worked but the process outlived it ----------------------------
run_unpair STUB_UNIT_CAT=0 STUB_IS_ACTIVE=1 STUB_PGREP=0 STUB_SERVE_JSON='{}'
case "$out" in
  *"'t3 serve' process is still running"*) ok "leftover t3 serve is reported" ;;
  *) bad "leftover t3 serve not reported: $out" ;;
esac

# --- 6. a foreign 443 mapping is left alone --------------------------------
run_unpair STUB_UNIT_CAT=1 STUB_PGREP=1 \
  STUB_SERVE_JSON='{"TCP":{"443":{"HTTPS":true}},"Web":{"host:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:9999"}}}}}'
case "$out" in
  *"not T3's"*) ok "foreign serve mapping is left alone" ;;
  *) bad "foreign serve mapping not recognised: $out" ;;
esac
has_call 'set-path=/ off' && bad "foreign mapping was turned off" || ok "foreign mapping untouched"

# --- 7. T3's own mapping is turned off -------------------------------------
run_unpair STUB_UNIT_CAT=1 STUB_PGREP=1 \
  STUB_SERVE_JSON='{"TCP":{"443":{"HTTPS":true}},"Web":{"host:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3773"}}}}}'
case "$out" in
  *"TS_STATE: serve mapping off"*) ok "T3 serve mapping is turned off" ;;
  *) bad "T3 serve mapping not turned off: $out" ;;
esac
has_call 'set-path=/ off' && ok "serve off was issued" || bad "serve off was not issued"

# --- 8. other paths on 443 stay --------------------------------------------
# The legacy `off` form clears the whole 443 handler, so a second proxy means
# the 443 surface is shared and the script must not take it.
run_unpair STUB_UNIT_CAT=1 STUB_PGREP=1 \
  STUB_SERVE_JSON='{"Web":{"host:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3773"},"/grafana":{"Proxy":"http://127.0.0.1:3000"}}}}}'
case "$out" in
  *"not T3's alone"*) ok "shared 443 surface is left alone" ;;
  *) bad "shared 443 surface not recognised: $out" ;;
esac
has_call 'set-path=/ off' && bad "shared 443 surface was cleared" || ok "shared 443 surface untouched"

# --- 9. no serve config ----------------------------------------------------
run_unpair STUB_UNIT_CAT=1 STUB_PGREP=1 STUB_SERVE_JSON=''
case "$out" in
  *"TS_STATE: no serve mapping"*) ok "empty serve config is reported" ;;
  *) bad "empty serve config reported wrongly: $out" ;;
esac

# --- 10. a failed serve teardown still exits 0 and says so ------------------
run_unpair STUB_UNIT_CAT=1 STUB_PGREP=1 STUB_SERVE_OFF_RC=1 \
  STUB_SERVE_JSON='{"Web":{"host:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3773"}}}}}'
if [ "$rc" -eq 0 ]; then
  ok "failed serve teardown keeps the uninstall going (rc=0)"
else
  bad "failed serve teardown failed the script (rc=$rc)"
fi
case "$out" in
  *"serve off failed"*) ok "failed serve teardown is reported" ;;
  *) bad "failed serve teardown hid the failure: $out" ;;
esac

# --- 11. no tailscale installed -------------------------------------------
# A PATH with the tools the script needs but no tailscale at all: this host
# has one in /usr/bin, so a plain PATH would silently exercise the real CLI.
mkdir -p "$work/nobin"
for tool in grep wc tr; do
  ln -sf "$(command -v "$tool")" "$work/nobin/$tool"
done
: > "$work/calls"
bash_bin="$(command -v bash)"
out="$(env HOME="$work/home" PATH="$work/nobin" STUB_CALLS="$work/calls" \
  "$bash_bin" "$DIR/scripts/t3-unpair.sh" 2>&1)"
rc=$?
case "$out" in
  *"TS_STATE: no tailscale"*) ok "absent tailscale is reported" ;;
  *) bad "absent tailscale reported wrongly: $out" ;;
esac
[ "$rc" -eq 0 ] && ok "absent tailscale exits 0" || bad "absent tailscale exited $rc"

printf -- '\n--- %d passed, %d failed ---\n' "$passed" "$failed"
[ "$failed" -eq 0 ]