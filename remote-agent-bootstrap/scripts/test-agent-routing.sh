#!/usr/bin/env bash
# The agent-routing check asks each agent for its own model.
#
# It used to grep the table that "magpie ls" prints. That table shows an
# agent's settings file beside its model, so a row can match on the path
# instead of the agent: the Pi row reads
#
#   Pi  magpie/hub/group/router-coding  ·  thinking —  ~/.pi/agent/settings.json
#
# which contains both "hub/" and "pi". Every agent whose name appears in
# a path was counted from that one row, and an agent whose CLI is not
# installed was never counted at all, because its row carries
# "CLI not found" in the model column and no model.
#
# The check now asks each agent for its own model, so the count is the
# number of agents actually pointed at the hub.
set -u

DIR="$(cd "$(dirname "$0")/.." && pwd)"
passed=0
failed=0

ok() { passed=$((passed + 1)); printf '  [PASS] %s\n' "$1"; }
bad() { failed=$((failed + 1)); printf '  [FAIL] %s\n' "$1"; }

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT
mkdir -p "$work/bin" "$work/home"

# A magpie whose table has the shape that broke the old check: the Pi row
# carries "hub/" and ".pi" in the same line, and the dsh and hermes rows
# say "CLI not found" because those CLIs are not installed.
cat > "$work/bin/magpie" << 'STUB'
#!/bin/sh
case "$1" in
  --version) echo "magpie 0.1.4337"; exit 0 ;;
  ls)
    cat << 'ROWS'
  Claude Code       hub/group/router-coding  ·  effort —           ~/.claude/settings.json
  Codex             hub/group/router-coding  ·  effort —           ~/.codex/config.toml
  OpenCode          magpie/hub/group/router-coding  ·  small —     ~/.config/opencode/opencode.json
  Pi                magpie/hub/group/router-coding  ·  thinking —  ~/.pi/agent/settings.json
  DeepSeek Harness  CLI not found                                  ~/.dsh/profiles/web/cordis.patch.yml
  Hermes Agent      CLI not found                                  ~/.hermes/config.yaml
ROWS
    exit 0
    ;;
esac
# "magpie <agent> model" and "magpie <agent>" print one agent.
agent=""
for a in "$@"; do
  case "$a" in
    pi) agent="Pi"; model="magpie/hub/group/router-coding"; file="~/.pi/agent/settings.json" ;;
    claude) agent="Claude Code"; model="hub/group/router-coding"; file="~/.claude/settings.json" ;;
    codex) agent="Codex"; model="hub/group/router-coding"; file="~/.codex/config.toml" ;;
    opencode) agent="OpenCode"; model="magpie/hub/group/router-coding"; file="~/.config/opencode/opencode.json" ;;
    dsh) agent="DeepSeek Harness"; model="hub/group/router-coding"; file="~/.dsh/profiles/web/cordis.patch.yml" ;;
    hermes) agent="Hermes Agent"; model="hub/group/router-coding"; file="~/.hermes/config.yaml" ;;
    *) continue ;;
  esac
  last="$a"
done
[ -n "$last" ] || exit 0
case " $* " in
  *" model "*)
    printf '%s model %s\n' "$agent" "$model"
    ;;
  *)
    printf '%s  %s  ·  —  %s\n' "$agent" "$model" "$file"
    ;;
esac
exit 0
STUB
chmod +x "$work/bin/magpie"

export PATH="$work/bin:$PATH"
export HOME="$work/home"

# --- 1. the old grep would have counted wrongly ---------------------------
old_count=0
for a in pi claude codex opencode dsh hermes; do
  if magpie ls 2>/dev/null | grep -q "hub/.*$a"; then
    old_count=$((old_count + 1))
  fi
done
# pi, claude and codex match on their own rows; opencode and dsh match
# because "hub/...~/.config/opencode" and the dsh path contain their
# names; hermes does not match. The point is that the number is an
# accident of the paths, not of the routing.
if [ "$old_count" -gt 0 ] && [ "$old_count" -ne 6 ]; then
  ok "the old table grep does not see all six (old_count=$old_count)"
else
  bad "the old table grep was expected to miscount (got $old_count)"
fi

# routed_count FILE — run the counting loop out of FILE and print "R/N".
# The loop is extracted, not copied, so a regression in the shipped code
# changes what this test executes.
routed_count() {
  local snippet
  snippet="$(awk '/^  routed=0$/{f=1} f{print} f&&/^  done$/{exit}' "$1")"
  if [ -z "$snippet" ]; then
    echo "loop-not-found"
    return 1
  fi
  routed=-1
  total=-1
  eval "$snippet" >/dev/null 2>&1
  printf '%s/%s\n' "$routed" "$total"
}

# --- 2. the shipped counting loop counts all six --------------------------
new_count="$(routed_count scripts/component-state.sh)"
if [ "$new_count" = "6/6" ]; then
  ok "the shipped loop counts all six agents (got $new_count)"
else
  bad "the shipped loop should count six agents (got $new_count)"
fi

# --- 3. an agent that is not on the hub is not counted -------------------
cat > "$work/bin/magpie" << 'STUB'
#!/bin/sh
case "$1" in
  --version) echo "magpie 0.1.4337"; exit 0 ;;
  ls) echo "  Pi  magpie/hub/group/router-coding  ·  thinking —  ~/.pi/agent/settings.json"; exit 0 ;;
esac
for a in "$@"; do
  case "$a" in
    pi) printf 'Pi model magpie/hub/group/router-coding\n' ;;
    *) printf '%s model default\n' "$a" ;;
  esac
done
exit 0
STUB
chmod +x "$work/bin/magpie"

one_count="$(routed_count scripts/component-state.sh)"
if [ "$one_count" = "1/6" ]; then
  ok "the shipped loop counts only the agent on the hub (got $one_count)"
else
  bad "the shipped loop should count one agent (got $one_count)"
fi

# --- 4. the shipped scripts use the per-agent query ----------------------
for f in scripts/component-state.sh scripts/probe.sh; do
  path="$DIR/$f"
  if [ ! -f "$path" ]; then
    bad "$f is missing"
    continue
  fi
  if grep -q 'magpie ls 2>/dev/null | grep -q "hub/\.\*' "$path"; then
    bad "$f still greps the magpie ls table for routing"
  elif grep -q 'magpie "\$a" model' "$path"; then
    ok "$f asks each agent for its own model"
  else
    bad "$f does not ask each agent for its own model"
  fi
done

printf -- '\n--- %d passed, %d failed ---\n' "$passed" "$failed"
[ "$failed" -eq 0 ]
