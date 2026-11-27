#!/usr/bin/env bash
# test-pack-agent-browser-node.sh - the agent-browser pack's node >= 24 rule.
#
# The pack's launcher needs node >= 24 and a stock InstaBox target has v22, so
# install.sh must use the host's node when it is new enough and otherwise fetch
# the pinned build, verify its digest, and wrap the CLI around it. Every tool
# it calls is a stub here: no network, no npm, no chromium.
#
# Usage: scripts/test-pack-agent-browser-node.sh
set -uo pipefail

KIT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALL="$KIT/scripts/packs/agent-browser/install.sh"
passed=0
failed=0
check() {
  local desc="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    printf '  ok   %s\n' "$desc"
    passed=$((passed + 1))
  else
    printf '  FAIL %s\n       want: %s\n       got:  %s\n' "$desc" "$want" "$got"
    failed=$((failed + 1))
  fi
}

# --- a target-shaped home ---------------------------------------------------
# HOME carries the config/state the pack writes; PATH starts with the stubs and
# nothing else, so a missing stub is a missing command rather than the real one.
make_home() {  # $1 = home dir, $2 = node major (0 = no node at all)
  local home="$1" major="$2" bin="$1/bin"
  mkdir -p "$bin" "$home/.local/share" "$home/.local/bin"
  cat > "$bin/curl" <<'CURL'
#!/usr/bin/env bash
# Stands in for the network: whatever it is asked to fetch is replaced by the
# tarball named in RB_FAKE_NODE_TARBALL, and a call is recorded.
echo called >> "${RB_FAKE_HOME}/curl.log"
out=""
while [ $# -gt 0 ]; do
  [ "$1" = "-o" ] && { out="$2"; shift 2; continue; }
  shift
done
cp "${RB_FAKE_NODE_TARBALL:-/dev/null}" "$out"
CURL
  cat > "$bin/npm" <<'NPM'
#!/usr/bin/env bash
# Answers only what install.sh asks: the prefix, the global install.
if [ "$1" = "prefix" ]; then
  echo "${RB_FAKE_NPM_PREFIX}"
  exit 0
fi
if [ "$1" = "install" ]; then
  mkdir -p "${RB_FAKE_NPM_PREFIX}/bin"
  cat > "${RB_FAKE_NPM_PREFIX}/bin/agent-browser" <<'CLI'
#!/usr/bin/env bash
# The launcher: install.sh calls it for `install` and for `--version`.
case "${1:-}" in
  --version) echo "agent-browser 0.36.0" ;;
  install)   exit 0 ;;
  *)         exit 0 ;;
esac
CLI
  chmod +x "${RB_FAKE_NPM_PREFIX}/bin/agent-browser"
  exit 0
fi
exit 0
NPM
  if [ "$major" -gt 0 ]; then
    cat > "$bin/node" <<EOF
#!/usr/bin/env bash
case "\$1" in
  -p) echo "$major" ;;
  --version) echo "v${major}.0.0" ;;
  *) echo "$major" ;;
esac
EOF
  else
    # "No node at all" has to survive /usr/bin and /bin being on PATH: a real
    # node there would otherwise decide the case. This stub is found first and
    # cannot run, so the pack sees a host with no usable node.
    cat > "$bin/node" <<'NODE'
#!/usr/bin/env bash
exit 127
NODE
  fi
  for tool in sha256sum tar uname mktemp id cat grep awk sed chmod mkdir rm cp mv ln printf; do
    command -v "$tool" >/dev/null 2>&1 || true
  done
  chmod +x "$bin/curl" "$bin/npm"
  chmod +x "$bin/node"
  # npm's global prefix is the fake one; make it writable so the install takes
  # the user prefix path rather than asking for passwordless sudo.
  mkdir -p "$home/.npm-global/lib/node_modules"
}

# The tarball the fake curl hands over: one directory of node's shape, so the
# unpack step has something to find.
make_tarball() {  # $1 = file
  local stage
  stage="$(mktemp -d)"
  mkdir -p "$stage/node-v24.22.3-linux-x64/bin"
  printf '#!/usr/bin/env bash\necho v24.22.3\n' > "$stage/node-v24.22.3-linux-x64/bin/node"
  chmod +x "$stage/node-v24.22.3-linux-x64/bin/node"
  tar -czf "$1" -C "$stage" node-v24.22.3-linux-x64
  rm -rf "$stage"
}

# A runtime install.sh accepts as already unpacked, so the private-node path
# can be exercised without a network or a digest match.
seed_node_runtime() {  # $1 = home
  local d="$1/.local/share/agent-browser/node-v24.22.3-linux-x64"
  mkdir -p "$d/bin"
  printf '#!/usr/bin/env bash\necho v24.22.3\n' > "$d/bin/node"
  chmod +x "$d/bin/node"
}

run_install() {  # $1 = home, $2 = major, $3 = tarball; echoes rc, keeps $home/out.log
  local home="$1" major="$2" tarball="$3"
  make_home "$home" "$major"
  make_tarball "$tarball"
  env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin" \
      RB_FAKE_HOME="$home" RB_FAKE_NODE_TARBALL="$tarball" \
      RB_FAKE_NPM_PREFIX="$home/.npm-global" \
      bash "$INSTALL" 0.36.0 > "$home/out.log" 2>&1
  echo $?
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# 1. the host already has a new enough node: nothing is downloaded.
home="$WORK/newnode"
rc="$(run_install "$home" 24 "$WORK/a.tar.gz")"
check "a host node >= 24 installs without a download" "0" "$rc"
check "no fetch is attempted when the host node qualifies" "0" \
  "$([ -f "$home/curl.log" ] && echo 1 || echo 0)"
check "the CLI is linked, not wrapped, when the host node qualifies" "1" \
  "$([ -L "$home/.local/bin/agent-browser" ] && echo 1 || echo 0)"

# 2. the host node is too old: the pinned tarball is fetched and verified.
#    The stub tarball does not match the pin, so this must fail closed.
home="$WORK/oldnode"
rc="$(run_install "$home" 22 "$WORK/b.tar.gz")"
check "an old host node is refused when the tarball is not the pin" "1" "$rc"
check "the refusal names the digest, not a missing node" "1" \
  "$(grep -c 'digest' "$home/out.log" 2>/dev/null || true)"
check "no CLI is linked when the runtime is refused" "0" \
  "$([ -e "$home/.local/bin/agent-browser" ] && echo 1 || echo 0)"
check "the refused runtime is not left behind" "0" \
  "$([ -d "$home/.local/share/agent-browser" ] && echo 1 || echo 0)"

# 3. no node at all takes the same path.
home="$WORK/nonode"
rc="$(run_install "$home" 0 "$WORK/c.tar.gz")"
check "a host without node takes the pinned build too" "1" "$rc"
check "the fetch was attempted" "1" \
  "$([ -f "$home/curl.log" ] && echo 1 || echo 0)"

# 4. a host without a new enough node but with the pack's runtime already
#    unpacked: no download, and the CLI becomes a wrapper around it.
home="$WORK/seeded"
make_home "$home" 22
seed_node_runtime "$home"
make_tarball "$WORK/d.tar.gz"
env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin" \
    RB_FAKE_HOME="$home" RB_FAKE_NODE_TARBALL="$WORK/d.tar.gz" \
    RB_FAKE_NPM_PREFIX="$home/.npm-global" \
    bash "$INSTALL" 0.36.0 > "$home/out.log" 2>&1
rc=$?
check "a seeded pack runtime installs without a download" "0" "$rc"
check "no fetch is attempted with the runtime present" "0" \
  "$([ -f "$home/curl.log" ] && echo 1 || echo 0)"
check "the CLI is a wrapper, not a symlink, with the pack runtime" "1" \
  "$([ -f "$home/.local/bin/agent-browser" ] && [ ! -L "$home/.local/bin/agent-browser" ] && echo 1 || echo 0)"
check "the wrapper names the launcher it execs" "1" \
  "$(grep -c "exec \"$home/.npm-global/bin/agent-browser\"" "$home/.local/bin/agent-browser" 2>/dev/null || true)"

# 5. the same install after a host-node install left a symlink at the CLI
#    path. Writing the wrapper through that link would replace the real
#    launcher with a wrapper that execs itself, so the link must go first.
home="$WORK/relink"
make_home "$home" 22
seed_node_runtime "$home"
make_tarball "$WORK/e.tar.gz"
mkdir -p "$home/.npm-global/bin" "$home/.local/bin"
printf '#!/usr/bin/env bash\necho "agent-browser 0.36.0"\n' > "$home/.npm-global/bin/agent-browser"
chmod +x "$home/.npm-global/bin/agent-browser"
ln -s "$home/.npm-global/bin/agent-browser" "$home/.local/bin/agent-browser"
env -i HOME="$home" PATH="$home/bin:/usr/bin:/bin" \
    RB_FAKE_HOME="$home" RB_FAKE_NODE_TARBALL="$WORK/e.tar.gz" \
    RB_FAKE_NPM_PREFIX="$home/.npm-global" \
    bash "$INSTALL" 0.36.0 > "$home/out.log" 2>&1
rc=$?
check "re-installing over a symlinked CLI still succeeds" "0" "$rc"
check "the CLI is a regular wrapper afterwards, not the old link" "1" \
  "$([ -f "$home/.local/bin/agent-browser" ] && [ ! -L "$home/.local/bin/agent-browser" ] && echo 1 || echo 0)"
check "the real launcher was not overwritten by the wrapper" "1" \
  "$(grep -c 'agent-browser 0.36.0' "$home/.npm-global/bin/agent-browser" 2>/dev/null || true)"

# 6. a pack install must be pinned.
out="$(cd "$WORK" && env -i HOME="$WORK/pin" PATH=/usr/bin:/bin bash "$INSTALL" 2>&1)"
rc=$?
check "an unpinned pack version fails" "1" "$rc"
case "$out" in
  *"must be pinned"*) pin_msg=1 ;;
  *) pin_msg=0 ;;
esac
check "the unpinned failure says why" "1" "$pin_msg"

echo ""
echo "passed: $passed  failed: $failed"
[ "$failed" -eq 0 ] || exit 1
