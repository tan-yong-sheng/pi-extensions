#!/usr/bin/env bash
# test-transport-sources.sh — an entrypoint that runs a script on a target
# must source the transport backends that transport_run_script dispatches to.
#
# What is under test: lib/transport.sh's `transport_run_script` is a
# dispatcher. It calls `ssh_run_script` (lib/ssh.sh) for an SSH target and
# `instabox_run_script` (lib/instabox.sh) for an InstaBox one, and it does
# not source either module itself. An entrypoint that sources
# lib/transport.sh without the backends therefore fails at run time, not at
# parse time: `bash -n` and `--help` both pass, and the failure surfaces
# only when a target is actually reached.
#
# Observed live on 2026-11-21: start.sh sourced lib/transport.sh but not
# lib/ssh.sh or lib/instabox.sh, so its Tailscale probe against
# instabox:work-box-02 died with "instabox_run_script: command not found"
# (hidden by the probe's 2>/dev/null) and start.sh reported the node as
# wedged and exited 1 on a healthy, running sandbox.
#
# The rule is static on purpose: the backend is chosen from the target's
# transport at run time, so no single fixture can exercise both.
#
# Usage: scripts/test-transport-sources.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR" || exit 1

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
    echo "       want: $want"
    echo "       got:  $got"
  fi
}

sourced() {
  # $1 = entrypoint, $2 = lib file name
  # The source line may quote the path (`source "$DIR/lib/ssh.sh"`), so the
  # closing quote is optional at the end of the line.
  grep -Eq "^[[:space:]]*source .*lib/$2\"?\$" "$1"
}

users=0
for entrypoint in ./*.sh; do
  [ -f "$entrypoint" ] || continue
  grep -q 'transport_run_script' "$entrypoint" || continue
  users=$((users + 1))
  for backend in ssh.sh instabox.sh; do
    if sourced "$entrypoint" "$backend"; then
      check "$entrypoint sources lib/$backend" yes yes
    else
      check "$entrypoint sources lib/$backend" yes no
    fi
  done
done

# A sweep that matches nothing would pass vacuously; pin the population.
check "at least one entrypoint runs a script on a target" yes "$([ "$users" -gt 0 ] && echo yes || echo no)"

echo
echo "test-transport-sources: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
