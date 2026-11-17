#!/usr/bin/env bash
# test-tailscale.sh — behavioural tests for scripts/tailscale.sh.
#
# The failure this file exists to prevent: the login step piped its output to
# `tail -3` and ended with `|| true`, so the pipeline's status was tail's
# success, not tailscale's. A failed login was invisible, the deploy printed
# "[OK] deployed", and the host sat at "Logged out". Observed on a live
# sandbox during the 2026-11-14 test.
#
# The script is run against a fake `tailscale` and a fake `sudo` on PATH, so
# no real login and no real service is involved.
#
# Usage: scripts/test-tailscale.sh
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

work="$(mktemp -d)"
trap 'rm -rf "$work" /tmp/.ts_key' EXIT

mkdir -p "$work/bin" "$work/home"

cat > "$work/bin/sudo" << 'EOF'
#!/bin/sh
exec "$@"
EOF
chmod +x "$work/bin/sudo"

# The fake tailscale models the calls the script makes:
#   tailscale status --json  the control plane's answer about this node
#   tailscale ip -4           the cached address (prints one even when the
#                             node is gone from the control plane)
#   tailscale up              the login
#
# The state is one of: online (the control plane has the node),
# loggedout (no address at all), or stale (an address, but the control plane
# has dropped the node).
write_fake_tailscale() {
  local connected="$1" up_rc="$2"
  cat > "$work/bin/tailscale" << EOF
#!/bin/sh
# The node is online once a login has succeeded. The marker is what the
# fake control plane reads, so a successful "up" makes the node healthy.
marker="$work/.online"
case "\$1" in
  status)
    if [ "$connected" = yes ]; then
      echo '{"Self":{"Online":true,"TailscaleIPs":["100.64.0.1"]}}'
    elif [ -f "\$marker" ]; then
      echo '{"Self":{"Online":true,"TailscaleIPs":["100.64.0.1"]}}'
    else
      case "$connected" in
        stale) echo '{"Self":{"Online":false,"TailscaleIPs":["100.64.0.1"]}}' ;;
        *)     echo '{"Self":{"Online":false,"TailscaleIPs":[]}}' ;;
      esac
    fi
    exit 0
    ;;
  ip)
    case "$connected" in
      yes|stale)
        echo "100.64.0.1"
        exit 0
        ;;
      *)
        echo "no current Tailscale IPs; state: NeedsLogin" >&2
        exit 1
        ;;
    esac
    ;;
  up)
    if [ $up_rc -eq 0 ]; then
      touch "\$marker"
      echo "Success."
      exit 0
    fi
    echo "error: invalid auth key" >&2
    exit $up_rc
    ;;
  *) exit 0 ;;
esac
EOF
  chmod +x "$work/bin/tailscale"
}

run_script() {
  printf 'tskey-fake-key' > /tmp/.ts_key
  # The fake control plane remembers a successful login in a marker file.
  # It is cleared here so each case starts from a known state.
  rm -f "$work/.online"
  HOME="$work/home" PATH="$work/bin:/usr/bin:/bin" RB_TS_ONLINE_WAIT=1 bash "$DIR/scripts/tailscale.sh" 2>&1
}

# --- a failed login must fail the script ----------------------------------
write_fake_tailscale no 1
out="$(run_script)"
rc=$?
check "a failed login exits non-zero" "1" "$rc"
case "$out" in
  *"[FAIL] Tailscale login failed"*) check "the failure is reported" "yes" "yes" ;;
  *) check "the failure is reported" "yes" "no" ;;
esac
case "$out" in
  *"invalid auth key"*) check "the underlying error is shown" "yes" "yes" ;;
  *) check "the underlying error is shown" "yes" "no" ;;
esac
case "$out" in
  *"tskey-fake-key"*) check "the auth key is not printed" "no" "yes" ;;
  *) check "the auth key is not printed" "no" "no" ;;
esac

# --- a successful login succeeds ------------------------------------------
write_fake_tailscale no 0
out="$(run_script)"
rc=$?
check "a successful login exits 0" "0" "$rc"
case "$out" in
  *"[OK] tailscale logged in"*) check "the success is reported" "yes" "yes" ;;
  *) check "the success is reported" "yes" "no" ;;
esac

# --- an already-connected host is left alone ------------------------------
write_fake_tailscale yes 0
out="$(run_script)"
rc=$?
check "an already-connected host exits 0" "0" "$rc"
case "$out" in
  *"already logged in"*) check "the host is not re-authenticated" "yes" "yes" ;;
  *) check "the host is not re-authenticated" "yes" "no" ;;
esac
case "$out" in
  *"invalid auth key"*) check "no login is attempted" "no" "yes" ;;
  *) check "no login is attempted" "no" "no" ;;
esac

# --- a stale node is re-registered, not called healthy ---------------------
#
# The failure this prevents: the step asked `tailscale ip -4` whether the
# host was connected. That command prints the cached address even when the
# control plane has deleted the node, so the deploy said "already logged in"
# and moved on. The boxes then could not reach the gateway and the provider
# step failed with "context deadline exceeded" — a symptom four components
# away from the cause.
write_fake_tailscale stale 0
out="$(run_script)"
rc=$?
check "a stale node exits 0 after re-registering" "0" "$rc"
case "$out" in
  *"stale IP 100.64.0.1"*) check "the stale registration is named" "yes" "yes" ;;
  *) check "the stale registration is named" "yes" "no" ;;
esac
case "$out" in
  *"tailscale logged in and the control plane has the node"*) check "the re-registration is confirmed" "yes" "yes" ;;
  *) check "the re-registration is confirmed" "yes" "no" ;;
esac

# --- a stale node whose login fails must fail the step ---------------------
write_fake_tailscale stale 1
out="$(run_script)"
rc=$?
check "a stale node whose login fails exits non-zero" "1" "$rc"
case "$out" in
  *"[FAIL] Tailscale login failed"*) check "the stale-node failure is reported" "yes" "yes" ;;
  *) check "the stale-node failure is reported" "yes" "no" ;;
esac

# --- a retry happens, and the second attempt can succeed ------------------
#
# The live failure was a transient one: tailscaled was still starting when
# the first login ran. The retry is what makes the step survive it.
cat > "$work/bin/tailscale" << 'EOF'
#!/bin/sh
counter=/tmp/.ts_fake_counter
marker=/tmp/.ts_fake_online
case "$1" in
  status)
    if [ -f "$marker" ]; then
      echo '{"Self":{"Online":true,"TailscaleIPs":[]}}'
    else
      echo '{"Self":{"Online":false,"TailscaleIPs":[]}}'
    fi
    exit 0
    ;;
  ip)
    echo "no current Tailscale IPs" >&2
    exit 1
    ;;
  up)
    n=$(cat "$counter" 2>/dev/null || echo 0)
    n=$((n + 1))
    echo "$n" > "$counter"
    if [ "$n" -lt 2 ]; then
      echo "failed to connect to local log server" >&2
      exit 1
    fi
    touch "$marker"
    echo "Success."
    exit 0
    ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$work/bin/tailscale"
rm -f /tmp/.ts_fake_counter /tmp/.ts_fake_online
out="$(run_script)"
rc=$?
rm -f /tmp/.ts_fake_counter /tmp/.ts_fake_online
check "a transient failure is retried and succeeds" "0" "$rc"
case "$out" in
  *"retrying tailscale login"*) check "the retry is visible" "yes" "yes" ;;
  *) check "the retry is visible" "yes" "no" ;;
esac

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
