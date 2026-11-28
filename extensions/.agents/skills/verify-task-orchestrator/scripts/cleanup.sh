#!/bin/sh
# Tear down what a verification run created. Never kills by process name and
# never touches evidence/ — proof artifacts survive cleanup by design.
#
# What a run creates:
#   - one headless `pi -p` process tree   (session.py reaps it, incl. on timeout)
#   - one pueue session group pi-bg-tasks-s-<hash> per session.py invocation
#   - scratch dirs run/ and run-off/      (regenerable via setup-run-dirs.sh)
#   - evidence/<label>-* files            (PROOF — never deleted here)
#
# Usage: scripts/cleanup.sh [--scratch] [--groups]
#   --scratch  also remove run/ and run-off/ (they regenerate on demand)
#   --groups   kill still-running tasks inside pi-bg-tasks-s-* groups.
#              Only use when you know no OTHER live pi session owns those
#              groups — pueue groups are shared daemon state.
set -u

SKILL=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

if [ "${1:-}" = "--scratch" ]; then
    rm -rf "$SKILL/run" "$SKILL/run-off"
    echo "removed run/ and run-off/ (regenerate: scripts/setup-run-dirs.sh)"
fi

if [ "${1:-}" = "--groups" ]; then
    # Kill only tasks still Running/Paused inside pi session groups; finished
    # tasks are history, not litter.
    pueue status 2>/dev/null | awk '/^Group "pi-bg-tasks-s-/{g=$2} /^[[:space:]]*[0-9]+[[:space:]]+(Running|Paused|Queued)/{print $1}' | while read -r id; do
        [ -n "$id" ] && pueue kill "$id" >/dev/null 2>&1 && echo "killed leftover task $id"
    done
fi

# Always report what remains, so the operator sees the true end state.
echo "--- remaining pi-bg-tasks groups ---"
pueue status 2>/dev/null | grep 'Group "pi-bg-tasks-s-' || echo "(none)"
echo "--- evidence preserved at ---"
ls -d "$SKILL"/evidence 2>/dev/null && ls "$SKILL"/evidence | head -20
