#!/usr/bin/env bash
# test-packs-status.sh - status.sh must answer the "packs" group drill-down.
#
# The property under test: "packs" is a group, not a host name.
#
# status.sh resolves the enabled packs into PACKS_ROWS and uses them in two
# places: registry_groups() (which makes "packs" a group) and the drill-down
# dispatch. Both need PACKS_ROWS to be filled before the arguments are
# parsed, because the parser asks registry_is_group whether a bare word
# names a group:
#
#   ./status.sh packs instabox:work-box-01
#
# While PACKS_ROWS was still empty at that point, "packs" did not name a
# group, so it became a target and the operator got a table for a host
# called "packs" (OFFLINE) instead of the pack table. The drill-down code
# existed and was never reached.
#
# The test drives the real status.sh: a fake ssh answers the reachability
# probe and the packs probe, a config.toml enables one pack, and the
# assertion is on the shape of the table, not on a grep of the source.
#
# Usage: scripts/test-packs-status.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

work="$(mktemp -d "${TMPDIR:-/tmp}/rb-packs-status.XXXXXX")" || exit 1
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
# ssh answers the reachability probe and the packs probe. The packs probe
# is the one command that mentions "packs" on the remote command line, so
# the fake can answer it without staging anything.
mkdir -p "$work/bin"
cat > "$work/bin/ssh" << 'FAKE'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    *packs*)
      printf 'agent-browser|1|0.36.0\n'
      exit 0
      ;;
  esac
done
printf 'ok\n'
exit 0
FAKE
cat > "$work/bin/scp" << 'FAKE'
#!/usr/bin/env bash
# The last argument is the destination; touch it so a staged script exists.
for a in "$@"; do :; done
: > "${a##*:}" 2>/dev/null || true
exit 0
FAKE
chmod +x "$work/bin/ssh" "$work/bin/scp"

# --- the operator's config ------------------------------------------------
# One account-free config: the fleet comes from ssh_config, so the test
# never touches the API.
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

export XDG_CONFIG_HOME="$work"
# status.sh reads SSH_CONFIG_FILE before it applies XDG_CONFIG_HOME, so the
# fixture's ssh_config has to be named explicitly or discovery finds nothing
# and the overview exits before it prints a table.
export SSH_CONFIG_FILE="$work/remote-agent-bootstrap/ssh_config"
export PATH="$work/bin:$PATH"

# --- the drill-down -------------------------------------------------------
out="$("$DIR/status.sh" packs box-01 2>&1)"
rc=$?

check "status.sh packs exits 0" "0" "$rc"

case "$out" in
  *"PACK"*) has_header=yes ;;
  *) has_header=no ;;
esac
check "the pack drill-down prints its header" "yes" "$has_header"

case "$out" in
  *"agent-browser"*) has_pack=yes ;;
  *) has_pack=no ;;
esac
check "the enabled pack is listed" "yes" "$has_pack"

case "$out" in
  *"box-01 OFFLINE"*) phantom=yes ;;
  *) phantom=no ;;
esac
check "packs is not probed as a host name" "no" "$phantom"

# The overview is where a phantom "packs" host used to show up: a row whose
# host column is "packs". The footer names the groups ("Groups: ... packs"),
# so the check reads the host column of the table rows, not the whole output.
overview_rc=0
overview="$("$DIR/status.sh" 2>&1)" || overview_rc=$?
check "the overview runs against the fixture" "0" "$overview_rc"

if printf '%s\n' "$overview" | grep -q '^packs[[:space:]]'; then
  phantom_row=yes
else
  phantom_row=no
fi
check "the overview has no row for a host named packs" "no" "$phantom_row"

# --- the group listing ----------------------------------------------------
list="$("$DIR/status.sh" --list 2>&1)"
case "$list" in
  *"packs"*"agent-browser"*) listed=yes ;;
  *) listed=no ;;
esac
check "--list shows the packs group with its pack" "yes" "$listed"

echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
