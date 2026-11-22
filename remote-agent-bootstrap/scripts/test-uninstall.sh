#!/usr/bin/env bash
# test-uninstall.sh — behavioural tests for scripts/teardown.sh and
# scripts/component-state.sh.
#
# The failures this file exists to prevent, both found by running
# scripts/verify-fleet.sh against a live target on 2026-11-17:
#
#   1. The teardown left the Tailscale package on the host. It logged the
#      node out, stopped the daemon and dropped the install marker, but
#      never purged the package the deploy had installed. The host was
#      left with /usr/bin/tailscale, the tailscaled unit, the apt
#      repository the installer added, and the keyring it trusted — a
#      package the host still offers to install and still updates.
#
#   2. The probe called a correctly uninstalled host "broken". The
#      extension dependencies were reported missing because the probe
#      checked a hardcoded list (dcg, pueue, pueued) instead of the
#      install marker, which lists what was actually installed. After an
#      uninstall the marker is gone and every name in the hardcoded list
#      reads as "missing" — the uninstall working perfectly, reported as
#      a defect.
#
# The teardown is run against fake `sudo`, `tailscale`, `magpie` and
# `systemctl` on PATH, so no real service, package or agent is touched.
#
# Usage: scripts/test-uninstall.sh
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
    echo "       want: $want"
    echo "       got:  $got"
  fi
}

check_contains() {
  local label="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*)
      pass=$((pass + 1))
      echo "  ok   $label"
      ;;
    *)
      fail=$((fail + 1))
      echo "  FAIL $label"
      echo "       expected to contain: $needle"
      echo "       got: $(printf '%s' "$haystack" | tr '\n' '|')"
      ;;
  esac
}

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# --- the fake environment ------------------------------------------------
#
# A fake sudo that records its arguments, so a test can assert that the
# teardown asked apt to purge the package.
mkdir -p "$work/bin" "$work/home"
cat > "$work/bin/sudo" << EOF
#!/bin/sh
echo "sudo \$*" >> "$work/sudo.log"
# Only commands the test faked may run; anything else is recorded and
# reported as successful without executing, so a test can never run a
# real apt-get/systemctl/rm through this shim.
case "\$1" in
  apt-get|systemctl|tailscale|magpie|dcg|pueue)
    if [ -x "$work/bin/\$1" ]; then
      cmd="\$1"
      shift
      exec "$work/bin/\$cmd" "\$@"
    fi
    ;;
esac
exit 0
EOF
chmod +x "$work/bin/sudo"

# A fake apt-get that behaves like apt for the calls the teardown makes.
cat > "$work/bin/apt-get" << EOF
#!/bin/sh
echo "apt-get \$*" >> "$work/apt.log"
if [ "\$1" = "purge" ]; then
  # Pretend the package was removed.
  rm -f "$work/home/.fake-tailscale-package"
  exit 0
fi
exit 0
EOF
chmod +x "$work/bin/apt-get"

cat > "$work/bin/tailscale" << 'EOF'
#!/bin/sh
echo "tailscale $*" >> "$TS_LOG"
case "$1" in
  logout) exit 0 ;;
  version) echo "1.104.7" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$work/bin/tailscale"

cat > "$work/bin/magpie" << 'EOF'
#!/bin/sh
case "$1" in
  --version) echo "magpie 0.1.4337" ;;
  daemon)
    case "$2" in
      status) echo "magpie.service active" ;;
      uninstall) exit 0 ;;
    esac
    ;;
  uninstall) exit 0 ;;
  ls) exit 0 ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$work/bin/magpie"

cat > "$work/bin/systemctl" << 'EOF'
#!/bin/sh
case "$1" in
  --user) shift ;;
  list-unit-files) echo "magpie.service enabled"; exit 0 ;;
  is-active) exit 0 ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$work/bin/systemctl"

export PATH="$work/bin:$PATH"
export TS_LOG="$work/ts.log"
export HOME="$work/home"

run_teardown() {
  # HOME is already set to the fake home.
  bash "$DIR/scripts/teardown.sh" "$@" 2>&1
}

# --- 1. the teardown purges the Tailscale package it installed ------------
echo "--- the teardown removes the Tailscale package the deploy installed"
rm -f "$work/sudo.log" "$work/apt.log"
: > "$work/ts.log"
touch "$HOME/.rb-installed-tailscale"
# The fake package, and the apt files the installer adds.
touch "$work/home/.fake-tailscale-package"

out="$(run_teardown)"

check_contains "the teardown purges the tailscale package" \
  "apt-get purge" "$(cat "$work/apt.log" 2>/dev/null)"
check_contains "the purge names the tailscale package" \
  "tailscale" "$(cat "$work/apt.log" 2>/dev/null)"
check_contains "the teardown removes the apt repository file" \
  "rm -f /etc/apt/sources.list.d/tailscale.list" "$(cat "$work/sudo.log" 2>/dev/null)"
check_contains "the teardown removes the apt keyring" \
  "rm -f /usr/share/keyrings/tailscale-archive-keyring.gpg" "$(cat "$work/sudo.log" 2>/dev/null)"
check "the teardown reports the purge" "yes" \
  "$(case "$out" in *"purged the Tailscale package"*) echo yes ;; *) echo no ;; esac)"
check "the Tailscale install marker is gone" "absent" \
  "$([ -f "$HOME/.rb-installed-tailscale" ] && echo present || echo absent)"

# --- 2. the teardown leaves a host it did not install Tailscale on --------
echo
echo "--- the teardown leaves Tailscale alone when the deploy did not install it"
rm -f "$work/sudo.log" "$work/apt.log"
: > "$work/ts.log"
rm -f "$HOME/.rb-installed-tailscale"

out="$(run_teardown)"

check "no apt purge is attempted" "0" \
  "$(grep -c 'apt-get' "$work/apt.log" 2>/dev/null || echo 0)"
check_contains "the teardown says it is leaving Tailscale alone" \
  "not installed by the deploy" "$out"

# --- 3. --keep-tailscale leaves everything -------------------------------
echo
echo "--- --keep-tailscale keeps the whole install"
rm -f "$work/sudo.log" "$work/apt.log"
touch "$HOME/.rb-installed-tailscale"

out="$(run_teardown --keep-tailscale)"

check "no apt purge is attempted" "0" \
  "$(grep -c 'apt-get' "$work/apt.log" 2>/dev/null || echo 0)"
check "the install marker survives" "present" \
  "$([ -f "$HOME/.rb-installed-tailscale" ] && echo present || echo absent)"

# --- 4. the probe reads the install marker, not a hardcoded list ---------
echo
echo "--- the probe reads the extension dependencies from the install marker"
probe_state() {
  # Run the probe with a fake PATH and the fake home. The PATH is
  # restricted to the fake bin and the system directories, so a binary the
  # machine really has (the developer running the test has a pueue in
  # ~/.local/bin) cannot answer for one the fake home does not have.
  ( export PATH="$work/bin:/usr/bin:/bin"; export HOME="$work/home"
    bash "$DIR/scripts/component-state.sh" 2>&1 )
}

rm -f "$HOME/.rb-installed-ext-deps"
# No marker, no binaries: the uninstalled state. It must not be "broken".
state="$(probe_state | grep '^ext-deps=' | head -1)"
check "a host with no install marker is absent, not broken" "ext-deps=absent" \
  "${state%% (*}"

# With a marker listing two dependencies, both present: installed.
cat > "$work/bin/dcg" << 'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$work/bin/dcg"
cat > "$work/bin/pueue" << 'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$work/bin/pueue"
printf 'dcg\npueue\n' > "$HOME/.rb-installed-ext-deps"

state="$(probe_state | grep '^ext-deps=' | head -1)"
check "a marker with every dependency present is installed" "ext-deps=installed" \
  "${state%% (*}"

# With a marker listing two dependencies and one missing: broken, and the
# missing one is named.
printf 'dcg\npueue\npueued\n' > "$HOME/.rb-installed-ext-deps"
rm -f "$work/bin/pueue"

state="$(probe_state | grep '^ext-deps=' | head -1)"
check "a marker with a missing dependency is broken" "ext-deps=broken" \
  "${state%% (*}"
check_contains "the missing dependency is named" "pueued" "$state"

# The probe must not hardcode the list: a dependency the marker names and
# the probe has never heard of is still checked.
rm -f "$HOME/.rb-installed-ext-deps"
printf 'dcg\nsomefuturedep\n' > "$HOME/.rb-installed-ext-deps"
state="$(probe_state | grep '^ext-deps=' | head -1)"
check_contains "a dependency the probe never heard of is still checked" \
  "somefuturedep" "$state"

# --- 5. --dry-run does not run the package manager ------------------------
#
# The pi package is removed by calling bun/npm/pnpm directly, not through
# the dry-run-aware remove() helper, so this is the one place a dry run
# could still uninstall something.
echo "--- --dry-run does not uninstall the pi package"
cat > "$work/bin/bun" << EOF
#!/bin/sh
echo "bun \$*" >> "$work/bun.log"
exit 0
EOF
chmod +x "$work/bin/bun"
rm -f "$work/bun.log"
printf 'bun\n' > "$HOME/.rb-installed-pi"

out="$(run_teardown --dry-run)"

check "the package manager is not run under --dry-run" "no" \
  "$([ -s "$work/bun.log" ] && echo yes || echo no)"
check_contains "the dry run says it would remove the pi package" \
  "would remove the global pi package (bun)" "$out"
check "the pi install marker survives --dry-run" "present" \
  "$([ -f "$HOME/.rb-installed-pi" ] && echo present || echo absent)"
rm -f "$HOME/.rb-installed-pi" "$work/bin/bun"

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass check(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) check(s) failed" >&2
exit 1
