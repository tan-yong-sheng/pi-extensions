#!/usr/bin/env bash
# check-components.sh — enforce the deploy/status component parity.
#
# See docs/ADR-003-component-parity.md and
# docs/ADR-005-grouped-status-surface.md. The rule is that every component
# in lib/components.tsv must be installed by deploy.sh and reported by
# status.sh, and that every component belongs to a group that has a
# drill-down. A convention in a document drifts; this check does not.
#
# What it verifies:
#   1. every registry row has a probe mode in scripts/probe.sh
#   2. every registry group has a group probe mode and a status.sh drill-down
#   3. every "script:" install spec names a script that exists
#   4. every "archive:" install spec names a path that is git-tracked
#   5. every script under scripts/ that deploy.sh can install is registered
#   6. every group probe mode is registered
#   7. deploy.sh and status.sh read the same registry
#   8. no install spec carries an opt-out flag
#   9. shipped packs (scripts/packs/) have valid manifests and the pack
#      wiring exists in probe.sh, status.sh and deploy.sh (ADR-018)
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

groups() {
  rows | cut -d'|' -f3 | awk '!seen[$0]++'
}

echo "=== component parity check ==="

# --- 0. component keys are unique -----------------------------------------
# Two rows sharing a key would silently collapse into one component: the
# later row's label, group and probe mode would never be reached, so a
# typo in the key hides a whole component instead of failing the check.
dup_keys="$(rows | cut -d'|' -f1 | sed 's/[[:space:]]*$//' | sort | uniq -d)"
if [ -n "$dup_keys" ]; then
  while IFS= read -r dup_key; do
    [ -n "$dup_key" ] && fail "duplicate component key '$dup_key'"
  done <<EOF
$dup_keys
EOF
fi

# --- 1. every registry row has a probe mode -------------------------------
while IFS='|' read -r key label group probe_mode kind install notes; do
  [ -n "$key" ] || continue
  # probe_mode is interpolated into an ERE below; restrict it to the
  # character set real modes use so a malformed row cannot widen the match
  # (an empty mode once made the pattern match every line of probe.sh).
  case "$probe_mode" in
    ''|*[!a-z0-9:-]*)
      fail "$key: probe_mode '$probe_mode' is empty or unsafe"
      continue
      ;;
  esac
  if ! grep -qE "^[[:space:]]*${probe_mode}\)" "$PROBE"; then
    fail "$key: probe.sh has no '$probe_mode' mode"
  fi
done < <(rows)

# --- 2. every group has a group probe mode and a drill-down ----------------
#
# The user-facing surface is organised by group, so a group that has no
# drill-down is a component the operator cannot inspect in one place.
while IFS= read -r group; do
  [ -n "$group" ] || continue
  # group is interpolated into EREs below; keep it to the group-name charset.
  case "$group" in
    *[!a-z0-9_-]*)
      fail "group '$group': unsafe characters in group name"
      continue
      ;;
  esac
  if ! grep -qE "^[[:space:]]*group:${group}\)" "$PROBE"; then
    fail "group '$group': probe.sh has no 'group:$group' mode"
  fi
  if ! grep -qE "^[[:space:]]*${group}\)[[:space:]]*(#.*)?$" "$STATUS"; then
    fail "group '$group': status.sh has no '$group' drill-down"
  fi
done < <(groups)

# --- 3 & 4. install specs point at things that exist ----------------------
while IFS='|' read -r key label group probe_mode kind install notes; do
  [ -n "$key" ] || continue
  [ "$install" != "-" ] || continue
  # An empty install field is a malformed row, not "nothing to install":
  # '-' is the explicit opt-out.
  [ -n "$install" ] || { fail "$key: empty install spec"; continue; }
  old_ifs="$IFS"; IFS=','
  # Disable globbing so an install spec containing glob characters cannot
  # be expanded against the caller's cwd before the split.
  set -f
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
  set +f
  IFS="$old_ifs"
done < <(rows)

# --- 5. every deployable script is registered -----------------------------
#
# A top-level *.sh script under scripts/ that no registry row names is
# dead weight: it can never run from deploy.sh. A few are exempt, and the
# exemption is narrow on
# purpose: each one runs on the CONTROL machine or is a gate, and none of
# them installs a component on a target.
#
#   probe.sh               the inspector, not a component
#   check-components.sh    this script
#   teardown.sh            the target-plane payload of the uninstall;
#                          removes components rather than installing one,
#                          so it has no registry row; it runs from
#                          deploy.sh --uninstall, not from the deploy path
#   t3-pair.sh             the target half of T3 pairing: mints the token,
#                          installs nothing; runs from deploy.sh's pairing
#                          step and t3-pair.sh, not from the registry
#   t3-unpair.sh           the target half of T3 unpairing: stops t3code
#                          and turns off Tailscale Serve, installs nothing;
#                          runs from deploy.sh --uninstall and t3-unpair.sh
#   validate.sh            the control-machine gate; runs the checks, never
#                          installed on a target
#   test-targets.sh        the test for lib/targets.sh; runs on the control
#                          machine, never installed on a target
#   test-ssh.sh           the test for lib/ssh.sh; runs on the control
#                          machine, never installed on a target
#   test-tailscale.sh      the test for scripts/tailscale.sh; runs on the
#                          control machine, never installed on a target
#   test-deploy-failure.sh the test for the deploy's failure handling; runs
#                          on the control machine, never installed
#   test-deploy-export.sh  the test for [control] exports reaching the
#                          remote; runs on the control machine, never
#                          installed
#   test-config.sh         the test for lib/config.sh; runs on the control
#                          machine, never installed on a target
#   test-accounts.sh       the test for lib/accounts.sh; runs on the control
#                          machine, never installed on a target
#   test-account-write.sh  the test for the account writer and its layout
#                          migration; runs on the control machine, never
#                          installed on a target
#   test-provision.sh      the test for target provisioning; runs on the
#                          control machine, never installed on a target
#   test-discovery.sh      the test for target discovery and the
#                           diagnostics; runs on the control machine only.
#   test-machine-decl.sh   the test for the machine declaration writer;
#                           runs on the control machine only.
#   test-preflight.sh      the test for the credential preflight; runs on
#                          the control machine, never installed on a target
#   test-delete.sh         the test for delete.sh; runs on the control
#                          machine, never installed on a target
#   test-exec-output.sh    the test for the remote exec output; runs on the
#                          control machine, never installed on a target
#   test-pairing-report.sh the test for the pairing report; runs on the
#                          control machine, never installed on a target
#   test-t3-expiry.sh      the test for the peer link expiry lookup;
#                          runs on the control machine, never installed
#                          on a target
#   test-uninstall.sh      the test for the teardown and the component
#                          probe; runs on the control machine, never
#                          installed on a target
#   test-verify-fleet-args.sh
#                          the test for the fleet verifier's argument
#                          parser; runs on the control machine, never
#                          installed on a target
#   test-app-link.sh       the test for the manual pairer's app link;
#                          runs on the control machine, never installed
#                          on a target
#   test-two-tokens.sh     the test for the peer link and the app link
#                          having different tokens; runs on the control
#                          machine, never installed on a target
#   test-cleanup.sh        the test for a library's cleanup; runs on the
#                          control machine, never installed on a target
#   test-scratch-clean.sh  the test for a run leaving no scratch
#                          directory behind; runs on the control machine,
#                          never installed on a target
#   test-agent-routing.sh  the test for the agent-routing check; runs on
#                          the control machine, never installed on a
#                          target
#   test-markedfile.sh     the test for lib/markedfile.sh; runs on the
#                          control machine, never installed on a target
#   test-sshconfig.sh      the test for lib/sshconfig.sh; runs on the
#                          control machine, never installed on a target
#   test-instabox-ssh.sh   the test for the ssh_config lifecycle in
#                          providers/instabox.sh; runs on the control
#                          machine, never installed on a target
#   test-t3-providers.sh   the test for T3 provider enablement; runs on
#                          the control machine, never installed on a target
#   test-t3-unpair.sh      the test for the T3 unpair flow; runs on the
#                          control machine, never installed on a target
#   test-dcg-policy.sh     the decision matrix for the dcg guard policy in
#                          dotfiles/.config/dcg; runs on the control
#                          machine, never installed on a target
#   component-state.sh     the component probe the fleet verifier stages
#                          on a target for the length of a run;
#                          control-sourced, never installed on a target
#   verify-fleet.sh        the fleet verifier; runs on the control
#                          machine, never installed on a target
while IFS= read -r script; do
  name="$(basename "$script")"
  # One name per line so the list can be diffed against the documented
  # rationale above.
  case "$name" in
    probe.sh) continue ;;
    check-components.sh) continue ;;
    teardown.sh) continue ;;
    t3-pair.sh) continue ;;
    t3-unpair.sh) continue ;;
    validate.sh) continue ;;
    test-targets.sh) continue ;;
    test-ssh.sh) continue ;;
    test-tailscale.sh) continue ;;
    test-deploy-failure.sh) continue ;;
    test-deploy-export.sh) continue ;;
    test-markedfile.sh) continue ;;
    test-sshconfig.sh) continue ;;
    test-instabox-ssh.sh) continue ;;
    test-config.sh) continue ;;
    test-accounts.sh) continue ;;
    test-account-write.sh) continue ;;
    test-provision.sh) continue ;;
    test-discovery.sh) continue ;;
    test-machine-decl.sh) continue ;;
    test-preflight.sh) continue ;;
    test-t3-providers.sh) continue ;;
    test-delete.sh) continue ;;
    test-exec-output.sh) continue ;;
    test-pairing-report.sh) continue ;;
    test-t3-expiry.sh) continue ;;
    test-uninstall.sh) continue ;;
    test-verify-fleet-args.sh) continue ;;
    test-verify-fleet-restore.sh) continue ;;
    test-app-link.sh) continue ;;
    test-two-tokens.sh) continue ;;
    test-cleanup.sh) continue ;;
    test-scratch-clean.sh) continue ;;
    test-agent-routing.sh) continue ;;
    test-t3-unpair.sh) continue ;;
    test-dcg-policy.sh) continue ;;
    test-labs-gate.sh) continue ;;
    test-transport-sources.sh) continue ;;
    test-start-probe.sh) continue ;;
    test-packs.sh) continue ;;
    test-packs-status.sh) continue ;;
    test-magpie-sync-status.sh) continue ;;
    test-group-dispatch.sh) continue ;;
    test-pack-agent-browser-node.sh) continue ;;
    component-state.sh) continue ;;
    verify-fleet.sh) continue ;;
  esac
  if ! grep -q "script:$name" "$REGISTRY"; then
    fail "scripts/$name is not registered in lib/components.tsv"
  fi
done < <(find "$DIR/scripts" -maxdepth 1 -type f -name '*.sh' | sort)

# --- 6. every group probe mode is registered -------------------------------
#
# The reverse direction: a group probe mode that no registry row names
# reports a group the operator cannot see in the overview, and no deploy
# step can install it. That is the same drift the ADR forbids, read from
# the other end.
probe_modes="$(grep -oE '^[[:space:]]+(group:)?[a-z][a-z0-9_-]*\)' "$PROBE" | tr -d '[:blank:]()' | sort -u)" || true
if [ -z "$probe_modes" ]; then
  fail "probe.sh has no recognizable case arms"
fi
for pm in $probe_modes; do
  if [ "$pm" = "overview" ]; then continue; fi
  case "$pm" in
    group:*)
      g="${pm#group:}"
      # Ask `groups` into a variable first: through a pipe under pipefail a
      # producer that still has lines to write after grep -q exits reports
      # SIGPIPE, and the check would blame a group that is registered.
      known_groups="$(groups)"
      if ! grep -qxF -- "$g" <<< "$known_groups"; then
        fail "group probe mode '$pm' has no registry group '$g'"
      fi
      ;;
    packs)
      # Synthetic group (ADR-018): probe.sh mode `packs` takes the enabled
      # pack list as its argument, so no registry row can name it. Its
      # existence is checked in rule 9 instead.
      ;;
    *)
      # Compare against field 4 only; a substring match anywhere in the row
      # would pass for a mode that is not the registered probe mode.
      if ! awk -F'|' -v m="$pm" '!/^[[:space:]]*#/ && $4 == m {found=1} END {exit !found}' "$REGISTRY"; then
        fail "probe mode '$pm' is not registered in lib/components.tsv"
      fi
      ;;
  esac
done

# --- 7. both scripts read the same registry -------------------------------
# Require a non-comment reference: both files mention the registry path in
# comments, so a bare substring grep would pass even if the read were gone.
if ! grep -qE '^[[:space:]]*[^#]*lib/components\.tsv' "$STATUS"; then
  fail "status.sh does not read lib/components.tsv"
fi
if ! grep -qE '^[[:space:]]*[^#]*lib/components\.tsv' "$DEPLOY"; then
  fail "deploy.sh does not read lib/components.tsv"
fi

# --- 8. no install spec carries an opt-out flag ---------------------------
#
# A deploy is deterministic: it installs every component in the registry.
# An opt-out in the registry would make the installed set depend on a flag
# the operator may or may not remember to pass.
while IFS='|' read -r key label group probe_mode kind install notes; do
  [ -n "$key" ] || continue
  [ "$install" != "-" ] || continue
  [ -n "$install" ] || { fail "$key: empty install spec"; continue; }
  old_ifs="$IFS"; IFS=','
  set -f
  for spec in $install; do
    IFS="$old_ifs"
    case "$spec" in
      *--no-*) fail "$key: install spec '$spec' carries an opt-out flag" ;;
    esac
    IFS=','
  done
  set +f
  IFS="$old_ifs"
done < <(rows)

# --- 9. shipped packs are valid and wired (ADR-018) ----------------------
#
# A repo pack is validated on its own, with the operator's config hidden:
# config.toml decides whether a pack installs, but a broken manifest would
# break every deploy that enables it, and this is where that is caught
# before it reaches a target. The config side (collisions, ordering,
# disabled, unknown keys) is covered by scripts/test-packs.sh.
#
# CONFIG_DIR is pointed at a directory that does not exist so that
# packs_dir_for sees only the repo: a pack the operator happens to have in
# ~/.config must not change the verdict of a repo check.
CONFIG_DIR="$DIR/.check-components-no-config"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/packs.sh
source "$DIR/lib/packs.sh"

if ! grep -q 'lib/packs.sh' "$DEPLOY"; then
  fail "deploy.sh does not source lib/packs.sh"
fi
if ! grep -q 'lib/packs.sh' "$STATUS"; then
  fail "status.sh does not source lib/packs.sh"
fi
if ! grep -qE '^[[:space:]]*packs\)' "$PROBE"; then
  fail "probe.sh has no 'packs' mode"
fi
if ! grep -qE '^[[:space:]]*packs\)' "$STATUS"; then
  fail "status.sh has no 'packs' drill-down"
fi

pack_count=0
for pack_dir in "$DIR"/scripts/packs/*/; do
  [ -f "${pack_dir}pack.toml" ] || continue
  pack_count=$((pack_count + 1))
  if ! packs_validate "${pack_dir%/}"; then
    fail "pack $(basename "${pack_dir%/}"): manifest or scripts are invalid"
  fi
done
echo "  packs: $pack_count repo pack(s) checked"

# --- report ----------------------------------------------------------------
if [ "$FAILED" -eq 0 ]; then
  echo "OK: every registered component is installed by deploy.sh and reported by status.sh"
  exit 0
fi
echo "" >&2
echo "$FAILED parity failure(s)" >&2
exit 1
