#!/bin/sh
# install.sh - install Pi and this extension collection.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/tan-yong-sheng/pi-extensions/main/install.sh | sh
#
# What it does, in order:
#   1. ensures node and pi are installed (delegates to pi's own installer)
#   2. ensures git is available (pi install git: needs it)
#   3. installs the extension package with `pi install git:<repo>`
#   4. runs the repo's dependency installer for the external binaries the
#      extensions use (pueue, dcg, ...), sha256-verified, no sudo
#
# Why `pi install git:` and not a hand-rolled download:
#   `pi install` owns the clone, the dependency install, resource discovery and
#   the uninstall path. A script that copies files by hand has to reimplement
#   all four and has to be updated whenever Pi changes its layout. This script
#   only bootstraps what Pi cannot bootstrap for itself.
#
# For a PRIVATE repo, the clone needs GitHub credentials. This script does not
# handle them: `pi install` runs git, and git must find the credentials on its
# own (gh auth setup-git, a credential helper, or a PAT). If the clone fails
# with a credential error, that is the fix - see the message Pi prints.

set -eu

REPO="${PI_EXTENSIONS_REPO:-github.com/tan-yong-sheng/pi-extensions}"
REF="${PI_EXTENSIONS_REF:-main}"
PACKAGE="git:${REPO}@${REF}"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

need_cmd() {
	command -v "$1" >/dev/null 2>&1 || return 1
}

have_pi() {
	need_cmd pi && pi --version >/dev/null 2>&1
}

# --- 1. pi ------------------------------------------------------------------
if have_pi; then
	say "pi: already installed ($(pi --version 2>&1 | head -1))"
else
	say "pi: installing via https://pi.dev/install.sh"
	if need_cmd curl; then
		curl -fsSL https://pi.dev/install.sh | sh
	elif need_cmd wget; then
		wget -qO- https://pi.dev/install.sh | sh
	else
		die "need curl or wget to install pi"
	fi
	# The installer puts pi on PATH for future shells, not this one. Probe
	# the agent dir the script already uses (PI_CODING_AGENT_DIR or default)
	# plus the common install locations. Prepend in reverse order so the
	# configured agent dir ends up FIRST in PATH, not shadowed by a stale
	# pi in ~/.local/bin or ~/.bun/bin.
	AGENT_DIR_PROBE="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
	for d in "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME/.pi/agent/bin" "$AGENT_DIR_PROBE/bin"; do
		[ -d "$d" ] && PATH="$d:$PATH"
	done
	have_pi || die "pi install finished but 'pi' is still not on PATH"
fi

# --- 2. git -----------------------------------------------------------------
if need_cmd git; then
	say "git: present ($(git --version 2>&1 | head -1))"
else
	die "git is required (pi install git: clones over git). Install git, then re-run this script."
fi

# --- 3. the extension package ----------------------------------------------
say "installing $PACKAGE"
# `pi install` writes the package declaration to the agent settings and prints
# a credential error with the fix when the clone cannot authenticate.
pi install "$PACKAGE" || die "pi install failed. For a private repo, set up git credentials first (gh auth setup-git)."

# --- 4. external binaries the extensions shell out to ------------------------
# The extensions need pueue, dcg and friends on PATH. The repo carries the
# recipes and the sha256 pins; this runs the installer into ~/.local/bin.
# Failure here is not fatal: an extension whose binary is missing degrades,
# and `doctor` reports exactly what is missing.
say "installing extension dependencies (best effort)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
PKG_DIR="$AGENT_DIR/git/${REPO}"
if [ -d "$PKG_DIR" ]; then
	if need_cmd bun; then
		(cd "$PKG_DIR/extensions" && bun run install-deps) || \
			say "install-deps reported a problem; run 'bun run doctor' in $PKG_DIR/extensions for details"
	else
		say "bun not found; skipping dependency install. Install bun, then run 'bun run doctor' in $PKG_DIR/extensions"
	fi
else
	say "package directory not found at $PKG_DIR; skipping dependency install"
fi

say ""
say "done. Restart pi (or run /reload) to load the extensions."
say "Check what is missing on this machine:  cd $PKG_DIR/extensions && bun run doctor"
say "Remove everything:                        pi remove $PACKAGE"
