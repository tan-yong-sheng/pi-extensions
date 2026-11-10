#!/usr/bin/env bash
# uninstall-vm.sh
# Clean uninstallation of Magpie, T3 Code, RTK, and associated services/configs.
# Runs on the target machine directly or dispatched via SSH.
#
# Usage:
#   bash uninstall-vm.sh [OPTIONS]
#
# Options:
#   --all             Uninstall Magpie, T3 Code, RTK, Pi agent, agent configs, and temp files (default if no flags given)
#   --magpie          Uninstall Magpie (stop/disable service, remove binary, config, cache)
#   --t3              Uninstall T3 Code (stop/disable service, remove CLI ~/.local/bin/t3, ~/.t3, or GUI /usr/bin/t3code)
#   --rtk             Remove RTK binary (~/.local/bin/rtk)
#   --pi              Remove Pi agent binary (global package + ~/.local/bin/pi symlink)
#   --agents-config   Clean agent routing configs created by bootstrap (~/.claude, ~/.codex, ~/.pi, ~/.config/opencode, ~/.grok)
#   --purge           Remove all staged /tmp files (bundles, scripts, temporary keys)
#   --dry-run         Print what would be removed without making changes
#   -h, --help        Show this help message

set -euo pipefail

# Ensure standard user binary locations are in PATH for non-login SSH shells
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"

DO_ALL=true
DO_MAGPIE=false
DO_T3=false
DO_RTK=false
DO_PI=false
DO_AGENTS=false
DO_PURGE=false
DRY_RUN=false

if [ $# -gt 0 ]; then
  DO_ALL=false
  while [ $# -gt 0 ]; do
    case "$1" in
      --all)           DO_ALL=true ;;
      --magpie)        DO_MAGPIE=true ;;
      --t3)            DO_T3=true ;;
      --rtk)           DO_RTK=true ;;
      --pi)            DO_PI=true ;;
      --agents-config) DO_AGENTS=true ;;
      --purge)         DO_PURGE=true ;;
      --dry-run)       DRY_RUN=true ;;
      -h|--help)
        grep '^# ' "$0" | cut -c 3-
        exit 0
        ;;
      *)
        echo "[!] Unknown option: $1" >&2
        exit 1
        ;;
    esac
    shift
  done
fi

# If no specific component was selected, default to all components
if [ "$DO_MAGPIE" = false ] && [ "$DO_T3" = false ] && [ "$DO_RTK" = false ] && \
   [ "$DO_PI" = false ] && [ "$DO_AGENTS" = false ] && [ "$DO_PURGE" = false ]; then
  DO_ALL=true
fi

if [ "$DO_ALL" = true ]; then
  DO_MAGPIE=true
  DO_T3=true
  DO_RTK=true
  DO_PI=true
  DO_AGENTS=true
  DO_PURGE=true
fi

run_cmd() {
  local desc="$1"
  shift
  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] $desc: $*"
  else
    echo "  [+] $desc"
    "$@" || true
  fi
}

echo "=========================================================="
echo "          REMOTE AGENT BOOTSTRAP: CLEAN UNINSTALL         "
echo "=========================================================="
[ "$DRY_RUN" = true ] && echo "  >>> RUNNING IN DRY-RUN MODE (no files deleted) <<<"

# 1. T3 Code Uninstallation
if [ "$DO_T3" = true ]; then
  echo ""
  echo "--- Removing T3 Code ---"
  
  # Stop and disable systemd user service
  if systemctl --user is-active --quiet t3code 2>/dev/null || [ -f "$HOME/.config/systemd/user/t3code.service" ]; then
    run_cmd "Stopping & disabling t3code.service" systemctl --user stop t3code
    run_cmd "Disabling t3code.service" systemctl --user disable t3code
    run_cmd "Removing t3code.service file" rm -f "$HOME/.config/systemd/user/t3code.service"
    run_cmd "Reloading systemd user daemon" systemctl --user daemon-reload
  fi

  # Remove T3 CLI binary and symlink
  if [ -L "$HOME/.local/bin/t3" ] || [ -f "$HOME/.local/bin/t3" ]; then
    run_cmd "Removing ~/.local/bin/t3" rm -f "$HOME/.local/bin/t3"
  fi

  # Remove T3 runtime and user data
  if [ -d "$HOME/.t3" ]; then
    run_cmd "Removing ~/.t3 directory" rm -rf "$HOME/.t3"
  fi

  # Remove GUI package if installed via apt (/usr/bin/t3code)
  if command -v t3code >/dev/null 2>&1 || [ -x /usr/bin/t3code ]; then
    if command -v dpkg >/dev/null 2>&1 && dpkg -l t3code >/dev/null 2>&1; then
      run_cmd "Purging t3code debian package" sudo apt-get purge -y t3code
    else
      run_cmd "Removing /usr/bin/t3code binary" sudo rm -f /usr/bin/t3code
    fi
  fi
fi

# 2. Magpie Uninstallation
if [ "$DO_MAGPIE" = true ]; then
  echo ""
  echo "--- Removing Magpie ---"

  # Stop and remove systemd service
  if command -v magpie >/dev/null 2>&1 && [ "$DRY_RUN" = false ]; then
    echo "  [+] Calling magpie daemon uninstall..."
    magpie daemon uninstall 2>/dev/null || true
  fi

  if systemctl --user is-active --quiet magpie 2>/dev/null || [ -f "$HOME/.config/systemd/user/magpie.service" ]; then
    run_cmd "Stopping & disabling magpie.service" systemctl --user stop magpie
    run_cmd "Disabling magpie.service" systemctl --user disable magpie
    run_cmd "Removing magpie.service file" rm -f "$HOME/.config/systemd/user/magpie.service"
    run_cmd "Reloading systemd user daemon" systemctl --user daemon-reload
  fi

  # Kill any lingering magpie daemon processes (exact match to avoid killing this script)
  run_cmd "Terminating any lingering magpie processes" pkill -u "$USER" -x "magpie"

  # Remove binaries
  run_cmd "Removing ~/.local/bin/magpie" rm -f "$HOME/.local/bin/magpie"
  run_cmd "Removing ~/.local/bin/magpie-web-launcher" rm -f "$HOME/.local/bin/magpie-web-launcher"

  # Remove configuration, library, and cache
  if [ -d "$HOME/.config/magpie" ]; then
    run_cmd "Removing ~/.config/magpie" rm -rf "$HOME/.config/magpie"
  fi
  if [ -d "$HOME/.cache/magpie" ]; then
    run_cmd "Removing ~/.cache/magpie" rm -rf "$HOME/.cache/magpie"
  fi
fi

# 3. RTK Uninstallation
if [ "$DO_RTK" = true ]; then
  echo ""
  echo "--- Removing RTK ---"
  if [ -f "$HOME/.local/bin/rtk" ]; then
    run_cmd "Removing ~/.local/bin/rtk" rm -f "$HOME/.local/bin/rtk"
  fi
fi

# 4. Pi Agent Uninstallation
if [ "$DO_PI" = true ]; then
  echo ""
  echo "--- Removing Pi Agent ---"

  # Remove the ~/.local/bin/pi symlink the bootstrap created.
  if [ -L "$HOME/.local/bin/pi" ] || [ -f "$HOME/.local/bin/pi" ]; then
    run_cmd "Removing ~/.local/bin/pi" rm -f "$HOME/.local/bin/pi"
  fi

  # Remove the global package using whichever package manager installed it.
  if command -v bun >/dev/null 2>&1; then
    run_cmd "bun remove -g @earendil-works/pi-coding-agent" bun remove -g @earendil-works/pi-coding-agent
  fi
  if command -v pnpm >/dev/null 2>&1; then
    run_cmd "pnpm remove -g @earendil-works/pi-coding-agent" pnpm remove -g @earendil-works/pi-coding-agent
  fi
  if command -v npm >/dev/null 2>&1; then
    run_cmd "npm uninstall -g @earendil-works/pi-coding-agent" npm uninstall -g @earendil-works/pi-coding-agent
  fi
fi

# 5. Agent Configuration Cleanup
if [ "$DO_AGENTS" = true ]; then
  echo ""
  echo "--- Cleaning Agent Configurations ---"
  
  # Remove agent configs that were populated if the agent CLI itself is not installed
  # (Preserves actual user work if the agent was pre-existing)
  if ! command -v claude >/dev/null 2>&1; then
    run_cmd "Removing unused ~/.claude" rm -rf "$HOME/.claude"
  else
    run_cmd "Removing managed ~/.claude/settings.json" rm -f "$HOME/.claude/settings.json"
  fi

  if ! command -v codex >/dev/null 2>&1; then
    run_cmd "Removing unused ~/.codex" rm -rf "$HOME/.codex"
  else
    run_cmd "Removing managed ~/.codex/config.toml" rm -f "$HOME/.codex/config.toml"
  fi

  if ! command -v pi >/dev/null 2>&1; then
    run_cmd "Removing unused ~/.pi" rm -rf "$HOME/.pi"
  else
    run_cmd "Removing managed ~/.pi/agent/settings.json" rm -f "$HOME/.pi/agent/settings.json"
  fi

  if ! command -v opencode >/dev/null 2>&1; then
    run_cmd "Removing unused ~/.config/opencode" rm -rf "$HOME/.config/opencode"
  fi

  if ! command -v grok >/dev/null 2>&1; then
    run_cmd "Removing unused ~/.grok" rm -rf "$HOME/.grok"
  fi
fi

# 6. Purge Staged Files
if [ "$DO_PURGE" = true ]; then
  echo ""
  echo "--- Purging Temporary Staged Files ---"
  run_cmd "Removing /tmp/magpie*" rm -rf /tmp/magpie*
  run_cmd "Removing /tmp/bootstrap-vm.sh" rm -f /tmp/bootstrap-vm.sh
  run_cmd "Removing /tmp/agents-setup.sh" rm -f /tmp/agents-setup.sh
  run_cmd "Removing /tmp/magpie-library-import.sh" rm -f /tmp/magpie-library-import.sh
  run_cmd "Removing /tmp/import-out.txt" rm -f /tmp/import-out.txt
  run_cmd "Removing /tmp/uninstall-vm.sh" rm -f /tmp/uninstall-vm.sh
  run_cmd "Removing /tmp/.magpie_*" rm -f /tmp/.magpie_* /tmp/.last_agents_setup_hash
  # Cached library bundle + checksum written by main.sh --deploy.
  if [ -d "$HOME/.cache/magpie-deploy" ]; then
    run_cmd "Removing ~/.cache/magpie-deploy" rm -rf "$HOME/.cache/magpie-deploy"
  fi
fi

echo ""
echo "=========================================================="
echo "          CLEAN UNINSTALL COMPLETED SUCCESSFULLY          "
echo "=========================================================="
