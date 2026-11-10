#!/usr/bin/env bash
# Replay script for the remote-magpie provider 'hub' -> the central Magpie gateway.
#
# SECURITY: contains NO credentials and NO hardcoded hostnames/IPs.
# The gateway key is read from the environment at run time:
#   export MAGPIE_GATEWAY_URL="http://<hub-ip>:3425"
#   export MAGPIE_GATEWAY_KEY="<sk-magpie-...>"
# Replayed on each target by main.sh / remote-agent-plan.sh.
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"

: "${MAGPIE_GATEWAY_URL:?MAGPIE_GATEWAY_URL is required}"
: "${MAGPIE_GATEWAY_KEY:?MAGPIE_GATEWAY_KEY is required}"

PROVIDER_ID="${MAGPIE_PROVIDER_ID:-hub}"
PROVIDER_NAME="${MAGPIE_PROVIDER_NAME:-Hub (main machine)}"

magpie provider rm "$PROVIDER_ID" 2>/dev/null || true
magpie provider add remote-magpie "$MAGPIE_GATEWAY_KEY" \
  url="$MAGPIE_GATEWAY_URL" id="$PROVIDER_ID" name="$PROVIDER_NAME" | tail -3
magpie provider refresh "$PROVIDER_ID" >/dev/null 2>&1 || true
magpie provider models "$PROVIDER_ID" all | tail -3
