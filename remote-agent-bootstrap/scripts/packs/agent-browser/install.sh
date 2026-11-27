#!/usr/bin/env bash
# install.sh - install the agent-browser pack on a target.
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
#
# Why the PATH preamble: npm's global bin directory is not on a
# non-interactive PATH, and probe.sh resolves the pack by running
# `agent-browser --version` on the target. A binary nothing can call is not
# an installed pack.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

# npm_global_writable - true when `npm install -g` can write without sudo.
npm_global_writable() {
  [ "$(id -u)" -eq 0 ] && return 0
  [ -w "$(npm prefix -g)/lib/node_modules" ]
}

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  fail "the agent-browser pack has no version in its manifest. A pack install must be pinned; set version in pack.toml."
fi

# --- prerequisites ---------------------------------------------------------
# Node is not installed by this pack. Saying so here is the difference between
# "deploy failed at pack step 3 with a npm: not found" and a path to the fix.
command -v node >/dev/null 2>&1 || fail "node is not installed; the extensions component (ext-deps) installs it, and agent-browser needs >= 24."
command -v npm >/dev/null 2>&1 || fail "npm is not installed; the extensions component (ext-deps) installs it."
node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$node_major" -ge 24 ] 2>/dev/null \
  || fail "agent-browser needs node >= 24, found $(node --version 2>/dev/null || echo none)."

# --- the package -----------------------------------------------------------
echo "    [*] npm install -g agent-browser@$VERSION"
if npm_global_writable; then
  npm install -g "agent-browser@$VERSION" --no-fund --no-audit
elif sudo -n true 2>/dev/null; then
  # A root-owned prefix is not this pack's problem to fix; it is a fact to
  # work with rather than a mid-install EACCES.
  sudo -n npm install -g "agent-browser@$VERSION" --no-fund --no-audit
else
  fail "the npm global prefix $(npm prefix -g) is not writable and passwordless sudo is unavailable. Set npm's prefix to a user directory, or give the deploy user passwordless sudo."
fi

# Resolve the binary by absolute path: PATH may still cache the absence of
# the command from before the install.
BIN=""
for cand in "$(npm prefix -g)/bin/agent-browser" /usr/local/bin/agent-browser \
            /usr/bin/agent-browser "$HOME/.npm-global/bin/agent-browser"; do
  if [ -x "$cand" ]; then
    BIN="$cand"
    break
  fi
done
[ -n "$BIN" ] || fail "agent-browser@$VERSION installed but no executable was found; check 'npm prefix -g'."

# --- Chromium and its system libraries -------------------------------------
# The CLI escalates by itself (it runs `sudo apt-get install -y`), so
# --with-deps needs passwordless sudo. Without it the browser still downloads
# but cannot launch; that is a warning on this host, not a failed deploy of
# every other component behind it.
if [ "$(id -u)" -eq 0 ] || sudo -n true 2>/dev/null; then
  "$BIN" install --with-deps
else
  "$BIN" install
  echo "    [WARN] Chromium downloaded, but its system libraries were not installed (no passwordless sudo)." >&2
  echo "           On this host, run: sudo $(command -v agent-browser || echo "$BIN") install --with-deps" >&2
fi

# --- a stable path on PATH -------------------------------------------------
mkdir -p "$HOME/.local/bin"
ln -sfn "$BIN" "$HOME/.local/bin/agent-browser"

# Ownership marker: uninstall.sh removes ~/.agent-browser (the profile and the
# downloaded browser) only when this pack wrote the marker, so a directory that
# predates the pack is never destroyed on the way out.
printf '%s\n' "$VERSION" > "$HOME/.rb-installed-agent-browser"

echo "    [OK] $("$HOME/.local/bin/agent-browser" --version 2>/dev/null | head -1 || echo 'agent-browser present')"