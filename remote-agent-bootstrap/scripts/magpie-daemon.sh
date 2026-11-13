#!/usr/bin/env bash
# Install the Magpie web daemon as a systemd user service on the target.
#
# Usage: magpie-daemon.sh [flags]     (default: --web --lan)
#
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
FLAGS="${1:---web --lan}"
sudo loginctl enable-linger "$USER" 2>/dev/null || true
magpie daemon install $FLAGS 2>&1 | tail -3 || true
magpie daemon restart 2>&1 | tail -3 || true
magpie daemon status 2>&1 | tail -5 || true
