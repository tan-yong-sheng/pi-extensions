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
# payload differs.
set -euo pipefail

PAYLOAD="$HOME/.pi/agent/dotfiles"
[ -d "$PAYLOAD/.config" ] || { echo "    [skip] no dotfiles payload at $PAYLOAD/.config"; exit 0; }

copied=0
skipped=0
while IFS= read -r src; do
  rel="${src#"$PAYLOAD"/}"          # .config/<path>
  dest="$HOME/$rel"                # $HOME/.config/<path>
  if [ -f "$dest" ] && cmp -s "$src" "$dest"; then
    skipped=$((skipped + 1))
    continue
  fi
  mkdir -p "$(dirname "$dest")"
  cp -f "$src" "$dest"
  copied=$((copied + 1))
done < <(find "$PAYLOAD/.config" -type f | sort)

echo "    [OK] mirrored $copied dotfile(s) into ~/.config ($skipped unchanged)"
