#!/usr/bin/env bash
# install.sh — install the agent-browser pack on a target.
#
# Runs on the target, staged by the kit's transport, as the deploy user with
# sudo available. Idempotent: a second run upgrades to the pinned version and
# re-checks the browser, it does not fail on an existing install.
#
# Arguments: $1 = the manifest's `version` (may be empty for "whatever npm
# serves"), which deploy.sh passes positionally to match the convention every
# other scripts/<name> uses.
#
# Why npm and not a release tarball: agent-browser publishes no per-platform
# release assets. Its npm tarball ships the native binary for each platform
# (bin/agent-browser-<os>-<arch>) behind a node launcher, and its own
# `install` subcommand downloads Chromium and the system libraries. Pinning
# the npm version pins the binary.
set -euo pipefail

VERSION="${1:-}"

if [ -z "$VERSION" ]; then
  echo "ERROR: the agent-browser pack has no version in its manifest." >&2
  echo "       A pack install must be pinned; set version in pack.toml." >&2
  exit 1
fi

# The launcher is JavaScript and package.json declares engines.node >= 24.
# Checking here turns a cryptic SyntaxError at first use into one line naming
# the fix, and the fix is the component the pack already depends on.
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is not installed; agent-browser's launcher needs node >= 24." >&2
  echo "       Install the extensions component first (it brings node), or" >&2
  echo "       apt/nvm-install node 24 on this host." >&2
  exit 1
fi

node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "${node_major:-0}" -lt 24 ]; then
  echo "ERROR: node $(node --version 2>/dev/null || echo unknown) is too old; agent-browser needs >= 24." >&2
  echo "       Upgrade node on this host before deploying the pack." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm is not installed; node is present without it." >&2
  echo "       Install npm (Debian/Ubuntu: apt install npm) before deploying the pack." >&2
  exit 1
fi

echo "  [*] npm install -g agent-browser@$VERSION"
npm install -g "agent-browser@$VERSION" --no-fund --no-audit

# Chromium plus the shared libraries it links against. `--with-deps` is what
# makes the headless browser usable on a bare server; it shells out to the
# distro package manager, so a deploy user without passwordless sudo fails
# here rather than at the first page load.
echo "  [*] agent-browser install --with-deps"
agent-browser install --with-deps

agent-browser --version