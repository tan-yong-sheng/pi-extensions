#!/usr/bin/env bash
# Point the key agents at the hub gateway's routing group on the target.
#
# Run on the target by deploy.sh.
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
# Set agents that need the hub gateway. Adjust as needed.
# An agent that is not installed fails here; that is not a deploy failure
# as long as another one was routed.
routed=0
failed=0
for agent in pi claude codex opencode dsh hermes; do
  if out="$(magpie "$agent" hub/group/router-coding 2>&1)"; then
    routed=$((routed + 1))
  else
    failed=$((failed + 1))
    printf '    [!] could not route %s: %s\n' "$agent" "${out:-unknown error}" >&2
  fi
done
if [ "$routed" -eq 0 ]; then
  echo "    [ERROR] no agent was routed to hub/group/router-coding" >&2
  exit 1
fi
echo "    [OK] routed $routed agent(s) to hub/group/router-coding ($failed failed)"
