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

  # One pass, no per-line subprocesses. `found` latches on the first Host
  # block naming the alias; everything after that is the block body until
  # the next Host/Match keyword, a managed marker line, or EOF.
  # `content_end` tracks the last non-blank line seen inside the block, so
  # trailing blank separator lines are never part of the range — and a
  # file without a trailing newline still counts its last line.
  local n=0 line start="" end="" found="" prev="" content_end=0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    if [ -z "$found" ]; then
      local stripped="${line#"${line%%[![:space:]]*}"}"
      local kw="${stripped%%[[:space:]]*}"
      case "$kw" in
        [Hh][Oo][Ss][Tt])
          # The names after the keyword, split without globbing. OpenSSH
          # permits leading whitespace before a keyword, so the keyword
          # and the names are read from the stripped line.
          local -a names=()
          local rest="${stripped#*[[:space:]]}"
          set -f
          # shellcheck disable=SC2086 # deliberate field splitting
          names=($rest)
          set +f
          local name hit=""
          for name in "${names[@]:-}"; do
            case "$name" in
              # A pattern name is not a block this file may edit.
              *[*]*|*\?*) continue ;;
            esac
            [ "$name" = "$alias" ] && hit=1
          done
          if [ -n "$hit" ]; then
            # Managed blocks carry the marker comment directly above the
            # Host line; it belongs to the block.
            if [ "$prev" = "$RB_MANAGED_MARKER" ]; then
              start=$((n - 1))
            else
              start=$n
            fi
            found=1
            content_end=$n
          fi
          ;;
      esac
    else
      if [ "$line" = "$RB_MANAGED_MARKER" ] || [ "$line" = "$RB_MANAGED_END" ]; then
        end=$content_end
        break
      fi
      case "$line" in
        *[![:space:]]*)
          local stripped2="${line#"${line%%[![:space:]]*}"}"
          local kw2="${stripped2%%[[:space:]]*}"
          case "$kw2" in
            [Hh][Oo][Ss][Tt]|[Mm][Aa][Tt][Cc][Hh])
              end=$content_end
              break
              ;;
          esac
          content_end=$n
          ;;
      esac
    fi
    prev="$line"
  done < "$file"

  [ -n "$found" ] || return 1
  # EOF ended the block; content_end already excludes trailing blanks.
  [ -n "$end" ] || end=$content_end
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
    # Ownership: only a block carrying the managed marker may be replaced
    # or removed. An operator's own `Host <alias>` block is not the kit's
    # to touch — composing it away would silently delete the operator's
    # hostname/port/user. Emit the file unchanged and fail, so callers
    # that check the status abort and callers that do not still write a
    # byte-identical file.
    if [ "$(sed -n "${start}p" "$file")" != "$RB_MANAGED_MARKER" ]; then
      cat "$file"
      return 1
    fi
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
  # Every value lands on its own directive line inside the heredoc, so a
  # whitespace or newline in one would inject extra OpenSSH directives
  # into the operator's ssh_config. Reject them rather than write a block
  # that does something other than what the caller asked for.
  case "$alias" in ''|*[[:space:]]*) return 1 ;; esac
  case "$hostname" in ''|*[[:space:]]*) return 1 ;; esac
  case "$user" in ''|*[[:space:]]*) return 1 ;; esac
  case "$port" in ''|*[!0-9]*) return 1 ;; esac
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

# rb_ssh_global_defaults
#
# Print the managed top-level defaults block — IdentityFile none plus the
# kit's UserKnownHostsFile/GlobalKnownHostsFile — inside the managed
# markers. The function takes no arguments and always emits the block;
# the caller decides whether the file already carries it and how to merge
# the output (see ensure_ssh_defaults in lib/instabox.sh).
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
