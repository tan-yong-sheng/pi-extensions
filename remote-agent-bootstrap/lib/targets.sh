#!/usr/bin/env bash
# lib/targets.sh — discover fleet targets from the SSH config.
#
# Why this file exists: the same parser was copy-pasted into four entrypoints
# (deploy.sh, status.sh, t3-pair.sh, t3-unpair.sh). All four shared one flaw —
# they grepped `Host` lines out of ssh_config and never followed its
# `Include` directive, so every host the kit itself managed (written to
# ssh.d/<name>.conf and referenced by a single Include line) was invisible.
# `providers/instabox.sh create` produced a host that `--all` could not see.
#
# One implementation, four callers. A change to discovery is a change here.
#
# The rules an OpenSSH config implies, and this file follows:
#
#   Include PATTERN   other files are read as if their contents appeared here,
#                     at the point of the Include. Glob patterns are allowed.
#   Host A B C        one line may name several hosts.
#   Host *            a wildcard. A wildcard is not a host an operator can
#                     deploy to, so it is skipped.
#   Match ...         a conditional block. Its option lines apply only when
#                     the condition holds, so they are not declarations.
#
# A Match block ends at the next Host or Match keyword — that is OpenSSH's
# own rule, and the Host that ends it is a top-level Host block that ssh
# resolves. Verified against ssh(1): `ssh -G` applies the options that
# follow a Host line inside a Match block unconditionally, so that Host
# names a real, connectable host.
#
# The earlier behaviour here skipped the whole Match block and every Host
# after it, which lost real hosts: a config ending a Match block with
# `Host after-match` reported no `after-match` at all. The rule that
# matters is not "was the Host written under a Match" but "does the Host
# line end the block", and OpenSSH treats that Host as top-level.

# rb_targets_from_ssh_config FILE [DEPTH]
#
# Print one host name per line, in the order the file names them, with
# duplicates removed. Prints nothing when the file is missing or unreadable.
#
# The file argument is required: an omitted file would silently read the
# operator's own ~/.ssh/config, which the kit never touches (ADR-009).
# DEPTH is internal: the recursive include expansion passes it so a
# include cycle terminates instead of recursing forever.
rb_targets_from_ssh_config() {
  local file="${1:-}"
  if [ -z "$file" ]; then
    echo "rb_targets_from_ssh_config: no file given" >&2
    return 1
  fi
  [ -r "$file" ] || return 0

  local depth="${2:-0}"
  case "$depth" in
    ''|*[!0-9]*) depth=0 ;;
  esac

  local -a hosts=()
  local line host
  # 1 while the reader is inside a Match block, 0 otherwise.
  local in_match=0

  # Depth-limited include expansion. OpenSSH allows includes to nest; a
  # cycle would otherwise loop forever. The limit is generous for real
  # configs and still terminates.
  local max_depth=10

  while IFS= read -r line || [ -n "$line" ]; do
    # Strip a trailing comment. A '#' inside a quoted value would be
    # mis-stripped, but no OpenSSH keyword takes a value containing '#',
    # and the managed blocks the kit writes never do.
    line="${line%%#*}"
    # Trim leading and trailing whitespace.
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -n "$line" ] || continue

    local keyword="${line%% *}"
    local kwlower
    kwlower="$(printf '%s' "$keyword" | tr 'A-Z' 'a-z')"

    # --- Inside a Match block ---------------------------------------------
    # The option lines of a Match block are conditional, so they declare
    # nothing. The block ends at the next Host or Match keyword, and the
    # Host that ends it is a top-level Host that ssh resolves.
    if [ "$in_match" = 1 ]; then
      case "$kwlower" in
        host)
          # The block ends here, and this Host is a real declaration. Fall
          # through to the Host branch below.
          in_match=0
          ;;
        *)
          # A Match keyword starts a new block; anything else is a
          # conditional option line. Neither declares a host.
          continue
          ;;
      esac
    else
      # --- Include -------------------------------------------------------
      # Case-insensitive on the keyword, as OpenSSH is.
      case "$kwlower" in
        include)
          [ "$depth" -lt "$max_depth" ] || continue
          local pattern rest expanded inc
          rest="${line#* }"
          # Split the pattern list WITHOUT globbing: `Include ssh.d/*.conf`
          # must reach the per-pattern expansion below unresolved, or the
          # shell would glob it against the caller's cwd before the path is
          # made relative to this file's directory.
          local noglob=0
          case $- in *f*) noglob=1 ;; esac
          set -f
          local -a pats=()
          # Word splitting is wanted here; globbing is suppressed by set -f.
          # shellcheck disable=SC2206
          pats=($rest)
          [ "$noglob" = 1 ] || set +f
          # An Include may list several patterns. Glob expansion is wanted
          # per pattern — that is how OpenSSH resolves `ssh.d/*.conf`.
          # Patterns resolve the way OpenSSH resolves them: `~` is the home
          # directory, and a relative path is relative to the directory
          # holding THIS file, not the caller's working directory.
          #
          # Includes take effect where the directive appears: each file's
          # hosts are emitted now, in order, so a host declared after the
          # Include still sorts after the included ones — the same order
          # OpenSSH applies. The recursion carries the depth so a cycle
          # terminates.
          local base_dir
          base_dir="$(dirname -- "$file")"
          local -a matches=()
          for pattern in "${pats[@]+"${pats[@]}"}"; do
            [ -n "$pattern" ] || continue
            local full_pattern
            case "$pattern" in
              '~') full_pattern="$HOME" ;;
              '~/'*) full_pattern="$HOME/${pattern#~/}" ;;
              /*) full_pattern="$pattern" ;;
              *) full_pattern="$base_dir/$pattern" ;;
            esac
            case "$full_pattern" in
              *\**|*\?*|*\[*)
                # A real glob: let the shell expand it against the
                # resolved path.
                for expanded in $full_pattern; do
                  [ -f "$expanded" ] && matches+=("$expanded")
                done
                ;;
              *)
                [ -f "$full_pattern" ] && matches+=("$full_pattern")
                ;;
            esac
          done
          local inc_host next_depth=$((depth + 1))
          for inc in "${matches[@]+"${matches[@]}"}"; do
            [ -n "$inc" ] || continue
            while IFS= read -r inc_host; do
              [ -n "$inc_host" ] && hosts+=("$inc_host")
            done < <(rb_targets_from_ssh_config "$inc" "$next_depth" </dev/null)
          done
          continue
          ;;
        match)
          # A Match block runs until the next Host or Match keyword.
          in_match=1
          continue
          ;;
      esac
    fi

    # --- Host --------------------------------------------------------------
    case "$kwlower" in
      host)
        # The names after the keyword are read with the shell's own field
        # splitting, but the wildcard check below must see the literal
        # name. `Host *` would otherwise expand to the names of every file
        # in the working directory, so the split is done with globbing
        # disabled and the names are collected one at a time.
        local -a names=()
        local rest="${line#* }"
        set -f
        # shellcheck disable=SC2086 # deliberate field splitting
        names=($rest)
        set +f
        for host in "${names[@]:-}"; do
          # A wildcard is not a target.
          [ "$host" = "*" ] && continue
          case "$host" in
            *\**) continue ;;
          esac
          hosts+=("$host")
        done
        ;;
    esac
  done < "$file"

  # Deduplicate, preserving first-seen order.
  if [ ${#hosts[@]} -gt 0 ]; then
    printf '%s\n' "${hosts[@]}" | awk '!seen[$0]++'
  fi
}

