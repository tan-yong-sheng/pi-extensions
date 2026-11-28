#!/bin/sh
# Create the run dir the scenarios expect:
#   run/  a plain scratch cwd; pi loads the checkout's extensions from
#         PI_CODING_AGENT_DIR (set by session.py / doctor).
# There is no feature flag: the control channel is always on (the runner refuses
# to start without PI_AGENT_INBOX). The old run-off/ control run was removed —
# see references/results-102.md for why it proved nothing.
set -eu
SKILL=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$SKILL/run" "$SKILL/evidence"
printf 'created:\n  %s\n  %s\n' "$SKILL/run" "$SKILL/evidence"
