#!/usr/bin/env bash
# validate.sh — run every check the kit has, in one command.
#
# The local pre-commit hook and CircleCI run the same checks from this script.
# The CircleCI project still needs to be connected to the GitHub repository;
# until then, the local hook is the active gate.
#
# What it checks:
#   1. every shell script parses (`bash -n`, one file at a time — `bash -n a b`
#      checks only `a`)
#   2. every deployed component is also a reported component
#   3. every relative markdown link resolves
#   4. the entrypoints' `--help` exits 0
#
# Usage: scripts/validate.sh
# Exit: 0 when all checks pass, 1 otherwise.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$DIR" || exit 1

failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

section() {
  echo
  echo "=== $1 ==="
}

# --- 1. syntax ------------------------------------------------------------
section "shell syntax"
scripts=(
  deploy.sh
  status.sh
  t3-pair.sh
  t3-unpair.sh
  delete.sh
  providers/instabox.sh
)
while IFS= read -r f; do scripts+=("$f"); done < <(ls lib/*.sh scripts/*.sh 2>/dev/null)

for f in "${scripts[@]}"; do
  # One file per invocation. `bash -n a.sh b.sh` checks only a.sh, so a
  # loop is the only form that actually covers the list.
  if bash -n "$f" 2>/tmp/.rb-syntax-err; then
    echo "  ok   $f"
  else
    fail "$f does not parse: $(cat /tmp/.rb-syntax-err)"
  fi
done
rm -f /tmp/.rb-syntax-err

# --- 2. component parity --------------------------------------------------
section "component parity"
if ! ./scripts/check-components.sh; then
  fail "deploy.sh and status.sh disagree about the component registry"
fi

# --- 3. target discovery --------------------------------------------------
section "target discovery"
if ! ./scripts/test-targets.sh; then
  fail "target discovery does not behave as specified"
fi

# --- 3b. the ssh transport's option vectors -------------------------------
section "ssh transport options"
if ! ./scripts/test-ssh.sh; then
  fail "ssh and scp do not receive the right options for a target"
fi

# --- 4. tailscale login ---------------------------------------------------
section "tailscale login"
if ! ./scripts/test-tailscale.sh; then
  fail "the tailscale login step does not behave as specified"
fi

# --- 5. deploy failure handling -------------------------------------------
section "deploy failure handling"
if ! ./scripts/test-deploy-failure.sh; then
  fail "a failing component does not fail the deploy"
fi

# --- 5b. credential preflight ---------------------------------------------
section "credential preflight"
if ! ./scripts/test-preflight.sh; then
  fail "the preflight does not validate credentials as specified"
fi

# --- 6. marked-region editing ---------------------------------------------
section "marked-region editing"
if ! ./scripts/test-markedfile.sh; then
  fail "a region replace does not preserve the file around it"
fi

# --- 7. ssh_config block editing -------------------------------------------
section "ssh_config block editing"
if ! ./scripts/test-sshconfig.sh; then
  fail "a Host block replace does not preserve the blocks around it"
fi

# --- 8. the provider's ssh_config lifecycle ---------------------------------
section "provider ssh_config lifecycle"
if ! ./scripts/test-instabox-ssh.sh; then
  fail "a managed entry write does not preserve the operator's blocks"
fi

# --- 9. config parsing and accessors --------------------------------------
section "config parsing"
if ! ./scripts/test-config.sh; then
  fail "the config accessors do not behave as specified"
fi

# --- 10. account resolution (ADR-011 decision 2) -------------------------
section "account resolution"
if ! ./scripts/test-accounts.sh; then
  fail "account resolution does not behave as specified"
fi

# --- 11. the account writer and its layout migration (ADR-012) -------------
section "account writing"
if ! ./scripts/test-account-write.sh; then
  fail "the account writer does not behave as specified"
fi

# --- 12. target provisioning (ADR-013) -------------------------------------
section "target provisioning"
if ! ./scripts/test-provision.sh; then
  fail "target provisioning does not behave as specified"
fi

# --- 13. target discovery and diagnostics (ADR-014) -----------------------
section "target discovery"
if ! ./scripts/test-discovery.sh; then
  fail "target discovery does not behave as specified"
fi

# --- 14. the machine declaration writer (ADR-014) -------------------------
section "machine declarations"
if ! ./scripts/test-machine-decl.sh; then
  fail "the machine declaration writer does not behave as specified"
fi

# --- 15. T3 provider enablement -------------------------------------------
section "T3 provider enablement"
if ! ./scripts/test-t3-providers.sh; then
  fail "T3 provider enablement does not behave as specified"
fi

# --- 15b. delete.sh --------------------------------------------------------
section "delete.sh"
if ! ./scripts/test-delete.sh; then
  fail "delete.sh does not behave as specified"
fi

# --- 16. documentation links ----------------------------------------------
section "documentation links"
if ! python3 ./scripts/check-links.py .; then
  fail "a markdown link points at a file that does not exist"
fi

# --- 17. entrypoint help ---------------------------------------------------
section "entrypoint help"
for cmd in ./deploy.sh ./status.sh ./t3-pair.sh ./t3-unpair.sh ./uninstall.sh ./delete.sh ./providers/instabox.sh; do
  if out="$("$cmd" --help 2>&1)"; then
    echo "  ok   $cmd --help"
  else
    fail "$cmd --help exited non-zero"
    echo "$out" | head -3 >&2
  fi
done

# --- 18. uninstall parity ------------------------------------------------
section "uninstall parity"
# A persistent marker names a mutation the uninstall has to undo:
# rb-installed-* records something the deploy installed, rb-enabled-*
# a setting it turned on. A marker that scripts/teardown.sh never reads
# leaves that mutation behind, which is how the extension binaries
# (dcg, pueue, pueued) once survived an uninstall.
while IFS= read -r marker; do
  [ -n "$marker" ] || continue
  if grep -q -- "$marker" scripts/teardown.sh; then
    echo "  ok   $marker is reverted by the teardown"
  else
    fail "$marker is written by the deploy but scripts/teardown.sh never reads it"
  fi
done < <(grep -rhoE 'rb-(installed|enabled)-[a-z-]+' \
  deploy.sh uninstall.sh lib/*.sh scripts/*.sh 2>/dev/null | sort -u)

section "result"
if [ "$failures" -eq 0 ]; then
  echo "OK: all kit checks passed"
  exit 0
fi
echo "$failures check(s) failed" >&2
exit 1
