#!/usr/bin/env bash
# test-deploy-export.sh — a [control] value declared in config.toml must
# reach the remote side of a deploy, byte for byte.
#
# The failure this file exists to prevent: deploy.sh exports the [control]
# keys the remote components consume — the gateway key and the Tailscale
# auth key are staged as /tmp/.gw_key and /tmp/.ts_key, and the gateway URL
# is passed to provider.sh. A key that is declared in the file but never
# exported (or exported empty) fails silently on the remote: the staged
# files are empty, the provider registers against the wrong gateway, and
# the target silently stays off the tailnet. The config parser's own tests
# cannot see this — the value has to cross the transport to matter.
#
# The test drives the real deploy.sh against a fake SSH target that
# succeeds everywhere, records every remote command and every staged
# secret, and asserts the declared values arrived unchanged. It also pins
# the staging contract: a secret travels on stdin, never on the remote
# command line where `ps` would show it.
#
# Usage: scripts/test-deploy-export.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# `timeout` is GNU coreutils and is absent on a stock macOS. Resolve it
# once and fail loudly: without it the deploy run below exits 127, which
# would masquerade as a deploy failure.
TIMEOUT_BIN="$(command -v timeout || true)"
if [ -z "$TIMEOUT_BIN" ]; then
  echo "FAIL: 'timeout' not found (GNU coreutils); install coreutils or run on Linux" >&2
  exit 1
fi

# The deploy reads the config with python3's tomllib, which needs Python
# 3.11 or newer.
REAL_PYTHON="$(command -v python3 || true)"
if [ -z "$REAL_PYTHON" ]; then
  echo "FAIL: python3 is not on PATH; the deploy cannot be driven" >&2
  exit 1
fi
if ! "$REAL_PYTHON" -c 'import tomllib' 2>/dev/null; then
  echo "FAIL: $REAL_PYTHON cannot read TOML (needs Python 3.11+)." >&2
  echo "      The deploy needs tomllib to load the config, so this test" >&2
  echo "      cannot exercise the export path without it." >&2
  exit 1
fi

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
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# Sentinel values: distinctive enough that a pass cannot come from a
# default, a placeholder, or a file left by an earlier run.
GW_KEY="gwk-export-test-7f3a9c"
TS_KEY="tsk-export-test-2b8d1e"
# A tailnet gateway, not a loopback one: the loopback form is rewritten to
# the hub's tailnet address (or refused) before any component runs, so the
# value provider.sh receives would not be the one declared here.
GW_URL="http://100.64.0.77:3425"

SSH_LOG="$work/ssh.log"
SCP_LOG="$work/scp.log"
REMOTE_FS="$work/remote-fs"
mkdir -p "$work/remote-agent-bootstrap" "$work/bin" "$REMOTE_FS/tmp"
: > "$SSH_LOG"; : > "$SCP_LOG"

# A config the kit can load. The credentials are sentinels: nothing here
# reaches a network, because the fake transport answers every call.
cat > "$work/remote-agent-bootstrap/config.toml" << EOF
# remote-agent-bootstrap: managed — do not edit
[accounts.test]
instabox_api_key = "{{SECRET_ob0jguvm}}"
# remote-agent-bootstrap: end

[control]
MAGPIE_GATEWAY_KEY = "$GW_KEY"
MAGPIE_GATEWAY_URL = "$GW_URL"
TAILSCALE_AUTH_KEY = "$TS_KEY"
EOF

# The deploy resolves a bare host name through ssh_config; without this
# fixture 'fake-host' is not an SSH host and transport_resolve fails
# before any component runs.
cat > "$work/remote-agent-bootstrap/ssh_config" << 'EOF'
Host fake-host
    HostName fake-host
    User test
EOF

# The fake ssh transport. Every call succeeds — this test is about what
# the deploy SENDS, not about what the components do with it — but the
# fake records the command line and captures staged secrets, so the
# assertions below read the same bytes the remote would have received.
cat > "$work/bin/ssh" << 'EOF'
#!/bin/sh
# Record every remote command, one line per invocation.
[ -n "${SSH_LOG:-}" ] && printf '%s\n' "$*" >> "$SSH_LOG"

# The remote-home probe must answer with a path, or the deploy stops
# before it reaches any component.
last=""
for a in "$@"; do last="$a"; done
case "$last" in
  *'printf %s "$HOME"'*) printf '%s' '/data/home'; exit 0 ;;
esac

# A staged secret arrives as `umask 077; rm -f <path> && cat > <path>`
# with the value on stdin (stage_secret in deploy.sh). Capture it under
# REMOTE_FS so the test can read what actually landed on the "remote".
# This is the only transport_run call that carries stdin; every other
# command exits below without reading it, so nothing can block.
case "$*" in
  *"cat > /tmp/"*)
    path="${*##*cat > }"
    out="${REMOTE_FS:?REMOTE_FS is not set}/${path}"
    mkdir -p "$(dirname "$out")"
    cat > "$out"
    exit 0
    ;;
esac

exit 0
EOF
chmod +x "$work/bin/ssh"

# The fake scp transport. It copies nothing — the fake ssh never executes
# the scripts it is handed — but it logs SRC and DST so the test can
# correlate a component script (scripts/provider.sh) with the random remote
# path it was staged to, and then find that path in the ssh log.
cat > "$work/bin/scp" << 'EOF'
#!/bin/sh
src=""
dst=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -F|-P|-o) skip=1; continue ;;
    -*) continue ;;
  esac
  src="$dst"; dst="$a"
done
[ -n "${SCP_LOG:-}" ] && printf '%s\t%s\n' "$src" "$dst" >> "$SCP_LOG"
exit 0
EOF
chmod +x "$work/bin/scp"

# The control machine must have magpie and t3 on PATH, or the deploy stops
# before it reaches any component.
cat > "$work/bin/magpie" << 'EOF'
#!/bin/sh
exit 0
EOF
cat > "$work/bin/t3" << 'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$work/bin/magpie" "$work/bin/t3"

# The deploy's own environment must not decide the values under test.
# ADR-009 decision 5 makes an already-exported control variable win over
# the file, so a developer who exports MAGPIE_GATEWAY_KEY (or leaves
# CONFIG_FILE pointing at their own config) would silently make this test
# compare THEIR values against the sentinels - it would fail on a
# correct deploy and pass on a broken one. The run below clears all four
# for the child, so the file is the only source of truth.

# transport_resolve re-checks whether a bare name is an InstaBox machine on
# every call, and that check is an HTTPS request to the real API
# (lib/api.sh, IB_API_URL). A fake curl that refuses instantly keeps the
# run hermetic: without it the request either fails fast or stalls until
# the deploy's timeout kills it, which made this test flaky.
cat > "$work/bin/curl" << 'EOF'
#!/bin/sh
exit 7
EOF
chmod +x "$work/bin/curl"

out="$(cd "$DIR" && \
  env -u MAGPIE_GATEWAY_KEY -u MAGPIE_GATEWAY_URL -u TAILSCALE_AUTH_KEY \
      -u CONFIG_FILE \
  XDG_CONFIG_HOME="$work" \
  SSH_CONFIG_FILE="$work/remote-agent-bootstrap/ssh_config" \
  SSH_LOG="$SSH_LOG" SCP_LOG="$SCP_LOG" REMOTE_FS="$REMOTE_FS" \
  PI_AGENT_DIR="$DIR/.." \
  INSTABOX_API_URL="http://127.0.0.1:1" \
  PATH="$work/bin:$PATH" \
  "$TIMEOUT_BIN" 120 ./deploy.sh --skip-preflight --no-open fake-host 2>&1)"
rc=$?

check "the deploy succeeds against the fake target" "0" "$rc"
case "$out" in
  *"[OK] fake-host deployed"*) check "the deploy reports the host deployed" "yes" "yes" ;;
  *) check "the deploy reports the host deployed" "yes" "no" ;;
esac

# The staged secrets: byte for byte, because a trailing newline or a
# truncated value is exactly the corruption this test exists to catch.
if printf '%s' "$GW_KEY" | cmp -s - "$REMOTE_FS/tmp/.gw_key" 2>/dev/null; then
  check "the gateway key reaches the remote staged file" "yes" "yes"
else
  check "the gateway key reaches the remote staged file" "yes" "no"
fi
if printf '%s' "$TS_KEY" | cmp -s - "$REMOTE_FS/tmp/.ts_key" 2>/dev/null; then
  check "the Tailscale auth key reaches the remote staged file" "yes" "yes"
else
  check "the Tailscale auth key reaches the remote staged file" "yes" "no"
fi

# The staging contract: a secret travels on stdin, never on the remote
# command line where `ps` on the target would show it.
case "$(cat "$SSH_LOG")" in
  *"$GW_KEY"*|*"$TS_KEY"*) check "no secret appears on a remote command line" "no" "yes" ;;
  *) check "no secret appears on a remote command line" "no" "no" ;;
esac

# The gateway URL is the one [control] value that is not staged as a file:
# deploy.sh passes it to provider.sh as an argument. Correlate the scp
# record (which script went to which random remote path) with the ssh
# record (which remote path ran with which arguments) and assert the
# declared URL is in provider.sh's invocation.
prov_dst="$(awk -F'\t' '$1 ~ /scripts\/provider\.sh$/ {print $2; exit}' "$SCP_LOG")"
prov_base="${prov_dst##*/}"
prov_line=""
[ -n "$prov_base" ] && prov_line="$(grep -F -- "$prov_base" "$SSH_LOG" | head -1 || true)"
if [ -n "$prov_line" ]; then
  check "provider.sh runs on the remote" "yes" "yes"
else
  check "provider.sh runs on the remote" "yes" "no"
fi
case "$prov_line" in
  *"$GW_URL"*) check "the gateway URL reaches provider.sh" "yes" "yes" ;;
  *) check "the gateway URL reaches provider.sh" "yes" "no" ;;
esac

if [ "${VERBOSE:-0}" = "1" ]; then
  echo "--- deploy output ---"
  printf '%s\n' "$out"
  echo "--------------------"
  echo "--- ssh log ---"
  cat "$SSH_LOG"
  echo "--------------"
  echo "--- scp log ---"
  cat "$SCP_LOG"
  echo "--------------"
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
