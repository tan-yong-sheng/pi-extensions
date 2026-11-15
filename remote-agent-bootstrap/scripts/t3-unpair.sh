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
if systemctl --user list-unit-files 2>/dev/null | grep -q '^t3code.service'; then
  systemctl --user stop t3code 2>/dev/null || true
  systemctl --user disable t3code 2>/dev/null || true
  echo "T3_STATE: stopped t3code service"
else
  echo "T3_STATE: no t3code service"
fi

# --- 2. drop the Tailscale Serve mapping -------------------------------------
#
# `t3 pair --tailscale` installs --https=443 --set-path=/ (the whole server
# on one path). `tailscale serve ... off` prints "No serve config" and exits
# 0 when nothing is mapped, so running it unconditionally is the idempotent
# form and needs no status check first.
if command -v tailscale >/dev/null 2>&1; then
  if tailscale serve --https=443 --set-path=/ off >/dev/null 2>&1; then
    echo "TS_STATE: serve mapping off"
  else
    echo "TS_STATE: serve off failed (check 'tailscale serve status')"
  fi
else
  echo "TS_STATE: no tailscale"
fi
