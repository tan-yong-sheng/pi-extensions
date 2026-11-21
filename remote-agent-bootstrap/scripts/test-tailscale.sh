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

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}" /tmp/.ts_key' EXIT

mkdir -p "$work/bin" "$work/home"

# The fake sudo records a `systemctl restart tailscaled` and never lets the
# real systemctl run. Letting it through would restart the real daemon on
# the machine running the tests.
write_fake_sudo() {
  cat > "$work/bin/sudo" << EOF
#!/bin/sh
case "\$1" in
  systemctl)
    if [ "\$2" = restart ]; then
      echo "restart" >> "$work/.restarts"
      if [ "\$3" = "tailscaled" ] && [ -f "$work/.restart-works" ]; then
        touch "$work/.online"
      fi
      exit 0
    fi
    ;;
esac
# Only faked commands may run; anything else is reported as successful
# without executing, so a test can never run a real systemctl/tailscale
# through this shim.
case "\$1" in
  tailscale)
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
}

write_fake_sudo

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
      echo '{"BackendState":"Running","Self":{"Online":true,"ID":"node-keep","TailscaleIPs":["100.64.0.1"]}}'
    elif [ -f "\$marker" ]; then
      echo '{"BackendState":"Running","Self":{"Online":true,"ID":"node-keep","TailscaleIPs":["100.64.0.1"]}}'
    else
      case "$connected" in
        stale) echo '{"BackendState":"Running","Self":{"Online":false,"ID":"node-keep","TailscaleIPs":["100.64.0.1"]}}' ;;
        *)     echo '{"BackendState":"NeedsLogin","Self":{"Online":false,"ID":"","TailscaleIPs":[]}}' ;;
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
    # A stale node re-registers only with --reset; the real `tailscale up`
    # refuses the stale identity without it, so the fake must too.
    if [ "$connected" = stale ] && ! printf '%s\n' \$* | grep -q -- '--reset'; then
      echo "error: stale node identity; re-registration needs --reset" >&2
      exit 1
    fi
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
  # A restart does not bring this node back: it is a stale registration
  # that only a fresh login fixes.
  rm -f "$work/.restart-works"
  write_fake_sudo
}
#
# Fault A: the daemon is wedged after a suspend/resume cycle. The node is
# still in the control plane — it is logged in, it has an id, but the
# control plane says Online=false. Restarting tailscaled brings it back
# with the SAME id.
#
# This fake models that: "status" reports offline until the daemon has been
# restarted, and the restart is what makes it online again. The node id
# never changes.
write_fake_wedged_tailscale() {
  local restart_rc="$1"
  cat > "$work/bin/tailscale" << EOF
#!/bin/sh
marker="$work/.online"
restarted="$work/.restarted"
case "\$1" in
  status)
    if [ -f "\$marker" ]; then
      echo '{"BackendState":"Running","Self":{"Online":true,"ID":"node-wedged","TailscaleIPs":["100.64.0.1"]}}'
    else
      echo '{"BackendState":"Running","Self":{"Online":false,"ID":"node-wedged","TailscaleIPs":["100.64.0.1"]}}'
    fi
    exit 0
    ;;
  ip)
    echo "100.64.0.1"
    exit 0
    ;;
  up)
    # A registration mints a NEW node id. The test asserts it never
    # happens for a wedged node.
    echo '{"BackendState":"Running","Self":{"Online":true,"ID":"node-RESET","TailscaleIPs":["100.64.0.1"]}}' > "$work/.last-id"
    touch "\$marker"
    echo "Success."
    exit 0
    ;;
  *) exit 0 ;;
esac
EOF
  chmod +x "$work/bin/tailscale"

  # The fake "sudo" records the systemctl restart and, when the restart is
  # supposed to work, makes the node healthy.
  if [ "$restart_rc" -eq 0 ]; then
    touch "$work/.restart-works"
  else
    rm -f "$work/.restart-works"
  fi
  write_fake_sudo
}

# --- the genuinely-stale fake ----------------------------------------------
#
# Fault B: the node is gone from the control plane. The daemon has no login
# to preserve, so only a fresh registration brings a node back — and the
# registration mints a new id.
write_fake_deleted_tailscale() {
  local up_rc="$1"
  cat > "$work/bin/tailscale" << EOF
#!/bin/sh
marker="$work/.online"
case "\$1" in
  status)
    if [ -f "\$marker" ]; then
      echo '{"BackendState":"Running","Self":{"Online":true,"ID":"node-NEW","TailscaleIPs":["100.64.0.1"]}}'
    else
      echo '{"BackendState":"NeedsLogin","Self":{"Online":false,"ID":"","TailscaleIPs":[]}}'
    fi
    exit 0
    ;;
  ip)
    echo "no current Tailscale IPs; state: NeedsLogin" >&2
    exit 1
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

  # A restart does NOT bring a deleted node back.
  rm -f "$work/.restart-works"
  write_fake_sudo
}

# run_script_no_key — run the script with no staged auth key.
run_script_no_key() {
  rm -f /tmp/.ts_key
  HOME="$work/home" PATH="$work/bin:/usr/bin:/bin" RB_TS_ONLINE_WAIT=1 bash "$DIR/scripts/tailscale.sh" 2>&1
}

run_script() {
  printf 'tskey-fake-key' > /tmp/.ts_key
  # The fake control plane remembers a successful login in a marker file.
  # It is cleared here so each case starts from a known state.
  rm -f "$work/.online"
  HOME="$work/home" PATH="$work/bin:/usr/bin:/bin" RB_TS_ONLINE_WAIT=1 RB_TS_FAKE_DIR="$work" bash "$DIR/scripts/tailscale.sh" 2>&1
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
  *"the node has to be registered again"*) check "the stale registration is named" "yes" "yes" ;;
  *) check "the stale registration is named" "yes" "no" ;;
esac
if [ -f "$work/.restarts" ]; then
  check "a stale node is restarted before registration" "1" "$(wc -l < "$work/.restarts" | tr -d ' ')"
else
  check "a stale node is restarted before registration" "1" "0"
fi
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
counter="${RB_TS_FAKE_DIR:-/tmp}/.ts_fake_counter"
marker="${RB_TS_FAKE_DIR:-/tmp}/.ts_fake_online"
case "$1" in
  status)
    if [ -f "$marker" ]; then
      echo '{"BackendState":"Running","Self":{"Online":true,"ID":"node-transient","TailscaleIPs":[]}}'
    else
      echo '{"BackendState":"NeedsLogin","Self":{"Online":false,"ID":"","TailscaleIPs":[]}}'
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
rm -f "$work/.ts_fake_counter" "$work/.ts_fake_online"
out="$(run_script)"
rc=$?
rm -f "$work/.ts_fake_counter" "$work/.ts_fake_online"
check "a transient failure is retried and succeeds" "0" "$rc"
case "$out" in
  *"retrying tailscale login"*) check "the retry is visible" "yes" "yes" ;;
  *) check "the retry is visible" "yes" "no" ;;
esac

# --- a wedged node is recovered by restarting the daemon --------------------
#
# Fault A. The sandbox was suspended and the daemon came back holding a
# stale long-poll: it is still logged in and still in the control plane, but
# the control plane says Online=false. Observed live on work-box-01 after a
# 780-second suspend: the node id stayed n5QEMuRV3j11CNTRL, a peer listed
# it with expired=null and a recent lastSeen, and `sudo systemctl restart
# tailscaled` brought it back online in under a second.
#
# The restart is the repair, and it is the FIRST repair: it needs no auth
# key and it keeps the node's identity.
write_fake_wedged_tailscale 0
rm -f "$work/.online" "$work/.restarts" "$work/.last-id"
out="$(run_script)"
rc=$?
check "a wedged node exits 0 after the daemon restart" "0" "$rc"
case "$out" in
  *"restarting tailscaled"*) check "the daemon is restarted" "yes" "yes" ;;
  *) check "the daemon is restarted" "yes" "no" ;;
esac
case "$out" in
  *"node identity preserved"*) check "the node identity is reported as preserved" "yes" "yes" ;;
  *) check "the node identity is reported as preserved" "yes" "no" ;;
esac
if [ -f "$work/.last-id" ]; then
  check "a wedged node is not re-registered" "yes" "no"
else
  check "a wedged node is not re-registered" "yes" "yes"
fi
check "the daemon was restarted exactly once" "1" "$(wc -l < "$work/.restarts" 2>/dev/null || echo 0 | tr -d ' ')"

# --- a wedged node recovers without any auth key --------------------------
#
# The restart needs no secret. A host the operator has not configured a key
# for must still be able to recover a wedged node, because the wedged node
# is already logged in.
write_fake_wedged_tailscale 0
rm -f "$work/.online" "$work/.restarts" "$work/.last-id"
out="$(run_script_no_key)"
rc=$?
check "a wedged node recovers with no auth key staged" "0" "$rc"
case "$out" in
  *"node identity preserved"*) check "the no-key recovery preserves the identity" "yes" "yes" ;;
  *) check "the no-key recovery preserves the identity" "yes" "no" ;;
esac
case "$out" in
  *"No TAILSCALE_AUTH_KEY"*) check "the no-key path does not claim a missing key" "no" "yes" ;;
  *) check "the no-key path does not claim a missing key" "no" "no" ;;
esac

# --- a wedged node whose restart fails falls through to registration --------
#
# When the restart does not bring the node back, the node is not merely
# wedged: it is gone from the control plane, and only a fresh registration
# can bring one back. The ladder must fall through rather than give up.
write_fake_wedged_tailscale 1
rm -f "$work/.online" "$work/.restarts" "$work/.last-id"
out="$(run_script)"
rc=$?
check "a wedged node whose restart fails still recovers" "0" "$rc"
case "$out" in
  *"restarting tailscaled"*) check "the restart is tried first" "yes" "yes" ;;
  *) check "the restart is tried first" "yes" "no" ;;
esac
case "$out" in
  *"the node has to be registered again"*) check "the fall-through is explained" "yes" "yes" ;;
  *) check "the fall-through is explained" "yes" "no" ;;
esac
case "$out" in
  *"tailscale logged in and the control plane has the node"*) check "the registration then succeeds" "yes" "yes" ;;
  *) check "the registration then succeeds" "yes" "no" ;;
esac

# --- a genuinely deleted node is registered again, with a new id -----------
#
# Fault B. The node is gone from the control plane; the daemon is logged
# out. There is no identity to preserve, so the registration is the repair.
write_fake_deleted_tailscale 0
rm -f "$work/.online" "$work/.restarts"
out="$(run_script)"
rc=$?
check "a deleted node exits 0 after registering" "0" "$rc"
case "$out" in
  *"restarting tailscaled"*) check "a logged-out node is not restarted" "no" "yes" ;;
  *) check "a logged-out node is not restarted" "no" "no" ;;
esac
case "$out" in
  *"tailscale logged in and the control plane has the node"*) check "the registration is confirmed" "yes" "yes" ;;
  *) check "the registration is confirmed" "yes" "no" ;;
esac

# --- a logged-out node with no auth key is reported, not silently skipped --
write_fake_deleted_tailscale 0
rm -f "$work/.online" "$work/.restarts"
out="$(run_script_no_key)"
rc=$?
check "a logged-out node with no auth key exits 0" "0" "$rc"
case "$out" in
  *"No TAILSCALE_AUTH_KEY"*) check "the missing key is reported" "yes" "yes" ;;
  *) check "the missing key is reported" "yes" "no" ;;
esac

# --- a healthy node is never touched ---------------------------------------
#
# The regression that keeps the ladder honest: a healthy node must not be
# restarted and must not be re-authenticated. Re-authenticating changes the
# machine's identity, and a fleet that mints a new node id on every deploy
# is a fleet whose peers keep disappearing.
write_fake_tailscale yes 0
rm -f "$work/.online" "$work/.restarts"
out="$(run_script)"
rc=$?
check "a healthy node exits 0" "0" "$rc"
restarts=0
[ -f "$work/.restarts" ] && restarts="$(wc -l < "$work/.restarts" | tr -d ' ')"
check "a healthy node is not restarted" "0" "$restarts"
case "$out" in
  *"already logged in"*) check "a healthy node is left alone" "yes" "yes" ;;
  *) check "a healthy node is left alone" "yes" "no" ;;
esac

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
