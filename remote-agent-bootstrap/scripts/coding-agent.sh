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

    # Detect package manager. settings.json's npmCommand may name a wrapper
    # or an absolute path ("/opt/homebrew/bin/npm"); only the basename of a
    # supported manager is accepted, and the resolved command is kept
    # separately so the install runs the binary the user configured.
    PKG_MGR=""
    PKG_MGR_CMD=""
    if [ -f "$HOME/.pi/agent/settings.json" ]; then
      CMD_VAL="$(python3 -c "import json,sys; d=json.load(open(sys.argv[1])); c=d.get('npmCommand'); print(c[0] if isinstance(c, list) and c else '')" "$HOME/.pi/agent/settings.json" 2>/dev/null || true)"
      case "${CMD_VAL##*/}" in
        bun|pnpm|npm)
          if command -v "$CMD_VAL" >/dev/null 2>&1; then
            PKG_MGR="${CMD_VAL##*/}"
            PKG_MGR_CMD="$(command -v "$CMD_VAL")"
          fi
          ;;
      esac
    fi

    if [ -z "$PKG_MGR" ]; then
      # bun lives in ~/.bun/bin, which a non-interactive PATH usually lacks;
      # check the well-known location before giving up on it.
      if command -v bun >/dev/null 2>&1 || [ -x "$HOME/.bun/bin/bun" ]; then
        export PATH="$HOME/.bun/bin:$PATH"
        PKG_MGR="bun"
      elif command -v pnpm >/dev/null 2>&1; then
        PKG_MGR="pnpm"
      elif command -v npm >/dev/null 2>&1; then
        PKG_MGR="npm"
      fi
    fi
    PKG_MGR_CMD="${PKG_MGR_CMD:-$PKG_MGR}"

    if [ -z "$PKG_MGR" ]; then
      echo "    [!] No supported package manager found (bun, pnpm, npm); skipped pi coding agent."
      exit 0
    fi

    echo "    [*] Installing @earendil-works/pi-coding-agent using $PKG_MGR..."
    PI_INSTALL_OK=false
    # Pinned: an unpinned global install pulls whatever is latest at deploy
    # time, so an unreviewed release reaches every target. Bump the pin
    # deliberately when the fleet should move.
    PI_PKG="@earendil-works/pi-coding-agent@1.6.0"
    case "$PKG_MGR" in
      bun)
        if "$PKG_MGR_CMD" add -g --ignore-scripts "$PI_PKG" 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
      pnpm)
        if "$PKG_MGR_CMD" add -g --ignore-scripts "$PI_PKG" 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
      npm)
        if "$PKG_MGR_CMD" install -g --ignore-scripts "$PI_PKG" 2>&1; then
          PI_INSTALL_OK=true
        fi
        ;;
    esac

    if [ "$PI_INSTALL_OK" = true ]; then
      # Record the package manager: the teardown needs it to remove the
      # global install, and the manager may not be on PATH at teardown time
      # (bun lives in ~/.bun/bin, outside a non-interactive PATH).
      printf '%s\n' "$PKG_MGR" > "$HOME/.rb-installed-pi"

      # Find the real binary: the package manager's global bin dir is often
      # not on a non-interactive PATH (nvm, Homebrew, pnpm's own bin dir).
      PI_BIN="$(command -v pi 2>/dev/null || true)"
      if [ -z "$PI_BIN" ]; then
        for cand in "$HOME/.local/bin/pi" "$HOME/.bun/bin/pi"; do
          if [ -x "$cand" ]; then PI_BIN="$cand"; break; fi
        done
      fi
      if [ -z "$PI_BIN" ]; then
        case "$PKG_MGR" in
          npm)
            npm_prefix="$("$PKG_MGR_CMD" prefix -g 2>/dev/null || true)"
            if [ -n "$npm_prefix" ] && [ -x "$npm_prefix/bin/pi" ]; then
              PI_BIN="$npm_prefix/bin/pi"
            fi
            ;;
          pnpm)
            pnpm_bin="$("$PKG_MGR_CMD" bin -g 2>/dev/null || true)"
            if [ -n "$pnpm_bin" ] && [ -x "$pnpm_bin/pi" ]; then
              PI_BIN="$pnpm_bin/pi"
            fi
            ;;
        esac
      fi
      # Link into ~/.local/bin, which is on PATH; never clobber a regular
      # file a user put there.
      if [ -n "$PI_BIN" ] && { [ ! -e "$HOME/.local/bin/pi" ] || [ -L "$HOME/.local/bin/pi" ]; }; then
        mkdir -p "$HOME/.local/bin"
        ln -sfn "$PI_BIN" "$HOME/.local/bin/pi"
      fi

      # Backfill npmCommand in settings.json if present
      if [ -f "$HOME/.pi/agent/settings.json" ]; then
        python3 - "$HOME/.pi/agent/settings.json" "$PKG_MGR" <<'PY' || true
import json, os, sys, tempfile
p, mgr = sys.argv[1], sys.argv[2]
try:
    with open(p, 'r') as f:
        d = json.load(f)
except Exception as e:
    sys.stderr.write("    [!] settings.json not updated (%s)\n" % e)
    sys.exit(0)
if 'npmCommand' not in d:
    d['npmCommand'] = [mgr]
    tmp = None
    try:
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p) or '.', prefix='.settings-', suffix='.json')
        with os.fdopen(fd, 'w') as f:
            json.dump(d, f, indent=2)
            f.write('\n')
        os.replace(tmp, p)
        tmp = None
    except Exception as e:
        sys.stderr.write("    [!] settings.json not updated (%s)\n" % e)
    finally:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
PY
      fi

      PI_VERIFY="$(command -v pi 2>/dev/null || true)"
      [ -n "$PI_VERIFY" ] || PI_VERIFY="$HOME/.local/bin/pi"
      if ! "$PI_VERIFY" --version >/dev/null 2>&1; then
        echo "    [!] pi installed via $PKG_MGR but 'pi --version' failed; the binary is not runnable."
        exit 1
      fi
      echo "    [OK] pi installed: $("$PI_VERIFY" --version 2>/dev/null | head -1 || echo 'present')"
    else
      echo "    [!] Failed to install @earendil-works/pi-coding-agent via $PKG_MGR"
      exit 1
    fi
    ;;
  none)
    echo "    [skip] Coding agent installation skipped"
    ;;
  *)
    echo "    [!] Unknown coding agent '$AGENT'; skipped."
    ;;
esac
