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
# The repo string can carry credentials (git@host:path, https://token@host/...)
# and come in several spellings. Reduce it once, to the credential-free
# host/owner/repo form that `pi list` and the git checkout path both use:
#   git@host:owner/repo  -> host/owner/repo
#   https://token@host/owner/repo -> host/owner/repo
# Never print the raw string: install output lands in terminal logs and CI.
REPO_DISPLAY="$(printf '%s' "$REPO" \
	| sed -e 's#^[a-zA-Z0-9+.-]*://##' \
	      -e 's#^[^/@]*@##' \
	      -e 's#^\([^/]*\):#\1/#' \
	      -e 's#\.git$##')"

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
say "installing git:${REPO_DISPLAY}@${REF}"
# `pi install` writes the package declaration to the agent settings and prints
# a credential error with the fix when the clone cannot authenticate.
pi install "$PACKAGE" || die "pi install failed. For a private repo, set up git credentials first (gh auth setup-git)."

# --- 4. external binaries the extensions shell out to ------------------------
# The extensions need pueue, dcg and friends on PATH. The repo carries the
# recipes and the sha256 pins; this runs the installer into ~/.local/bin.
# Failure here is not fatal: an extension whose binary is missing degrades,
# and `doctor` reports exactly what is missing.
say "installing extension dependencies (best effort)"
# Resolve the checkout path from pi itself instead of guessing it. `pi install`
# clones into <agent dir>/git/<host>/<owner>/<repo>, but that layout is Pi's,
# not this script's, and a wrong guess silently skipped the dependency install
# on exactly the fresh machines this script exists for. `pi list` prints the
# resolved path for every installed package, so read it from there.
PKG_DIR=""
if have_pi; then
	# `pi list` prints the source line, then an indented absolute path for the
	# checkout. Match the PATH, not the source line: the source line can carry
	# credentials and a different ref spelling than what we installed, while
	# the checkout path is always <agent dir>/git/<host>/<owner>/<repo> with
	# credentials and refs stripped. Matching the path suffix cannot pick
	# another package's checkout and cannot leak a credential.
	PKG_DIR="$(pi list 2>/dev/null | awk -v suffix="/git/${REPO_DISPLAY}" '
		{
			line = $0
			sub(/^[[:space:]]+/, "", line)
			if (substr(line, length(line) - length(suffix) + 1) == suffix) { print line; exit }
		}
	')"
fi
if [ -n "$PKG_DIR" ] && [ -d "$PKG_DIR" ]; then
	if need_cmd bun; then
		(cd "$PKG_DIR/extensions" && bun run install-deps) || \
			say "install-deps reported a problem; run 'bun run doctor' in $PKG_DIR/extensions for details"
	else
		say "bun not found; skipping dependency install. Install bun, then run 'bun run doctor' in $PKG_DIR/extensions"
	fi
else
	say "could not locate the installed package directory; skipping dependency install"
fi

say ""
say "done. Restart pi (or run /reload) to load the extensions."
if [ -n "$PKG_DIR" ]; then
	say "Check what is missing on this machine:  cd $PKG_DIR/extensions && bun run doctor"
else
	say "Check what is missing on this machine:  cd <package dir>/extensions && bun run doctor"
fi
say "Remove everything:                        pi remove git:${REPO_DISPLAY}@${REF}"
