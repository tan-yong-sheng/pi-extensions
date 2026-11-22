#!/usr/bin/env bash
# Mirror the synced dotfiles payload into $HOME/.config on the target.
#
# The deploy syncs dotfiles/ into ~/.pi/agent/dotfiles via `git archive`.
# That tree is a HOME mirror: dotfiles/.config/X corresponds to
# $HOME/.config/X. This script applies the mapping so the tracked tree is
# actually live on the target, not just parked next to it.
#
# Run on the target by deploy.sh, after the dotfiles archive has landed.
# Copy semantics: the payload stays the source of truth and ~/.config gets
# real files. Re-running is idempotent — a file is only rewritten when the
# payload differs. A differing pre-existing file is the operator's: the
# first original is kept under ~/.rb-dotfiles-backup so the teardown can
# restore it.
#
# Scope: only the $PAYLOAD/.config subtree is mirrored into $HOME/.config.
# Other top-level entries in the payload are ignored.
#
# Every mirrored file is recorded in a manifest outside the payload
# (~/.rb-dotfiles-manifest). The teardown needs that list to remove the
# mirrors, and the payload is not a reliable source for it: the payload tree
# can be gone by the time the teardown runs (a previous partial uninstall,
# a manual cleanup), and then the mirrors would be orphaned with nothing
# naming them. The manifest is rebuilt beside the old one and swapped in
# atomically, so an abort mid-sync never leaves a partial list behind.
set -euo pipefail

PAYLOAD="$HOME/.pi/agent/dotfiles"
MANIFEST="$HOME/.rb-dotfiles-manifest"
BACKUP="$HOME/.rb-dotfiles-backup"
[ -d "$PAYLOAD/.config" ] || { echo "    [skip] no dotfiles payload at $PAYLOAD/.config"; exit 0; }

copied=0
skipped=0

# Build the new manifest next to the old one and swap it in only after every
# copy has succeeded: a mid-loop abort must not truncate the authoritative
# list the teardown relies on.
tmp_manifest="$(mktemp "${MANIFEST}.XXXXXX")"
trap 'if [ -f "$tmp_manifest" ]; then mv -f "$tmp_manifest" "$MANIFEST"; fi' EXIT

# Seed with the entries whose mirror still exists but whose payload file is
# gone: the teardown needs the name to remove the orphan.
if [ -f "$MANIFEST" ]; then
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    if [ -e "$HOME/$rel" ] || [ -L "$HOME/$rel" ]; then
      printf '%s\n' "$rel" >> "$tmp_manifest"
    fi
  done < "$MANIFEST"
fi

dotfiles="$(find "$PAYLOAD/.config" -type f | sort)"
while IFS= read -r src; do
  [ -n "$src" ] || continue
  rel="${src#"$PAYLOAD"/}"          # .config/<path>
  dest="$HOME/$rel"                # $HOME/.config/<path>
  # A symlinked destination would be followed by cmp and cp, writing
  # outside ~/.config; replace the link, never its target.
  if [ -L "$dest" ]; then
    rm -f "$dest"
  fi
  # A directory where a file belongs is the operator's: cp would copy the
  # file inside it, and the manifest would name a path the teardown cannot
  # remove. Report it and leave it alone.
  if [ -d "$dest" ]; then
    echo "    [!] $dest is a directory; skipped" >&2
    continue
  fi
  if [ -f "$dest" ] && cmp -s "$src" "$dest"; then
    if ! grep -qxF "$rel" "$tmp_manifest"; then
      printf '%s\n' "$rel" >> "$tmp_manifest"
    fi
    skipped=$((skipped + 1))
    continue
  fi
  mkdir -p "$(dirname "$dest")"
  # A differing pre-existing file is the operator's. Keep the FIRST
  # original aside so a teardown can put it back; a re-sync must not
  # overwrite the backup with a deploy-modified copy.
  if [ -f "$dest" ] && [ ! -e "$BACKUP/$rel" ]; then
    mkdir -p "$(dirname "$BACKUP/$rel")"
    cp -p "$dest" "$BACKUP/$rel"
  fi
  cp -fp "$src" "$dest"
  if ! grep -qxF "$rel" "$tmp_manifest"; then
    printf '%s\n' "$rel" >> "$tmp_manifest"
  fi
  copied=$((copied + 1))
done <<< "$dotfiles"

mv -f "$tmp_manifest" "$MANIFEST"
trap - EXIT

echo "    [OK] mirrored $copied dotfile(s) into ~/.config ($skipped unchanged)"
