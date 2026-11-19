#!/usr/bin/env bash
# test-targets.sh — behavioural tests for lib/targets.sh.
#
# The discovery bug this file exists to prevent: ssh_config holds an
# `Include` line pointing at other files (as a per-provider split once did).
# A parser that greps `Host` lines out of ssh_config alone cannot see hosts
# defined behind it, so `--all` reported an empty fleet for a fleet that
# existed. These tests pin the Include behaviour, and the Match behaviour
# that stops the fix from over-reporting.
#
# Usage: scripts/test-targets.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"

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
    echo "       want: $(printf '%s' "$want" | tr '\n' ',')"
    echo "       got:  $(printf '%s' "$got" | tr '\n' ',')"
  fi
}

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# --- a managed host behind an Include -------------------------------------
cat > "$work/ssh_config" << 'EOF'
# Managed by remote-agent-bootstrap. InstaBox sandboxes live in ssh.d/.
Include PLACEHOLDER/ssh.d/*.conf
EOF
mkdir -p "$work/ssh.d"
cat > "$work/ssh.d/rab-demo.conf" << 'EOF'
Host rab-demo
  HostName ssh.instabox.sh
  Port 2222
  User user
EOF
# -i.bak, not bare -i: BSD sed (macOS) requires a backup extension.
sed -i.bak "s|PLACEHOLDER|$work|g" "$work/ssh_config"
rm -f "$work/ssh_config.bak"

got="$(rb_targets_from_ssh_config "$work/ssh_config" | tr '\n' ' ')"
check "a host behind Include is discovered" "rab-demo " "$got"

# --- the operator's hand-written hosts are still found ----------------------
cat > "$work/handwritten.conf" << 'EOF'
# Managed by remote-agent-bootstrap. InstaBox sandboxes live in ssh.d/.
Include PLACEHOLDER/ssh.d/*.conf

Host manual-host
  HostName 10.0.0.5
  User user
EOF
sed -i.bak "s|PLACEHOLDER|$work|g" "$work/handwritten.conf"
rm -f "$work/handwritten.conf.bak"
got="$(rb_targets_from_ssh_config "$work/handwritten.conf" | tr '\n' ' ')"
check "hand-written host and included host both found" "rab-demo manual-host " "$got"

# --- a wildcard is not a target -------------------------------------------
cat > "$work/wild.conf" << 'EOF'
Host *
  ServerAliveInterval 30
Host real-host
  HostName 10.0.0.6
EOF
got="$(rb_targets_from_ssh_config "$work/wild.conf" | tr '\n' ' ')"
check "wildcard Host is skipped" "real-host " "$got"

# --- a Host line may name several hosts ------------------------------------
cat > "$work/multi.conf" << 'EOF'
Host alpha beta
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/multi.conf" | tr '\n' ' ')"
check "one Host line yields both names" "alpha beta " "$got"

# --- a Match block's option lines declare nothing -------------------------
# A Match block applies its options only when the condition holds, so
# `Match host jump-target` + `User user` names no host of its own.
cat > "$work/match.conf" << 'EOF'
Host normal-host
  User user
Match host jump-target
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/match.conf" | tr '\n' ' ')"
check "a Match block's options declare no host" "normal-host " "$got"

# --- a Host after a Match block is still a target --------------------------
# A Match block ends at the next Host or Match keyword. The Host that ends
# it is a top-level Host that ssh resolves, so it is a target.
#
# The shape matters. When the block holds only options, a parser that skips
# the block and keeps skipping loses the Host that ends it. Both shapes are
# pinned below.
cat > "$work/after-match.conf" << 'EOF'
Host before-match
  User user
Match host jump-target
  User user
Host after-match
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/after-match.conf" | tr '\n' ' ')"
check "the Host that ends a Match block is a target" "before-match after-match " "$got"

# --- a Host line inside a Match block ends the block -----------------------
# OpenSSH applies a Match block "up to the next Host or Match keyword", so
# a Host written inside one ends it and becomes a top-level Host block.
# Verified against ssh(1): `ssh -G` applies the options that follow such a
# Host unconditionally, so the host is real and resolvable.
#
# This contradicts an earlier rule in this file, which skipped every Host
# written under a Match on the belief that ssh would never resolve it.
# ssh does resolve it. A host the operator can ssh to is a target.
cat > "$work/after-match-with-host.conf" << 'EOF'
Host before-match
  User user
Match host jump-target
  Host conditional-host
  User user
Host after-match
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/after-match-with-host.conf" | tr '\n' ' ')"
check "a Host inside Match ends the block and is a target" "before-match conditional-host after-match " "$got"

# --- a second Match block does not swallow the rest of the file -----------
cat > "$work/two-match.conf" << 'EOF'
Match host jump-target
  User user
Match host other-target
  User user
Host plain-host
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/two-match.conf" | tr '\n' ' ')"
check "two Match blocks do not swallow the hosts after them" "plain-host " "$got"

# --- a Match block's Host is not a wildcard target ------------------------
cat > "$work/match-wildcard.conf" << 'EOF'
Match host jump-target
  Host *
  ProxyJump bastion
Host plain-host
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/match-wildcard.conf" | tr '\n' ' ')"
check "a wildcard Host ending a Match block is still not a target" "plain-host " "$got"

# --- duplicates are removed ------------------------------------------------
cat > "$work/dup.conf" << 'EOF'
Host same
  User a
Host samebox
  User b
Host same
  User c
EOF
got="$(rb_targets_from_ssh_config "$work/dup.conf" | tr '\n' ' ')"
# The decoy catches a prefix-based dedup that would also swallow `samebox`.
check "a repeated host appears once and keeps its decoy" "same samebox " "$got"

# --- a comment does not create a host -------------------------------------
cat > "$work/comment.conf" << 'EOF'
# Host commented-out
Host real-one
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/comment.conf" | tr '\n' ' ')"
check "a commented Host line is skipped" "real-one " "$got"

# --- a missing file yields nothing, not an error ---------------------------
got="$(rb_targets_from_ssh_config "$work/does-not-exist.conf" | tr '\n' ' ')"
check "a missing file yields nothing" "" "$got"

# --- the ssh config is the only source of targets -------------------------
# vms.txt is gone (ADR-009 decision 1): the fleet is read from ssh_config
# alone, so there is no second list that can shadow it.
got="$(rb_targets_from_ssh_config "$work/handwritten.conf" | tr '\n' ' ')"
check "the ssh config is the only target source" "rab-demo manual-host " "$got"

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
