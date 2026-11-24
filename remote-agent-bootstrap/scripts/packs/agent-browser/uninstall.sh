#!/usr/bin/env bash
# uninstall.sh - remove the agent-browser pack from a target.
#
# Runs on the target, staged by the kit's transport, during
# `deploy.sh --uninstall`. Best-effort by design: teardown continues, and
# whatever is left behind is named on stderr.
#
# Arguments: $1 = the manifest's `version` (ignored; deploy.sh passes it to
# every pack script positionally for symmetry with install.sh).
set -uo pipefail

export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

MARKER="$HOME/.rb-installed-agent-browser"

# --- the package -----------------------------------------------------------
# Unconditional, whatever the prefix: the pack may have been installed under
# the user's prefix or root's, and a prefix that has since changed must not
# leave the package behind while this script reports success.
if command -v npm >/dev/null 2>&1; then
  echo "    [*] npm uninstall -g agent-browser"
  if [ "$(id -u)" -eq 0 ] || [ -w "$(npm prefix -g)/lib/node_modules" ]; then
    npm uninstall -g agent-browser >/dev/null 2>&1 || true
  elif sudo -n true 2>/dev/null; then
    sudo -n npm uninstall -g agent-browser >/dev/null 2>&1 || true
  fi
else
  echo "    [skip] npm is not installed; no package to remove"
fi

rm -f "$HOME/.local/bin/agent-browser"

# --- the pack's own state --------------------------------------------------
# The profile and the downloaded Chromium are the only state a reinstall
# would not recreate, so they go only when this pack put the marker there.
if [ -f "$MARKER" ]; then
  rm -rf "$HOME/.agent-browser"
  rm -f "$MARKER"
else
  echo "    [skip] $HOME/.agent-browser: no install marker, left in place"
fi

if command -v agent-browser >/dev/null 2>&1; then
  echo "    [WARN] agent-browser is still on PATH at $(command -v agent-browser)" >&2
else
  echo "    [OK] agent-browser removed"
fi