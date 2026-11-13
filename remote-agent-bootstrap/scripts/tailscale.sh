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
  # tailscale up echoes its own invocation, including --auth-key. Redact it
  # so the secret never reaches the deploy log.
  sudo tailscale up --auth-key="$(cat /tmp/.ts_key)" 2>&1 \
    | sed -E 's/--auth-key=[^ ]*/--auth-key=***REDACTED***/g' | tail -3 || true
  rm -f /tmp/.ts_key
else
  echo "    [!] No TAILSCALE_AUTH_KEY; run 'sudo tailscale up' manually if needed"
fi
