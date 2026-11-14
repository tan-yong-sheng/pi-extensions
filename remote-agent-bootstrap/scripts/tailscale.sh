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
  #
  # "Connected" means the host has a tailnet IP. `tailscale ip -4` prints
  # one only when the host is logged in, and prints nothing with a non-zero
  # status when it is not. `tailscale status` is not the test: it exits 0
  # even when the host is logged out, so its exit status says nothing.
  if tailscale ip -4 >/dev/null 2>&1; then
    echo "    [OK] tailscale already logged in"
  else
    ts_login_ok=false
    for attempt in 1 2; do
      [ "$attempt" -gt 1 ] && echo "    [*] retrying tailscale login..."
      set +e
      sudo tailscale up --auth-key="$(cat /tmp/.ts_key)" > /tmp/.ts_login_out 2>&1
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
    echo "    [OK] tailscale logged in"
  fi
  rm -f /tmp/.ts_key
else
  echo "    [!] No TAILSCALE_AUTH_KEY; run 'sudo tailscale up' manually if needed"
fi
