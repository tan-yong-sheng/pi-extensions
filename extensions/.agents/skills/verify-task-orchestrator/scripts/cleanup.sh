#!/bin/sh
# Tear down what a verification run created. Never kills by process name and
# never touches evidence/ — proof artifacts survive cleanup by design.
#
# What a run creates:
#   - one headless `pi -p` process tree   (session.py reaps it, incl. on timeout)
#   - one pueue session group pi-bg-tasks-s-<hash> per session.py invocation
#   - the scratch dir run/                (regenerable via setup-run-dir.sh)
#   - evidence/<label>-* files            (PROOF — never deleted here)
#
# Usage: scripts/cleanup.sh [--scratch] [--groups]
#   --scratch  also remove run/ (it regenerates on demand)
#   --groups   kill still-running tasks inside pi-bg-tasks-s-* groups ONLY.
#              Other pi sessions' groups and all other pueue groups are left
#              alone. Only use when you know no OTHER live pi session owns those
#              groups — pueue groups are shared daemon state.
set -u

SKILL=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

if [ "${1:-}" = "--scratch" ]; then
    rm -rf "$SKILL/run"
    echo "removed run/ (regenerate: scripts/setup-run-dir.sh)"
fi

if [ "${1:-}" = "--groups" ]; then
    # Kill only unfinished tasks whose group is a pi session group. Group scope
    # matters: a bare "kill every Running task" would take down unrelated work.
    pueue status --json 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for t in data.get("tasks", {}).values():
    group = t.get("group") or ""
    status = t.get("status") or {}
    state = next(iter(status), "")
    if group.startswith("pi-bg-tasks-s-") and state in ("Running", "Paused", "Queued", "Stashed"):
        print(t["id"])
' | while read -r id; do
        [ -n "$id" ] && pueue kill "$id" >/dev/null 2>&1 && echo "killed leftover task $id"
    done
fi

# Always report what remains, so the operator sees the true end state.
echo "--- remaining pi-bg-tasks groups ---"
pueue status 2>/dev/null | grep 'Group "pi-bg-tasks-s-' || echo "(none)"
echo "--- evidence preserved at ---"
ls -d "$SKILL"/evidence 2>/dev/null && ls "$SKILL"/evidence | head -20
