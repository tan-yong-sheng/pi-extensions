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
#
# The temp file is created with mktemp in the target's directory, so the
# rename stays on one filesystem and a pre-existing staging file is never
# truncated. On failure the temp file is removed and FILE is untouched.
rb_atomic_write() {
  local file="$1" content="$2" mode="${3:-}"
  local dir
  dir="$(dirname "$file")"

  if [ ! -f "$file" ]; then
    mkdir -p "$dir" || return 1
  fi

  # Byte-identical: nothing to do. Repeated deploys do not churn the mtime.
  if [ -f "$file" ] && cmp -s "$file" "$content"; then
    rm -f "$content"
    return 0
  fi

  # Backup before the first change. If a .bak already exists it is left
  # alone: it holds the state before the most recent write and a second
  # backup would just duplicate it.
  if [ -f "$file" ]; then
    cp -p "$file" "$file.bak" || return 1
  fi

  local tmp
  tmp="$(mktemp "$dir/.rb-atomic.XXXXXX")" || return 1

  if ! cat "$content" > "$tmp"; then
    rm -f "$tmp"
    return 1
  fi

  # Mode: preserve the existing file's, or apply the requested one.
  if [ -f "$file" ]; then
    chmod --reference="$file" "$tmp" 2>/dev/null || {
      local perms
      perms="$(stat -c '%a' "$file" 2>/dev/null || stat -f '%Lp' "$file" 2>/dev/null || echo 600)"
      chmod "$perms" "$tmp"
    }
  elif [ -n "$mode" ]; then
    chmod "$mode" "$tmp"
  fi

  if ! mv "$tmp" "$file"; then
    rm -f "$tmp"
    return 1
  fi
  rm -f "$content"
  return 0
}

# ---------------------------------------------------------------------------
# Marked-region operations.
# ---------------------------------------------------------------------------

# rb_region_bounds FILE
#
# Print "START END" — the 1-based line numbers of the managed marker and the
# managed end marker in FILE. Prints nothing and returns 1 when the file has
# no complete region (marker without end, or end without marker). With more
# than one region, the first is used and the others are ignored — the kit
# currently owns one region per file.
rb_region_bounds() {
  local file="$1"
  [ -r "$file" ] || return 1

  local start="" end="" n=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    if [ -z "$start" ] && [ "$line" = "$RB_MANAGED_MARKER" ]; then
      start=$n
    elif [ -n "$start" ] && [ -z "$end" ] && [ "$line" = "$RB_MANAGED_END" ]; then
      end=$n
      break
    fi
  done < "$file"

  if [ -z "$start" ] || [ -z "$end" ] || [ "$end" -le "$start" ]; then
    return 1
  fi
  printf '%s %s\n' "$start" "$end"
}

# rb_region_extract FILE
#
# Print the managed region's content — the lines strictly between the
# markers. Empty when the region is empty. Returns 1 when there is no
# region.
rb_region_extract() {
  local file="$1" bounds
  bounds="$(rb_region_bounds "$file")" || return 1
  local start="${bounds% *}" end="${bounds#* }"
  # An EMPTY region (the markers on adjacent lines) has no content. The
  # range would be "2,1", which sed reads as an error rather than an
  # empty range, so it is handled here.
  if [ "$((end - start))" -le 1 ]; then
    return 0
  fi
  sed -n "$((start + 1)),$((end - 1))p" "$file"
}

# rb_region_replace FILE NEW_CONTENT_FILE MODE
#
# Replace the managed region's content with the text in NEW_CONTENT_FILE.
# The markers themselves stay. When FILE has no region, the region is
# appended (marker, content, end), separated from any existing content by a
# blank line.
#
# NEW_CONTENT_FILE is a path, not a string, so content never passes through
# a command substitution or an argument list — a secret in it stays off `ps`.
#
# Before writing, the caller must validate the composed result (see
# rb_region_compose); a file that would not parse is never written.
rb_region_replace() {
  local file="$1" content_file="$2" mode="${3:-}"

  local composed
  composed="$(mktemp "$(dirname "$file")/.rb-region.XXXXXX")" || return 1

  if ! rb_region_compose "$file" "$content_file" > "$composed"; then
    rm -f "$composed"
    return 1
  fi

  rb_atomic_write "$file" "$composed" "$mode"
  local rc=$?
  [ "$rc" -eq 0 ] && rm -f "$composed"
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
    cat "$content_file"
    printf '%s\n' "$RB_MANAGED_END"
    return 0
  fi

  local bounds
  if bounds="$(rb_region_bounds "$file")"; then
    local start="${bounds% *}" end="${bounds#* }"
    sed -n "1,${start}p" "$file"
    cat "$content_file"
    sed -n "${end},\$p" "$file"
  else
    # No region yet: append one after a blank line.
    cat "$file"
    [ -s "$file" ] && printf '\n'
    printf '%s\n' "$RB_MANAGED_MARKER"
    cat "$content_file"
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
