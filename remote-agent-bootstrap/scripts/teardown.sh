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
failures=0
# False when `magpie uninstall` fails: the agents' own settings were then
# not restored, so the synced extensions, dotfiles and their binary
# dependencies must stay too.
MAGPIE_RESTORED=true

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
  if rm -rf "$path" 2>/dev/null; then
    say "[OK] removed $label"
    removed=$((removed + 1))
  else
    say "[!] could not remove $path"
    failures=$((failures + 1))
  fi
}

# run CMD... — run a cleanup command and report its exit status. Callers
# decide whether a nonzero status is a teardown failure.
run() {
  local label="$1"; shift
  if [ "$DRY_RUN" = true ]; then
    say "[dry-run] would $label"
    return 0
  fi
  if "$@" >/dev/null 2>&1; then
    say "[OK] $label"
    return 0
  else
    say "[!] $label (nothing to do, or it failed)"
    return 1
  fi
}

# remove_synced_tree MANIFEST LABEL — source deploy's recorded removal script.
remove_synced_tree() {
  [ -f "$1" ] || { say "[skip] $2 (no record)"; kept=$((kept + 1)); return 0; }
  [ "$DRY_RUN" = true ] && { say "[dry-run] would remove $2"; removed=$((removed + 1)); return 0; }
  . "$1" || failures=$((failures + 1))
  find "$HOME/.pi/agent/${1##*.rb-installed-}" -depth -type d -empty -delete 2>/dev/null
  remove "$1" "$2 install record"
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
    run "removed the Magpie web daemon service" magpie daemon uninstall || true
    # --yes: this is a teardown, and the prompt has no terminal here.
    # A failed uninstall leaves the agents' own settings unrestored, so
    # the synced trees stay too (sections 3 and 8 check MAGPIE_RESTORED).
    if run "uninstalled Magpie and restored each agent's own settings" magpie uninstall --yes; then
      MAGPIE_RESTORED=true
    else
      MAGPIE_RESTORED=false
      failures=$((failures + 1))
    fi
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
#
# The global install itself is ours too: coding-agent.sh put it there with
# `bun add -g` / `npm install -g`, so the teardown removes it with the same
# package manager. The manager is not always on PATH (bun lives in
# ~/.bun/bin, which is not in a non-interactive PATH), so the teardown
# looks it up in the well-known install locations too.
# ---------------------------------------------------------------------------
# Which package manager installed pi. Recorded by coding-agent.sh, because
# the answer decides the removal command and the manager may not be on PATH
# later. Falls back to probing the install locations.
PI_PKG_MGR=""
PI_MARKER_PRESENT=false
if [ -f "$HOME/.rb-installed-pi" ]; then
  PI_MARKER_PRESENT=true
  PI_PKG_MGR="$(head -1 "$HOME/.rb-installed-pi" 2>/dev/null || true)"
fi

# Ownership gate. The deploy records the marker only when it performs the
# install, so without it pi was already on the machine and is not ours to
# remove: leave the package, its symlink and every manager alone.
if [ "$PI_MARKER_PRESENT" = false ]; then
  say "[skip] pi (not installed by the deploy; leaving it alone)"
else
  remove "$HOME/.local/bin/pi" "the pi symlink in ~/.local/bin"
fi

if [ "$PI_MARKER_PRESENT" = true ] && [ -z "$PI_PKG_MGR" ]; then
  for candidate in bun npm pnpm; do
    if command -v "$candidate" >/dev/null 2>&1 || [ -x "$HOME/.bun/bin/$candidate" ]; then
      PI_PKG_MGR="$candidate"
      break
    fi
  done
fi

# bun puts its global binaries in ~/.bun/bin and its global packages in
# ~/.bun/install/global/node_modules. npm and pnpm put theirs in the
# prefix's lib/node_modules. Removing the symlink alone leaves `which pi`
# resolving to the real binary — that is the state this fixes.
pi_removed=false
# The package-manager calls are direct, not through remove(), so each
# branch guards --dry-run itself: a dry run must not uninstall anything.
case "$PI_PKG_MGR" in
  bun)
    if [ "$DRY_RUN" = true ]; then
      say "[dry-run] would remove the global pi package (bun)"
    elif [ -x "$HOME/.bun/bin/bun" ] || command -v bun >/dev/null 2>&1; then
      BUN_BIN="$(command -v bun 2>/dev/null || echo "$HOME/.bun/bin/bun")"
      if "$BUN_BIN" remove -g @earendil-works/pi-coding-agent >/dev/null 2>&1; then
        say "[OK] removed the global pi package (bun)"
        pi_removed=true
      fi
    fi
    remove "$HOME/.bun/bin/pi" "the pi binary in ~/.bun/bin"
    ;;
  npm)
    if [ "$DRY_RUN" = true ]; then
      say "[dry-run] would remove the global pi package (npm)"
    elif command -v npm >/dev/null 2>&1 && npm uninstall -g @earendil-works/pi-coding-agent >/dev/null 2>&1; then
      say "[OK] removed the global pi package (npm)"
      pi_removed=true
    fi
    ;;
  pnpm)
    if [ "$DRY_RUN" = true ]; then
      say "[dry-run] would remove the global pi package (pnpm)"
    elif command -v pnpm >/dev/null 2>&1 && pnpm remove -g @earendil-works/pi-coding-agent >/dev/null 2>&1; then
      say "[OK] removed the global pi package (pnpm)"
      pi_removed=true
    fi
    ;;
esac

# Where the global package lives for the manager that installed it. The
# fallback below removes this directory when the package manager itself is
# gone or refused — for npm and pnpm that is NOT the bun path.
pi_pkg_dir=""
case "$PI_PKG_MGR" in
  bun)
    pi_pkg_dir="$HOME/.bun/install/global/node_modules/@earendil-works/pi-coding-agent"
    ;;
  npm)
    npm_root="$(npm root -g 2>/dev/null || true)"
    [ -n "$npm_root" ] && pi_pkg_dir="$npm_root/@earendil-works/pi-coding-agent"
    ;;
  pnpm)
    pnpm_root="$(pnpm root -g 2>/dev/null || true)"
    [ -n "$pnpm_root" ] && pi_pkg_dir="$pnpm_root/@earendil-works/pi-coding-agent"
    ;;
esac
if [ "$DRY_RUN" != true ] && [ "$pi_removed" != true ] && [ -n "$pi_pkg_dir" ]; then
  # The package manager is gone or refused. The global install directory is
  # still ours; removing it is what makes `which pi` come up empty.
  remove "$pi_pkg_dir" \
    "the global pi package directory"
fi
if [ "$DRY_RUN" != true ] && [ "$pi_removed" != true ] && [ "$PI_MARKER_PRESENT" = true ]; then
  # The deploy recorded a global install and nothing above could confirm
  # its removal (unknown manager, or the package directory is still there).
  if [ -z "$pi_pkg_dir" ] || [ -d "$pi_pkg_dir" ]; then
    say "[!] the global pi package may remain (could not confirm removal)"
    failures=$((failures + 1))
  fi
fi
remove "$HOME/.rb-installed-pi" "the pi install marker"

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
#
# The manifest (~/.rb-dotfiles-manifest) is the authority for the mirror
# list, not the payload tree. Reading the payload works only while it is
# still there: a deploy that synced the mirrors and then lost the payload
# (or a teardown that already ran once) leaves the mirrors behind with
# nothing naming them. The manifest is written at sync time, lives outside
# the payload, and survives until the teardown removes it.
#
# The extensions tree is also the evidence that ext-deps.sh ran here, which
# section 8 needs after the tree is gone. Record it before removing it.
# ---------------------------------------------------------------------------
EXTENSIONS_WERE_PRESENT=false
[ -d "$HOME/.pi/agent/extensions" ] && EXTENSIONS_WERE_PRESENT=true

if [ "$MAGPIE_RESTORED" = true ]; then
  remove_synced_tree "$HOME/.rb-installed-extensions" "the synced extensions tree"
else
  say "[skip] the synced extensions and dotfiles (Magpie uninstall failed; leaving agent trees in place)"
fi

# mirrored_path_safe HOME REL — true when REL (a .config/... path relative
# to HOME) does not cross a symlink in any intermediate component. rm -rf
# follows an intermediate symlink: an entry like .config/dcg/packs/file
# deletes inside the link's target when the operator replaced ~/.config/dcg
# with a symlink after the sync. The last component is exempt: rm -rf
# removes a symlink itself, never its target.
mirrored_path_safe() {
  local home="$1" rel="$2" prefix rest comp
  prefix="$home"
  rest="$rel"
  while [ "$rest" != "${rest#*/}" ]; do
    comp="${rest%%/*}"
    prefix="$prefix/$comp"
    [ -L "$prefix" ] && return 1
    rest="${rest#*/}"
  done
  return 0
}

remove_mirrored_dotfiles() {
  local manifest="$HOME/.rb-dotfiles-manifest"
  local rel dest dir unsafe
  if [ -f "$manifest" ]; then
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      # The manifest is data read back from disk: confine every entry to a
      # file under ~/.config. Anything else — an absolute path, a .. or .
      # segment, a trailing slash, the .config directory itself — is
      # skipped, never deleted.
      unsafe=0
      case "$rel" in
        .config/?*) ;;
        *) unsafe=1 ;;
      esac
      case "$rel" in
        */) unsafe=1 ;;
      esac
      case "/$rel/" in
        */../*|*/./*) unsafe=1 ;;
      esac
      if [ "$unsafe" = 1 ]; then
        say "[!] ignoring unsafe manifest entry: $rel"
        failures=$((failures + 1))
        continue
      fi
      # rm -rf follows an intermediate symlink (see mirrored_path_safe).
      if ! mirrored_path_safe "$HOME" "$rel"; then
        say "[!] ignoring manifest entry through a symlink: $rel"
        failures=$((failures + 1))
        continue
      fi
      dest="$HOME/$rel"
      remove "$dest" "the mirrored dotfile $rel"
      # Prune the directory the mirror lived in, when the mirror was the
      # last thing in it. The deploy created ~/.config/dcg/packs and
      # ~/.config/nono/profiles for these files; leaving empty shells behind
      # is residue the operator did not put there. Only directories under
      # ~/.config are pruned, and only while empty — a directory with
      # anything else in it is left alone.
      dir="$(dirname "$dest")"
      while [ "$DRY_RUN" != true ] && [ "$dir" != "$HOME/.config" ] && [ "$dir" != "$HOME" ] && [ -d "$dir" ]; do
        rmdir "$dir" 2>/dev/null || break
        dir="$(dirname "$dir")"
      done
    done < "$manifest"
  elif [ -d "$payload/.config" ]; then
    # No manifest (an install predates it). Fall back to the payload tree.
    while IFS= read -r src; do
      rel="${src#"$payload"/}"
      if ! mirrored_path_safe "$HOME" "$rel"; then
        say "[!] ignoring mirrored dotfile through a symlink: $rel"
        failures=$((failures + 1))
        continue
      fi
      remove "$HOME/$rel" "the mirrored dotfile $rel"
    done < <(find "$payload/.config" -type f 2>/dev/null | sort)
  fi
}

if [ "$MAGPIE_RESTORED" = true ]; then
  payload="$HOME/.pi/agent/dotfiles"
  remove_mirrored_dotfiles
  remove "$HOME/.rb-dotfiles-manifest" "the dotfiles mirror manifest"
  # Put back the operator's own dotfiles that the sync backed up before
  # overwriting them. Only a path the mirror removal just cleared is
  # restored — anything the operator recreated meanwhile stays theirs.
  if [ -d "$HOME/.rb-dotfiles-backup" ]; then
    while IFS= read -r -d '' bfile; do
      rel="${bfile#"$HOME/.rb-dotfiles-backup"/}"
      case "$rel" in
        .config/*) ;;
        *) continue ;;
      esac
      if ! mirrored_path_safe "$HOME" "$rel"; then
        say "[!] ignoring backup entry through a symlink: $rel"
        failures=$((failures + 1))
        continue
      fi
      dest="$HOME/$rel"
      if [ -e "$dest" ] || [ -L "$dest" ]; then
        say "[!] left $rel alone (a file is there now); backup kept at $bfile"
        continue
      fi
      if [ "$DRY_RUN" = true ]; then
        say "[dry-run] would restore the pre-deploy dotfile $rel"
      elif mkdir -p "$(dirname "$dest")" && mv -f "$bfile" "$dest"; then
        say "[OK] restored the pre-deploy dotfile $rel"
      else
        say "[!] could not restore $rel from $bfile"
        failures=$((failures + 1))
      fi
    done < <(find "$HOME/.rb-dotfiles-backup" -type f -print0 2>/dev/null | sort -z)
    # Drop the backup tree once every file is back (or deliberately kept).
    find "$HOME/.rb-dotfiles-backup" -depth -type d -empty -delete 2>/dev/null
    rmdir "$HOME/.rb-dotfiles-backup" 2>/dev/null || true
  fi
  remove_synced_tree "$HOME/.rb-installed-dotfiles" "the synced dotfiles tree"
fi

# ---------------------------------------------------------------------------
# 4. T3 Code and its user service
# ---------------------------------------------------------------------------
if [ "$DRY_RUN" = true ]; then
  say "[dry-run] would disable and remove the t3code user service"
else
  if systemctl --user list-unit-files 2>/dev/null | grep -q '^t3code.service'; then
    systemctl --user disable --now t3code >/dev/null 2>&1 || failures=$((failures + 1))
    rm -f "$HOME/.config/systemd/user/t3code.service" || failures=$((failures + 1))
    rm -f "$HOME/.config/systemd/user/default.target.wants/t3code.service" || failures=$((failures + 1))
    systemctl --user daemon-reload >/dev/null 2>&1 || failures=$((failures + 1))
    say "[OK] removed the t3code user service"
  else
    say "[skip] the t3code user service (not installed)"
  fi
fi
# Ownership gate, same rule as Tailscale below: scripts/t3.sh writes the
# marker only when it performs the install, so a host that already had t3
# keeps its runtime and launcher.
if [ -f "$HOME/.rb-installed-t3" ]; then
  remove "$HOME/.t3" "the T3 Code runtime"
  remove "$HOME/.local/bin/t3" "the t3 symlink in ~/.local/bin"
  remove "$HOME/.rb-installed-t3" "the t3 install marker"
else
  say "[skip] t3 (not installed by the deploy; leaving it alone)"
fi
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
  #
  # The whole install is ours: the package, the apt repository the
  # installer added, and the keyring it trusted. Stopping the daemon and
  # dropping the marker left the binary, the unit file, the apt source and
  # the keyring on the host — a package that the host still offers to
  # install and still updates. An uninstall that claims to remove what the
  # deploy installed has to remove it.
  #
  # The purge runs before the repository file is removed, so apt still
  # knows where the package came from. The source list is emptied for the
  # purge itself: the package is already downloaded, and reaching the
  # network during a teardown turns an uninstall into a network operation
  # that can fail for reasons that have nothing to do with the kit.
  run "logged out of Tailscale" tailscale logout
  run "stopped the tailscaled service" sudo systemctl disable --now tailscaled
  ts_purged=false
  if command -v apt-get >/dev/null 2>&1; then
    if run "purged the Tailscale package" \
      sudo apt-get purge -y -o Dir::Etc::sourcelist=/dev/null \
      -o Dir::Etc::sourceparts=/dev/null tailscale; then
      ts_purged=true
    else
      failures=$((failures + 1))
    fi
    run "removed the Tailscale apt repository" \
      sudo rm -f /etc/apt/sources.list.d/tailscale.list || failures=$((failures + 1))
    run "removed the Tailscale apt keyring" \
      sudo rm -f /usr/share/keyrings/tailscale-archive-keyring.gpg || failures=$((failures + 1))
  else
    # Without apt the package cannot be purged. Say so rather than
    # leaving the operator to discover the residue later.
    say "[!] apt-get is not available; the Tailscale package was not purged"
  fi
  if [ "$ts_purged" = true ]; then
    remove "$HOME/.rb-installed-tailscale" "the Tailscale install marker"
  else
    # The package may still be installed. Keep the marker so the
    # residue stays visible and a later teardown can retry.
    say "[!] Tailscale may still be installed; keeping the install marker"
  fi
else
  say "[skip] Tailscale (not installed by the deploy; leaving it alone)"
fi

# ---------------------------------------------------------------------------
# 6. logind lingering
#
# magpie-daemon.sh and t3.sh enable lingering so the user services run
# without a login session. That is a machine-level setting, not a file, so
# it is reverted separately — and only when the deploy is what turned it
# on. A host that already lingered keeps lingering.
# ---------------------------------------------------------------------------
if [ -f "$HOME/.rb-enabled-linger" ]; then
  run "turned lingering back off for $USER" sudo loginctl disable-linger "$USER" || failures=$((failures + 1))
  remove "$HOME/.rb-enabled-linger" "the linger marker"
else
  say "[skip] logind lingering (the deploy did not turn it on)"
fi

# ---------------------------------------------------------------------------
# 7. The Magpie binary
#
# `magpie uninstall` removes Magpie's service and settings, but the CLI
# binary itself lives in ~/.local/bin and stays. The deploy put it there.
# ---------------------------------------------------------------------------
remove "$HOME/.local/bin/magpie" "the magpie binary in ~/.local/bin"

# ---------------------------------------------------------------------------
# 8. Extension binary dependencies
#
# ext-deps.sh runs extensions/lib/install-deps.ts, which installs the
# binaries declared in extensions/lib/binary-deps.ts — pueue, pueued and
# dcg by default, into ~/.local/bin. Only the marker proves which ones the
# deploy put there; "a stock Linux system does not ship them" does not,
# because the installer also accepts binaries the operator installed.
#
# The list comes from the marker ext-deps.sh writes at install time, not
# from a hardcoded list, so a change to binary-deps.ts cannot leave the
# teardown behind. Without a marker (an install that predates it) there is
# no way to tell a binary the installer placed from one the operator
# already had — install-deps.ts reports "[ok]" for both — so nothing is
# removed and the residue is named instead. With neither marker nor synced
# tree, nothing is removed either: a dcg the operator built themselves is
# not ours.
# ---------------------------------------------------------------------------
DEP_MARKER="$HOME/.rb-installed-ext-deps"
if [ "$MAGPIE_RESTORED" != true ]; then
  say "[skip] extension binary dependencies (extensions left in place)"
elif [ -f "$DEP_MARKER" ]; then
  while IFS= read -r dep_name; do
    [ -n "$dep_name" ] || continue
    remove "$HOME/.local/bin/$dep_name" "the $dep_name binary"
  done < "$DEP_MARKER"
  remove "$DEP_MARKER" "the extension dependency manifest"
elif [ "$EXTENSIONS_WERE_PRESENT" = true ]; then
  say "[!] no dependency manifest; leaving ~/.local/bin binaries in place"
  say "    (pueue, pueued, dcg may be yours — remove them by hand if not)"
else
  say "[skip] extension binary dependencies (no manifest and no synced extensions tree)"
fi

# ---------------------------------------------------------------------------
# 9. Leftovers from the deploy's own staging
# ---------------------------------------------------------------------------
remove "/tmp/.gw_key" "the staged gateway key"
remove "/tmp/.ts_key" "the staged Tailscale key"
remove "/tmp/.mg_sync_secret" "the staged magpie sync secret"
remove "/tmp/.mg_sync_pass" "the staged magpie sync passphrase"

printf '    %s removed, %s left in place\n' "$removed" "$kept"
if [ "$failures" -gt 0 ]; then
  printf '    %s cleanup failure(s); the target may have residue\n' "$failures"
  exit 1
fi
