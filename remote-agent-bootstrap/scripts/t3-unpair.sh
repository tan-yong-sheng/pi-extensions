#!/usr/bin/env bash
# t3-unpair.sh — tear down THIS host's T3 pairing surface.
#
# Run on the TARGET by deploy.sh --uninstall and t3-unpair.sh, via
# transport_run_script. This is the target half of unpairing; the control
# half (dropping the local link with `t3 environment unlink`) lives in
# lib/t3.sh and runs on the operator's machine.
#
# What it does here:
#   1. stops and disables the t3code user service
#   2. turns off the Tailscale Serve mapping that `t3 pair --tailscale`
#      installed (--https=443 --set-path=/, the same shape t3-pair.sh mints)
#
# Both steps are best-effort: a host half-torn-down must not make the
# caller fail the whole uninstall, and a host where nothing was installed
# must succeed too. The caller still wants to know what happened, so each
# step prints one line.
#
# Usage: t3-unpair.sh
set -uo pipefail

export PATH="$HOME/.local/bin:$PATH"

# --- 1. stop the t3code user service ----------------------------------------
#
# The unit is checked two ways: `systemctl --user cat` answers when a user
# manager is reachable, and the unit file answers when it is not (a non-login
# SSH session has no user D-Bus, so every `systemctl --user` call fails even
# though the unit was installed). The output is captured before matching:
# piping into `grep -q` ends the reader early, and under `pipefail` the
# resulting SIGPIPE made an installed service look absent.
unit_present=false
if systemctl --user cat t3code.service >/dev/null 2>&1; then
  unit_present=true
elif [ -f "$HOME/.config/systemd/user/t3code.service" ]; then
  unit_present=true
fi

if [ "$unit_present" = true ]; then
  systemctl --user stop t3code 2>/dev/null || true
  systemctl --user disable t3code 2>/dev/null || true
  # Stopping is asynchronous: report what the host actually looks like now
  # instead of assuming the stop worked. A `t3 serve` that outlived its unit
  # keeps the port and the Serve mapping alive, which is exactly the state a
  # re-pairing deploy trips over.
  if systemctl --user is-active --quiet t3code 2>/dev/null; then
    echo "T3_STATE: t3code still active after stop (check 'systemctl --user status t3code')"
  elif pgrep -u "$(id -u)" -f 't3 serve' >/dev/null 2>&1; then
    echo "T3_STATE: stopped t3code service, but a 't3 serve' process is still running"
  else
    echo "T3_STATE: stopped t3code service"
  fi
else
  echo "T3_STATE: no t3code service"
fi

# --- 2. drop the Tailscale Serve mapping -------------------------------------
#
# Only the mapping that proxies to the T3 port is removed. `tailscale serve
# --https=443 --set-path=/ off` clears the whole 443 handler, so running it on
# a host whose 443 was serving something else would break that service. The
# status JSON is searched for the T3 port instead; when the status cannot be
# read, nothing is removed and the operator is told why.
if command -v tailscale >/dev/null 2>&1; then
  serve_json="$(tailscale serve status --json 2>/dev/null || true)"
  # The legacy `serve ... off` form clears every handler on 443, so it is only
  # run when the whole 443 surface is T3's: exactly one proxy target, on the
  # T3 port. Anything else belongs to someone else and is reported, not
  # removed.
  proxy_count="$(printf '%s\n' "$serve_json" | grep -o '"Proxy"' 2>/dev/null | wc -l | tr -d ' ')"
  if [ -z "$serve_json" ] || [ "${proxy_count:-0}" -eq 0 ]; then
    echo "TS_STATE: no serve mapping"
  elif [ "$proxy_count" -ne 1 ] || ! printf '%s\n' "$serve_json" | grep -Eq '127\.0\.0\.1:3773|localhost:3773|\[::1\]:3773|0\.0\.0\.0:3773'; then
    echo "TS_STATE: serve mapping on 443 is not T3's alone, left alone"
  elif tailscale serve --https=443 --set-path=/ off >/dev/null 2>&1; then
    echo "TS_STATE: serve mapping off"
  else
    echo "TS_STATE: serve off failed, mapping may remain (check 'tailscale serve status')"
  fi
else
  echo "TS_STATE: no tailscale"
fi