#!/usr/bin/env bash
# test-delete.sh — delete.sh's guard and its ordering.
#
# The properties under test:
#
#   1. A bare invocation is REFUSED (exit 2) and names the reversible
#      alternative. Deleting a VM is irreversible, so there is no fleet
#      default like start.sh/stop.sh have.
#   2. The refusal lists the configured fleet.
#   3. An absent target is success (exit 0), not a failure.
#   4. The uninstall runs BEFORE the sandbox is deleted: the remote teardown
#      and the local link cleanup need a live VM.
#   5. A failed uninstall stops the delete: the sandbox survives, so the
#      operator can retry the uninstall and try again.
#   6. A traditional SSH target is refused.
#
# The provider and the deploy are faked with stubs on PATH, so no sandbox
# is ever deleted. The bare invocation still asks the fleet-discovery code
# for the API's machine list; that call is pinned to a dead local address
# (INSTABOX_API_URL in run_delete below), so nothing leaves the machine
# and a real key in the environment is never sent anywhere.
#
# Usage: scripts/test-delete.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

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

# --- 1. the guard -----------------------------------------------------------
#
# A config with one declared machine, so the refusal can list the fleet.
mkdir -p "$work/config/remote-agent-bootstrap"
cat > "$work/config/remote-agent-bootstrap/config.toml" << 'EOF'
[accounts.test]
api_key = "ibk_dummy"

[[accounts.test.machines]]
name = "test-box"
EOF

# A stub provider: `exists` reports the machine is there, `delete` records
# that it was called. The recording goes to a file, because the code under
# test runs in a subshell and a variable would not survive.
mkdir -p "$work/bin"
cat > "$work/bin/provider-stub" << 'EOF'
#!/bin/sh
case "$1" in
  exists)
    [ "${STUB_ABSENT:-0}" = "1" ] && exit 1
    [ "${STUB_UNKNOWN:-0}" = "1" ] && exit 2
    echo running
    exit 0
    ;;
  delete)
    echo "delete $2" >> "$STUB_LOG"
    exit 0
    ;;
esac
exit 0
EOF
chmod +x "$work/bin/provider-stub"

# The stub provider has to answer as providers/instabox.sh does, so it is
# placed where the script looks for it. The kit resolves the provider
# relative to its own directory, so the whole kit is copied to the work
# directory and the provider is replaced there.
kit="$work/kit"
mkdir -p "$kit"
cp -r "$DIR"/. "$kit"/
cat > "$kit/providers/instabox.sh" << EOF
#!/bin/sh
exec "$work/bin/provider-stub" "\$@"
EOF
chmod +x "$kit/providers/instabox.sh"

# A stub deploy: it records the uninstall call, and can be made to fail.
cat > "$work/bin/deploy-stub" << 'EOF'
#!/bin/sh
echo "uninstall $*" >> "$STUB_LOG"
[ "${STUB_UNINSTALL_FAILS:-0}" = "1" ] && exit 1
exit 0
EOF
chmod +x "$work/bin/deploy-stub"
cp "$work/bin/deploy-stub" "$kit/deploy.sh"

export STUB_LOG="$work/calls.log"
: > "$STUB_LOG"

run_delete() {
  ( cd "$kit" && \
    XDG_CONFIG_HOME="$work/config" \
    STUB_LOG="$STUB_LOG" \
    STUB_ABSENT="${STUB_ABSENT:-0}" \
    STUB_UNKNOWN="${STUB_UNKNOWN:-0}" \
    STUB_UNINSTALL_FAILS="${STUB_UNINSTALL_FAILS:-0}" \
    INSTABOX_API_URL="http://127.0.0.1:1" \
    INSTABOX_API_KEY="" \
    ./delete.sh "$@" 2>&1 )
}

out="$(run_delete)"; rc=$?
check "a bare invocation is refused" "2" "$rc"
case "$out" in
  *"uninstall.sh"*) check "the refusal names the reversible alternative" "yes" "yes" ;;
  *) check "the refusal names the reversible alternative" "yes" "no" ;;
esac
case "$out" in
  *"instabox:test-box"*) check "the refusal lists the fleet" "yes" "yes" ;;
  *) check "the refusal lists the fleet" "yes" "no" ;;
esac
check "no delete happened" "0" "$(grep -c '^delete' "$STUB_LOG" 2>/dev/null | head -1)"

# --- 2. the ordering --------------------------------------------------------
#
# The uninstall must come before the delete: the remote teardown and the
# local link cleanup need a live VM.
: > "$STUB_LOG"
out="$(run_delete instabox:test-box)"; rc=$?
check "a named target is deleted" "0" "$rc"
order="$(grep -E '^(uninstall|delete)' "$STUB_LOG" | awk '{print $1}' | tr '\n' ',')"
check "the uninstall runs before the delete" "uninstall,delete," "$order"

# --- 3. an absent target is success ----------------------------------------
: > "$STUB_LOG"
out="$(STUB_ABSENT=1 run_delete instabox:test-box)"; rc=$?
check "an absent target is not a failure" "0" "$rc"
check "an absent target deletes nothing" "" "$(cat "$STUB_LOG")"

# --- 4. a failed uninstall stops the delete --------------------------------
: > "$STUB_LOG"
out="$(STUB_UNINSTALL_FAILS=1 run_delete instabox:test-box)"; rc=$?
check "a failed uninstall fails the delete" "1" "$rc"
check "a failed uninstall leaves the sandbox alone" "" "$(grep '^delete' "$STUB_LOG")"

# --- 5. a traditional SSH target is refused --------------------------------
: > "$STUB_LOG"
out="$(run_delete ssh:some-host)"; rc=$?
check "a traditional SSH target is refused" "1" "$rc"
check "a refused SSH target deletes nothing" "" "$(cat "$STUB_LOG")"

# --- 6. --help exits zero ---------------------------------------------------
out="$(run_delete --help)"; rc=$?
check "--help exits zero" "0" "$rc"
case "$out" in
  *"--all"*) check "--help documents --all" "yes" "yes" ;;
  *) check "--help documents --all" "yes" "no" ;;
esac

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
