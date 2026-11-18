#!/usr/bin/env bash
# lib/sshconfig.sh — managed Host blocks inside the kit's ssh_config.
#
# Why this file exists: before ADR-009, each managed sandbox was a file in
# ssh.d/<name>.conf and ssh_config held one Include line. Deleting a sandbox
# was `rm`, which cannot damage a neighbouring entry — that property is what
# made the split attractive. But the Include split also split the operator's
# own config from the fleet: `--all` could not see managed hosts (the
# discovery bug fixed by lib/targets.sh), and the operator had two places to
# look. ADR-009 decision 8 folds everything into one OpenSSH-format file.
#
# Deleting a sandbox is no longer `rm`; it is "remove exactly one Host
# block". This file exists so that operation is as safe as `rm` was:
#
#   one block, whole          a replace or remove touches only the lines of
#                             one Host block, from its comment line (if any)
#                             to the line before the next Host or Match
#   atomic write              temp file, then rename (lib/markedfile.sh)
#   skip a byte-identical write
#   keep a backup             ssh_config.bak before each write
#   never overwrite a file that does not parse — the caller validates the
#                             composed result first
#
# Managed blocks carry the ownership marker as a comment line above the
# Host line, so the operator can see which blocks the kit owns, and the kit
# can find its own blocks without guessing:

# ---------------------------------------------------------------------------
# Dependencies: rb_atomic_write comes from lib/markedfile.sh, which the
# caller sources first. These helpers only ever read the file or compose a
# replacement; the caller validates and calls rb_sshconfig_replace.
# ---------------------------------------------------------------------------

# rb_ssh_host_bounds FILE ALIAS
#
# Print "START END" — the 1-based line numbers of ALIAS's block: from the
# `Host ALIAS` line (or the managed marker line directly above it) to the
# block's last content line. The block ends before the next `Host` or
# `Match` keyword line, before the next managed marker (which belongs to
# the next managed block), or at EOF; trailing blank lines belong to the
# separation between blocks, not to the block.
# Prints nothing and returns 1 when FILE has no such Host line.
#
# Matching is exact on the first name after `Host`: a block for `Host foo
# bar` is found only for `foo` and `bar`, never for `foobar`, and pattern
# names (`Host *`, `Host work-*`) match nothing here — a pattern is not a
# managed block.
rb_ssh_host_bounds() {
  local file="$1" alias="$2"
  [ -r "$file" ] || return 1

  local start="" n=0 line
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    local kw
    kw="$(printf '%s' "${line%%[[:space:]]*}" | tr 'A-Z' 'a-z')"
    if [ "$kw" = "host" ]; then
      # The names after the keyword, split without globbing.
      local -a names=()
      local rest="${line#*[[:space:]]}"
      set -f
      # shellcheck disable=SC2086 # deliberate field splitting
      names=($rest)
      set +f
      local name found=""
      for name in "${names[@]:-}"; do
        case "$name" in
          # A pattern name is not a block this file may edit.
          *[*]*|*\?*) continue ;;
        esac
        [ "$name" = "$alias" ] && found=1
      done
      if [ -n "$found" ]; then
        # Managed blocks carry the marker comment directly above the Host
        # line; it belongs to the block.
        local prev
        prev="$(sed -n "$((n - 1))p" "$file" 2>/dev/null)"
        if [ "$prev" = "$RB_MANAGED_MARKER" ]; then
          start=$((n - 1))
        else
          start=$n
        fi
        break
      fi
    fi
  done < "$file"
  [ -n "$start" ] || return 1

  # The block ends before the next Host/Match keyword, before the next
  # managed marker (that marker opens the next managed block), or at EOF.
  local total k end line2 kw2
  total="$(wc -l < "$file")" || total=0
  end=$total
  for ((k = n + 1; k <= total; k++)); do
    line2="$(sed -n "${k}p" "$file")"
    [ "$line2" = "$RB_MANAGED_MARKER" ] || [ "$line2" = "$RB_MANAGED_END" ] && { end=$((k - 1)); break; }
    kw2="$(printf '%s' "${line2%%[[:space:]]*}" | tr 'A-Z' 'a-z')"
    case "$kw2" in
      host|match) end=$((k - 1)); break ;;
    esac
  done
  # Trailing blank lines separate blocks; they are not part of one.
  while [ "$end" -gt "$start" ]; do
    line2="$(sed -n "${end}p" "$file")"
    [ -n "$(printf '%s' "$line2" | tr -d '[:space:]')" ] || end=$((end - 1)) || break
    break
  done
  printf '%s %s\n' "$start" "$end"
}

# rb_ssh_host_extract FILE ALIAS
#
# Print ALIAS's block verbatim. Empty output with return 1 when there is
# no such block.
rb_ssh_host_extract() {
  local file="$1" alias="$2" bounds
  bounds="$(rb_ssh_host_bounds "$file" "$alias")" || return 1
  local start="${bounds% *}" end="${bounds#* }"
  sed -n "${start},${end}p" "$file"
}

# rb_ssh_host_compose FILE ALIAS BLOCK_FILE
#
# Print the file FILE becomes when ALIAS's block is replaced by the text in
# BLOCK_FILE — without writing anything. With an empty BLOCK_FILE the block
# is removed (and a blank line left behind by the removal is dropped).
# When there is no such block, BLOCK_FILE is appended after a blank line.
rb_ssh_host_compose() {
  local file="$1" alias="$2" block_file="$3"

  if [ ! -f "$file" ]; then
    cat "$block_file"
    return 0
  fi

  local bounds
  if bounds="$(rb_ssh_host_bounds "$file" "$alias")"; then
    local start="${bounds% *}" end="${bounds#* }"
    # The text before the block. When the block starts at line 1 there is
    # no text before it, and `sed -n "1,0p"` is NOT an empty range: GNU sed
    # reads it as "line 1", so it printed the block's first line and the
    # replacement produced a second copy of it. The operator's own `Host`
    # block stayed in the file beside the kit's, and OpenSSH merged the
    # two — taking `hostname` from the operator's copy and `port`/`user`
    # from the kit's.
    if [ "$start" -gt 1 ]; then
      sed -n "1,$((start - 1))p" "$file"
    fi
    cat "$block_file"
    if [ -s "$block_file" ]; then
      # Replacing: the remainder keeps its own leading blank line, which is
      # the separator between this block and the next.
      sed -n "$((end + 1)),\$p" "$file"
    else
      # Removing: drop the blank lines the block's separation contributed,
      # so no gap is left where a block was.
      sed -n "$((end + 1)),\$p" "$file" | sed '/./,$!d'
    fi
  else
    cat "$file"
    [ -s "$file" ] && [ "$(tail -c1 "$file" | od -An -c | tr -d ' \n')" != "\n" ] && printf '\n'
    printf '\n'
    cat "$block_file"
  fi
}

# rb_sshconfig_replace FILE COMPOSED_FILE
#
# Atomically replace FILE with COMPOSED_FILE (the caller composed it with
# rb_ssh_host_compose and validated it). Keeps ssh_config.bak, skips a
# byte-identical write, preserves the file's mode (0600 for a new file).
rb_sshconfig_replace() {
  local file="$1" composed="$2"
  rb_atomic_write "$file" "$composed" 600
}

# rb_ssh_managed_block ALIAS HOSTNAME PORT USER
#
# Print a managed Host block for ALIAS, marker line included. The block the
# ADR specifies; every field the kit needs is explicit, so the operator's
# global defaults never decide how the kit connects.
rb_ssh_managed_block() {
  local alias="$1" hostname="$2" port="$3" user="$4"
  cat <<EOF
$RB_MANAGED_MARKER
Host $alias
    HostName $hostname
    Port $port
    User $user
    StrictHostKeyChecking accept-new
    UserKnownHostsFile $SSH_KNOWN_HOSTS
    IdentitiesOnly yes
    PasswordAuthentication no
EOF
}

# rb_ssh_global_defaults FILE_CONTENT_FILE
#
# Ensure the three top-level directives — IdentityFile none,
# UserKnownHostsFile, GlobalKnownHostsFile — appear at the top of the
# composed file, inside the managed marker. Idempotent: a file that already
# carries them passes through unchanged.
#
# `IdentityFile none` is a global default, so a host that needs a key names
# one explicitly (ADR-009 decision 12). This is the breaking change recorded
# in the ADR.
rb_ssh_global_defaults() {
  cat <<EOF
$RB_MANAGED_MARKER
IdentityFile none
UserKnownHostsFile $SSH_KNOWN_HOSTS
GlobalKnownHostsFile $SSH_KNOWN_HOSTS
$RB_MANAGED_END
EOF
}
