#!/usr/bin/env bash
# Install the magpie binary on the target if it is missing.
#
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
if ! command -v magpie >/dev/null 2>&1; then
  # Download first: piping a failed `curl` into `sh` runs an empty script and
  # exits 0, which reports a missing binary instead of the network failure.
  installer="$(curl -fsSL https://usemagpie.ai/install.sh 2>/dev/null || true)"
  if [ -z "$installer" ]; then
    echo "    [FAIL] could not download the magpie installer from https://usemagpie.ai/install.sh" >&2
    exit 1
  fi
  printf '%s\n' "$installer" | sh -s -- --tui
  export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
fi
command -v magpie >/dev/null 2>&1 || { echo "    [FAIL] magpie not on PATH after install"; exit 1; }
magpie --version 2>/dev/null | head -1 || true
