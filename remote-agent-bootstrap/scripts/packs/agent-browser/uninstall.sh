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
#
# It may also have been installed twice - once with the pack's own node and
# once with the host's after that was upgraded to 24 - and each install went to
# a different npm prefix. Both are tried, the pack's runtime first because it
# is the one that recorded the install; whichever prefix holds the package
# removes it.
HOST_PATH="$PATH"
NODE_DIR=""
for d in "$HOME"/.local/share/agent-browser/node-*; do
  [ -d "$d" ] && NODE_DIR="$d"
done

uninstall_once() {
  if ! command -v npm >/dev/null 2>&1; then
    echo "    [skip] npm is not installed; no package to remove"
    return 0
  fi
  echo "    [*] npm uninstall -g agent-browser"
  if [ "$(id -u)" -eq 0 ] || [ -w "$(npm prefix -g)/lib/node_modules" ]; then
    npm uninstall -g agent-browser >/dev/null 2>&1 || true
  elif sudo -n true 2>/dev/null; then
    sudo -n npm uninstall -g agent-browser >/dev/null 2>&1 || true
  fi
}

if [ -n "$NODE_DIR" ]; then
  PATH="$NODE_DIR/bin:$HOST_PATH"
  uninstall_once
  PATH="$HOST_PATH"
fi
uninstall_once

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

# The unpacked node runtime lives under a path only this pack writes, so it
# needs no marker: a reinstall recreates it.
if [ -n "$NODE_DIR" ]; then
  rm -rf "$HOME/.local/share/agent-browser"
  echo "    [OK] removed the pack's node runtime"
fi

if command -v agent-browser >/dev/null 2>&1; then
  echo "    [WARN] agent-browser is still on PATH at $(command -v agent-browser)" >&2
else
  echo "    [OK] agent-browser removed"
fi