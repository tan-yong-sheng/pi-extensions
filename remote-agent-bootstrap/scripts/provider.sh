#!/usr/bin/env bash
# Register the hub gateway as a Magpie provider on the target.
#
# Usage: provider.sh <gateway-url>
#
# The gateway key is read from a staged file, not from the command line.
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
GATEWAY_URL="${1:?gateway url required}"
magpie provider rm hub 2>/dev/null || true
magpie provider add remote-magpie "$(cat /tmp/.gw_key)" url="$GATEWAY_URL" id=hub
rm -f /tmp/.gw_key
magpie provider test hub
