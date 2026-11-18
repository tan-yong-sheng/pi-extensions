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
# fails, and asserts that the deploy reports the failure.
#
# Usage: scripts/test-deploy-failure.sh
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
trap 'rm -rf "$work"' EXIT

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
MAGPIE_GATEWAY_URL = "http://127.0.0.1:1"
TAILSCALE_AUTH_KEY = "dummy"
EOF

# The fake ssh transport. The reachability probe must SUCCEED, or the
# deploy stops before it reaches any component and the component failure
# is never exercised. A script execution must FAIL.
mkdir -p "$work/bin"
cat > "$work/bin/ssh" << 'EOF'
#!/bin/sh
# `ssh host 'bash /tmp/script.sh'` — the fake runs the script and fails.
# A plain command succeeds, so the reachability probe passes and the
# deploy proceeds to the components. The remote-home probe is answered
# with a path, so the deploy gets as far as the component scripts.
script=""
last=""
for a in "$@"; do
  last="$a"
  case "$a" in
    bash\ *) script="${a#bash }" ;;
  esac
done
if [ -n "$script" ] && [ -f "$script" ]; then
  bash "$script" >/dev/null 2>&1
  exit 1
fi
case "$last" in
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

out="$(cd "$DIR" && \
  XDG_CONFIG_HOME="$work" \
  PATH="$work/bin:$(dirname "$REAL_PYTHON"):/usr/bin:/bin" \
  timeout 120 ./deploy.sh fake-host 2>&1)"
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
