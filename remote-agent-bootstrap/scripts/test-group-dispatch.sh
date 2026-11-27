#!/usr/bin/env bash
# test-group-dispatch.sh - status.sh must answer every group drill-down.
#
# The property under test: a bare word naming a group opens that group's
# table, for every group in the registry, not only the last one.
#
# status.sh decides this with registry_is_group(), which asks
# registry_groups(). While that ran as
#
#   registry_groups | grep -qx "$1"
#
# under `set -o pipefail`, grep -q stopped at the match and the still-writing
# producer took SIGPIPE, so the pipeline reported 141 and the group was
# misread as a component. Only the group printed last survived (grep reads
# to EOF for it), which is why `./status.sh packs` worked while
# `./status.sh magpie` answered "'magpie' is no longer a drill-down".
#
# The test drives the real status.sh once per group: a fake ssh answers the
# reachability probe, and the assertion is that each group prints its table
# and exits 0 rather than falling through to the component path.
#
# Usage: scripts/test-group-dispatch.sh
set -uo pipefail

# Git exports GIT_DIR, GIT_INDEX_FILE and friends to a pre-commit hook. They
# would point every git call below - and status.sh's own `git -C` when it
# counts the expected extensions - at the real repository instead of the
# fixture, which once put a "fixture" commit on the branch under test.
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

work="$(mktemp -d "${TMPDIR:-/tmp}/rb-group-dispatch.XXXXXX")" || exit 1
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

# --- the fake transport ---------------------------------------------------
mkdir -p "$work/bin"
cat > "$work/bin/ssh" << 'FAKE'
#!/usr/bin/env bash
printf 'ok\n'
exit 0
FAKE
cat > "$work/bin/scp" << 'FAKE'
#!/usr/bin/env bash
for a in "$@"; do :; done
: > "${a##*:}" 2>/dev/null || true
exit 0
FAKE
chmod +x "$work/bin/ssh" "$work/bin/scp"

# --- the operator's config ------------------------------------------------
# One account-free config: the fleet comes from ssh_config, so the test
# never touches the API. A pack is enabled on purpose: enabling one makes
# registry_groups() end with `echo packs`, and that trailing write is what
# took SIGPIPE once grep -q had already exited at an earlier line.
mkdir -p "$work/remote-agent-bootstrap"
cat > "$work/remote-agent-bootstrap/config.toml" << 'TOML'
[packs]
enabled = ["agent-browser"]
TOML
cat > "$work/remote-agent-bootstrap/ssh_config" << 'SSH'
Host box-01
    HostName 127.0.0.1
    User nobody
SSH

# The pi group derives the expected extension count from the control
# machine's kit checkout ($HOME/.pi/agent), so the fixture carries a small
# one. Without it `status.sh pi` exits 1 on any machine whose HOME has no
# checkout - which is exactly how CI ran it.
mkdir -p "$work/home/.pi/agent/extensions/alpha" "$work/home/.pi/agent/extensions/beta"
: > "$work/home/.pi/agent/extensions/alpha/alpha.ts"
: > "$work/home/.pi/agent/extensions/beta/beta.ts"
git -C "$work/home/.pi/agent" init -q >/dev/null 2>&1 || true
git -C "$work/home/.pi/agent" add extensions >/dev/null 2>&1 || true
git -C "$work/home/.pi/agent" -c user.email=t@example.com -c user.name=t \
  commit -qm fixture >/dev/null 2>&1 || true
export HOME="$work/home"
# status.sh prefers PI_AGENT_DIR over $HOME/.pi/agent, so name the fixture's
# checkout explicitly: an inherited PI_AGENT_DIR would point at whatever
# checkout happens to run the suite (or at nothing).
export PI_AGENT_DIR="$work/home/.pi/agent"

export XDG_CONFIG_HOME="$work"
# status.sh reads SSH_CONFIG_FILE before it applies XDG_CONFIG_HOME, so the
# fixture's ssh_config has to be named explicitly or discovery finds nothing.
export SSH_CONFIG_FILE="$work/remote-agent-bootstrap/ssh_config"
export PATH="$work/bin:$PATH"

# --- every group in the registry must dispatch ----------------------------
# Derived from the registry itself so a new group is covered the day it is
# added; `packs` is exercised by test-packs-status.sh.
groups="$(grep -v '^[[:space:]]*#' "$DIR/lib/components.tsv" | grep -v '^[[:space:]]*$' | cut -d'|' -f3 | awk '!seen[$0]++')"

for group in $groups; do
  out="$("$DIR/status.sh" "$group" box-01 2>&1)"
  rc=$?

  # When a group goes wrong the reason matters more than the count, so the
  # command's own output is printed with the failing assertion.
  if [ "$rc" -ne 0 ]; then
    echo "  --- status.sh $group exited $rc; its output was:"
    printf '%s\n' "$out" | sed 's/^/      /'
  fi
  # When a group goes wrong the reason matters more than the count, so the
  # command's own output is printed with the failing assertion.
  if [ "$rc" -ne 0 ]; then
    echo "  --- status.sh $group exited $rc; its output was:"
    printf '%s\n' "$out" | sed 's/^/      /'
  fi
  check "status.sh $group exits 0" "0" "$rc"

  if printf '%s\n' "$out" | grep -q "^  $group status"; then
    has_header=yes
  else
    has_header=no
  fi
  check "status.sh $group prints its table" "yes" "$has_header"

  case "$out" in
    *"is no longer a drill-down"*) misread=yes ;;
    *) misread=no ;;
  esac
  check "status.sh $group is not read as a component" "no" "$misread"
done

echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]