#!/bin/sh
# Create the two run dirs the scenarios expect:
#   run/      control channel ON  (taskOrchestrator.controlChannel)
#   run-off/  control channel OFF (no settings.json at all)
# The flag lives in the project's .pi/settings.json inside the run dir, so the
# pi session's cwd decides it — no environment variable involved.
set -eu
SKILL=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$SKILL/run/.pi" "$SKILL/run-off" "$SKILL/evidence"
cat > "$SKILL/run/.pi/settings.json" <<'JSON'
{"taskOrchestrator":{"controlChannel":true}}
JSON
cat > "$SKILL/run-off/.pi-settings-note.txt" <<'TXT'
This dir intentionally has NO .pi/settings.json -> controlChannel defaults OFF.
TXT
chmod 644 "$SKILL/run/.pi/settings.json"
printf 'created:\n  %s\n  %s\n  %s\n' "$SKILL/run/.pi/settings.json" "$SKILL/run-off" "$SKILL/evidence"