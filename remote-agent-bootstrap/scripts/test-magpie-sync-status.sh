#!/usr/bin/env bash
# test-magpie-sync-status.sh - status.sh must compare the target's live sync
# against the sections the operator configured, not against a hardcoded
# library-only shape.
#
# The property under test: a follower that syncs exactly what
# [services.magpie.sync] sections asks for is OK, and one that syncs
# something else is PARTIAL.
#
# probe.sh runs on the target and has no access to the control machine's
# config.toml, so status.sh passes the configured section set as the
# probe's second argument (the same channel group:pi already uses for the
# expected extension count). Before that, probe.sh hardcoded "library
# only", so the operator's own `sections = ["library", "memory"]` was
# reported as SYNC=PARTIAL while doing precisely what was configured.
#
# The test drives the real status.sh and the real probe.sh: a fake ssh
# stages and runs the probe locally against a fixture HOME holding a
# magpie sync.json and a stub `magpie`, and the assertions are on the SYNC
# column, not on a grep of the source.
#
# Usage: scripts/test-magpie-sync-status.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

work="$(mktemp -d "${TMPDIR:-/tmp}/rb-magpie-sync.XXXXXX")" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

pass=0
fail=0

check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    pass=$((pass + 1))
    echo "  ok   $label"
  else
    fail=$((fail + 1))
    echo "  FAIL $label"
    echo "       want: $(printf '%s' "$want" | tr '\n' '|')"
    echo "       got:  $(printf '%s' "$got" | tr '\n' '|')"
  fi
}

# --- the fixture target ---------------------------------------------------
# A HOME that looks like a fleet machine: magpie installed, sync.json
# carrying the library and memory, and nothing else. The stub answers the
# three magpie calls probe.sh makes; every other subcommand exits 0 with no
# output, which the probe reads as "no agents, no providers".
fixture="$work/target-home"
mkdir -p "$fixture/.config/magpie" "$fixture/.local/bin"

cat > "$fixture/.config/magpie/sync.json" << 'JSON'
{
  "url": "s3://magpie-sync",
  "keys": false,
  "agents": false,
  "providers": false,
  "settings": false,
  "profiles": false,
  "library": true,
  "memory": true,
  "autoEvery": 15,
  "followServer": true
}
JSON

cat > "$fixture/.local/bin/magpie" << 'FAKE'
#!/usr/bin/env bash
case "${1:-}" in
  --version) printf 'magpie 0.1.4759\n'; exit 0 ;;
  daemon)
    case "${2:-}" in
      status) printf 'magpie daemon is running\n'; exit 0 ;;
    esac
    ;;
  provider)
    # probe.sh's overview column runs `magpie provider test hub`; a healthy
    # fixture answers 0.
    [ "${2:-}" = "test" ] && exit 0
    ;;
  pi)
    # routing_count counts agents whose model line carries "hub/"; only pi
    # needs to, which is enough for the group cell to be OK.
    if [ "${2:-}" = "model" ]; then
      printf 'hub/router-coding\n'
      exit 0
    fi
    ;;
esac
exit 0
FAKE
chmod +x "$fixture/.local/bin/magpie"

# --- the fake transport ---------------------------------------------------
# scp copies the staged script to the path the remote command names, and
# ssh runs that command locally with the fixture HOME. Reachability is the
# trivial `echo ok` the ssh transport sends first.
mkdir -p "$work/bin"
cat > "$work/bin/scp" << 'FAKE'
#!/usr/bin/env bash
args=("$@")
n=${#args[@]}
remote="${args[$((n - 1))]}"
local_file="${args[$((n - 2))]}"
dest="${remote##*:}"
cp "$local_file" "$dest" 2>/dev/null || true
exit 0
FAKE
cat > "$work/bin/ssh" << 'FAKE'
#!/usr/bin/env bash
remote=""
for a in "$@"; do remote="$a"; done
case "$remote" in
  "echo ok") printf 'ok\n'; exit 0 ;;
  bash\ \'*)
    cmd="$remote"
    cmd="${cmd#bash \'}"
    script="${cmd%%\'*}"
    rest="${cmd#*\'}"
    rest="${rest%%;*}"
    # rest is " <mode> [expected]". ssh_run_script %q-quotes each word, so a
    # comma becomes \, — eval restores the words the remote shell would
    # have seen.
    # shellcheck disable=SC2086
    eval "set -- $rest"
    mode="${1:-}"
    expected="${2:-}"
    # probe.sh prefers XDG_CONFIG_HOME over ~/.config for sync.json, and
    # status.sh exports XDG_CONFIG_HOME to find its own config. A real
    # target has no such variable, so clear it here: the fixture's sync.json
    # lives under the fixture HOME's .config.
    XDG_CONFIG_HOME= HOME="$RB_TEST_HOME" PATH="$RB_TEST_BIN:$PATH" bash "$script" "$mode" "$expected"
    exit $?
    ;;
esac
printf 'ok\n'
exit 0
FAKE
chmod +x "$work/bin/scp" "$work/bin/ssh"

# --- the operator's config ------------------------------------------------
mkdir -p "$work/remote-agent-bootstrap"
cat > "$work/remote-agent-bootstrap/ssh_config" << 'SSH'
Host box-01
    HostName 127.0.0.1
    User nobody
SSH

write_config() {
  cat > "$work/remote-agent-bootstrap/config.toml" << TOML
[services.magpie.sync]
enabled = true
transport = "s3"
sections = $1
keys = false
follow = true
auto_minutes = 15

[services.magpie.sync.s3]
url = "s3://magpie-sync"
access_key_id = "test-key-id"
secret_access_key = "test-secret"
TOML
}

export XDG_CONFIG_HOME="$work"
export RB_TEST_HOME="$fixture"
export RB_TEST_BIN="$work/bin"
export PATH="$work/bin:$PATH"

# --- matching config: library and memory ---------------------------------
write_config '["library", "memory"]'

drill="$($DIR/status.sh magpie box-01 2>&1)"
rc=$?
check "status.sh magpie exits 0" "0" "$rc"

sync_cell="$(printf '%s\n' "$drill" | awk '$1=="box-01" {print $4}')"
check "a follower syncing the configured sections is OK" "OK" "$sync_cell"

# An explicit host keeps the overview off the account-discovery path (which
# needs a provider account this fixture does not have); the group cell is
# the same either way.
overview="$($DIR/status.sh box-01 2>&1)"
magpie_cell="$(printf '%s\n' "$overview" | awk '$1=="box-01" {print $3}')"
check "the overview reports the same OK for magpie" "OK" "$magpie_cell"

# --- mismatched config: the library only ---------------------------------
# The target still syncs library and memory, but the operator now asks for
# the library alone. That is a real difference, and it must stay visible.
write_config '["library"]'

drill="$($DIR/status.sh magpie box-01 2>&1)"
sync_cell="$(printf '%s\n' "$drill" | awk '$1=="box-01" {print $4}')"
check "a follower syncing more than configured is PARTIAL" "PARTIAL" "$sync_cell"

echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
