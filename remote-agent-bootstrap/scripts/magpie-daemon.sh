#!/usr/bin/env bash
# Install the Magpie web daemon as a systemd user service on the target.
#
# Usage: magpie-daemon.sh [flags]     (default: --web --lan)
#
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
FLAGS="${1:---web --lan}"
# Lingering lets the user services run without a login session. The marker
# records that the deploy is what turned it on, so the teardown can put it
# back; a host that already lingered keeps lingering after an uninstall.
if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)" != "yes" ]; then
  sudo loginctl enable-linger "$USER" 2>/dev/null && : > "$HOME/.rb-enabled-linger" || true
fi
magpie daemon install $FLAGS 2>&1 | tail -3 || true
magpie daemon restart 2>&1 | tail -3 || true
magpie daemon status 2>&1 | tail -5 || true
