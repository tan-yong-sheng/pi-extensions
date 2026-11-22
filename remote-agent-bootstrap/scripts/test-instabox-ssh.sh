#!/usr/bin/env bash
# test-instabox-ssh.sh — behavioural tests for the ssh_config lifecycle in
# providers/instabox.sh.
#
# What is under test: `write_ssh_entry` adds exactly one marked Host block;
# a second write of the same alias replaces that block, not the file; a
# removal takes the block and its marker, and nothing else. The operator's
# own blocks must be byte-identical across all of it. This is the safety
# promise the ssh.d/ split used to make with `rm`.
#
# The functions are sourced from providers/instabox.sh by extracting its
# function definitions: sourcing the whole script would run its argument
# parsing and its config loading.
#
# Usage: scripts/test-instabox-ssh.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$DIR/lib/markedfile.sh"
source "$DIR/lib/sshconfig.sh"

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

# Extract just the local-ssh-config functions from the provider script.
# Everything from "ensure_ssh_defaults()" to the end of refresh_known_host
# is the block under test; lib/api.sh and lib/instabox.sh are not needed.
SSH_CONFIG_FILE="$work/ssh_config"
SSH_KNOWN_HOSTS="$work/ssh_known_hosts"

eval "$(sed -n '/^ensure_ssh_defaults() {/,/^}/p; /^write_ssh_entry() {/,/^}/p; /^remove_ssh_entry() {/,/^}/p; /^refresh_known_host() {/,/^}/p' \
  "$DIR/providers/instabox.sh")"

# An operator's block that must survive everything below.
cat > "$SSH_CONFIG_FILE" << 'EOF'
Host my-laptop
    HostName 192.168.1.10
    User me
EOF
chmod 600 "$SSH_CONFIG_FILE"
op_before="$(cat "$SSH_CONFIG_FILE")"

# --- first write: defaults prepended, block appended -------------------------
write_ssh_entry dev-box ssh.instabox.sh 2222 ibssh_tok1 >/dev/null
check "first write creates the defaults block" \
  "IdentityFile none" "$(sed -n '2p' "$SSH_CONFIG_FILE")"
check "the managed Host block exists" "ok" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" dev-box >/dev/null 2>&1 && echo ok || echo missing)"
check "the operator block survives untouched" "$op_before" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" my-laptop)"
check "mode is 0600" "600" "$(stat -c '%a' "$SSH_CONFIG_FILE" 2>/dev/null || stat -f '%Lp' "$SSH_CONFIG_FILE")"

# --- second write of the same alias: replaced, not duplicated ----------------
write_ssh_entry dev-box ssh.instabox.sh 2222 ibssh_tok2 >/dev/null
n="$(grep -c "^Host dev-box$" "$SSH_CONFIG_FILE")"
check "a second write does not duplicate the block" "1" "$n"
check "the second write took effect" "ibssh_tok2" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" dev-box | awk 'tolower($1)=="user" {print $2}')"
check "operator block still untouched after replace" "$op_before" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" my-laptop)"

# --- a different alias: appended beside the first ----------------------------
write_ssh_entry other-box ssh.instabox.sh 2223 ibssh_t3 >/dev/null
check "a second alias is added" "1" "$(grep -c "^Host other-box$" "$SSH_CONFIG_FILE")"
check "the first alias is intact" "1" "$(grep -c "^Host dev-box$" "$SSH_CONFIG_FILE")"
check "operator block intact after append" "$op_before" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" my-laptop)"

# --- refresh_known_host reads the block, not a file --------------------------
# Fake ssh-keyscan: it must be called with the port from the block.
mkdir -p "$work/bin"
cat > "$work/bin/ssh-keyscan" << 'EOF'
#!/usr/bin/env bash
printf 'ARGS=%s\n' "$*" >> "$KEYSCAN_LOG"
printf '[localhost]:2222 ssh-ed25519 AAAAfakekey\n'
EOF
chmod +x "$work/bin/ssh-keyscan"
# KEYSCAN_LOG must be exported, not a prefix assignment: a prefix on a
# function call sets the variable in the shell but does not export it to
# the fake binary that refresh_known_host runs.
export KEYSCAN_LOG="$work/keyscan.log"
PATH="$work/bin:$PATH" refresh_known_host dev-box >/dev/null
if grep -qF -- "-p 2222" "$work/keyscan.log" 2>/dev/null; then
  check "refresh scans the block's port" "ok" "ok"
else
  check "refresh scans the block's port" "ok" "wrong-port"
fi

# --- removal takes the block and nothing else --------------------------------
remove_ssh_entry dev-box
check "removal takes the block" "missing" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" dev-box >/dev/null 2>&1 && echo present || echo missing)"
check "siblings survive a removal" "ok" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" other-box >/dev/null 2>&1 && echo ok || echo lost)"
check "operator block survives a removal" "$op_before" \
  "$(rb_ssh_host_extract "$SSH_CONFIG_FILE" my-laptop)"
check "no doubled blank lines after removal" "0" \
  "$(grep -c '^$' "$SSH_CONFIG_FILE" | awk '{print ($1 > 2) ? 1 : 0}')"

# --- removal of an absent alias is a no-op -----------------------------------
if remove_ssh_entry ghost-box >/dev/null 2>&1; then
  check "removing an absent block is a no-op" "ok" "ok"
else
  check "removing an absent block is a no-op" "ok" "errored"
fi

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
