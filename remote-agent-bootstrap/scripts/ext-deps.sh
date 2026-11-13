#!/usr/bin/env bash
# Install the external binaries the synced Pi extensions need on the target.
#
# The contract (which binary, how severe, install recipe, sha256 pin) lives in
# the extensions repo at extensions/lib/binary-deps.ts, and
# extensions/lib/install-deps.ts applies it. This script only locates that
# installer and runs it — it does not restate the dependency list, so the
# two cannot disagree.
#
# Run on the target by deploy.sh.
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"

INSTALLER=""
for cand in \
  "$HOME/.pi/agent/extensions/lib/install-deps.ts" \
  "$HOME/.pi/agent/extensions/lib/install-deps.js" \
  "/tmp/deps/lib/install-deps.ts" \
  "/tmp/deps/install-deps.ts"
do
  if [ -f "$cand" ]; then INSTALLER="$cand"; break; fi
done

if [ -z "$INSTALLER" ]; then
  echo "    [!] extensions/lib/install-deps.ts not found on the target; skipped extension binary deps."
  echo "    [!] If dcg is missing, the destructive-command guard FAILS OPEN: every command is allowed."
  exit 0
fi

# The installer needs a JS runtime. Pi ships one, but a headless target may
# only have node.
if command -v bun >/dev/null 2>&1; then
  RUNNER="bun"
elif command -v node >/dev/null 2>&1; then
  RUNNER="node"
else
  echo "    [!] No bun or node on the target; skipped extension binary deps."
  echo "    [!] If dcg is missing, the destructive-command guard FAILS OPEN: every command is allowed."
  exit 0
fi

echo "    [*] Installing extension binary dependencies with $RUNNER..."
# pipefail: without it the `if` would see only sed's status, so a failing
# installer would be recorded as OK and the guard would be left inactive.
if ( set -o pipefail; "$RUNNER" "$INSTALLER" 2>&1 | sed 's/^/    /' ); then
  echo "    [OK] extension binary dependencies installed"
else
  # Not fatal: the target is still usable, but dcg's absence means the
  # destructive-command guard is inactive. Say so loudly.
  echo "    [!] some dependencies could not be installed."
  echo "    [!] If dcg is missing, the destructive-command guard FAILS OPEN:"
  echo "    [!] every command is allowed, and nothing warns the user."
fi
