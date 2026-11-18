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

# The test talks to the gateway over the tailnet, so a timeout usually
# means the tailnet, not the provider. The error says only "context
# deadline exceeded", which sent the reader looking at the gateway. The
# tailnet is checked, and its state is reported next to the failure, so
# the cause is visible where it shows up.
#
# The check is read-only: it asks the local daemon whether the control
# plane has this node, and whether the gateway answers at all.
ts_online="unknown"
if command -v tailscale >/dev/null 2>&1; then
  ts_json="$(tailscale status --json 2>/dev/null || true)"
  if [ -n "$ts_json" ]; then
    if command -v jq >/dev/null 2>&1; then
      if printf '%s' "$ts_json" | jq -e '.Self.Online == true' >/dev/null 2>&1; then
        ts_online="online"
      else
        ts_online="offline"
      fi
    elif command -v python3 >/dev/null 2>&1; then
      # jq is not on every host. The same question, asked with python3.
      if printf '%s' "$ts_json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); sys.exit(0 if (d.get("Self") or {}).get("Online") is True else 1)
except Exception: sys.exit(1)' 2>/dev/null; then
        ts_online="online"
      else
        ts_online="offline"
      fi
    else
      ts_online="unknown"
    fi
  fi
fi

if ! magpie provider test hub; then
  echo "    [!] the provider could not reach the gateway at $GATEWAY_URL" >&2
  if [ "$ts_online" = "offline" ]; then
    echo "        Tailscale on this host is NOT in the tailnet (the control plane has dropped the node)." >&2
    echo "        That is the cause of the timeout: fix Tailscale first, then re-run the deploy." >&2
  else
    echo "        Tailscale on this host reports: $ts_online." >&2
    echo "        Check that the gateway is reachable over the tailnet." >&2
  fi
  exit 1
fi
