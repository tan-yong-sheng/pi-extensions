#!/usr/bin/env bash
# Writes the list of models the hub gateway serves, one id per line.
#
# The catalog is used to check that an agent config points at a model the
# gateway can actually serve. A model id that was renamed, or that belongs to
# a host-local provider, is written into agent configs without error but fails
# at call time - the catalog is what makes that visible.
#
# The gateway is read over the loopback interface on this host, where magpie
# serves it; the file is then shipped to the targets alongside the scripts.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$DIR/hub-catalog.txt}"
PORT="${MAGPIE_GATEWAY_PORT:-3425}"

if [ -n "${MAGPIE_GATEWAY_URL:-}" ]; then
  BASE="${MAGPIE_GATEWAY_URL%/}"
else
  BASE="http://127.0.0.1:$PORT"
fi

# --fail so an HTTP 404/500 body is not mistaken for a catalog: without it a
# JSON error payload would be written out as the model list.
json="$(curl -fsS -m 20 "$BASE/v1/models")" || {
  echo "ERROR: could not reach $BASE/v1/models" >&2
  exit 1
}

printf '%s' "$json" | python3 -c '
import json, sys
try:
    payload = json.load(sys.stdin)
except ValueError:
    sys.exit("ERROR: gateway did not return a JSON model list")
# A top-level list/scalar or a missing/non-list "data" must not reach the
# attribute access below: it would raise and leave a stale catalog in place.
if not isinstance(payload, dict):
    sys.exit("ERROR: gateway returned a JSON list/scalar, not a model list object")
data = payload.get("data")
if not isinstance(data, list):
    sys.exit("ERROR: gateway response has no list under \"data\"")
ids = set()
for m in data:
    if not isinstance(m, dict):
        continue
    mid = m.get("id")
    if isinstance(mid, str) and mid.strip():
        ids.add(mid.strip())
if not ids:
    sys.exit("ERROR: gateway returned an empty model list")
open(sys.argv[1], "w").write("\n".join(sorted(ids)) + "\n")
print(f"wrote {sys.argv[1]}: {len(ids)} models")
' "$OUT"
