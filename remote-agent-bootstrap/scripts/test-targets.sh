#!/usr/bin/env bash
# test-targets.sh — behavioural tests for lib/targets.sh.
#
# The discovery bug this file exists to prevent: `create` writes a managed
# host into ssh.d/<name>.conf and ssh_config holds a single `Include` line
# pointing at it. A parser that greps `Host` lines out of ssh_config alone
# cannot see that host, so `--all` reported an empty fleet for a fleet that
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

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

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
sed -i "s|PLACEHOLDER|$work|g" "$work/ssh_config"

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
sed -i "s|PLACEHOLDER|$work|g" "$work/handwritten.conf"
got="$(rb_targets_from_ssh_config "$work/handwritten.conf" | tr '\n' ' ')"
check "hand-written host and included host both found" "manual-host rab-demo " "$got"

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

# --- a Match block's hosts are not targets ---------------------------------
cat > "$work/match.conf" << 'EOF'
Host normal-host
  User user
Match host jump-target
  Host conditional-host
  User user
EOF
got="$(rb_targets_from_ssh_config "$work/match.conf" | tr '\n' ' ')"
check "host inside Match is skipped" "normal-host " "$got"

# --- duplicates are removed ------------------------------------------------
cat > "$work/dup.conf" << 'EOF'
Host same
  User a
Host same
  User b
EOF
got="$(rb_targets_from_ssh_config "$work/dup.conf" | tr '\n' ' ')"
check "a repeated host appears once" "same " "$got"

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

# --- vms list wins over the ssh config ------------------------------------
printf 'vms-host\n# comment\n\nother-host\n' > "$work/vms.txt"
got="$(rb_discover_targets "$work/vms.txt" "$work/handwritten.conf" | tr '\n' ' ')"
check "vms list takes precedence" "vms-host other-host " "$got"

# --- with no vms list, the ssh config is used -----------------------------
got="$(rb_discover_targets "$work/absent.txt" "$work/handwritten.conf" | tr '\n' ' ')"
check "ssh config is used when no vms list exists" "manual-host rab-demo " "$got"

# --- neither exists -> failure ---------------------------------------------
if rb_discover_targets "$work/absent.txt" "$work/absent2.conf" >/dev/null 2>&1; then
  fail="no configuration at all must fail"
  fail=$((fail + 1))
  echo "  FAIL no configuration at all must fail"
else
  pass=$((pass + 1))
  echo "  ok   no configuration at all fails"
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
