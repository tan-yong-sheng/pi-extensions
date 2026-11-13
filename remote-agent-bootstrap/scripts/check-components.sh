#!/usr/bin/env bash
# check-components.sh — enforce the deploy/status component parity.
#
# See docs/ADR-003-component-parity.md. The rule is that every component in
# lib/components.tsv must be installed by deploy.sh and reported by
# status.sh. A convention in a document drifts; this check does not.
#
# What it verifies:
#   1. every registry row has a probe mode in scripts/probe.sh
#   2. every registry row has a drill-down case in status.sh
#   3. every "script:" install spec names a script that exists
#   4. every "archive:" install spec names a path that is git-tracked
#   5. every script under scripts/ that deploy.sh can install is registered
#   6. deploy.sh and status.sh read the same registry
#
# Usage: scripts/check-components.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REGISTRY="$DIR/lib/components.tsv"
PROBE="$DIR/scripts/probe.sh"
STATUS="$DIR/status.sh"
DEPLOY="$DIR/deploy.sh"

FAILED=0
fail() {
  echo "FAIL: $1" >&2
  FAILED=$((FAILED + 1))
}

rows() {
  grep -v '^[[:space:]]*#' "$REGISTRY" | grep -v '^[[:space:]]*$'
}

echo "=== component parity check ==="

# --- 1. every registry row has a probe mode -------------------------------
while IFS='|' read -r key label probe_mode kind install notes; do
  [ -n "$key" ] || continue
  if ! grep -qE "^[[:space:]]*(${probe_mode}|${probe_mode}\|)" "$PROBE"; then
    fail "$key: probe.sh has no '$probe_mode' mode"
  fi
  if ! grep -qE "^[[:space:]]*(${probe_mode}|${probe_mode}\|)" "$STATUS"; then
    fail "$key: status.sh has no '$probe_mode' drill-down"
  fi
done < <(rows)

# --- 3 & 4. install specs point at things that exist ----------------------
while IFS='|' read -r key label probe_mode kind install notes; do
  [ -n "$key" ] || continue
  [ "$install" != "-" ] || continue
  old_ifs="$IFS"; IFS=','
  for spec in $install; do
    IFS="$old_ifs"
    case "$spec" in
      script:*)
        rest="${spec#script:}"; name="${rest%%:*}"
        if [ ! -f "$DIR/scripts/$name" ]; then
          fail "$key: install spec names a missing script scripts/$name"
        fi
        ;;
      archive:*)
        rest="${spec#archive:}"; name="${rest%%:*}"
        if ! (cd "$DIR/.." && git ls-files --error-unmatch "$name" >/dev/null 2>&1); then
          fail "$key: install spec names an untracked path '$name'"
        fi
        ;;
      *)
        fail "$key: unknown install spec '$spec'"
        ;;
    esac
    IFS=','
  done
  IFS="$old_ifs"
done < <(rows)

# --- 5. every deployable script is registered -----------------------------
#
# A script under scripts/ that no registry row names is dead weight: it can
# never run from deploy.sh. Two scripts are exempt, and the exemption is
# narrow on purpose:
#
#   probe.sh               the inspector, not a component
#   check-components.sh    this script
#   uninstall.sh           removes components rather than installing one, so
#                          it has no registry row; it runs from
#                          deploy.sh --uninstall, not from the deploy path
while IFS= read -r script; do
  name="$(basename "$script")"
  case "$name" in
    probe.sh|check-components.sh|uninstall.sh) continue ;;
  esac
  if ! grep -q "script:$name" "$REGISTRY"; then
    fail "scripts/$name is not registered in lib/components.tsv"
  fi
done < <(find "$DIR/scripts" -maxdepth 1 -type f -name '*.sh' | sort)

# --- 5b. every probe mode is registered ------------------------------------
#
# The reverse direction: a probe mode that no registry row names reports a
# component the operator cannot see in the overview, and no deploy step can
# install it. That is the same drift the ADR forbids, read from the other
# end.
probe_modes="$(grep -oE '^[[:space:]]+[a-z][a-z0-9|_-]*\)' "$PROBE" | tr -d ' )' | sort -u)"
for pm in $probe_modes; do
  [ "$pm" = "overview" ] && continue
  if ! grep -q "|${pm}|" "$REGISTRY"; then
    fail "probe mode '$pm' is not registered in lib/components.tsv"
  fi
done

# --- 6. both scripts read the same registry -------------------------------
if ! grep -q 'lib/components.tsv' "$STATUS"; then
  fail "status.sh does not read lib/components.tsv"
fi
if ! grep -q 'lib/components.tsv' "$DEPLOY"; then
  fail "deploy.sh does not read lib/components.tsv"
fi

# --- report ----------------------------------------------------------------
if [ "$FAILED" -eq 0 ]; then
  echo "OK: every registered component is installed by deploy.sh and reported by status.sh"
  exit 0
fi
echo "" >&2
echo "$FAILED parity failure(s)" >&2
exit 1
