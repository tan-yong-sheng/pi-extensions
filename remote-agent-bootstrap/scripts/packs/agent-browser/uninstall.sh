#!/usr/bin/env bash
# uninstall.sh — remove the agent-browser pack from a target.
#
# Runs on the target, staged by the kit's transport, as the deploy user.
# Idempotent: removing what is already gone is a success, so an uninstall of
# a half-deployed host does not stop halfway.
#
# Leaves no junk behind, which is the point of a pack declaring `uninstall`:
# scripts/teardown.sh cannot know about a user pack, so the pack owns its own
# removal. The Chromium download lives in ~/.agent-browser and belongs to this
# pack, so it goes too.
set -euo pipefail

if command -v npm >/dev/null 2>&1; then
  if npm ls -g --depth=0 --json 2>/dev/null | grep -q '"agent-browser"'; then
    echo "  [*] npm uninstall -g agent-browser"
    npm uninstall -g agent-browser >/dev/null 2>&1 || {
      echo "ERROR: npm could not remove agent-browser globally." >&2
      echo "       Retry as the user that installed it, or remove it by hand." >&2
      exit 1
    }
  fi
fi

if [ -d "$HOME/.agent-browser" ]; then
  echo "  [*] rm -rf ~/.agent-browser"
  rm -rf "$HOME/.agent-browser"
fi

echo "  [OK] agent-browser removed"