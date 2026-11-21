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
# `.js` first: both runners execute it, while a `.ts` installer needs bun
# or a node with type stripping.
for cand in \
  "$HOME/.pi/agent/extensions/lib/install-deps.js" \
  "$HOME/.pi/agent/extensions/lib/install-deps.ts" \
  "/tmp/deps/lib/install-deps.js" \
  "/tmp/deps/lib/install-deps.ts" \
  "/tmp/deps/install-deps.js" \
  "/tmp/deps/install-deps.ts"
do
  if [ -f "$cand" ]; then INSTALLER="$cand"; break; fi
done

if [ -z "$INSTALLER" ]; then
  echo "    [FAIL] extensions/lib/install-deps.{js,ts} not found on the target." >&2
  echo "    [FAIL] The extensions sync did not include the installer; without it" >&2
  echo "    [FAIL] dcg may be missing and the destructive-command guard FAILS OPEN." >&2
  exit 1
fi

# The installer needs a JS runtime. Pi ships one, but a headless target may
# only have node.
if command -v bun >/dev/null 2>&1; then
  RUNNER="bun"
elif command -v node >/dev/null 2>&1; then
  RUNNER="node"
else
  echo "    [FAIL] No bun or node on the target; cannot run the extension dependency installer." >&2
  echo "    [FAIL] Install node or bun, or the dcg guard may be missing and FAIL OPEN." >&2
  exit 1
fi

RUNNER_FLAGS=()
case "$INSTALLER" in
  *.ts)
    if [ "$RUNNER" = "node" ]; then
      # node runs TypeScript only with type stripping; without the flag the
      # installer dies with a syntax error that reads like a bug in the
      # dependency list.
      RUNNER_FLAGS=(--experimental-strip-types)
    fi
    ;;
esac

echo "    [*] Installing extension binary dependencies with $RUNNER..."

# The teardown has to remove these binaries, and the installer keeps no
# record of what it put there. Record it here instead: a name that appears
# in ~/.local/bin during this run is a dependency this deploy installed.
# The deploy runs this script after magpie, pi and t3 are in place, so the
# window holds the dependency binaries and nothing else.
BIN_DIR="$HOME/.local/bin"
DEP_MARKER="$HOME/.rb-installed-ext-deps"
list_bin_dir() { ls -1 "$BIN_DIR" 2>/dev/null || true; }

BEFORE_LIST="$(list_bin_dir)"

# Keep the installer's own output. It prints one "[ok]"/"[FAIL]" line per
# dependency, which is the only reliable way to tell a binary the installer
# placed from anything else that appeared in ~/.local/bin during the run.
INSTALL_LOG="$(mktemp)"
trap 'rm -f "$INSTALL_LOG"' EXIT

# pipefail: without it the `if` would see only sed's status, so a failing
# installer would be recorded as OK and the guard would be left inactive.
if ( set -o pipefail; "$RUNNER" ${RUNNER_FLAGS[@]+"${RUNNER_FLAGS[@]}"} "$INSTALLER" 2>&1 | tee "$INSTALL_LOG" | sed 's/^/    /' ); then
  echo "    [OK] extension binary dependencies installed"
else
  # The installer exits nonzero when a required binary (dcg) could not be
  # installed. That is not survivable: without dcg the destructive-command
  # guard FAILS OPEN, so a green component would lie about the target's
  # safety. Fail the deploy instead of reporting a partial success.
  echo "    [FAIL] the extension dependency installer failed; a required binary" >&2
  echo "    [FAIL] could not be installed. If dcg is missing, the destructive-command" >&2
  echo "    [FAIL] guard FAILS OPEN and every command is allowed." >&2
  exit 1
fi

# Merge with an earlier run's list rather than replacing it: a re-deploy
# finds most binaries already present, so the diff is empty for them, and
# overwriting the marker would orphan them at uninstall.
AFTER_LIST="$(list_bin_dir)"
if [ "$BEFORE_LIST" = "$AFTER_LIST" ] && [ ! -f "$DEP_MARKER" ]; then
  # The installer found every dependency already present and added
  # nothing to ~/.local/bin. Leave an empty marker: its presence tells
  # the teardown that ext-deps.sh ran on this host, so the
  # extensions-tree fallback cannot delete binaries that predate this
  # deploy.
  : > "$DEP_MARKER"
  exit 0
fi
TMP_BEFORE="$(mktemp)"
TMP_AFTER="$(mktemp)"
printf '%s\n' "$BEFORE_LIST" > "$TMP_BEFORE"
printf '%s\n' "$AFTER_LIST" > "$TMP_AFTER"
NEW_NAMES=""
if ! NEW_NAMES="$(comm -13 "$TMP_BEFORE" "$TMP_AFTER" | sed '/^$/d')"; then
  # comm only fails on input it cannot read. Do not fail the deploy over a
  # booking step: the teardown falls back to the synced extensions tree.
  echo "    [!] could not diff ~/.local/bin; the uninstall will fall back to"
  echo "    [!] the synced extensions tree to decide what to remove."
  NEW_NAMES=""
fi
rm -f "$TMP_BEFORE" "$TMP_AFTER"

# Narrow the diff to the names the installer reported. install-deps.ts marks
# each dependency "[ok]" (installed or already present) or "[FAIL]"; only
# those names may enter the teardown's removal list. "[ok]" also covers
# dependencies that were already present, but those were in BEFORE_LIST and
# so are not in NEW_NAMES anyway.
OUTCOME_NAMES="$(sed -nE 's/^[[:space:]]*\[(ok|FAIL)\][[:space:]]*([^[:space:]]*).*/\2/p' "$INSTALL_LOG" | sed '/^$/d' | sort -u)"
if [ -n "$NEW_NAMES" ] && [ -n "$OUTCOME_NAMES" ]; then
  TMP_NEW="$(mktemp)"
  TMP_OUT="$(mktemp)"
  printf '%s\n' "$NEW_NAMES" | sed '/^$/d' | sort -u > "$TMP_NEW"
  printf '%s\n' "$OUTCOME_NAMES" > "$TMP_OUT"
  NEW_NAMES="$(comm -12 "$TMP_NEW" "$TMP_OUT")"
  rm -f "$TMP_NEW" "$TMP_OUT"
elif [ -n "$NEW_NAMES" ]; then
  # The installer printed no per-dependency lines (an older version, or a
  # crash before the summary). The new entries cannot be attributed, and
  # the teardown's fallback — the synced extensions tree — already names
  # the required binaries, so record nothing rather than risk removing a
  # file the deploy did not install.
  echo "    [!] the installer printed no per-dependency lines; new entries"
  echo "    [!] in ~/.local/bin cannot be attributed and were not recorded."
  echo "    [!] The uninstall will fall back to the synced extensions tree."
  NEW_NAMES=""
fi

if [ -n "$NEW_NAMES" ] || [ -f "$DEP_MARKER" ]; then
  # Write through a temp file: `{ ... } > "$DEP_MARKER"` truncates the
  # marker before the cat inside the group reads it, and a re-deploy would
  # erase the list of binaries the first deploy recorded.
  {
    [ -f "$DEP_MARKER" ] && cat "$DEP_MARKER"
    printf '%s\n' "$NEW_NAMES"
  } | sed '/^$/d' | sort -u > "$DEP_MARKER.tmp"
  mv "$DEP_MARKER.tmp" "$DEP_MARKER"
fi
if [ -n "$NEW_NAMES" ]; then
  echo "    [OK] recorded $(printf '%s\n' "$NEW_NAMES" | sed '/^$/d' | wc -l | tr -d ' ') installed binaries for the teardown"
fi
