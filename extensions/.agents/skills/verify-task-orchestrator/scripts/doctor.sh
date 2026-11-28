#!/bin/sh
# Read-only check: is this machine worth driving for a verify-task-orchestrator run?
# Prints one line per check; exits 0 only if every REQUIRED check passes.
set -u

SKILL=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fail=0

ok()   { printf 'ok    %s\n' "$1"; }
bad()  { printf 'FAIL  %s\n' "$1"; fail=1; }
warn() { printf 'warn  %s\n' "$1"; }

# 1. pueue reachable (required: the whole channel is a pueue round trip)
if command -v pueue >/dev/null 2>&1 && pueue status >/dev/null 2>&1; then
    ok "pueue daemon reachable"
else
    bad "pueue not reachable (install: https://github.com/Nukesor/pueue)"
fi

# 2. pi binary resolvable (session.py invokes `pi` via PATH inside run dirs)
if command -v pi >/dev/null 2>&1; then
    ok "pi on PATH: $(command -v pi)"
else
    bad "pi not on PATH"
fi

# 3. run dirs exist (setup-run-dirs.sh creates them; cheap to recreate)
if [ -f "$SKILL/run/.pi/settings.json" ] && [ -d "$SKILL/run-off" ]; then
    ok "run dirs present (run/, run-off/)"
else
    warn "run dirs missing — run scripts/setup-run-dirs.sh before a session"
fi

# 4. agent dir with auth (required for a live model call)
agent_dir=${ORCH_AGENT_DIR:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}}
if [ -f "$agent_dir/auth.json" ]; then
    ok "agent dir has auth.json: $agent_dir"
else
    bad "no auth.json under $agent_dir (set ORCH_AGENT_DIR)"
fi

# 5. no stale session groups from an earlier crashed run (warn only —
#    other live pi sessions legitimately own their own groups)
stale=$(pueue status 2>/dev/null | grep -c 'pi-bg-tasks-s-' || true)
if [ "$stale" -gt 0 ]; then
    warn "$stale pueue group(s) matching pi-bg-tasks-s-* exist — check they are not leftovers before assuming a clean slate"
else
    ok "no pi-bg-tasks-s-* groups in pueue status"
fi

# 6. scenarios present
n=$(ls "$SKILL"/scenarios/*.json 2>/dev/null | wc -l | tr -d ' ')
if [ "$n" -gt 0 ]; then
    ok "$n scenario file(s) under scenarios/"
else
    bad "no scenarios/*.json"
fi

exit $fail
