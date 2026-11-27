#!/usr/bin/env bash
# lib/packs-deploy.sh - the target side of operator packs (ADR-018).
#
# Sourced by deploy.sh only, after lib/packs.sh. It holds the two functions
# that touch a target: packs_install_host and packs_uninstall_host. They
# live here rather than in deploy.sh because deploy.sh is already past the
# repo's file-size gate, and because they are the only pack code that needs
# the deploy context: TARGET, TRANSPORT_TARGET, DRY_RUN, remote_failed,
# remote_run_script and transport_run all come from deploy.sh, while the
# manifest reads (packs_enabled_list, packs_field, packs_dir_for) come from
# lib/packs.sh. status.sh sources lib/packs.sh alone and never sees these.
#
# The install record both functions share is $HOME/.rb-packs-installed on
# the target: one pack name per line, appended by packs_install_host after
# each successful install and removed by packs_uninstall_host after each
# successful uninstall.

# packs_install_host — install the enabled packs, in resolved order.
#
# Runs after every registry component: a pack is an addition to a working
# host, and a pack's `after` may name component keys, which are satisfied by
# then.
#
# A pack failure stops the host, for the same reason a component failure
# does -- a deploy that prints [OK] with a pack missing is the drift ADR-003
# exists to prevent. The status is checked explicitly because deploy_host
# runs under `if !`, which suspends `set -e`.
#
# A successful install is recorded on the target
# ($HOME/.rb-packs-installed) so --uninstall removes what is actually
# installed rather than what config.toml says at that later date.
packs_install_host() {
  local list name dir version rc
  # Resolved even when no pack directory exists: an `enabled` name that
  # resolves to nothing is an error, and skipping resolution on a kit whose
  # pack directories are empty would install nothing and report success.
  # Captured rather than piped into the loop: a manifest that fails
  # validation prints to stderr and returns non-zero, and `< <(...)` would
  # hide that status and install whatever came out before the error.
  list="$(packs_enabled_list)" || return 1
  [ -n "$list" ] || return 0
  while IFS=$'\t' read -r name dir; do
    [ -n "$name" ] || continue
    if [ "$(packs_field "$dir" install)" != "script" ]; then
      echo "  [skip] pack '$name': installs nothing (install = \"none\")"
      continue
    fi
    version="$(packs_field "$dir" version)"
    echo "  [*] pack $name..."
    if [ "$DRY_RUN" = true ]; then
      echo "    [dry-run] would run $dir/install.sh ${version:-<no version>}"
      continue
    fi
    rc=0
    remote_run_script "$dir/install.sh" "$version" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "    [FAIL] pack '$name' failed on $TRANSPORT_TARGET (exit $rc)" >&2
      return 1
    fi
    # Record the install on the target. --uninstall removes what this file
    # names, not what config.toml says today: a pack disabled after it was
    # installed is still on the host, and the uninstall has to take it off.
    # A failed record fails the deploy for the same reason a failed install
    # does - an unrecorded pack is one --uninstall cannot find.
    if ! transport_run "$TARGET" "grep -qx '$name' \"\$HOME/.rb-packs-installed\" 2>/dev/null || printf '%s\\n' '$name' >> \"\$HOME/.rb-packs-installed\"" >/dev/null 2>&1; then
      echo "    [FAIL] pack '$name' installed on $TRANSPORT_TARGET but could not be recorded there" >&2
      return 1
    fi
  done <<PACKS
$list
PACKS
}

# packs_uninstall_host — remove the packs this target has installed.
#
# The set to remove is read from the TARGET's install record
# ($HOME/.rb-packs-installed, written by packs_install_host), not from
# config.toml: a pack disabled after it was installed is still on the host,
# and --uninstall has to take it off. The enabled list is unioned in so a
# pack whose record write failed is still removed; a pack named by neither
# is never touched, so a hand-installed agent-browser is left alone.
#
# Best-effort like the rest of the uninstall, and a pack that declares
# `uninstall = "none"` is named rather than skipped quietly: scripts/
# teardown.sh cannot know about a pack, so leaving one in place has to be
# visible to the operator, not silent. Its record stays too, so the skip is
# reported again next time instead of looking removed.
packs_uninstall_host() {
  local list entry name dir uninstall rc recorded
  # The record is read from the target, so it needs no config at all: a
  # broken config.toml must not stop a host from being cleaned. The enabled
  # list is only a union for packs whose record write failed.
  recorded=""
  if [ "$DRY_RUN" != true ]; then
    recorded="$(transport_run "$TARGET" 'cat "$HOME/.rb-packs-installed" 2>/dev/null' 2>/dev/null)" || recorded=""
  fi
  if ! list="$(packs_enabled_list)"; then
    echo "    [FAIL] packs: the enabled packs could not be resolved; only the target's install record is used" >&2
    remote_failed=true
    list=""
  fi
  local -a reversed=()
  declare -A queued=()
  if [ -n "$list" ]; then
    while IFS=$'\t' read -r name dir; do
      [ -n "$name" ] || continue
      queued[$name]=1
      reversed=("$name"$'\t'"$dir" "${reversed[@]}")
    done <<PACKS
$list
PACKS
  fi
  # Recorded packs that are no longer enabled: resolved by name and removed
  # after the enabled ones. Their install order is unknown, so they go last
  # rather than guess at a reverse-topological position.
  if [ -n "$recorded" ]; then
    local recorded_name recorded_dir
    while IFS= read -r recorded_name; do
      [ -n "$recorded_name" ] || continue
      [ -z "${queued[$recorded_name]:-}" ] || continue
      queued[$recorded_name]=1
      if ! recorded_dir="$(packs_dir_for "$recorded_name" 2>/dev/null)"; then
        echo "    [FAIL] pack '$recorded_name' is recorded on $TRANSPORT_TARGET but its directory is gone; remove it by hand" >&2
        remote_failed=true
        continue
      fi
      reversed+=("$recorded_name"$'\t'"$recorded_dir")
    done <<RECORDED
$recorded
RECORDED
  fi
  [ "${#reversed[@]}" -gt 0 ] || return 0
  for entry in "${reversed[@]}"; do
    name="${entry%%$'\t'*}"
    dir="${entry#*$'\t'}"
    uninstall="$(packs_field "$dir" uninstall)"
    if [ "$uninstall" = "none" ]; then
      echo "    [skip] pack '$name': declares uninstall = \"none\""
      continue
    fi
    echo "    [*] removing pack $name..."
    if [ "$DRY_RUN" = true ]; then
      echo "      [dry-run] would run $dir/uninstall.sh"
      continue
    fi
    rc=0
    remote_run_script "$dir/uninstall.sh" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "    [FAIL] pack '$name' uninstall failed on $TRANSPORT_TARGET (exit $rc)" >&2
      remote_failed=true
    else
      # Drop the name from the target's install record. Best-effort: a
      # stale entry only means the next uninstall retries this pack's
      # uninstall.sh, which is written to be safe to re-run.
      transport_run "$TARGET" "sed -i '/^$name\$/d' \"\$HOME/.rb-packs-installed\"" >/dev/null 2>&1 || true
    fi
  done
}
