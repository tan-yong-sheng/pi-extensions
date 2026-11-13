#!/usr/bin/env bash
# Install the magpie binary on the target if it is missing.
#
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
if ! command -v magpie >/dev/null 2>&1; then
  curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
  export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
fi
command -v magpie >/dev/null 2>&1 || { echo "    [FAIL] magpie not on PATH after install"; exit 1; }
magpie --version 2>/dev/null | head -1 || true
