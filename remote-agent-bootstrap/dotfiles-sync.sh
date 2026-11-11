#!/usr/bin/env bash
# dotfiles-sync.sh — Sync tracked dotfiles from the pi-extensions repo to a remote's ~/.config.
#
# Runs on the CONTROL machine. The dotfiles live in the pi-extensions repo at
# ~/.pi/agent/dotfiles/ (a $HOME mirror: dotfiles/.config/dcg/config.toml maps
# to ~/.config/dcg/config.toml on the target). We read the tracked file list
# with `git ls-files`, package exactly those files, stream them over SSH, and
# apply them on the remote under ~/.config/ at the same relative paths.
#
# This replaces dotfiles-config (github.com/tan-yong-sheng/dotfiles-config):
# the pi-extensions repo already syncs to remotes, so dotfiles ride along for
# free. The synced set is whatever the repo tracks under dotfiles/ — adding a
# new top-level dir (e.g. dotfiles/.config/folder-A/) automatically extends
# the sync with no script change.
#
# Design constraints (same pattern as pi-extensions-sync.sh, ADR-007):
#   - GitHub auth lives ONLY on the control machine. The remote never sees a token.
#   - Only git-tracked files are synced. Untracked runtime state on the remote
#     (logs, locks, caches, machine-local edits) is left alone.
#   - The dotfiles/ tree in the repo is a $HOME mirror: dotfiles/<rel> maps to
#     $HOME/<rel> on the target. dotfiles/.config/dcg/config.toml →
#     ~/.config/dcg/config.toml.
#
# Usage:
#   ./dotfiles-sync.sh [--host <ssh-alias>] [--dry-run] [--prune] [--list]
#                      [--exclude <path>]
#
# The dotfiles/ tree is a $HOME mirror: dotfiles/.config/dcg/config.toml maps
# to $HOME/.config/dcg/config.toml on the target. Files land under $HOME, not
# ~/.config — the .config/ prefix is part of the mirrored path.
#
# Options:
#   --host <alias>   Remote SSH target (default: first entry in vms.txt)
#   --dry-run        Show what would be synced without changing the remote
#   --prune          Also delete remote files that are tracked but missing locally
#   --list           List the tracked file set and exit
#   --exclude <p>    Additional tracked path (relative to dotfiles/) to skip.
#                    Repeatable.
#   -h, --help       Show this help
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VMS_FILE="$DIR/vms.txt"
PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
DOTFILES_DIR="${DOTFILES_DIR:-$PI_AGENT_DIR/dotfiles}"
REMOTE_HOME="${REMOTE_HOME:-~}"

# SSH connection multiplexing — same socket path main.sh publishes, so the
# sync reuses an existing deploy connection when one is alive.
CM_DIR="${CM_DIR:-/tmp/magpie-deploy-cm}"
if mkdir -p "$CM_DIR" 2>/dev/null; then chmod 700 "$CM_DIR" 2>/dev/null || true; fi
SSH_CM=(-o ControlMaster=auto -o ControlPath="$CM_DIR/%r@%h:%p" -o ControlPersist=120)

DRY_RUN=false
PRUNE=false
LIST_ONLY=false
HOST=""
EXTRA_EXCLUDES=()

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="${2:-}"; shift 2 ;;
    --host=*) HOST="${1#*=}"; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    --prune) PRUNE=true; shift ;;
    --list) LIST_ONLY=true; shift ;;
    --exclude) EXTRA_EXCLUDES+=("${2:-}"); shift 2 ;;
    --exclude=*) EXTRA_EXCLUDES+=("${1#*=}"); shift ;;
    -h|--help)
      grep '^# ' "$0" | cut -c 3-
      exit 0
      ;;
    *) echo "[!] Unknown option: $1" >&2; exit 1 ;;
  esac
done

# Resolve target host
if [ -z "$HOST" ]; then
  if [ -f "$VMS_FILE" ]; then
    HOST="$(grep -vE '^\s*(#|$)' "$VMS_FILE" | head -1)"
  fi
fi
if [ -z "$HOST" ]; then
  echo "[!] No target host. Use --host <alias> or add one to vms.txt." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Collect the tracked file list from the pi-extensions repo's dotfiles/ tree.
# The tree is a $HOME mirror: dotfiles/<rel> maps to $HOME/<rel> on target.
# ---------------------------------------------------------------------------
if [ ! -d "$DOTFILES_DIR" ]; then
  echo "[!] $DOTFILES_DIR not found. Is the pi-extensions repo present?" >&2
  exit 1
fi

if ! git -C "$PI_AGENT_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  echo "[!] $PI_AGENT_DIR is not a git repository; cannot determine tracked files." >&2
  exit 1
fi

# Only dotfiles/ is synced. The repo root also tracks extensions/, README.md,
# settings.json, etc. — those have their own sync paths and must not leak here.
# Read the list NUL-delimited via a temp file: bash variables cannot hold NUL
# bytes, and a process substitution would hide a git failure from `set -e`.
# The manifest and apply script are newline delimited, so a path containing a
# newline cannot be represented; reject it loudly instead of letting it split
# into two fake entries. Raw bytes are kept (no core.quotePath), so non-ASCII
# paths survive intact.
TRACKED_RAW_FILE="$(mktemp)"
if ! git -C "$PI_AGENT_DIR" ls-files -z -- dotfiles/ > "$TRACKED_RAW_FILE"; then
  rm -f "$TRACKED_RAW_FILE"
  echo "[!] git ls-files failed for $PI_AGENT_DIR" >&2
  exit 1
fi
TRACKED_LIST=""
while IFS= read -r -d '' entry; do
  rel="${entry#dotfiles/}"
  case "$rel" in
    *$'\n'*|*$'\r'*)
      rm -f "$TRACKED_RAW_FILE"
      echo "[!] tracked path contains a newline; unsupported by the sync manifest: $rel" >&2
      exit 1
      ;;
  esac
  TRACKED_LIST+="${rel}"$'\n'
done < "$TRACKED_RAW_FILE"
rm -f "$TRACKED_RAW_FILE"
TRACKED_LIST="${TRACKED_LIST%$'\n'}"

if [ -z "$TRACKED_LIST" ]; then
  echo "[!] No tracked files under dotfiles/. Nothing to sync." >&2
  exit 1
fi

# Drop repo bookkeeping that must never be copied.
TRACKED_LIST="$(printf '%s\n' "$TRACKED_LIST" | grep -vE '(^|/)\.git(/|$)' || true)"

# The dotfiles/ tree is a $HOME mirror — only .config/ (and future dot-dirs)
# map to real $HOME paths. Top-level README.md is repo documentation, not a
# $HOME file; it would land at ~/README.md on the remote if synced.
TRACKED_LIST="$(printf '%s\n' "$TRACKED_LIST" | grep -vE '^[^./]' || true)"

FILTERED_LIST=""
while IFS= read -r rel; do
  [ -z "$rel" ] && continue
  skip=false
  for ex in "${EXTRA_EXCLUDES[@]+"${EXTRA_EXCLUDES[@]}"}"; do
    [ -z "$ex" ] && continue
    if [ "$rel" = "$ex" ] || { [ "${ex%/}" != "$ex" ] && [[ "$rel" == "${ex%/}/"* ]]; }; then
      skip=true
      break
    fi
  done
  [ "$skip" = false ] && FILTERED_LIST="${FILTERED_LIST}${rel}"$'\n'
done <<< "$TRACKED_LIST"

TRACKED_LIST="$(printf '%s' "$FILTERED_LIST" | sed '/^$/d')"

if [ -z "$TRACKED_LIST" ]; then
  echo "[!] Every tracked file was excluded. Nothing to sync." >&2
  exit 1
fi

TRACKED_COUNT="$(printf '%s\n' "$TRACKED_LIST" | wc -l | tr -d ' ')"

if [ "$LIST_ONLY" = true ]; then
  echo "Tracked files under $DOTFILES_DIR ($TRACKED_COUNT):"
  printf '%s\n' "$TRACKED_LIST"
  exit 0
fi

# ---------------------------------------------------------------------------
# Build the payload: exactly the tracked files, preserving $HOME-relative paths.
# dotfiles/.config/dcg/config.toml → stage/.config/dcg/config.toml → remote ~/.config/dcg/config.toml
# ---------------------------------------------------------------------------
BUILD_DIR="$(mktemp -d)"
TARBALL="$BUILD_DIR/dotfiles.tar.gz"
cleanup() { rm -rf "$BUILD_DIR"; }
trap cleanup EXIT

STAGE="$BUILD_DIR/stage"
mkdir -p "$STAGE"
MISSING_SOURCES=()

while IFS= read -r rel; do
  [ -z "$rel" ] && continue
  src="$DOTFILES_DIR/$rel"
  if [ -L "$src" ]; then
    echo "[!] tracked symlink not supported in the payload: $rel" >&2
    echo "    Replace it with the real file or untrack it." >&2
    exit 1
  fi
  if [ ! -f "$src" ]; then
    MISSING_SOURCES+=("$rel")
    continue
  fi
  mkdir -p "$STAGE/$(dirname "$rel")"
  cp -p "$src" "$STAGE/$rel"
done <<< "$TRACKED_LIST"

if [ "${#MISSING_SOURCES[@]}" -gt 0 ]; then
  if [ "$PRUNE" = true ]; then
    # --prune exists for exactly this case: the file is still tracked but gone
    # from the working tree, so the remote copy is stale and must be removed.
    # Keep it in the manifest (it is not copied) so apply.sh prunes it there.
    echo "[!] ${#MISSING_SOURCES[@]} tracked file(s) are absent locally; they will be pruned on the remote:" >&2
    printf '    %s\n' "${MISSING_SOURCES[@]}" >&2
  else
    echo "[!] ${#MISSING_SOURCES[@]} tracked file(s) are absent from the working tree:" >&2
    printf '    %s\n' "${MISSING_SOURCES[@]}" >&2
    echo "    Restore or commit the deletion before syncing (or pass --prune)." >&2
    exit 1
  fi
fi

# Safety: the payload must never contain .git.
if [ -d "$STAGE/.git" ]; then
  echo "[!] Payload unexpectedly contains .git; aborting." >&2
  exit 1
fi

MANIFEST="$STAGE/manifest.txt"
printf '%s\n' "$TRACKED_LIST" > "$MANIFEST"

# Quote the remote home as ONE shell word. printf %q escapes a leading ~ as
# \~, which stays literal inside the remote double quotes, so the default ~
# would be written to a directory named '\~'. Single-quoting keeps ~ literal
# for apply.sh to expand itself.
shell_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

APPLY_SCRIPT="$STAGE/apply.sh"
cat > "$APPLY_SCRIPT" <<'APPLY_EOF'
#!/usr/bin/env bash
set -euo pipefail
# $1 = extracted payload dir, $2 = remote $HOME, $3 = prune flag
# The dotfiles/ tree is a $HOME mirror: payload paths are already $HOME-relative.
STAGE="$1"
REMOTE_HOME="$2"
PRUNE="$3"
MANIFEST="$STAGE/manifest.txt"

# Refuse to write through a symlink anywhere below the target root: mkdir/cp
# follow symlinked parents, and the leaf check below treats a symlink to a
# regular file as a file, so either could redirect an overwrite outside $HOME.
path_contains_symlink() {
  local target="$1" root="$2"
  local rest="${target#"$root"/}"
  if [ "$rest" = "$target" ]; then
    return 1
  fi
  local cur="$root"
  local part
  while [ -n "$rest" ]; do
    part="${rest%%/*}"
    rest="${rest#"$part"}"
    rest="${rest#/}"
    [ -z "$part" ] && continue
    cur="$cur/$part"
    if [ -L "$cur" ]; then
      return 0
    fi
  done
  return 1
}

# Resolve a leading ~ (the dir arrives quoted, so ~ is still literal).
# Strip positionally — do NOT write "~/" inside ${var#...} (bash tilde-expands
# the pattern and it never matches).
case "$REMOTE_HOME" in
  "~") REMOTE_HOME="$HOME" ;;
  "~/"*) REMOTE_HOME="$HOME/${REMOTE_HOME:2}" ;;
esac

trap 'rm -rf "$STAGE"' EXIT

# Guard against writing into a literal "~" directory.
case "$REMOTE_HOME" in
  "~"/*|*/~/*)
    echo "  [!] refusing to write into a literal ~ directory: $REMOTE_HOME" >&2
    exit 1
    ;;
esac

changed=0
created=0
unchanged=0
missing_in_payload=0

while IFS= read -r rel; do
  [ -z "$rel" ] && continue
  src="$STAGE/$rel"
  dst="$REMOTE_HOME/$rel"
  if path_contains_symlink "$dst" "$REMOTE_HOME"; then
    echo "  [!] refusing to write through a symlink: $dst" >&2
    exit 1
  fi
  if [ ! -f "$src" ]; then
    # With --prune a manifest entry may legitimately be absent from the
    # payload: that is the file to remove on the remote.
    if [ "$PRUNE" = true ]; then
      continue
    fi
    echo "  [!] payload missing: $rel" >&2
    missing_in_payload=$((missing_in_payload+1))
    continue
  fi
  mkdir -p "$(dirname "$dst")"
  if [ ! -f "$dst" ]; then
    cp -p "$src" "$dst"
    created=$((created+1))
    continue
  fi
  if cmp -s "$src" "$dst"; then
    unchanged=$((unchanged+1))
    continue
  fi
  # Back up the previous version before overwriting.
  cp -p "$dst" "$dst.bak-sync"
  cp -p "$src" "$dst"
  changed=$((changed+1))
done < "$MANIFEST"

pruned=0
if [ "$PRUNE" = true ]; then
  while IFS= read -r rel; do
    [ -z "$rel" ] && continue
    dst="$REMOTE_HOME/$rel"
    [ -f "$dst" ] || continue
    src="$STAGE/$rel"
    if [ ! -f "$src" ]; then
      rm -f "$dst"
      pruned=$((pruned+1))
    fi
  done < "$MANIFEST"
fi

echo "  created=$created changed=$changed unchanged=$unchanged pruned=$pruned"
# Report the incomplete payload as a failure so the caller does not print a
# success banner over a partial sync.
if [ "$missing_in_payload" -gt 0 ]; then
  echo "  [!] $missing_in_payload payload file(s) missing" >&2
  exit 1
fi
APPLY_EOF

tar -czf "$TARBALL" -C "$STAGE" .
PAYLOAD_SIZE="$(du -h "$TARBALL" | cut -f1)"

echo "=========================================================="
echo "            DOTFILES SYNC (pi-extensions -> remote)"
echo "=========================================================="
echo "  Source repo  : $PI_AGENT_DIR/dotfiles/"
echo "  Target host  : $HOST"
echo "  Remote home  : $REMOTE_HOME"
echo "  Files        : $TRACKED_COUNT"
echo "  Payload size : $PAYLOAD_SIZE"
echo ""

if [ "$DRY_RUN" = true ]; then
  echo "[dry-run] Would stream $PAYLOAD_SIZE payload to $HOST in one connection"
  echo "[dry-run] Would overwrite the $TRACKED_COUNT tracked files under \$HOME on $HOST."
  echo "[dry-run] Would leave every untracked remote file untouched."
  [ "$PRUNE" = true ] && echo "[dry-run] Would prune remote tracked-but-absent files."
  exit 0
fi

echo "[1/1] Streaming $PAYLOAD_SIZE payload and applying (single connection)..."
cat "$TARBALL" | ssh "${SSH_CM[@]}" -o BatchMode=yes "$HOST" "
  set -e
  S=\$(mktemp -d)
  tar -xzf - -C \"\$S\"
  bash \"\$S/apply.sh\" \"\$S\" $(shell_quote "$REMOTE_HOME") '$PRUNE'
"

echo ""
echo "=========================================================="
echo "                   SYNC COMPLETE                          "
echo "=========================================================="
