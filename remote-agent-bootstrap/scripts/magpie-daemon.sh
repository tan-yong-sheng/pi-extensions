#!/usr/bin/env bash
# Install the Magpie web daemon as a systemd user service on the target.
#
# Usage: magpie-daemon.sh [flags]     (default: --web --lan)
#
# Run on the target by deploy.sh.
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
FLAGS="${1:---web --lan}"

if ! command -v magpie >/dev/null 2>&1; then
  echo "    [!] magpie is not on PATH; cannot install the daemon" >&2
  exit 1
fi

# Lingering lets the user services run without a login session. The marker
# records that the deploy is what turned it on, so the teardown can put it
# back; a host that already lingered keeps lingering after an uninstall.
if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo unknown)" != "yes" ]; then
  if linger_err="$(sudo loginctl enable-linger "$USER" 2>&1)"; then
    : > "$HOME/.rb-enabled-linger"
  else
    echo "    [WARN] could not enable lingering; user services stop at logout: ${linger_err:-unknown error}" >&2
  fi
fi

# pipefail: `| tail -3` alone reports tail's status, so a failing install
# would look like a success. install and restart are fatal — they are the
# component; status only prints what it finds, so its failure is a warning.
if ! ( set -o pipefail; magpie daemon install $FLAGS 2>&1 | tail -3 ); then
  echo "    [!] magpie daemon install failed" >&2
  exit 1
fi
if ! ( set -o pipefail; magpie daemon restart 2>&1 | tail -3 ); then
  echo "    [!] magpie daemon restart failed" >&2
  exit 1
fi
if ! ( set -o pipefail; magpie daemon status 2>&1 | tail -5 ); then
  echo "    [!] magpie daemon status failed" >&2
fi
