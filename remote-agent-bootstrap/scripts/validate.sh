#!/usr/bin/env bash
# validate.sh — run every check the kit has, in one command.
#
# The local pre-commit hook and CircleCI run the same checks from this script,
# so the two gates cannot drift.
#
# What it checks:
#   1. python3 can read TOML (the kit's config format needs 3.11+)
#   2. every shell script parses (`bash -n`, one file at a time — `bash -n a b`
#      checks only `a`)
#   3. every deployed component is also a reported component
#   4. every relative markdown link resolves
#   5. the entrypoints' `--help` exits 0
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

# rb_bounded LIMIT COMMAND [ARGS...]
#
# Run COMMAND with a wall-clock bound. The `timeout` command is not
# portable to macOS, so the bound is a background job plus a poll: the
# command is killed once LIMIT seconds have passed and the function
# returns 124, the same status `timeout` uses, so callers cannot tell
# the difference.
rb_bounded() {
  local limit="$1"; shift
  "$@" &
  local pid=$!
  local waited=0
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$waited" -ge "$limit" ]; then
      kill "$pid" 2>/dev/null
      sleep 1
      kill -9 "$pid" 2>/dev/null
      wait "$pid" 2>/dev/null
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid"
}

# --- 1. the interpreter the kit reads config.toml with --------------------
#
# Every check below depends on it, so a missing or too-old interpreter is
# reported once, here, instead of as a dozen unrelated failures further
# down. tomllib arrived in Python 3.11.
section "python"
if command -v python3 >/dev/null 2>&1; then
  if ! python3 -c 'import tomllib' 2>/dev/null; then
    v="$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || echo unknown)"
    echo "FAIL: python3 $v has no tomllib (needs Python 3.11+); the kit cannot read config.toml" >&2
    echo "      Install Python 3.11 or newer." >&2
    failures=$((failures + 1))
  else
    echo "  ok   python3 can read TOML"
  fi
else
  echo "FAIL: python3 is not on PATH; the kit cannot read config.toml" >&2
  failures=$((failures + 1))
fi

# Nothing below reads config.toml correctly without it, and a dozen
# unrelated failures bury the one that matters.
if [ "$failures" -gt 0 ]; then
  echo "FAIL: fix the interpreter above before the other checks can mean anything" >&2
  exit 1
fi

# --- 2. syntax ------------------------------------------------------------
section "shell syntax"
scripts=(
  deploy.sh
  status.sh
  t3-pair.sh
  t3-unpair.sh
  delete.sh
  start.sh
  stop.sh
  uninstall.sh
  providers/instabox.sh
)
while IFS= read -r f; do scripts+=("$f"); done < <(ls lib/*.sh scripts/*.sh 2>/dev/null)

for f in "${scripts[@]}"; do
  # One file per invocation. `bash -n a.sh b.sh` checks only a.sh, so a
  # loop is the only form that actually covers the list.
  #
  # The error file is private: a predictable name under /tmp lets another
  # local user pre-create it as a symlink and have this run truncate a file
  # it can write to.
  errfile="$(mktemp "${TMPDIR:-/tmp}/rb-syntax-err.XXXXXX")" || fail "cannot create a temporary file"
  if bash -n "$f" 2>"$errfile"; then
    echo "  ok   $f"
  else
    fail "$f does not parse: $(cat "$errfile")"
  fi
  rm -f "$errfile"
done

# --- 3. component parity --------------------------------------------------
section "component parity"
if ! ./scripts/check-components.sh; then
  fail "deploy.sh and status.sh disagree about the component registry"
fi

# --- 3c. the packs contract -----------------------------------------------
section "packs contract"
# lib/packs.sh decides what gets installed on a host from config.toml, so
# its rules are checked here rather than only when a pack is written.
if ! rb_bounded 120 ./scripts/test-packs.sh; then
  fail "the pack loader does not behave as specified"
fi

# --- 3d. the packs drill-down ---------------------------------------------
#
# status.sh answers the "packs" group, which exists only when a pack is
# enabled. The drill-down is reached through the same argument parser as
# every other group, so it is checked there too.
section "packs drill-down"
if ! rb_bounded 120 ./scripts/test-packs-status.sh; then
  fail "status.sh does not answer the packs group"
fi

# --- 3e. the magpie sync section set ---------------------------------------
#
# probe.sh runs on the target and cannot read the control machine's
# config.toml, so status.sh passes the configured [services.magpie.sync]
# sections to it. Without that the probe compared the target against a
# hardcoded library-only shape and reported PARTIAL for a follower that
# synced exactly what the operator asked for.
section "magpie sync section set"
if ! rb_bounded 120 ./scripts/test-magpie-sync-status.sh; then
  fail "status.sh does not compare the magpie sync against the configured sections"
fi

# --- 3f. the group dispatch ----------------------------------------------
#
# Every registry group is reached through registry_is_group(), which asks
# registry_groups(). While that ran as a pipeline, enabling a pack made the
# producer's last write take SIGPIPE once grep -q had exited, so every group
# but the last one was misread as a component.
section "group dispatch"
if ! rb_bounded 120 ./scripts/test-group-dispatch.sh; then
  fail "status.sh does not answer every group drill-down"
fi

# --- 3b. dcg guard policy ---------------------------------------------------
#
# The policy under dotfiles/.config/dcg is what stands between an agent and a
# merge. `dcg pack validate` only proves the YAML parses, so the decision
# matrix in test-dcg-policy.sh checks what commands actually resolve to.
section "dcg guard policy"
if ! rb_bounded 120 ./scripts/test-dcg-policy.sh; then
  fail "the dcg guard policy does not make the decisions it must"
fi

# --- 4. target discovery --------------------------------------------------
section "target discovery"
if ! rb_bounded 120 ./scripts/test-targets.sh; then
  fail "target discovery does not behave as specified"
fi

# --- 4b. the transport backends an entrypoint needs -------------------------
#
# lib/transport.sh dispatches to ssh_run_script (lib/ssh.sh) and
# instabox_run_script (lib/instabox.sh) but sources neither, so an
# entrypoint that calls transport_run_script without them fails only when
# a target is reached.
section "transport backends"
if ! rb_bounded 120 ./scripts/test-transport-sources.sh; then
  fail "an entrypoint runs a script on a target without the transport backends"
fi

# --- 4c. start.sh reads the probe's presence flag the way probe.sh writes it
section "start's tailscale probe"
if ! rb_bounded 120 ./scripts/test-start-probe.sh; then
  fail "start.sh reads the probe's presence flag with the wrong convention"
fi

# --- 5b. the ssh transport's option vectors -------------------------------
section "ssh transport options"
if ! rb_bounded 120 ./scripts/test-ssh.sh; then
  fail "ssh and scp do not receive the right options for a target"
fi

# --- 6. tailscale login ---------------------------------------------------
section "tailscale login"
if ! rb_bounded 120 ./scripts/test-tailscale.sh; then
  fail "the tailscale login step does not behave as specified"
fi

# --- 7. deploy failure handling -------------------------------------------
section "deploy failure handling"
if ! rb_bounded 120 ./scripts/test-deploy-failure.sh; then
  fail "a failing component does not fail the deploy"
fi

# --- 7b. control exports reach the remote ---------------------------------
section "control exports"
if ! rb_bounded 120 ./scripts/test-deploy-export.sh; then
  fail "a [control] value declared in config.toml does not reach the remote"
fi

# --- 8b. credential preflight ---------------------------------------------
section "credential preflight"
if ! rb_bounded 120 ./scripts/test-preflight.sh; then
  fail "the preflight does not validate credentials as specified"
fi

# --- 9. marked-region editing ---------------------------------------------
section "marked-region editing"
if ! rb_bounded 120 ./scripts/test-markedfile.sh; then
  fail "a region replace does not preserve the file around it"
fi

# --- 10. ssh_config block editing -------------------------------------------
section "ssh_config block editing"
if ! rb_bounded 120 ./scripts/test-sshconfig.sh; then
  fail "a Host block replace does not preserve the blocks around it"
fi

# --- 11. the provider's ssh_config lifecycle ---------------------------------
section "provider ssh_config lifecycle"
if ! rb_bounded 120 ./scripts/test-instabox-ssh.sh; then
  fail "a managed entry write does not preserve the operator's blocks"
fi

# --- 12. config parsing and accessors --------------------------------------
section "config parsing"
if ! rb_bounded 120 ./scripts/test-config.sh; then
  fail "the config accessors do not behave as specified"
fi

# --- 13. account resolution (ADR-011 decision 2) -------------------------
section "account resolution"
if ! rb_bounded 120 ./scripts/test-accounts.sh; then
  fail "account resolution does not behave as specified"
fi

# --- 14. the account writer and its layout migration (ADR-012) -------------
section "account writing"
if ! rb_bounded 120 ./scripts/test-account-write.sh; then
  fail "the account writer does not behave as specified"
fi

# --- 15. target provisioning (ADR-013) -------------------------------------
section "target provisioning"
if ! rb_bounded 120 ./scripts/test-provision.sh; then
  fail "target provisioning does not behave as specified"
fi

# --- 15b. the remote exec output ------------------------------------------
section "remote exec output"
if ! rb_bounded 120 ./scripts/test-exec-output.sh; then
  fail "the remote exec output does not behave as specified"
fi

# --- 15c. the pairing report ----------------------------------------------
section "pairing report"
if ! rb_bounded 120 ./scripts/test-pairing-report.sh; then
  fail "a failed pairing does not report its cause"
fi

# --- 15c2. the peer link expiry ------------------------------------------
section "peer link expiry"
if ! rb_bounded 120 ./scripts/test-t3-expiry.sh; then
  fail "the peer link expiry is not read out of the CLI"
fi

# --- 15d. the uninstall ---------------------------------------------------
section "uninstall"
if ! rb_bounded 120 ./scripts/test-uninstall.sh; then
  fail "the uninstall does not remove what the deploy installed"
fi

# --- 16. target discovery and diagnostics (ADR-014) -----------------------
section "target discovery"
if ! rb_bounded 120 ./scripts/test-discovery.sh; then
  fail "target discovery does not behave as specified"
fi

# --- 17. the machine declaration writer (ADR-014) -------------------------
section "machine declarations"
if ! rb_bounded 120 ./scripts/test-machine-decl.sh; then
  fail "the machine declaration writer does not behave as specified"
fi

# --- 18. T3 provider enablement -------------------------------------------
section "T3 provider enablement"
if ! rb_bounded 120 ./scripts/test-t3-providers.sh; then
  fail "T3 provider enablement does not behave as specified"
fi

# --- 19b. delete.sh --------------------------------------------------------
section "delete.sh"
if ! rb_bounded 120 ./scripts/test-delete.sh; then
  fail "delete.sh does not behave as specified"
fi

# --- 19c. the fleet verifier's argument parser ----------------------------
#
# A flag the parser does not advance makes the verifier spin forever at
# 100% CPU with no output. It was found by running the documented
# read-only check and waiting for it to come back.
section "the fleet verifier's argument parser"
if ! rb_bounded 120 ./scripts/test-verify-fleet-args.sh; then
  fail "the fleet verifier's argument parser does not behave as specified"
fi

# --- 19d. the manual pairer surfaces the app link --------------------------
#
# The app link is a second credential from the peer link. Only it puts a
# host in the desktop app's environment list, and the manual pairer is
# the command an operator runs when they skipped pairing at the prompt.
section "the manual pairer surfaces the app link"
if ! rb_bounded 120 ./scripts/test-app-link.sh; then
  fail "the manual pairer does not surface the app link"
fi

# --- 19e. the peer link and the app link have different tokens -----------
#
# A pairing token is single-use. The peer link and the app each redeem
# one, so they cannot share.
section "the peer link and the app link have different tokens"
if ! rb_bounded 120 ./scripts/test-two-tokens.sh; then
  fail "the peer link and the app link do not have different tokens"
fi

# --- 19f. a library does not take the caller's cleanup with it -----------
#
# A library that cleans up after itself must not replace the caller's EXIT
# trap, and must not leave its own temporary directory behind. Both
# happened: lib/api.sh replaced the trap, and lib/accounts.sh never
# removed its cache directory. A long-running fleet accumulated thousands
# of them in TMPDIR.
section "a library cleans up without taking the caller's cleanup"
if ! rb_bounded 120 ./scripts/test-cleanup.sh; then
  fail "a library does not clean up without taking the caller's cleanup"
fi

# --- 19g. a run leaves no scratch directory behind ------------------------
#
# The library scratch directories (ib-api.*, rb-accounts.*) are the ones
# that filled TMPDIR. The failure mode is invisible from the inside: a
# script that sources a cleanup-aware library and THEN sets a plain
# `trap ... EXIT` replaces the library's cleanup. That script's own trap
# still runs, nothing fails, and the directory just accumulates.
#
# So this is checked behaviorally rather than by reading the source: run
# the kit's own commands, then count what they left in TMPDIR. A plain
# trap anywhere in the kit shows up here as a growing count.
section "a run leaves no scratch directory behind"
if ! rb_bounded 120 ./scripts/test-scratch-clean.sh; then
  fail "a run leaves a scratch directory behind"
fi

# --- 19h. the routing check counts the agents it routes -------------------
#
# The agent-routing check used to grep the table that "magpie ls" prints.
# That table shows an agent's settings file beside its model, so a row
# can match on the path instead of the agent, and an agent whose CLI is
# not installed is never counted at all. The count it produced was an
# accident of the file paths, not of the routing.
section "the routing check counts the agents it routes"
if ! rb_bounded 120 ./scripts/test-agent-routing.sh; then
  fail "the routing check does not count the agents it routes"
fi

# --- 19i. t3 unpair removes what t3 pair installed ------------------------
#
# t3-unpair.sh is the target half of unpairing: it stops t3code and removes
# the service unit. It had no gate, so a regression there shipped silently.
section "t3 unpair removes what t3 pair installed"
if ! rb_bounded 120 ./scripts/test-t3-unpair.sh; then
  fail "t3 unpair does not remove what t3 pair installed"
fi

# --- 20. documentation links ----------------------------------------------
section "documentation links"
if ! python3 ./scripts/check-links.py .; then
  fail "a markdown link points at a file that does not exist"
fi

# --- 21. entrypoint help ---------------------------------------------------
section "entrypoint help"
for cmd in ./deploy.sh ./status.sh ./start.sh ./stop.sh ./t3-pair.sh ./t3-unpair.sh ./uninstall.sh ./delete.sh ./providers/instabox.sh; do
  if out="$(rb_bounded 30 "$cmd" --help 2>&1)"; then
    echo "  ok   $cmd --help"
  else
    fail "$cmd --help exited non-zero"
    echo "$out" | head -3 >&2
  fi
done

# --- 22. uninstall parity ------------------------------------------------
section "uninstall parity"
# A persistent marker names a mutation the uninstall has to undo:
# rb-installed-* records something the deploy installed, rb-enabled-*
# a setting it turned on. A marker that nothing reads leaves that mutation
# behind, which is how the extension binaries (dcg, pueue, pueued) once
# survived an uninstall. Kit markers are reverted by scripts/teardown.sh; a
# pack's marker is reverted by that pack's own uninstall.sh, because the
# teardown cannot know about packs (ADR-018).
while IFS= read -r marker; do
  [ -n "$marker" ] || continue
  # Process substitution, not a pipe: grep -q exits on the first match and
  # the producer dies with SIGPIPE, which pipefail would read as "not
  # found". That made this check flaky — it failed a pre-commit hook run
  # and passed the same command run by hand seconds later.
  if grep -q -- "$marker" < <(grep -v '^[[:space:]]*#' scripts/teardown.sh); then
    echo "  ok   $marker is reverted by the teardown"
  elif grep -rl -- "$marker" scripts/packs/*/uninstall.sh >/dev/null 2>&1; then
    echo "  ok   $marker is reverted by its pack's uninstall.sh"
  else
    fail "$marker is written but neither scripts/teardown.sh nor a pack's uninstall.sh reads it"
  fi
done < <(grep -rhoE 'rb-(installed|enabled)-[a-z-]+' \
  deploy.sh uninstall.sh lib/*.sh scripts/*.sh scripts/packs/*/*.sh 2>/dev/null | sort -u)

section "agent-browser pack node"
if ! rb_bounded 120 ./scripts/test-pack-agent-browser-node.sh; then
  fail "the agent-browser pack does not get the node >= 24 it needs"
fi

section "result"
if [ "$failures" -eq 0 ]; then
  echo "OK: all kit checks passed"
  exit 0
fi
echo "$failures check(s) failed" >&2
exit 1
