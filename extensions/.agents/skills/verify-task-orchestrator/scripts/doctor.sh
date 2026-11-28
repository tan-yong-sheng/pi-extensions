#!/bin/sh
# Read-only check: is this machine worth driving for a verify-task-orchestrator run?
# Prints one line per check; exits 0 only if every REQUIRED check passes.
set -u

SKILL=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
REPO=$(CDPATH= cd -- "${ORCH_REPO:-$SKILL/../../../..}" && pwd)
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

# 2. pi binary resolvable (session.py invokes `$ORCH_PI` via PATH inside run dirs)
pi_bin=${ORCH_PI:-pi}
if command -v "$pi_bin" >/dev/null 2>&1; then
    ok "pi on PATH: $(command -v "$pi_bin")"
else
    bad "pi not on PATH ($pi_bin)"
fi

# 3. script(1) supports -e (session.py relies on it for exit codes)
if script --help 2>&1 | grep -q -- ' -e'; then
    ok "script(1) supports -e"
else
    bad "script(1) lacks -e; session.py exit codes would be wrong"
fi

# 4. run dir exists (setup-run-dir.sh creates it; cheap to recreate)
if [ -d "$SKILL/run" ]; then
    ok "run dir present"
else
    warn "run dir missing — run scripts/setup-run-dir.sh before a session"
fi

# 5. agent dir with auth (required for a live model call)
agent_dir=${ORCH_AGENT_DIR:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}}
agent=${ORCH_AGENT:-test-engineer}
if [ -f "$agent_dir/auth.json" ]; then
    ok "agent dir has auth.json: $agent_dir"
else
    bad "no auth.json under $agent_dir (set ORCH_AGENT_DIR)"
fi

# 6. the agent dir must load THIS checkout's extension, not an installed copy
#    (session.py refuses to run otherwise; catch it here before a model call)
if [ -e "$agent_dir/extensions/task-orchestrator" ]; then
    a=$(CDPATH= cd -- "$agent_dir/extensions/task-orchestrator" 2>/dev/null && pwd -P)
    b=$(CDPATH= cd -- "$REPO/extensions/task-orchestrator" 2>/dev/null && pwd -P)
    if [ "$a" = "$b" ]; then
        ok "agent dir loads this checkout's task-orchestrator"
    else
        bad "agent dir loads $a but this checkout is $b — point ORCH_AGENT_DIR at $REPO"
    fi
else
    bad "no extensions/task-orchestrator under $agent_dir"
fi

# 7. the dispatched agent is defined (repo ships no agents; the user's agent dir does)
if [ -f "$agent_dir/agents/$agent.md" ]; then
    ok "agent '$agent' defined at $agent_dir/agents/$agent.md"
else
    bad "agent '$agent' not defined under $agent_dir/agents — set ORCH_AGENT or add the file"
fi

# 8. no stale session groups from an earlier crashed run (warn only —
#    other live pi sessions legitimately own their own groups)
stale=$(pueue status 2>/dev/null | grep -c 'pi-bg-tasks-s-' || true)
if [ "$stale" -gt 0 ]; then
    warn "$stale pueue group(s) matching pi-bg-tasks-s-* exist — check they are not leftovers before assuming a clean slate"
else
    ok "no pi-bg-tasks-s-* groups in pueue status"
fi

# 9. scenarios present
n=$(ls "$SKILL"/scenarios/*.json 2>/dev/null | wc -l | tr -d ' ')
if [ "$n" -gt 0 ]; then
    ok "$n scenario file(s) under scenarios/"
else
    bad "no scenarios/*.json"
fi

exit $fail
