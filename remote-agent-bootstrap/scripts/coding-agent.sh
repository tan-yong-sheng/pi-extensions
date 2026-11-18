#!/usr/bin/env bash
# Install coding agent binary on the target.
# Currently supported: pi (@earendil-works/pi-coding-agent)
#
# Usage: coding-agent.sh [agent-name]
# Defaults to "pi" if unspecified.
#
# Run on the target by deploy.sh.
set -euo pipefail

AGENT="${1:-pi}"
export PATH="$HOME/.local/bin:$PATH"

case "$AGENT" in
  pi)
    if command -v pi >/dev/null 2>&1; then
      echo "    [OK] pi already installed: $(pi --version 2>/dev/null | head -1 || echo 'present')"
      exit 0
    fi

    # Detect package manager
    PKG_MGR=""
    if [ -f "$HOME/.pi/agent/settings.json" ]; then
      CMD_VAL="$(python3 -c "import json; d=json.load(open('$HOME/.pi/agent/settings.json')); c=d.get('npmCommand'); print(c[0] if isinstance(c, list) and c else '')" 2>/dev/null || true)"
      if [ -n "$CMD_VAL" ] && command -v "$CMD_VAL" >/dev/null 2>&1; then
        PKG_MGR="$CMD_VAL"
      fi
    fi

    if [ -z "$PKG_MGR" ]; then
      if command -v bun >/dev/null 2>&1; then
        PKG_MGR="bun"
      elif command -v pnpm >/dev/null 2>&1; then
        PKG_MGR="pnpm"
      elif command -v npm >/dev/null 2>&1; then
        PKG_MGR="npm"
      fi
    fi

    if [ -z "$PKG_MGR" ]; then
      echo "    [!] No supported package manager found (bun, pnpm, npm); skipped pi coding agent."
      exit 0
    fi

    echo "    [*] Installing @earendil-works/pi-coding-agent using $PKG_MGR..."
    PI_INSTALL_OK=false
    case "$PKG_MGR" in
      bun)
        if bun add -g --ignore-scripts @earendil-works/pi-coding-agent 2>&1; then
          PI_INSTALL_OK=true
          if [ -f "$HOME/.bun/bin/pi" ]; then
            mkdir -p "$HOME/.local/bin"
            ln -sf "$HOME/.bun/bin/pi" "$HOME/.local/bin/pi"
          fi
        fi
        ;;
      pnpm)
        if pnpm add -g --ignore-scripts @earendil-works/pi-coding-agent 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
      npm)
        if npm install -g --ignore-scripts @earendil-works/pi-coding-agent 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
    esac

    if [ "$PI_INSTALL_OK" = true ]; then
      # Record the package manager: the teardown needs it to remove the
      # global install, and the manager may not be on PATH at teardown time
      # (bun lives in ~/.bun/bin, outside a non-interactive PATH).
      printf '%s\n' "$PKG_MGR" > "$HOME/.rb-installed-pi"

      # Make sure ~/.local/bin has pi if npm/pnpm put it elsewhere in PATH
      BIN_LOC="$(command -v pi 2>/dev/null || true)"
      if [ -n "$BIN_LOC" ] && [ ! -f "$HOME/.local/bin/pi" ]; then
        mkdir -p "$HOME/.local/bin"
        ln -sf "$BIN_LOC" "$HOME/.local/bin/pi" 2>/dev/null || true
      fi

      # Backfill npmCommand in settings.json if present
      if [ -f "$HOME/.pi/agent/settings.json" ]; then
        python3 -c "
import json
p = '$HOME/.pi/agent/settings.json'
try:
    with open(p, 'r') as f:
        d = json.load(f)
    if 'npmCommand' not in d:
        d['npmCommand'] = ['$PKG_MGR']
        with open(p, 'w') as f:
            json.dump(d, f, indent=2)
            f.write('\n')
except Exception:
    pass
" 2>/dev/null || true
      fi
      echo "    [OK] pi installed: $(pi --version 2>/dev/null | head -1 || echo 'ok')"
    else
      echo "    [!] Failed to install @earendil-works/pi-coding-agent via $PKG_MGR"
    fi
    ;;
  none)
    echo "    [skip] Coding agent installation skipped"
    ;;
  *)
    echo "    [!] Unknown coding agent '$AGENT'; skipped."
    ;;
esac
