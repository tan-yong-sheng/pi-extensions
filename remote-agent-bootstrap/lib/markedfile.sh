#!/usr/bin/env bash
# lib/markedfile.sh — edit marked regions of a shared file, atomically.
#
# Why this file exists: `config.toml` and `ssh_config` are files the operator
# hand-edits and the kit writes to. The kit must never rewrite one whole, or
# an operator's own tables, hosts and comments would be lost. Instead the kit
# owns delimited regions:
#
#   # remote-agent-bootstrap: managed — do not edit
#   ...the kit's content...
#   # remote-agent-bootstrap: end
#
# and replaces only the text between the markers. The markers are comments
# in both formats (TOML and OpenSSH), so a region never breaks a parse.
#
# The rules, from ADR-009 decision 7:
#
#   whole-region replacement   the text between the markers is replaced;
#                              nothing inside or outside it is edited in place
#   atomic write               temp file, then rename; the temp file is
#                              created fresh and never follows a symlink
#   skip a byte-identical write    a repeated deploy does not churn the mtime
#   keep a backup              <file>.bak before each write
#   refuse to overwrite a file that does not parse  — the caller validates
#                              the new text first; an unparseable original is
#                              copied aside as <file>.bad-<timestamp> and the
#                              command stops
#
# One region per file. The current callers each own exactly one region; if a
# second is ever needed, extend the selector rather than special-casing
# callers.

# ---------------------------------------------------------------------------
# Marker text. Exported so tests can assert against the exact strings.
# ---------------------------------------------------------------------------
RB_MANAGED_MARKER='# remote-agent-bootstrap: managed — do not edit'
RB_MANAGED_END='# remote-agent-bootstrap: end'

# ---------------------------------------------------------------------------
# Atomic write. Shared by everything in this file.
# ---------------------------------------------------------------------------

# rb_atomic_write FILE CONTENT_FILE MODE
#
# Replace FILE with the contents of CONTENT_FILE atomically, preserving
# FILE's mode (or applying MODE when FILE does not exist yet). Writes a
# <FILE>.bak first, and skips the write when the content is byte-identical.
# CONTENT_FILE is consumed: it is removed on every exit path, success or
# failure, so secret-bearing staging files never accumulate.
#
# The temp file is created with mktemp in the target's directory, so the
# rename stays on one filesystem and a pre-existing staging file is never
# truncated. On failure the temp file is removed and FILE is untouched.
#
# The compare/backup/write section runs under a per-directory mkdir lock so
# two writers cannot both pass the byte-identical check and then have the
# second rename silently discard the first writer's update (which would
# also leave .bak describing a state that was never the final one).
rb_atomic_write() {
  local file="$1" content="$2" mode="${3:-}"
  local dir

  # Resolve symlinks before touching the file. cmp and cp would follow the
  # link while mv would replace the link itself with a regular file,
  # silently severing an operator-managed symlink (e.g. a dotfiles-managed
  # ~/.ssh/config). Writing through to the target keeps the link intact.
  # The hop count is capped: a symlink loop must not spin forever.
  local hops=0
  while [ -L "$file" ]; do
    hops=$((hops + 1))
    if [ "$hops" -gt 40 ]; then
      echo "ERROR: too many levels of symbolic links: $1" >&2
      return 1
    fi
    local link
    link="$(readlink "$file" 2>/dev/null)" || break
    case "$link" in
      /*) file="$link" ;;
      *) file="$(dirname "$file")/$link" ;;
    esac
  done

  # A link that could not be resolved, or a non-regular destination
  # (directory, fifo, device), is never a safe write target.
  if [ -L "$file" ] || { [ -e "$file" ] && [ ! -f "$file" ]; }; then
    echo "ERROR: refusing to replace non-regular file: $file" >&2
    rm -f "$content"
    return 1
  fi

  dir="$(dirname "$file")"

  if [ ! -f "$file" ]; then
    mkdir -p "$dir" || { rm -f "$content"; return 1; }
  fi

  # Per-directory lock. mkdir is atomic on every POSIX filesystem; the
  # holder's pid is recorded so a lock left behind by a killed process can
  # be stolen instead of blocking every later write for the full timeout.
  local lock="$dir/.rb-atomic.lock"
  local tries=0 holder=""
  while ! mkdir "$lock" 2>/dev/null; do
    if [ -f "$lock/pid" ]; then
      holder="$(cat "$lock/pid" 2>/dev/null)"
      if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
        rm -f "$lock/pid"
        rmdir "$lock" 2>/dev/null
        continue
      fi
    fi
    tries=$((tries + 1))
    if [ "$tries" -gt 600 ]; then
      echo "ERROR: timed out waiting for the write lock on $file." >&2
      return 1
    fi
    sleep 0.2 2>/dev/null || sleep 1
  done
  echo $$ > "$lock/pid" 2>/dev/null || true

  local tmp=""

  # Byte-identical: nothing to do. Repeated deploys do not churn the mtime.
  if [ -f "$file" ] && cmp -s "$file" "$content"; then
    rm -f "$content" "$lock/pid"
    rmdir "$lock"
    return 0
  fi

  # Backup before the first change. An existing .bak is left alone: it
  # holds the state before the first managed write, the point a user would
  # want to restore, and overwriting it with each write would destroy that.
  if [ -f "$file" ] && [ ! -f "$file.bak" ]; then
    if ! cp -p "$file" "$file.bak"; then
      rm -f "$content" "$lock/pid"
      rmdir "$lock"
      return 1
    fi
  fi

  tmp="$(mktemp "$dir/.rb-atomic.XXXXXX")" || {
    rm -f "$content" "$lock/pid"
    rmdir "$lock"
    return 1
  }

  if ! cat "$content" > "$tmp"; then
    rm -f "$tmp" "$content" "$lock/pid"
    rmdir "$lock"
    return 1
  fi

  # Mode: preserve the existing file's, or apply the requested one. A chmod
  # failure is fatal — reporting success with the wrong mode would leave a
  # secret-bearing file readable.
  #
  # When a mode was requested and the file already exists, the result is
  # tighten-only: a pre-existing lax mode must not survive a write that
  # asked for a stricter one (a secret-bearing file), but a stricter
  # existing mode is never loosened by a laxer request.
  if [ -f "$file" ]; then
    local perms
    perms="$(stat -c '%a' "$file" 2>/dev/null || stat -f '%Lp' "$file" 2>/dev/null || echo 600)"
    if [ -n "$mode" ] && [[ "$perms" =~ ^[0-7]+$ && "$mode" =~ ^[0-7]+$ ]]; then
      [ $((8#$perms & ~8#$mode)) -ne 0 ] && perms="$mode"
    fi
    if ! chmod "$perms" "$tmp" 2>/dev/null; then
      if ! chmod --reference="$file" "$tmp" 2>/dev/null; then
        rm -f "$tmp" "$content" "$lock/pid"
        rmdir "$lock"
        return 1
      fi
    fi
  elif [ -n "$mode" ]; then
    if ! chmod "$mode" "$tmp"; then
      rm -f "$tmp" "$content" "$lock/pid"
      rmdir "$lock"
      return 1
    fi
  fi

  if ! mv "$tmp" "$file"; then
    rm -f "$tmp" "$content" "$lock/pid"
    rmdir "$lock"
    return 1
  fi
  rm -f "$content" "$lock/pid"
  rmdir "$lock"
  return 0
}

# ---------------------------------------------------------------------------
# Marked-region operations.
# ---------------------------------------------------------------------------

# rb_region_bounds FILE
#
# Print "START END" — the 1-based line numbers of the managed marker and the
# managed end marker in FILE. Returns 1 when the file has no complete region
# (marker without end, or end without marker). Returns 2 when the file
# contains more than one managed region: the kit owns exactly one region per
# file, and silently keeping the first while stale extras remain would let
# old content survive every later replace.
rb_region_bounds() {
  local file="$1"
  [ -r "$file" ] || return 1

  local rstart="" rend="" n=0 state=0
  # state: 0 = before the region, 1 = inside it, 2 = after its end marker.
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$state" in
      0) [ "$line" = "$RB_MANAGED_MARKER" ] && { rstart=$n; state=1; } ;;
      1) [ "$line" = "$RB_MANAGED_END" ] && { rend=$n; state=2; } ;;
      2) [ "$line" = "$RB_MANAGED_MARKER" ] && return 2 ;;
    esac
  done < "$file"

  if [ -z "$rstart" ] || [ -z "$rend" ] || [ "$rend" -le "$rstart" ]; then
    return 1
  fi
  printf '%s %s\n' "$rstart" "$rend"
}

# rb_region_extract FILE
#
# Print the managed region's content — the lines strictly between the
# markers. Empty when the region is empty. Returns 1 when there is no
# region.
rb_region_extract() {
  local file="$1" bounds brc=0
  bounds="$(rb_region_bounds "$file")" || brc=$?
  if [ "$brc" -ne 0 ]; then
    [ "$brc" -eq 2 ] && echo "ERROR: $file contains more than one managed region." >&2
    return 1
  fi
  local start="${bounds% *}" end="${bounds#* }"
  # An EMPTY region (the markers on adjacent lines) has no content. The
  # range would be "2,1", which sed reads as an error rather than an
  # empty range, so it is handled here.
  if [ "$((end - start))" -le 1 ]; then
    return 0
  fi
  sed -n "$((start + 1)),$((end - 1))p" "$file"
}

# rb_region_emit_content CONTENT_FILE
#
# Print CONTENT_FILE and guarantee the output ends with a newline, so a
# marker printed right after it always starts on its own line. Without this,
# region content lacking a trailing newline would swallow the end marker
# onto its last line and the file would never parse as a region again.
rb_region_emit_content() {
  local content_file="$1"
  cat "$content_file" || return 1
  # Command substitution strips trailing newlines: an empty result means
  # the last byte was already a newline (or the file is empty).
  if [ -n "$(tail -c 1 "$content_file" 2>/dev/null)" ]; then
    printf '\n'
  fi
}

# rb_region_replace FILE NEW_CONTENT_FILE MODE [VALIDATED_FILE]
#
# Replace the managed region's content with the text in NEW_CONTENT_FILE.
# The markers themselves stay. When FILE has no region, the region is
# appended (marker, content, end), separated from any existing content by a
# blank line.
#
# NEW_CONTENT_FILE is a path, not a string, so content never passes through
# a command substitution or an argument list — a secret in it stays off `ps`.
#
# VALIDATED_FILE, when given, is a complete file image the caller already
# produced with rb_region_compose AND validated (parsed, linted, ...). It is
# written verbatim instead of recomposing from the current FILE, so the
# bytes that were checked are exactly the bytes that land — a destination
# that changed between validation and write cannot smuggle in unchecked
# content. It is consumed like any content file (removed on success).
#
# Before writing via the recompute path, the caller must validate the
# composed result (see rb_region_compose); a file that would not parse is
# never written.
rb_region_replace() {
  local file="$1" content_file="$2" mode="${3:-}" validated="${4:-}"

  local composed rc
  if [ -n "$validated" ]; then
    [ -f "$validated" ] || return 1
    composed="$validated"
  else
    composed="$(mktemp "$(dirname "$file")/.rb-region.XXXXXX")" || return 1
    if ! rb_region_compose "$file" "$content_file" > "$composed"; then
      rm -f "$composed"
      return 1
    fi
  fi

  rb_atomic_write "$file" "$composed" "$mode"
  rc=$?
  # The temp file is ours to remove on every path; a caller-supplied
  # VALIDATED_FILE is left for the caller (rb_atomic_write consumes it on
  # success, as with any content file).
  [ -n "$validated" ] || rm -f "$composed"
  return "$rc"
}

# rb_region_compose FILE CONTENT_FILE
#
# Print the file that FILE becomes after the region replace — without
# writing anything. The caller runs its parser over this output first, then
# calls rb_region_replace. Composing and writing are separate steps so an
# unparseable result is caught before it touches the disk.
rb_region_compose() {
  local file="$1" content_file="$2"

  if [ ! -f "$file" ]; then
    # A new file: markers and content, nothing else.
    printf '%s\n' "$RB_MANAGED_MARKER"
    rb_region_emit_content "$content_file" || return 1
    printf '%s\n' "$RB_MANAGED_END"
    return 0
  fi

  local bounds brc=0
  bounds="$(rb_region_bounds "$file")" || brc=$?
  if [ "$brc" -eq 2 ]; then
    echo "ERROR: $file contains more than one managed region; refusing to compose." >&2
    return 1
  elif [ "$brc" -eq 0 ]; then
    local start="${bounds% *}" end="${bounds#* }"
    sed -n "1,${start}p" "$file"
    rb_region_emit_content "$content_file" || return 1
    sed -n "${end},\$p" "$file"
  else
    # No region yet: append one after a blank line.
    cat "$file"
    [ -s "$file" ] && printf '\n'
    printf '%s\n' "$RB_MANAGED_MARKER"
    rb_region_emit_content "$content_file" || return 1
    printf '%s\n' "$RB_MANAGED_END"
  fi
}

# rb_region_quarantine FILE
#
# Copy an unparseable FILE aside as <FILE>.bad-<timestamp> and report it.
# The caller decides whether to stop; this only preserves the evidence.
# Returns 1 when the file could not be preserved.
rb_region_quarantine() {
  local file="$1"
  [ -f "$file" ] || return 0
  local bad
  bad="${file}.bad-$(date +%Y%m%d-%H%M%S)"
  if cp -p "$file" "$bad"; then
    echo "  Preserved the unparseable file as: $bad" >&2
    return 0
  fi
  echo "  ERROR: could not preserve the unparseable file (tried $bad)." >&2
  return 1
}
