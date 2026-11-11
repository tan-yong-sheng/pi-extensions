#!/usr/bin/env bash
# Runs ON the target machine. Expects magpie-library-bundle.tar.gz in the same dir.
# Usage: bash magpie-library-import.sh [/path/to/bundle.tar.gz] [--rtk "claude codex pi"]
set -euo pipefail

BUNDLE=""
RTK_AGENTS="claude codex pi"   # mirrors this machine's enabled set; "" disables
while [ $# -gt 0 ]; do
  case "$1" in
    --rtk) RTK_AGENTS="${2:-}"; shift 2 ;;
    --no-rtk) RTK_AGENTS=""; shift ;;
    *) BUNDLE="$1"; shift ;;
  esac
done
BUNDLE="${BUNDLE:-$(dirname "$0")/magpie-library-bundle.tar.gz}"
MAGPIE_DIR="$HOME/.config/magpie"
STAMP="$(date +%Y%m%d-%H%M%S)"

echo "==> Checking prerequisites"
if ! command -v magpie >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/magpie" ]; then
  echo "    magpie not found — installing via https://usemagpie.ai/install.sh (--tui)"
  curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui || { echo "ERROR: magpie install failed"; exit 1; }
fi
if ! command -v magpie >/dev/null 2>&1; then
  [ -x "$HOME/.local/bin/magpie" ] && export PATH="$HOME/.local/bin:$PATH"
fi
command -v magpie >/dev/null 2>&1 || { echo "ERROR: magpie not found on PATH or ~/.local/bin"; exit 1; }
echo "    magpie: $(command -v magpie) ($(magpie --version 2>&1 | head -1))"
[ -f "$BUNDLE" ] || { echo "ERROR: bundle not found: $BUNDLE"; exit 1; }

echo "==> Validating bundle"
# The bundle is normally generated here, so anything that could write outside
# ~/.config/magpie is a bug or tampering and must not be extracted: absolute
# member paths, '..' traversal, or link entries a later member could escape
# through. The listing is read in full first: piping it into `grep -q` would
# let an early match SIGPIPE tar and mask the hit under pipefail. Validation
# runs before anything is moved aside, so a rejected bundle leaves the current
# library untouched.
if ! BUNDLE_MEMBERS="$(tar -tzf "$BUNDLE")"; then
  echo "ERROR: cannot read bundle: $BUNDLE" >&2
  exit 1
fi
case "$BUNDLE_MEMBERS" in
  /*|*$'\n'/*|*../*)
    echo "ERROR: bundle contains absolute or traversal paths; refusing to extract" >&2
    exit 1
    ;;
esac
if ! BUNDLE_LIST="$(tar -tvzf "$BUNDLE")"; then
  echo "ERROR: cannot list bundle: $BUNDLE" >&2
  exit 1
fi
case "$BUNDLE_LIST" in
  l*|*$'\n'l*|h*|*$'\n'h*)
    echo "ERROR: bundle contains link entries; refusing to extract" >&2
    exit 1
    ;;
esac

echo "==> Backing up existing library state"
mkdir -p "$MAGPIE_DIR"
[ -f "$MAGPIE_DIR/library.json" ] && cp "$MAGPIE_DIR/library.json" "$MAGPIE_DIR/library.json.bak-$STAMP" && echo "    saved library.json.bak-$STAMP"
[ -d "$MAGPIE_DIR/library" ] && mv "$MAGPIE_DIR/library" "$MAGPIE_DIR/library.bak-$STAMP" && echo "    moved library/ -> library.bak-$STAMP"

echo "==> Extracting bundle"
tar -xzf "$BUNDLE" -C "$MAGPIE_DIR/"
python3 - "$MAGPIE_DIR/library.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
print(f"    skills={len(d.get('skills') or {})} mcp={len(d.get('mcp') or [])} subagents={len(d.get('subagents') or {})} instructions={len(d.get('instructions') or {})}")
PY

echo "==> Running magpie library sync"
magpie library sync

if [ -n "$RTK_AGENTS" ]; then
  echo "==> RTK: installing + enabling for: $RTK_AGENTS"
  # rtk install picks Homebrew/winget/RTK's own script; failure here must not abort the import
  if magpie library rtk install 2>&1 | tail -5; then
    export PATH="$HOME/.local/bin:$PATH"   # RTK's own script lands here
    magpie library rtk path >/dev/null 2>&1 || true
    for agent in $RTK_AGENTS; do
      magpie library rtk on "$agent" 2>&1 | grep -v 'no hook for' | tail -2 || true
    done
    echo "    rtk state:"; magpie library rtk 2>&1 | grep -E '^\s+(on|off)' || true
  else
    echo "    WARN: rtk install failed — library import still succeeded; run 'magpie library rtk install' manually"
  fi
fi

echo "==> Verifying output"
# The library is the source of truth; agent CLIs materialize skills/instructions
# only once they are installed, so verify the library itself, not per-agent files.
python3 - "$MAGPIE_DIR/library.json" <<'PY'
import json,sys,os
d=json.load(open(sys.argv[1]))
skills=d.get('skills') or []
mcp=d.get('mcp') or []
subs=d.get('subagents') or {}
instr=d.get('instructions') or {}
# skills may be a list of {name,...} or a dict keyed by name
if isinstance(skills, dict):
    names=list(skills.keys())
else:
    names=[s.get('name') if isinstance(s,dict) else str(s) for s in skills]
names=[n for n in names if n]
libdir=os.path.join(os.path.dirname(sys.argv[1]),'library','skills')
on_disk=set(os.listdir(libdir)) if os.path.isdir(libdir) else set()
print(f"    library.json: skills={len(names)} mcp={len(mcp)} subagents={len(subs)} instructions={len(instr)}")
print(f"    library/skills on disk: {len(on_disk)}")
missing=[n for n in names if n not in on_disk]
if missing:
    print(f"    WARN: {len(missing)} skills in library.json missing from disk (e.g. {missing[:3]})")
else:
    print("    OK all library skills present on disk")
PY
# Report which agent CLIs are actually installed (skills land once they are).
echo "    agent CLIs detected:"
magpie agents 2>/dev/null | grep -vE "not detected|CLI not found" | grep -vE "^\s*$" | sed 's/^/      /' || true
echo "==> Done. Rollback: restore library.json.bak-$STAMP and remove extracted library/"
