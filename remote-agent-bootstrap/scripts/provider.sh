#!/usr/bin/env bash
# Register the hub gateway as a Magpie provider on the target.
#
# Usage: provider.sh <gateway-url>
#
# The gateway key arrives in a staged file rather than in this script's
# arguments. It is still handed to `magpie` as an argument, so it is
# briefly visible in the target's process table.
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
GATEWAY_URL="${1:?gateway url required}"
GW_KEY_FILE="/tmp/.gw_key"
# The staged key is removed on every exit path. Without the trap a failed
# `provider add` under set -e would leave the gateway key on the target.
trap 'rm -f "$GW_KEY_FILE"' EXIT
# Validate before touching the existing registration: a missing key must
# not strip a working provider on its way to a failure exit.
GATEWAY_KEY="$(cat "$GW_KEY_FILE" 2>/dev/null || true)"
if [ -z "${GATEWAY_KEY//[[:space:]]/}" ]; then
  echo "    [!] $GW_KEY_FILE is missing or empty; cannot register the provider" >&2
  exit 1
fi
rm -f "$GW_KEY_FILE"
# Update in place when hub already exists. `provider rm` + `add` leaves the
# target with no working provider when the add fails (daemon down, rejected
# URL), and `rm` would also wipe operator customizations such as models and
# fallback that `set` preserves.
if magpie provider hub >/dev/null 2>&1; then
  if ! magpie provider set hub url="$GATEWAY_URL" key="$GATEWAY_KEY"; then
    unset GATEWAY_KEY
    echo "    [!] could not update the hub provider; the previous registration is kept" >&2
    exit 1
  fi
elif ! magpie provider add remote-magpie "$GATEWAY_KEY" url="$GATEWAY_URL" id=hub; then
  unset GATEWAY_KEY
  echo "    [!] could not register the hub provider" >&2
  exit 1
fi
unset GATEWAY_KEY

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
      if printf '%s' "$ts_json" | jq -e '.Self.Online == true and ((.Health // []) | length == 0)' >/dev/null 2>&1; then
        ts_online="online"
      else
        ts_online="offline"
      fi
    elif command -v python3 >/dev/null 2>&1; then
      # jq is not on every host. The same question, asked with python3.
      if printf '%s' "$ts_json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); sys.exit(0 if (d.get("Self") or {}).get("Online") is True and not (d.get("Health") or []) else 1)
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
  echo "    [!] the hub provider test failed" >&2
  if [ "$ts_online" = "offline" ]; then
    echo "        Tailscale on this host reports its control connection as offline: the node may be dropped, or the connection may be wedged (a tailscaled restart has fixed the latter)." >&2
    echo "        If the provider test timed out, fix Tailscale first, then re-run the deploy." >&2
  else
    echo "        Tailscale on this host reports: $ts_online." >&2
    echo "        Check that the gateway is reachable over the tailnet." >&2
  fi
  exit 1
fi
