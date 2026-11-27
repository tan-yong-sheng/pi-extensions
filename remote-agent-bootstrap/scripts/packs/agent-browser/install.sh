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

# --- node ---------------------------------------------------------------
# agent-browser's launcher is a node script whose package pins engines
# {"node": ">=24.0.0"}. The target's node is whatever the pi installer and
# ext-deps left behind (v22 on a stock InstaBox), and ext-deps only picks a
# runner, it never installs node. So the pack carries the runtime it needs
# instead of demanding a fleet-wide node upgrade: an existing node >= 24 is
# used as is, and anything older is replaced by this pinned build.
NODE_VERSION="v24.22.3"
NODE_SHA_linux_x64="061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2"
NODE_SHA_linux_arm64="261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8"

node_major_of() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

NODE_DIR=""
host_node="$(command -v node 2>/dev/null || true)"
if [ -n "$host_node" ] && [ "$(node_major_of "$host_node")" -ge 24 ] 2>/dev/null; then
  echo "    [*] using node $("$host_node" --version) from $host_node"
else
  case "$(uname -m)" in
    x86_64|amd64)  node_arch=linux-x64;   node_sha="$NODE_SHA_linux_x64" ;;
    aarch64|arm64) node_arch=linux-arm64; node_sha="$NODE_SHA_linux_arm64" ;;
    *) fail "no pinned node build for $(uname -m); install node >= 24 on this host and re-run." ;;
  esac
  NODE_DIR="$HOME/.local/share/agent-browser/node-$NODE_VERSION-$node_arch"
  if [ ! -x "$NODE_DIR/bin/node" ]; then
    echo "    [*] node >= 24 is not on this host; fetching $NODE_VERSION $node_arch"
    tarball="$(mktemp "${TMPDIR:-/tmp}/rb-node.XXXXXX.tar.gz")"
    rm -rf "$NODE_DIR.unpack"
    trap 'rm -f "$tarball"; rm -rf "$NODE_DIR.unpack"' EXIT
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-$node_arch.tar.gz" -o "$tarball" \
      || fail "could not download node $NODE_VERSION from nodejs.org; the pack needs node >= 24."
    got="$( { sha256sum "$tarball" 2>/dev/null || shasum -a 256 "$tarball" 2>/dev/null; } | cut -d' ' -f1)"
    if [ "$got" != "$node_sha" ]; then
      fail "node tarball digest $got != pinned $node_sha; refusing to install it. Review https://nodejs.org/dist/$NODE_VERSION/ and update NODE_SHA_* in scripts/packs/agent-browser/install.sh."
    fi
    mkdir -p "$NODE_DIR.unpack" "$(dirname "$NODE_DIR")"
    tar -xzf "$tarball" -C "$NODE_DIR.unpack" || fail "could not extract the node tarball."
    rm -rf "$NODE_DIR"
    mv "$NODE_DIR.unpack/node-$NODE_VERSION-$node_arch" "$NODE_DIR"
    rm -rf "$NODE_DIR.unpack" "$tarball"
    trap - EXIT
  fi
  [ -x "$NODE_DIR/bin/node" ] || fail "node $NODE_VERSION was not unpacked at $NODE_DIR"
  echo "    [*] node $NODE_VERSION unpacked at $NODE_DIR"
fi
# npm from the chosen runtime, and the launcher's `#!/usr/bin/env node` too.
export PATH="${NODE_DIR:+$NODE_DIR/bin:}$PATH"
command -v npm >/dev/null 2>&1 || fail "npm is not on PATH; the node runtime this pack installs ships one."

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
CLI="$HOME/.local/bin/agent-browser"
mkdir -p "$HOME/.local/bin"
if [ -n "$NODE_DIR" ]; then
  # A symlink would run the launcher with `#!/usr/bin/env node`, which finds
  # the host's older node first. A shell wrapper puts this pack's runtime in
  # front for the CLI and for the Chromium download it spawns.
  # The old entry has to go first: a previous install may have left a symlink
  # to the real launcher, and `cat >` follows it - overwriting that launcher
  # with a wrapper whose `exec` target is itself.
  if [ "$BIN" = "$CLI" ]; then
    fail "the installed executable is $CLI itself (npm's global prefix bin is $HOME/.local/bin); a wrapper cannot live at the path it execs. Install node >= 24 on this host, or move npm's global prefix elsewhere."
  fi
  rm -f "$CLI" 2>/dev/null || true
  if [ -e "$CLI" ] || [ -L "$CLI" ]; then
    fail "cannot replace $CLI; it is not a file this pack can remove."
  fi
  cat > "$CLI" <<SHIM
#!/bin/sh
# Written by the agent-browser pack: the CLI is a node script that needs the
# runtime the pack unpacked, not the host's older node.
export PATH="$NODE_DIR/bin:\$PATH"
exec "$BIN" "\$@"
SHIM
  chmod +x "$CLI"
else
  # The binary is already runnable with the host's node; only a path that is
  # not the install's own target needs a link.
  [ "$BIN" = "$CLI" ] || ln -sfn "$BIN" "$CLI"
fi

# Ownership marker: uninstall.sh removes ~/.agent-browser (the profile and the
# downloaded browser) only when this pack wrote the marker, so a directory that
# predates the pack is never destroyed on the way out.
printf '%s\n' "$VERSION" > "$HOME/.rb-installed-agent-browser"

echo "    [OK] $("$HOME/.local/bin/agent-browser" --version 2>/dev/null | head -1 || echo 'agent-browser present')"