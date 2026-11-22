#!/usr/bin/env bash
# test-sshconfig.sh — behavioural tests for lib/sshconfig.sh.
#
# The property under test: a block replace or remove touches exactly one
# Host block and nothing else. Every other block — the operator's included —
# must be byte-identical before and after. These tests pin that invariant.
#
# Usage: scripts/test-sshconfig.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/markedfile.sh
source "$DIR/lib/markedfile.sh"
# shellcheck source=lib/sshconfig.sh
source "$DIR/lib/sshconfig.sh"

SSH_KNOWN_HOSTS="/tmp/test-known-hosts"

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

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# --- the fixture: one operator block, two managed blocks ---------------------
rb_ssh_managed_block alpha ssh.instabox.sh 2222 ibssh_a > "$work/alpha.block"
rb_ssh_managed_block beta ssh.instabox.sh 2223 ibssh_b > "$work/beta.block"

{
  echo "Host my-laptop"
  echo "    HostName 192.168.1.10"
  echo "    User me"
} > "$work/op.block"

cat "$work/op.block" > "$work/ssh_config"
printf '\n' >> "$work/ssh_config"
cat "$work/alpha.block" >> "$work/ssh_config"
printf '\n' >> "$work/ssh_config"
cat "$work/beta.block" >> "$work/ssh_config"

# --- bounds ------------------------------------------------------------------
b="$(rb_ssh_host_bounds "$work/ssh_config" alpha)"
[ -n "$b" ] && check "bounds found for a managed host" "ok" "ok" || check "bounds found for a managed host" "ok" "none"

extracted="$(rb_ssh_host_extract "$work/ssh_config" alpha)"
if printf '%s' "$extracted" | grep -q "Host alpha" && printf '%s' "$extracted" | grep -q "2222"; then
  check "extract returns the whole block" "ok" "ok"
else
  check "extract returns the whole block" "ok" "partial"
fi
check "extract includes the marker line" "$RB_MANAGED_MARKER" "$(printf '%s' "$extracted" | head -1)"

# --- extract finds hand-written blocks too -----------------------------------
op="$(rb_ssh_host_extract "$work/ssh_config" my-laptop)"
check "hand-written block is found" "Host my-laptop" "$(printf '%s' "$op" | head -1)"

# --- a missing block fails ---------------------------------------------------
if rb_ssh_host_extract "$work/ssh_config" nope >/dev/null 2>&1; then
  check "missing block fails to extract" "fail" "ok"
else
  check "missing block fails to extract" "ok" "ok"
fi

# --- replace one block: the others are byte-identical -------------------------
rb_ssh_managed_block alpha ssh.instabox.sh 2222 ibssh_NEW > "$work/alpha.new"
rb_ssh_host_compose "$work/ssh_config" alpha "$work/alpha.new" > "$work/composed"

# The operator's block, verbatim, before and after.
rb_ssh_host_extract "$work/ssh_config" my-laptop > "$work/op.before"
rb_ssh_host_extract "$work/composed" my-laptop > "$work/op.after"
if cmp -s "$work/op.before" "$work/op.after"; then
  check "operator block byte-identical after a managed replace" "ok" "ok"
else
  check "operator block byte-identical after a managed replace" "ok" "changed"
fi
# The neighbour managed block too — the whole block, not just its head.
rb_ssh_host_extract "$work/ssh_config" beta > "$work/beta.before"
rb_ssh_host_extract "$work/composed" beta > "$work/beta.after"
if cmp -s "$work/beta.before" "$work/beta.after"; then
  check "neighbour block byte-identical after a managed replace" "ok" "ok"
else
  check "neighbour block byte-identical after a managed replace" "ok" "changed"
fi
alpha_user="$(sed -n '/Host alpha$/,/^$/p' "$work/composed" | sed -n 's/.*User //p')"
check "replaced block carries the new user" "ibssh_NEW" "$alpha_user"
check "beta's User is untouched" "ibssh_b" \
  "$(sed -n '/Host beta$/,/^$/p' "$work/composed" | sed -n 's/.*User //p')"

# --- write it, verify the file is valid and the mode is kept ------------------
chmod 600 "$work/ssh_config"
rb_sshconfig_replace "$work/ssh_config" "$work/composed"
check "mode preserved on write" "600" "$(stat -c '%a' "$work/ssh_config")"
if [ -f "$work/ssh_config.bak" ] && grep -q "ibssh_a" "$work/ssh_config.bak"; then
  check ".bak holds the pre-write content" "ok" "ok"
else
  check ".bak holds the pre-write content" "ok" "missing"
fi

# --- remove one block: the others survive -------------------------------------
: > "$work/empty.block"
rb_ssh_host_compose "$work/ssh_config" beta "$work/empty.block" > "$work/removed"
if grep -q "Host beta" "$work/removed"; then
  check "removed block is gone" "gone" "still-there"
else
  check "removed block is gone" "gone" "gone"
fi
rb_ssh_host_extract "$work/ssh_config" alpha > "$work/alpha.rem.before"
rb_ssh_host_extract "$work/ssh_config" my-laptop > "$work/op.rem.before"
rb_ssh_host_extract "$work/removed" alpha > "$work/alpha.rem.after"
rb_ssh_host_extract "$work/removed" my-laptop > "$work/op.rem.after"
if cmp -s "$work/alpha.rem.before" "$work/alpha.rem.after" \
  && cmp -s "$work/op.rem.before" "$work/op.rem.after"; then
  check "siblings survive a removal byte-identical" "ok" "ok"
else
  check "siblings survive a removal byte-identical" "ok" "lost"
fi
rb_sshconfig_replace "$work/ssh_config" "$work/removed"
check "removal wrote through" "gone" \
  "$(rb_ssh_host_extract "$work/ssh_config" beta >/dev/null 2>&1 && echo still-there || echo gone)"

# --- append a block to a file that lacks it -----------------------------------
rb_ssh_managed_block gamma ssh.instabox.sh 2224 ibssh_c > "$work/gamma.block"
rb_ssh_host_compose "$work/ssh_config" gamma "$work/gamma.block" > "$work/appended"
check "append adds the new host" "Host gamma" "$(rb_ssh_host_extract "$work/appended" gamma | sed -n '2p')"
check "append keeps existing hosts" "Host my-laptop" "$(rb_ssh_host_extract "$work/appended" my-laptop | head -1)"

# --- exact-name matching -------------------------------------------------------
cat > "$work/pat.conf" << 'EOF'
Host foo
    HostName 1.2.3.4

Host foobar
    HostName 5.6.7.8
EOF
f="$(rb_ssh_host_bounds "$work/pat.conf" foo)"
fb="$(rb_ssh_host_bounds "$work/pat.conf" foobar)"
check "exact match: foo's bounds are foo's" "1 2" "$f"
check "exact match: foobar found separately" "4 5" "$fb"

# --- wildcard hosts are not matched -------------------------------------------
cat > "$work/wild.conf" << 'EOF'
Host *
    Compression yes
EOF
if rb_ssh_host_bounds "$work/wild.conf" "*" >/dev/null 2>&1; then
  check "wildcard Host is not a block" "not-found" "found"
else
  check "wildcard Host is not a block" "not-found" "not-found"
fi

# --- Match block: its Host lines are separate ---------------------------------
cat > "$work/match.conf" << 'EOF'
Host real
    HostName 1.2.3.4

Match host jumped
    ProxyJump bastion
EOF
r="$(rb_ssh_host_bounds "$work/match.conf" real)"
check "host before a Match block ends at the Match" "1 2" "$r"

# --- the ownership gate: unmanaged blocks are never rewritten ---------------
# A `Host` block without the managed marker is the operator's own. Compose
# must leave the file byte-identical and refuse (rc=1) rather than rewrite
# a block it does not own — rewriting it is how a stale HostName/Port pair
# silently overrides the operator's intent.
cat > "$work/first.conf" << 'EOF'
Host dev-box
    HostName 10.0.0.1
EOF
rb_ssh_managed_block dev-box ssh.instabox.sh 2222 ibssh_tok > "$work/devbox.block"
rb_ssh_host_compose "$work/first.conf" dev-box "$work/devbox.block" > "$work/first.out"
rc=$?
check "an unmanaged block is left untouched" "1" "$rc"
check "the operator's hostname survives" "1" \
  "$(grep -c 'HostName 10\.0\.0\.1' "$work/first.out")"
check "no managed block was added" "0" \
  "$(grep -c "$RB_MANAGED_MARKER" "$work/first.out")"

# The same fixture WITH the marker is replaced, not duplicated: a block at
# line 1 must not hit the `sed -n "1,0p"` off-by-one that kept the old
# `Host dev-box` beside the kit's and let OpenSSH merge the two.
cat > "$work/first-managed.conf" << EOF
$RB_MANAGED_MARKER
Host dev-box
    HostName 10.0.0.1
EOF
rb_ssh_host_compose "$work/first-managed.conf" dev-box "$work/devbox.block" > "$work/first-managed.out"
check "a managed block at line 1 is replaced, not duplicated" "1" \
  "$(grep -c '^Host dev-box$' "$work/first-managed.out")"
check "the managed block's old hostname is gone" "0" \
  "$(grep -c 'HostName 10\.0\.0\.1' "$work/first-managed.out")"
check "the replacement block applied" "1" \
  "$(grep -c 'ssh.instabox.sh' "$work/first-managed.out")"

# --- a new file gets 0600 ------------------------------------------------------
rm -f "$work/new.conf"
rb_ssh_managed_block delta ssh.instabox.sh 2225 ibssh_d > "$work/delta.block"
rb_ssh_host_compose "$work/new.conf" delta "$work/delta.block" > "$work/new.composed"
# rb_atomic_write CONSUMES the content file on a successful write, so keep a
# copy for the second write below. Reusing the consumed file made that call
# fail on a missing file instead of taking the byte-identical path, and the
# assertion passed for the wrong reason — the write had errored, so the
# mtime had not moved.
cp "$work/new.composed" "$work/new.composed.2"
rb_sshconfig_replace "$work/new.conf" "$work/new.composed"

# --- byte-identical write is skipped -------------------------------------------
check "a new ssh_config gets 0600" "600" "$(stat -c '%a' "$work/new.conf")"
# `stat -c %Y` has one-second resolution and is GNU-only, so a rewrite
# in the same second passes. A marker file plus `find -newer` compares
# the full timestamp the filesystem actually keeps.
touch "$work/marker"
m1=""
rb_sshconfig_replace "$work/new.conf" "$work/new.composed.2"
rc=$?
m2="$(find "$work/new.conf" -newer "$work/marker" 2>/dev/null)"
check "the second write succeeds" "0" "$rc"
check "byte-identical write skipped" "$m1" "$m2"

# --- global defaults ------------------------------------------------------------
rb_ssh_global_defaults > "$work/defaults"
check "defaults carry IdentityFile none" "IdentityFile none" "$(sed -n '2p' "$work/defaults")"
check "defaults are wrapped in the managed marker" "$RB_MANAGED_MARKER" "$(head -1 "$work/defaults")"

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
