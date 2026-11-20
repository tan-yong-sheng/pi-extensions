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

# rb_has_remote_target TARGET...
#
# Succeed when at least one target is not this machine. A target is a host
# name, optionally with a user prefix ("user@host"); the user part is
# stripped before the comparison.
#
# A loopback gateway only works for a deploy that lands on the hub itself.
# The target list is known by the time the gateway URL is resolved, so the
# question "is anyone else going to use this provider?" is answerable
# instead of a guess.
rb_has_remote_target() {
  local target host local_host
  local_host="$(hostname 2>/dev/null || true)"
  for target in "$@"; do
    host="${target##*@}"
    case "$host" in
      "" | 127.0.0.1 | localhost | ::1 | 127.*) continue ;;
    esac
    [ -n "$local_host" ] && [ "$host" = "$local_host" ] && continue
    return 0
  done
  return 1
}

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


# Fleet discovery: which targets exist and where each one came from.
#
# rb_discover_targets merges three sources, in order:
#   1. the operator config ([[targets]] plus [accounts.*.machines])
#   2. the InstaBox API, per configured account
#   3. ssh config aliases for the local host
#
# The functions below moved here from lib/accounts.sh so that every
# entrypoint that asks 'which targets exist' loads one discovery module.
# rb_api_target_list
#
# Print the name of every machine the configured accounts can see, one per
# line, deduplicated.
#
# This is the API-side target discovery (ADR-013 decision 6): when the
# ssh_config names no hosts, the accounts' fleets are the targets.
#
# An account whose key does not work is reported on stderr and skipped.
# One unusable key must not hide another account's fleet.
#
# The return value distinguishes an empty fleet from a broken one: when
# every configured account failed and no machine name was produced, the
# status is 1. Without that, an API outage looks exactly like a fleet
# with no machines, and discovery falls back to ssh_config as if nothing
# had gone wrong.
rb_api_target_list() {
  local account key names
  local -a seen=() failed=()
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    ib_account_provider "$account" >/dev/null || continue
    key="$(ib_account_key "$account")" || {
      echo "WARNING: account '$account' has no key; skipping it." >&2
      failed+=("$account")
      continue
    }
    names="$(ib_account_list_machines "$account" 2>/dev/null)" || {
      echo "WARNING: account '$account' could not be reached; skipping it." >&2
      failed+=("$account")
      continue
    }
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      seen+=("$name")
    done <<< "$names"
  done < <(rb_config_accounts)

  if [ ${#failed[@]} -gt 0 ]; then
    echo "WARNING: ${#failed[@]} InstaBox account(s) failed: ${failed[*]}" >&2
  fi
  if [ ${#seen[@]} -eq 0 ]; then
    # Nothing was listed. If every account that could be tried did fail,
    # say so with the status; an empty fleet is not a failure.
    [ ${#failed[@]} -gt 0 ] && return 1
    return 0
  fi
  printf '%s\n' "${seen[@]}" | awk '!seen[$0]++'
}

# rb_discover_targets — print the target names for a fleet-wide command.
#
# ADR-014 decision 2: discovery reads three sources, in order.
#
#   1. The `[[accounts.<name>.machines]]` declarations in config.toml.
#      These are the operator's stated intent (ADR-010 decision 3), so
#      they come first.
#   2. The InstaBox API: the machines the configured accounts can see.
#   3. The `Host` blocks in ssh_config: the operator's own SSH hosts.
#
# The order matters. The declarations and the API both name InstaBox
# machines, and ssh_config is the only source that carries route
# information the others cannot (ProxyJump, Match, IdentityFile), so it
# is consulted last and only when the others found nothing.
#
# A name that came from an InstaBox source carries the `instabox:` prefix.
# Without it the target would default to the ssh transport, and the kit
# would try to resolve the machine's hostname over DNS — which is exactly
# the dependency ADR-014 removes. A name from ssh_config stays bare: that
# file is the operator's own SSH configuration.
#
# The result is deduplicated by name: a machine that appears in more than
# one source must not be deployed to twice.
rb_discover_targets() {
  local -a found=()

  local declared api hosts
  declared="$(rb_declared_target_list)" || true
  if [ -n "$declared" ]; then
    # A declared machine belongs to an account, and every account the kit
    # supports is an InstaBox account, so it uses the InstaBox transport.
    while IFS= read -r name; do
      [ -n "$name" ] && found+=("instabox:$name")
    done <<< "$declared"
  fi

  local api_rc=0
  api="$(rb_api_target_list 2>/dev/null)" || api_rc=$?
  if [ "$api_rc" -ne 0 ] && [ -z "$api" ]; then
    # Every account failed, so the InstaBox side knows nothing about the
    # fleet. That is not the same as an empty fleet, and the ssh_config
    # fallback below must not pretend the API answered.
    echo "WARNING: the InstaBox API lookup failed for every configured account;" >&2
    echo "         falling back to ssh_config hosts only." >&2
  fi
  if [ -n "$api" ]; then
    while IFS= read -r name; do
      [ -n "$name" ] && found+=("instabox:$name")
    done <<< "$api"
  fi

  if [ ${#found[@]} -eq 0 ]; then
    # Nothing from the InstaBox side. The operator's own SSH hosts are the
    # remaining source, and their names stay bare: that file is the
    # operator's SSH configuration.
    hosts="$(rb_targets_from_ssh_config "${SSH_CONFIG_FILE:-}" 2>/dev/null)" || true
    [ -n "$hosts" ] && found+=("$hosts")
  fi

  [ ${#found[@]} -eq 0 ] && return 0
  # Deduplicate by the machine name, so the same machine reached through
  # two sources is deployed to once. The first occurrence wins, and the
  # declarations come first, so a declared machine keeps the InstaBox
  # transport even when ssh_config also names it.
  printf '%s\n' "${found[@]}" | awk '
    {
      name = $0
      sub(/^instabox:/, "", name)
      if (!(name in seen)) { seen[name] = 1; order[++n] = name; pre[n] = ($0 ~ /^instabox:/) ? "instabox:" : "" }
    }
    END { for (i = 1; i <= n; i++) print pre[i] order[i] }
  '
}

# rb_declared_target_list — print the machine names declared under
# `[[accounts.<name>.machines]]`, one per line.
#
# The declarations are the operator's stated fleet (ADR-010 decision 3).
# A declaration is intent, not proof of existence: the API decides
# whether a machine is really there.
rb_declared_target_list() {
  local account
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    # A machine declared under an account for a provider this kit cannot
    # drive is not an InstaBox target: emitting it as `instabox:<name>`
    # would send the declaration to the InstaBox API and, worse, could
    # match an unrelated InstaBox machine of the same name. Skip the
    # account; ib_account_provider's own error names the bad provider.
    ib_account_provider "$account" >/dev/null || continue
    rb_config_account_machines "$account" 2>/dev/null
  done < <(rb_config_accounts) | awk 'NF && !seen[$0]++'
}
