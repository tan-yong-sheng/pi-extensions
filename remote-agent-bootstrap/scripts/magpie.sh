#!/usr/bin/env bash
# Install the magpie binary on the target if it is missing.
#
# Run on the target by deploy.sh. The vendor installer is downloaded,
# digest-checked against the pin below, and only then executed — a changed
# upstream script fails closed.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

installer=""
trap '[ -z "$installer" ] || rm -f "$installer"' EXIT

# sha256 of https://usemagpie.ai/install.sh as reviewed on 2026-11-22.
# When this pin fails, fetch the new script, review the diff, and update
# the pin deliberately.
MAGPIE_INSTALL_SHA256="85a2eb1ad2ddbe546030b60e6eb0f13e71724114f69cadf8b575560fe19e62da"

if ! command -v magpie >/dev/null 2>&1; then
  installer="$(mktemp "${TMPDIR:-/tmp}/rb-magpie-install.XXXXXX")"
  if ! curl -fsSL https://usemagpie.ai/install.sh -o "$installer" 2>/dev/null; then
    echo "    [FAIL] could not download the magpie installer from https://usemagpie.ai/install.sh" >&2
    exit 1
  fi
  got="$( { sha256sum "$installer" 2>/dev/null || shasum -a 256 "$installer" 2>/dev/null; } | cut -d' ' -f1)"
  if [ "$got" != "$MAGPIE_INSTALL_SHA256" ]; then
    echo "    [FAIL] magpie install.sh digest $got != pinned $MAGPIE_INSTALL_SHA256" >&2
    echo "    [FAIL] The vendor script changed; review https://usemagpie.ai/install.sh" >&2
    echo "    [FAIL] and update MAGPIE_INSTALL_SHA256 in scripts/magpie.sh." >&2
    exit 1
  fi
  sh "$installer" --tui
  rm -f "$installer"; installer=""
  export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
fi
command -v magpie >/dev/null 2>&1 || { echo "    [FAIL] magpie not on PATH after install"; exit 1; }
magpie --version 2>/dev/null | head -1 || true
