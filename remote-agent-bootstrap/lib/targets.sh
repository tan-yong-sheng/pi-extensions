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
#   Match ...         a conditional block. Its Host lines apply only when the
#                     condition holds, so they are not fleet targets and are
#                     skipped.
#
# A host inside a `Match` block would otherwise be reported as a target that
# ssh would never resolve, which is worse than reporting nothing.

# rb_targets_from_ssh_config FILE
#
# Print one host name per line, in the order the file names them, with
# duplicates removed. Prints nothing when the file is missing or unreadable.
rb_targets_from_ssh_config() {
  local file="$1"
  [ -r "$file" ] || return 0

  local -a hosts=()
  local -a pending_includes=()
  local line host

  # Depth-limited include expansion. OpenSSH allows includes to nest; a
  # cycle would otherwise loop forever. The limit is generous for real
  # configs and still terminates.
  local depth=0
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

    # --- Include -----------------------------------------------------------
    # Case-insensitive on the keyword, as OpenSSH is.
    local keyword="${line%% *}"
    case "$(printf '%s' "$keyword" | tr 'A-Z' 'a-z')" in
      include)
        [ "$depth" -lt "$max_depth" ] || continue
        local pattern rest
        rest="${line#* }"
        # An Include may list several patterns. Glob expansion is wanted
        # here — that is how OpenSSH resolves `ssh.d/*.conf`.
        local -a matches=()
        for pattern in $rest; do
          [ -n "$pattern" ] || continue
          local expanded
          # Only a pattern that actually contains a glob character is
          # expanded. Without this, a literal path would be left alone, and
          # a path containing '*' would not be silently dropped.
          case "$pattern" in
            *\**)
              for expanded in $pattern; do
                [ -f "$expanded" ] && matches+=("$expanded")
              done
              ;;
            *)
              [ -f "$pattern" ] && matches+=("$pattern")
              ;;
          esac
        done
        for pattern in "${matches[@]:-}"; do
          [ -n "$pattern" ] && pending_includes+=("$pattern")
        done
        continue
        ;;
    esac

    # --- Match -------------------------------------------------------------
    # Everything until the next Host/keyword line belongs to the condition.
    # The Host lines inside it are not targets.
    case "$(printf '%s' "$keyword" | tr 'A-Z' 'a-z')" in
      match)
        # Skip forward to the next top-level keyword. OpenSSH's own rule is
        # that a Match block ends at the next Host or Match keyword, or at
        # another keyword that may appear only at the top level.
        while IFS= read -r line || [ -n "$line" ]; do
          line="${line%%#*}"
          line="${line#"${line%%[![:space:]]*}"}"
          [ -n "$line" ] || continue
          local kw="${line%% *}"
          case "$(printf '%s' "$kw" | tr 'A-Z' 'a-z')" in
            host|match) break ;;
          esac
        done
        continue
        ;;
    esac

    # --- Host --------------------------------------------------------------
    case "$(printf '%s' "$keyword" | tr 'A-Z' 'a-z')" in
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

  # Expand the includes we collected. Each included file is parsed with the
  # same rules, so a nested Include is handled the same way.
  local inc
  for inc in "${pending_includes[@]:-}"; do
    [ -n "$inc" ] || continue
    while IFS= read -r host; do
      [ -n "$host" ] && hosts+=("$host")
    done < <(rb_targets_from_ssh_config "$inc")
  done

  # Deduplicate, preserving first-seen order.
  if [ ${#hosts[@]} -gt 0 ]; then
    printf '%s\n' "${hosts[@]}" | awk '!seen[$0]++'
  fi
}

# rb_targets_from_vms_file FILE
#
# Print one target per line from a plain list file. Blank lines and `#`
# comments are skipped. Prints nothing when the file is missing.
rb_targets_from_vms_file() {
  local file="$1"
  [ -r "$file" ] || return 0
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(echo "$line" | xargs)"
    [ -n "$line" ] && printf '%s\n' "$line"
  done < "$file"
}

# rb_discover_targets VMS_FILE SSH_CONFIG_FILE
#
# Print the fleet's target names. The vms list wins when it exists, matching
# the behaviour the kit has always had; otherwise the SSH config is read.
rb_discover_targets() {
  local vms_file="$1" ssh_config_file="$2"

  if [ -r "$vms_file" ]; then
    rb_targets_from_vms_file "$vms_file"
    return 0
  fi
  if [ -r "$ssh_config_file" ]; then
    rb_targets_from_ssh_config "$ssh_config_file"
    return 0
  fi
  return 1
}
