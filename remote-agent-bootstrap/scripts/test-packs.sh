#!/usr/bin/env bash
# test-packs.sh - behavioural tests for lib/packs.sh (ADR-018).
#
# The property under test: the pack loader is a contract, not a convention.
# A manifest that is almost right must fail loudly (unknown key, missing
# install.sh, name that is not the directory, an `after` cycle), a name in
# both pack sources must be an error rather than a silent shadow, and
# `disabled` must never be able to switch off a registry component.
#
# The repo and the operator config are both redirected into a temp dir, so
# the tests never read the real scripts/packs/ or ~/.config.
#
# Usage: scripts/test-packs.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# Redirect both pack sources and the config into the temp dir BEFORE
# sourcing lib/packs.sh: it captures RB_PACKS_REPO_DIR at source time.
export RB_PACKS_REPO_DIR="$work/repo-packs"
export RB_PACKS_REGISTRY="$work/components.tsv"
export CONFIG_DIR="$work/config"
export CONFIG_FILE="$work/config/config.toml"
mkdir -p "$RB_PACKS_REPO_DIR" "$CONFIG_DIR/deploy"

# shellcheck source=lib/packs.sh
source "$DIR/lib/packs.sh"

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

# expect_fail LABEL COMMAND... -- run the command and require a non-zero exit.
expect_fail() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then
    check "$label" "fail" "ok"
  else
    check "$label" "fail" "fail"
  fi
}

# reset_cache - the memoized accessors must not survive a config change.
reset_cache() {
  RB_PACKS_ENABLED=""
  RB_PACKS_ENABLED_DONE=0
  RB_PACKS_ENABLED_FAILED=0
  RB_PACKS_SOURCES=""
  RB_PACKS_SOURCES_DONE=0
}

# make_pack DIR NAME [extra manifest lines...] - a minimal valid pack.
make_pack() {
  local dir="$1" name="$2"; shift 2
  mkdir -p "$dir"
  {
    echo "name = \"$name\""
    echo "label = \"$name\""
    echo "purpose = \"test pack\""
    echo "probe = \"true\""
    echo "install = \"script\""
    echo "uninstall = \"script\""
    printf '%s\n' "$@"
  } > "$dir/pack.toml"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$dir/install.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$dir/uninstall.sh"
}

# write_config BODY - replace config.toml with the given [packs] table.
write_config() {
  mkdir -p "$CONFIG_DIR"
  {
    echo "[packs]"
    printf '%s\n' "$1"
  } > "$CONFIG_FILE"
  reset_cache
}

# A tiny registry, so `after` can name a component without depending on the
# real components.tsv. Field order is the real one: key|label|group|
# probe_mode|kind|install|notes, with kind = "deploy" for a deployable row.
printf 'ext-deps|EXTDEPS|pi|ext-deps|deploy|script:ext-deps.sh|-\n' > "$RB_PACKS_REGISTRY"

echo "=== lib/packs.sh ==="

# --- 1. a valid enabled pack resolves --------------------------------------
make_pack "$RB_PACKS_REPO_DIR/alpha" alpha
write_config 'enabled = ["alpha"]'
out="$(packs_enabled)"
check "enabled pack resolves to name<TAB>dir" "alpha	$RB_PACKS_REPO_DIR/alpha" "$out"
check "packs_active is true" "yes" "$([ -n "$(packs_enabled_names)" ] && echo yes || echo no)"

# --- 2. ordering follows `after`; a registry component counts as satisfied -
make_pack "$RB_PACKS_REPO_DIR/beta" beta 'after = ["alpha"]'
make_pack "$RB_PACKS_REPO_DIR/gamma" gamma 'after = ["beta"]'
make_pack "$RB_PACKS_REPO_DIR/delta" delta 'after = ["ext-deps"]'
write_config 'enabled = ["delta", "gamma", "beta", "alpha"]'
out="$(packs_enabled_names)"
# delta depends only on a registry component, so it is ready immediately and
# may sort anywhere; the invariant that matters is the chain alpha < beta <
# gamma, with every enabled pack present exactly once.
pos() { printf '%s\n' "$out" | grep -nx "$1" | cut -d: -f1; }
a="$(pos alpha)"; b="$(pos beta)"; g="$(pos gamma)"; d="$(pos delta)"
if [ -n "$a" ] && [ -n "$b" ] && [ -n "$g" ] && [ -n "$d" ] \
   && [ "$a" -lt "$b" ] && [ "$b" -lt "$g" ] \
   && [ "$(printf '%s\n' "$out" | sort -u | wc -l)" = "4" ]; then
  check "after orders packs, registry deps are satisfied" "ok" "ok"
else
  check "after orders packs, registry deps are satisfied" "ok" "bad: $out"
fi

# --- 3. an `after` cycle is an error ---------------------------------------
make_pack "$RB_PACKS_REPO_DIR/d1" d1 'after = ["d2"]'
make_pack "$RB_PACKS_REPO_DIR/d2" d2 'after = ["d1"]'
write_config 'enabled = ["d1", "d2"]'
expect_fail "after cycle fails" packs_enabled

# --- 4. unknown manifest key is an error -----------------------------------
make_pack "$RB_PACKS_REPO_DIR/badkey" badkey 'instal = "script"'
write_config 'enabled = ["badkey"]'
expect_fail "unknown manifest key fails" packs_enabled

# --- 5. name must match the directory --------------------------------------
make_pack "$RB_PACKS_REPO_DIR/dirname" othername
write_config 'enabled = ["dirname"]'
expect_fail "name/dirname mismatch fails" packs_enabled

# --- 6. install = script needs install.sh ----------------------------------
make_pack "$RB_PACKS_REPO_DIR/noinstall" noinstall
rm "$RB_PACKS_REPO_DIR/noinstall/install.sh"
write_config 'enabled = ["noinstall"]'
expect_fail "missing install.sh fails" packs_enabled

# --- 7. a name in both sources is an error, not a shadow -------------------
make_pack "$RB_PACKS_REPO_DIR/shadow" shadow
make_pack "$CONFIG_DIR/deploy/shadow" shadow
write_config 'enabled = ["shadow"]'
expect_fail "repo/user name collision fails" packs_enabled

# --- 8. disabled may not name a registry component -------------------------
write_config 'disabled = ["ext-deps"]'
expect_fail "disabled naming a component fails" packs_enabled

# --- 9. enabled must name a real pack --------------------------------------
write_config 'enabled = ["does-not-exist"]'
expect_fail "enabled naming an unknown pack fails" packs_enabled

# --- 10. [packs] lists must be arrays of strings ---------------------------
write_config 'enabled = "alpha"'
expect_fail "enabled as a string fails" packs_enabled
write_config 'enabled = ["alpha", 3]'
expect_fail "enabled with a non-string entry fails" packs_enabled

# --- 11. only `enabled` installs; an available pack is not installed --------
# epsilon sits in a search directory with a valid manifest and is named in
# `disabled`; neither is a reason to install it.
make_pack "$RB_PACKS_REPO_DIR/epsilon" epsilon
write_config 'enabled = ["alpha"]
disabled = ["epsilon"]'
out="$(packs_enabled_names)"
check "only enabled packs are installed" "alpha" "$out"

# --- 12. the same pack enabled twice is an error ----------------------------
# Otherwise deploy.sh installs it twice and the second run is a puzzle.
write_config 'enabled = ["alpha", "alpha"]'
expect_fail "duplicate enabled name fails" packs_enabled

# --- 13. after names an existing pack that is not enabled ------------------
# The pack is known, so this is not "unknown dependency"; it is a pack that
# can never be ready, and reporting it as a cycle would send the reader
# looking at the wrong thing.
make_pack "$RB_PACKS_REPO_DIR/eta" eta 'after = ["zeta"]'
make_pack "$RB_PACKS_REPO_DIR/zeta" zeta
write_config 'enabled = ["eta"]'
if msg="$(packs_enabled 2>&1)"; then
  check "after a non-enabled pack fails" "fail" "ok"
else
  case "$msg" in
    *"which is not enabled"*) check "after a non-enabled pack fails" "fail" "fail" ;;
    *) check "after a non-enabled pack fails (wrong reason: $msg)" "fail" "fail" ;;
  esac
fi

# --- 14. after names neither a pack nor a component ------------------------
make_pack "$RB_PACKS_REPO_DIR/omega" omega 'after = ["nonsense"]'
write_config 'enabled = ["omega"]'
expect_fail "after an unknown dependency fails" packs_enabled

# --- 15. custom_paths makes a pack discoverable ----------------------------
# The directory is relative to the config dir, the way an operator would
# write it next to their own packs.
mkdir -p "$work/custom"
make_pack "$work/custom/iota" iota
write_config 'enabled = ["iota"]
custom_paths = ["../custom"]'
out="$(packs_enabled_names)"
check "custom_paths is searched" "iota" "$out"

# --- 16. a name in a repo pack and a custom path is an error ---------------
make_pack "$work/custom/alpha" alpha
write_config 'enabled = ["alpha"]
custom_paths = ["../custom"]'
expect_fail "collision with a custom path fails" packs_enabled

# --- 17. probe list carries name<TAB>probe for probe.sh --------------------
write_config 'enabled = ["alpha"]'
out="$(packs_probe_list)"
check "probe list format" "alpha	true" "$out"

echo
echo "  $pass passed, $fail failed"
[ "$fail" -eq 0 ]
