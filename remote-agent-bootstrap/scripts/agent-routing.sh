#!/usr/bin/env bash
# Point the key agents at the hub gateway's routing group on the target.
#
# Run on the target by deploy.sh.
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
# Set agents that need the hub gateway. Adjust as needed.
magpie pi hub/group/router-coding 2>/dev/null || true
magpie claude hub/group/router-coding 2>/dev/null || true
magpie codex hub/group/router-coding 2>/dev/null || true
magpie opencode hub/group/router-coding 2>/dev/null || true
magpie dsh hub/group/router-coding 2>/dev/null || true
magpie hermes hub/group/router-coding 2>/dev/null || true
