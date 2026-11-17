#!/usr/bin/env bash
# Install Tailscale on the target and, when a key was staged, log in.
#
# Run on the target by deploy.sh. The auth key is read from a staged file
# rather than a command line, so it never shows up in `ps` output.
set -e

if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
  # Mark that the deploy installed Tailscale, so --uninstall knows to remove
  # it. A host that already had Tailscale gets no marker and is left alone.
  touch "$HOME/.rb-installed-tailscale"
fi
if ! systemctl is-active --quiet tailscaled 2>/dev/null; then
  sudo systemctl enable --now tailscaled 2>/dev/null || true
fi
# ts_control_plane_online — true when the control plane considers this node
# connected right now.
#
# `tailscale ip -4` is NOT the test. It prints the node's cached address even
# when the node has been deleted from the control plane, so the deploy called
# a dead node "already logged in" and moved on. Observed live on both fleet
# boxes: `tailscale ip -4` exited 0 and printed 100.120.234.65 while
# `tailscale status --json` said Online=false and the daemon logged
# "PollNetMap: initial fetch failed 404: node not found" every 15 seconds.
#
# The control plane's own answer is the only one that counts. The JSON
# status is asked for; a missing or unparsable answer counts as "not
# online", because the point of this check is to notice trouble early.
#
# Neither jq nor python3 is a declared dependency of the kit, so both are
# tried. The answer is the same either way, so which one runs does not
# matter — only that one of them does.
ts_control_plane_online() {
  local json
  json="$(tailscale status --json 2>/dev/null || true)"
  [ -n "$json" ] || return 1
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$json" | jq -e '.Self.Online == true' >/dev/null 2>&1
    return $?
  fi
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  sys.exit(0 if (d.get("Self") or {}).get("Online") is True else 1)
except Exception:
  sys.exit(1)' 2>/dev/null
    return $?
  fi
  # Neither parser is available. The answer is unknown, and unknown is
  # not online: the next step re-registers, and a login that was not
  # needed is harmless where a login that was needed is not.
  return 1
}

if [ -s /tmp/.ts_key ]; then
  # `tailscale up` echoes its own invocation, including --auth-key. Redact it
  # so the secret never reaches the deploy log.
  #
  # The exit status is read from PIPESTATUS, not from the pipeline. In a
  # pipeline the status is the LAST command's, so `... | tail -3` reports
  # tail's success and hides a failed login. With `|| true` on top, the
  # failure was invisible entirely: the deploy printed "[OK] deployed" while
  # Tailscale was still "Logged out". A failed login must fail the step.
  #
  # The login is retried once. On a fresh install, tailscaled may still be
  # starting when the first attempt runs, and the attempt fails with a
  # transient error even though the key is valid. Observed on a live
  # sandbox: the deploy's attempt left the host logged out, and the same
  # key applied by hand one minute later succeeded.
  #
  # A host that is already logged in needs no login at all: `tailscale up`
  # on an already-connected host would change the machine's identity.
  if ts_control_plane_online; then
    echo "    [OK] tailscale already logged in"
  else
    # The node may be logged out, or it may be a stale registration the
    # control plane has dropped. The two look the same from here, and the
    # same login fixes both, so the step says which one it saw and logs in
    # either way.
    ts_ip="$(tailscale ip -4 2>/dev/null || true)"
    if [ -n "$ts_ip" ]; then
      echo "    [*] tailscale is logged out of the control plane (stale IP $ts_ip); re-registering"
    else
      echo "    [*] tailscale is not logged in; logging in"
    fi
    ts_login_ok=false
    for attempt in 1 2; do
      [ "$attempt" -gt 1 ] && echo "    [*] retrying tailscale login..."
      set +e
      # --reset drops the stale node identity first. Without it, `tailscale
      # up` on a host whose node the control plane has deleted refuses to
      # re-register and the login fails where a fresh registration would
      # have worked.
      sudo tailscale up --reset --auth-key="$(cat /tmp/.ts_key)" > /tmp/.ts_login_out 2>&1
      ts_rc=$?
      set -e
      # Redact the key from the captured output before printing it.
      sed -E 's/--auth-key=[^ ]*/--auth-key=***REDACTED***/g' /tmp/.ts_login_out | tail -3
      if [ "$ts_rc" -eq 0 ]; then
        ts_login_ok=true
        break
      fi
      echo "    [!] tailscale up failed (exit $ts_rc)"
      # Give tailscaled a moment to finish starting before the retry.
      sleep 3
    done
    rm -f /tmp/.ts_login_out
    if [ "$ts_login_ok" != true ]; then
      rm -f /tmp/.ts_key
      echo "    [FAIL] Tailscale login failed. The host is not connected." >&2
      echo "           Run 'sudo tailscale up --auth-key=...' on the host by hand." >&2
      exit 1
    fi
    # The login can succeed while the node is still not in the tailnet. The
    # control plane is asked again, so a login that did not take is a
    # failure of this step rather than a failure discovered three
    # components later as an unreachable gateway.
    #
    # The wait is bounded and short by default: a re-registered node is in
    # the tailnet within a couple of seconds, and a longer wait only
    # delays the failure. The bound is an environment variable so the
    # test can run it without sleeping.
    ts_wait=0
    ts_wait_max="${RB_TS_ONLINE_WAIT:-30}"
    while [ "$ts_wait" -lt "$ts_wait_max" ]; do
      if ts_control_plane_online; then
        ts_login_ok=true
        break
      fi
      ts_wait=$((ts_wait + 3))
      sleep 3
    done
    if [ "$ts_login_ok" != true ]; then
      rm -f /tmp/.ts_key
      echo "    [FAIL] Tailscale logged in but the control plane does not have the node." >&2
      echo "           The node may be expired or removed in the Tailscale admin console." >&2
      exit 1
    fi
    echo "    [OK] tailscale logged in and the control plane has the node"
  fi
  rm -f /tmp/.ts_key
else
  echo "    [!] No TAILSCALE_AUTH_KEY; run 'sudo tailscale up' manually if needed"
fi
