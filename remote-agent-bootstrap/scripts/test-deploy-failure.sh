#!/usr/bin/env bash
# test-deploy-failure.sh — a failing component must fail the deploy.
#
# The failure this file exists to prevent: `deploy_host` is called from
# `if ! deploy_host "$host"`, and bash suspends `set -e` for every command in
# a function invoked from an `if` condition. A component script that failed
# was therefore ignored, the deploy continued, and it printed
# "[OK] deployed". On a live sandbox the Tailscale login failed, was
# swallowed, and the deploy reported success for a host that was not
# connected.
#
# The test drives deploy.sh against a fake target whose component script
# fails, and asserts that the deploy reports the failure. It also pins two
# flags the deploy got wrong: --skip-preflight must actually bypass the
# preflight, and --dry-run must stage no secret on the live target.
#
# Usage: scripts/test-deploy-failure.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# `timeout` is GNU coreutils and is absent on a stock macOS. Resolve it
# once and fail loudly: without it the deploy run below exits 127, which
# would masquerade as the failure this test asserts on.
TIMEOUT_BIN="$(command -v timeout || true)"
if [ -z "$TIMEOUT_BIN" ]; then
  echo "FAIL: 'timeout' not found (GNU coreutils); install coreutils or run on Linux" >&2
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

# The Python the deploy uses has to be the one that works.
#
# The deploy reads the config with python3's tomllib, which needs Python
# 3.11 or newer. The test restricts PATH below to "$work/bin:/usr/bin:/bin"
# so the fake transport wins, but that PATH is not the whole story: on a
# runner whose /usr/bin/python3 is older than 3.11 (Ubuntu 22.04 ships
# 3.10), the deploy stops at the Python check and never reaches a
# component. The deploy then fails for the wrong reason, and the test's
# "[FAIL]" assertion fails even though the deploy is behaving correctly.
#
# So the restricted PATH keeps the python3 that is actually on PATH now,
# rather than assuming /usr/bin/python3 is new enough.
REAL_PYTHON="$(command -v python3 || true)"
if [ -z "$REAL_PYTHON" ]; then
  echo "FAIL: python3 is not on PATH; the deploy cannot be driven" >&2
  exit 1
fi
if ! "$REAL_PYTHON" -c 'import tomllib' 2>/dev/null; then
  echo "FAIL: $REAL_PYTHON cannot read TOML (needs Python 3.11+)." >&2
  echo "      The deploy needs tomllib to load the config, so this test" >&2
  echo "      cannot exercise a component failure without it." >&2
  exit 1
fi

# A config the kit can load. The credentials are placeholders: nothing here
# reaches a network, because the fake transport fails before that matters.
# config.toml, in the ADR-009 layout, with the kit's marked region.
mkdir -p "$work/remote-agent-bootstrap"
cat > "$work/remote-agent-bootstrap/config.toml" << 'EOF'
# remote-agent-bootstrap: managed — do not edit
[accounts.test]
instabox_api_key = "ibk_dummy"
# remote-agent-bootstrap: end

[control]
MAGPIE_GATEWAY_KEY = "dummy"
# A tailnet gateway, not a loopback one: the loopback form is only correct
# for a single-machine deploy, and the deploy refuses it whenever a remote
# target is in the list and the hub is not on a running tailnet. Whether
# this host happens to be on a tailnet must not decide whether these cases
# reach a component, so the fixture names a tailnet address outright and
# the loopback refusal gets its own case below.
MAGPIE_GATEWAY_URL = "http://100.64.0.1:3425"
TAILSCALE_AUTH_KEY = "dummy"
EOF

# The deploy resolves a bare host name through ssh_config; without this
# fixture 'fake-host' is not an SSH host and transport_resolve fails
# before any component runs.
cat > "$work/remote-agent-bootstrap/ssh_config" << 'EOF'
Host fake-host
    HostName fake-host
    User test
EOF

# The fake ssh transport. The reachability probe must SUCCEED, or the
# deploy stops before it reaches any component and the component failure
# is never exercised. A script execution must FAIL.
mkdir -p "$work/bin"
cat > "$work/bin/ssh" << 'EOF'
#!/bin/sh
# Record the remote command when the caller asks for a transcript: the
# dry-run test asserts that no secret-staging command appears in it.
[ -n "${SSH_LOG:-}" ] && printf '%s\n' "$*" >> "$SSH_LOG"
# `ssh host 'bash /tmp/script.sh'` — ssh_run_script wraps the remote
# script in `bash '<path>' ; rc=$?; rm -f '<path>'; exit $rc`, so the
# last argument always begins with `bash '`. Fail on that: it is how a
# component failure is exercised. A plain command succeeds, so the
# reachability probe passes and the deploy proceeds to the components.
# The remote-home probe is answered with a path, so the deploy gets as
# far as the component scripts.
last=""
for a in "$@"; do
  last="$a"
done
case "$last" in
  "bash '"*) exit 1 ;;
  *'printf %s "$HOME"'*) printf '/data/home'; exit 0 ;;
esac
exit 0
EOF
chmod +x "$work/bin/ssh"

cat > "$work/bin/scp" << 'EOF'
#!/bin/sh
# The last argument is the destination; the one before it is the source.
src=""
for a in "$@"; do
  if [ -f "$a" ]; then src="$a"; fi
done
dst="${!#}"
[ -n "$src" ] && [ -n "$dst" ] && cp "$src" "$dst"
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

# The preflight is bypassed so this run reaches the components: it used to
# stop at a credential rejection (a network round trip against a placeholder
# key), and the component assertions below then passed for the wrong reason
# on any machine where that rejection happened to be the first failure.
out="$(cd "$DIR" && \
  XDG_CONFIG_HOME="$work" \
  SSH_CONFIG_FILE="$work/remote-agent-bootstrap/ssh_config" \
  PATH="$work/bin:$PATH" \
  "$TIMEOUT_BIN" 120 ./deploy.sh --skip-preflight fake-host 2>&1)"
rc=$?

check "a failing component makes the deploy exit non-zero" "1" "$rc"
case "$out" in
  *"[FAIL]"*) check "the failure is reported" "yes" "yes" ;;
  *) check "the failure is reported" "yes" "no" ;;
esac
case "$out" in
  *"deployed"*) check "the deploy does not claim success" "no" "yes" ;;
  *) check "the deploy does not claim success" "no" "no" ;;
esac
case "$out" in
  *"[preflight] checking credentials"*) check "--skip-preflight bypasses the preflight" "no" "yes" ;;
  *) check "--skip-preflight bypasses the preflight" "no" "no" ;;
esac

# A dry run reports and stops; it must not stage a secret on a live target.
# The component loop staged the gateway key and the Tailscale auth key even
# with --dry-run, which is the one change a dry run promises not to make.
# The fake transport records every remote command, so a staged path shows.
ssh_log="$work/ssh-dry.log"
: > "$ssh_log"
out_dry="$(cd "$DIR" && \
  XDG_CONFIG_HOME="$work" \
  SSH_CONFIG_FILE="$work/remote-agent-bootstrap/ssh_config" \
  SSH_LOG="$ssh_log" \
  PATH="$work/bin:$PATH" \
  "$TIMEOUT_BIN" 120 ./deploy.sh --dry-run fake-host 2>&1)"
rc_dry=$?
check "a dry run succeeds without touching the target" "0" "$rc_dry"
case "$out_dry" in
  *"dry-run complete"*) check "a dry run says what it did not do" "yes" "yes" ;;
  *) check "a dry run says what it did not do" "yes" "no" ;;
esac
case "$(cat "$ssh_log")" in
  *"/tmp/.gw_key"*) check "a dry run stages no gateway key" "no" "yes" ;;
  *) check "a dry run stages no gateway key" "no" "no" ;;
esac
case "$(cat "$ssh_log")" in
  *"/tmp/.ts_key"*) check "a dry run stages no Tailscale key" "no" "yes" ;;
  *) check "a dry run stages no Tailscale key" "no" "no" ;;
esac

# The loopback gateway is rewritten to the hub's tailnet address. When the hub
# cannot answer (no tailnet, or the daemon is wedged) the deploy used to continue
# and point a remote machine at its own loopback — reachable nowhere. It must
# stop instead. Simulate that by hiding `tailscale` behind a stub that reports
# no running tailnet, so the case does not depend on the host it runs on.
cat >"$work/bin/tailscale" <<'EOF'
#!/usr/bin/env bash
echo '{"BackendState":"NoState","Self":{"TailscaleIPs":[]}}'
EOF
chmod +x "$work/bin/tailscale"
# Rewrite the fixture's gateway back to loopback for this case only.
sed -i 's|^MAGPIE_GATEWAY_URL = .*|MAGPIE_GATEWAY_URL = "http://127.0.0.1:1"|' \
  "$work/remote-agent-bootstrap/config.toml"

out_loop="$(cd "$DIR" && \
  XDG_CONFIG_HOME="$work" \
  SSH_CONFIG_FILE="$work/remote-agent-bootstrap/ssh_config" \
  PATH="$work/bin:$PATH" \
  "$TIMEOUT_BIN" 120 ./deploy.sh --skip-preflight fake-host 2>&1)"
rc_loop=$?
check "a loopback gateway with no hub tailnet stops the deploy" "1" "$rc_loop"
case "$out_loop" in
  *"is not on a running tailnet"*) check "the loopback refusal says why" "yes" "yes" ;;
  *) check "the loopback refusal says why" "yes" "no" ;;
esac
case "$out_loop" in
  *"deploy is stopped"*) check "the loopback refusal names the fix" "yes" "yes" ;;
  *) check "the loopback refusal names the fix" "yes" "no" ;;
esac
case "$out_loop" in
  *"deployed"*) check "the loopback refusal claims no success" "no" "yes" ;;
  *) check "the loopback refusal claims no success" "no" "no" ;;
esac

if [ "${VERBOSE:-0}" = "1" ]; then
  echo "--- deploy output ---"
  printf '%s\n' "$out"
  echo "--------------------"
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass test(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) test(s) failed" >&2
exit 1
