#!/usr/bin/env bash
# teardown.sh — remove what a deploy installed, on the target.
#
# The target-plane payload of the uninstall. Runs on the TARGET, delivered
# by transport_run_script; the control plane is deploy.sh --uninstall and
# the top-level uninstall.sh (a dispatcher over it). The naming rule:
# scripts/ names what runs on the target, top-level names what the operator
# types.
#
# Usage: teardown.sh [--dry-run] [--keep-magpie] [--keep-tailscale]
#
# Run on the target by deploy.sh --uninstall.
#
# The rule: remove what the deploy created, and nothing else. The agent
# config files and the Magpie settings belong to Magpie, and `magpie
# uninstall` puts each agent back on what it had before. The synced
# extensions and dotfiles are ours, so they go. Anything the user put there
# themselves is left alone.
#
# The sandbox itself is NOT touched. Deleting it destroys its disk and is a
# separate, explicit command (providers/instabox.sh delete).
set -uo pipefail

export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

DRY_RUN=false
KEEP_MAGPIE=false
KEEP_TAILSCALE=false

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)         DRY_RUN=true; shift ;;
    --keep-magpie)     KEEP_MAGPIE=true; shift ;;
    --keep-tailscale)  KEEP_TAILSCALE=true; shift ;;
    *) echo "uninstall.sh: unknown option '$1'" >&2; exit 2 ;;
  esac
done

removed=0
kept=0

say() { printf '    %s\n' "$1"; }

# remove PATH — remove a path, reporting what happened.
remove() {
  local path="$1" label="$2"
  if [ ! -e "$path" ]; then
    say "[skip] $label (not present: $path)"
    kept=$((kept + 1))
    return 0
  fi
  if [ "$DRY_RUN" = true ]; then
    say "[dry-run] would remove $label: $path"
    removed=$((removed + 1))
    return 0
  fi
  rm -rf "$path" 2>/dev/null && say "[OK] removed $label" || say "[!] could not remove $path"
  removed=$((removed + 1))
}

# run CMD... — run a cleanup command, tolerating its absence.
run() {
  local label="$1"; shift
  if [ "$DRY_RUN" = true ]; then
    say "[dry-run] would $label"
    return 0
  fi
  if "$@" >/dev/null 2>&1; then
    say "[OK] $label"
  else
    say "[!] $label (nothing to do, or it failed)"
  fi
}

# ---------------------------------------------------------------------------
# 1. Magpie: agents, daemon, then Magpie itself
#
# `magpie uninstall` restores each agent's own settings and removes Magpie's
# service and files. The daemon goes first because uninstall removes the
# service anyway, and doing it explicitly keeps the order clear.
# ---------------------------------------------------------------------------
if [ "$KEEP_MAGPIE" = true ]; then
  say "[skip] Magpie (--keep-magpie)"
else
  if command -v magpie >/dev/null 2>&1; then
    run "removed the Magpie web daemon service" magpie daemon uninstall
    # --yes: this is a teardown, and the prompt has no terminal here.
    run "uninstalled Magpie and restored each agent's own settings" magpie uninstall --yes
  else
    say "[skip] Magpie (not installed)"
  fi
fi

# ---------------------------------------------------------------------------
# 2. The Pi coding agent runtime
#
# The deploy installs pi globally with the target's package manager and
# symlinks it into ~/.local/bin. Removing the package is the package
# manager's business; removing our symlink is ours.
# ---------------------------------------------------------------------------
remove "$HOME/.local/bin/pi" "the pi symlink in ~/.local/bin"

# ---------------------------------------------------------------------------
# 3. The synced extensions and dotfiles
#
# Only the trees the deploy synced. The agent's own settings.json and the
# rest of ~/.pi/agent are not ours to remove.
#
# The dotfiles payload is a HOME mirror: dotfiles-sync.sh copied each file
# under ~/.pi/agent/dotfiles/.config into the matching path under ~/.config.
# Those copies are ours too, so they go first — while the payload is still
# there to say which files they are. Anything under ~/.config the payload
# did not name is the user's and stays.
# ---------------------------------------------------------------------------
remove "$HOME/.pi/agent/extensions" "the synced extensions tree"

payload="$HOME/.pi/agent/dotfiles"
if [ -d "$payload/.config" ]; then
  while IFS= read -r src; do
    rel="${src#"$payload"/}"
    remove "$HOME/$rel" "the mirrored dotfile $rel"
  done < <(find "$payload/.config" -type f 2>/dev/null | sort)
fi
remove "$payload" "the synced dotfiles tree"

# ---------------------------------------------------------------------------
# 4. T3 Code and its user service
# ---------------------------------------------------------------------------
if [ "$DRY_RUN" = true ]; then
  say "[dry-run] would disable and remove the t3code user service"
else
  if systemctl --user list-unit-files 2>/dev/null | grep -q '^t3code.service'; then
    systemctl --user disable --now t3code >/dev/null 2>&1 || true
    rm -f "$HOME/.config/systemd/user/t3code.service"
    rm -f "$HOME/.config/systemd/user/default.target.wants/t3code.service"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    say "[OK] removed the t3code user service"
  else
    say "[skip] the t3code user service (not installed)"
  fi
fi
remove "$HOME/.t3" "the T3 Code runtime"
remove "$HOME/.local/bin/t3" "the t3 symlink in ~/.local/bin"

# ---------------------------------------------------------------------------
# 5. Tailscale
#
# Only if the deploy installed it. A host that was already on the tailnet
# before the deploy keeps its Tailscale.
# ---------------------------------------------------------------------------
if [ "$KEEP_TAILSCALE" = true ]; then
  say "[skip] Tailscale (--keep-tailscale)"
elif [ -f "$HOME/.rb-installed-tailscale" ]; then
  # The deploy leaves this marker only when it installed Tailscale itself.
  run "logged out of Tailscale" tailscale logout
  run "stopped the tailscaled service" sudo systemctl disable --now tailscaled
  remove "$HOME/.rb-installed-tailscale" "the Tailscale install marker"
else
  say "[skip] Tailscale (not installed by the deploy; leaving it alone)"
fi

# ---------------------------------------------------------------------------
# 6. The Magpie binary
#
# `magpie uninstall` removes Magpie's service and settings, but the CLI
# binary itself lives in ~/.local/bin and stays. The deploy put it there.
# ---------------------------------------------------------------------------
remove "$HOME/.local/bin/magpie" "the magpie binary in ~/.local/bin"

# ---------------------------------------------------------------------------
# 6. Leftovers from the deploy's own staging
# ---------------------------------------------------------------------------
remove "/tmp/.gw_key" "the staged gateway key"
remove "/tmp/.ts_key" "the staged Tailscale key"

printf '    %s removed, %s left in place\n' "$removed" "$kept"
