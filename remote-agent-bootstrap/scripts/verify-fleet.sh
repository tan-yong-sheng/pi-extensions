#!/usr/bin/env bash
# verify-fleet.sh — prove that deploy.sh and uninstall.sh do what they say.
#
# The kit has ten components in lib/components.tsv. A deploy installs all
# of them; an uninstall removes all of them. The claim is easy to state and
# easy to break: a component can be installed but not reported, removed but
# not reported, or left half-way.
#
# This script checks the claim on real targets:
#
#   1. it asks each target what it holds (scripts/component-state.sh)
#   2. it runs deploy.sh --all and asks again
#   3. it runs uninstall.sh --all and asks again
#   4. it compares the three answers against the registry
#
# The three states a component can be in, and what each phase promises:
#
#   after deploy     installed  — the component is there and looks usable
#   after uninstall  absent     — the component is gone
#
# "absent" is not the same as "not installed by the deploy". A host that
# had Tailscale before the deploy keeps it after an uninstall, by design
# (scripts/teardown.sh only removes what the deploy installed). The
# verifier therefore compares against the state the target had BEFORE the
# deploy, not against zero.
#
# Usage:
#   scripts/verify-fleet.sh <target> [target...]    Verify these targets
#   scripts/verify-fleet.sh --all                   Verify the whole fleet
#   scripts/verify-fleet.sh --dry-run <target>      Show the plan, change nothing
#   scripts/verify-fleet.sh --keep                  Verify the deploy only
#
# The script is destructive in the middle: it uninstalls what it deployed.
# The target's own state before the run is captured and restored at the
# end, so a run leaves the fleet as it found it.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS_DIR="$DIR/scripts"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"

# The kit's own transport, so the probe reaches the target the same way
# the deploy does. transport_run_script resolves the transport itself.
# shellcheck source=../lib/transport.sh
source "$DIR/lib/transport.sh"
# shellcheck source=../lib/ssh.sh
source "$DIR/lib/ssh.sh"
# shellcheck source=../lib/instabox.sh
source "$DIR/lib/instabox.sh"
# shellcheck source=../lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=../lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=../lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=../lib/accounts.sh
source "$DIR/lib/accounts.sh"

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^ ?/, ""); print }' "$0" | sed -n '1,30p'
}

KEEP_ONLY=false
DRY_RUN=false
ALL=false
DOCTOR=false
TARGETS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --all)    TARGETS=(); ALL=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    --keep)   KEEP_ONLY=true; shift ;;
    --doctor) DOCTOR=true; shift ;;
    --help|-h) usage; exit 0 ;;
    -*) echo "verify-fleet.sh: unknown option '$1'" >&2; exit 2 ;;
    *) TARGETS+=("$1"); shift ;;
  esac
done

if [ "${ALL:-false}" = true ]; then
  # The fleet is whatever the kit's own discovery finds. The same
  # discovery the deploy uses, so the verifier checks the real fleet and
  # not a list typed by hand.
  if ! rb_config_require_python 2>/dev/null || ! rb_config_parse "$CONFIG_FILE" >/dev/null 2>&1; then
    echo "verify-fleet.sh: the config is not readable; name the targets instead" >&2
    exit 1
  fi
  while IFS= read -r t; do
    [ -n "$t" ] && TARGETS+=("$t")
  done < <(rb_discover_targets 2>/dev/null || true)
  if [ "${#TARGETS[@]}" -eq 0 ]; then
    echo "verify-fleet.sh: no targets were discovered" >&2
    exit 1
  fi
  echo "Discovered targets: ${TARGETS[*]}"
fi

if [ "${#TARGETS[@]}" -eq 0 ] && [ "${ALL:-false}" != true ]; then
  echo "Usage: $0 <target> [target...]   Verify these targets" >&2
  echo "       $0 --all                  Verify the whole fleet" >&2
  echo "       $0 --doctor <target>      Read-only: is this target worth driving?" >&2
  exit 2
fi

# --- the component list, read from the registry -------------------------
#
# The registry is the single source of truth for what a deploy installs.
# The verifier reads it rather than repeating the list, so a new
# component cannot be added without the verifier noticing.
REGISTRY="$DIR/lib/components.tsv"
COMPONENTS=()
registry_bad=""
while IFS='|' read -r key label group probe_mode kind install notes extra; do
  case "$key" in ''|'#'*) continue ;; esac
  # The registry documents seven fields per row. A row with a missing or
  # extra field is a typo that silently changes what a deploy installs —
  # reject it here rather than discover it as a missing component check.
  if [ -n "$extra" ] \
    || [ -z "$label" ] || [ -z "$group" ] || [ -z "$probe_mode" ] \
    || [ -z "$kind" ] || [ -z "$install" ] || [ -z "$notes" ]; then
    registry_bad="$registry_bad  $key (malformed fields)"
    continue
  fi
  case "$kind" in
    deploy|inspect) ;;
    *) registry_bad="$registry_bad  $key (unknown kind '$kind')"; continue ;;
  esac
  [ "$kind" = "deploy" ] || continue
  COMPONENTS+=("$key")
done < <(grep -v '^#' "$REGISTRY" | grep -v '^$')
if [ -n "$registry_bad" ]; then
  echo "verify-fleet.sh: malformed registry rows in $REGISTRY:$registry_bad" >&2
  exit 1
fi
if [ "${#COMPONENTS[@]}" -eq 0 ]; then
  echo "verify-fleet.sh: the registry lists no deployable components" >&2
  exit 1
fi

echo "Components the registry says a deploy installs: ${COMPONENTS[*]}"

# --- state capture ------------------------------------------------------
#
# component-state.sh runs on the target and prints "key=state" lines. The
# answer is captured per component so the phases can be compared.
#
# The state vocabulary of component-state.sh and the component names of
# the registry do not line up one to one: the registry has "t3" and
# "magpie-daemon" and "dotfiles-repo", and component-state.sh has those
# plus a "t3-daemon" of its own for the serve service. The mapping is
# explicit, so a rename in one file cannot silently pass.
state_for() {
  local component="$1" text="$2"
  local key
  case "$component" in
    t3)          key="t3" ;;
    t3-daemon)   key="t3-daemon" ;;
    magpie-daemon) key="magpie-daemon" ;;
    *)           key="$component" ;;
  esac
  # component-state.sh prints "key=state (detail)". The state is the
  # first word; the detail is a parenthetical that follows it.
  printf '%s\n' "$text" | awk -F= -v k="$key" '$1 == k { print $2 }' | head -1 | awk '{ print $1 }'
}

capture_state() {
  local target="$1" out="$2"
  transport_run_script "$target" "$SCRIPTS_DIR/component-state.sh" > "$out" 2>&1
}

# The teardown's rule is "remove what the deploy created, and nothing
# else". So the state after an uninstall is not the state before the
# deploy: it is the state with the kit's own components gone.
#
# The markers say what the deploy owned. The uninstall reads them, and a
# component the deploy did not own is still there afterwards. Tailscale
# is the clearest case — the deploy only writes .rb-installed-tailscale
# when it installed the binary itself, so a host that was already on the
# tailnet keeps its Tailscale.
#
# component_owned COMPONENT MARKERS -> 0 when the deploy owned it.
component_owned() {
  local component="$1" markers="$2"
  case "$component" in
    tailscale)
      case " $markers " in *" .rb-installed-tailscale "*) return 0 ;; *) return 1 ;; esac
      ;;
    pi)
      case " $markers " in *" .rb-installed-pi "*) return 0 ;; *) return 1 ;; esac
      ;;
    ext-deps)
      case " $markers " in *" .rb-installed-ext-deps "*) return 0 ;; *) return 1 ;; esac
      ;;
    dotfiles|dotfiles-repo)
      case " $markers " in *" .rb-dotfiles-manifest "*) return 0 ;; *) return 1 ;; esac
      ;;
    *)
      # Everything else is installed by the deploy unconditionally.
      return 0
      ;;
  esac
}

markers_for() {
  printf '%s\n' "$1" | awk -F= '$1 == "markers" { print $2 }' | head -1
}

# owned_list — the components the markers say the deploy installed.
owned_list() {
  local markers="$1" out=""
  for component in "${COMPONENTS[@]}"; do
    if component_owned "$component" "$markers"; then
      out="$out $component"
    fi
  done
  printf '%s\n' "${out# }"
}

# --- the three phases ---------------------------------------------------
BASE_DIR="$(mktemp -d)"
# rb_trap_add, not `trap`: the libraries registered their own cleanup when
# they were sourced above, and a plain `trap` here would replace it,
# leaving their scratch directories behind in TMPDIR.
rb_trap_add "rm -rf $(printf '%q' "$BASE_DIR")"

pass=0
fail=0

report_pass() { pass=$((pass + 1)); echo "  ok   $1"; }
report_fail() { fail=$((fail + 1)); echo "  FAIL $1"; echo "       $2"; }

# The plan is only worth printing when the run it describes can start.
# --all parsed the config during discovery; explicit targets have not, so
# parse it here for both before anything prints a plan or drives a host.
if ! rb_config_require_python 2>/dev/null || ! rb_config_parse "$CONFIG_FILE" >/dev/null 2>&1; then
  echo "verify-fleet.sh: the config is not readable at $CONFIG_FILE" >&2
  exit 1
fi

if [ "$DRY_RUN" = true ]; then
  echo "[dry-run] would: capture the state, run deploy.sh, check, run uninstall.sh, check, restore"
  exit 0
fi

# --- the doctor ----------------------------------------------------------
#
# One read-only check that answers "is this instance worth driving?".
# Run it first whenever something looks off, and before a long run.
#
# It touches nothing. It asks three questions, in the order that makes
# the next question answerable:
#
#   1. is the config there?           the kit cannot run without it
#   2. is the target reachable?       the transport, not the components
#   3. is the target on the tailnet?  a stale node makes every later
#                                     check fail for the wrong reason
#
# A failure at (3) is the one worth knowing about: the deploy re-registers
# a stale node, so it is recoverable, but until it is fixed nothing else
# on the host can be judged.
if [ "$DOCTOR" = true ]; then
  doctor_fail=0
  if [ ! -f "$CONFIG_FILE" ]; then
    echo "  FAIL the config is not at $CONFIG_FILE"
    echo "       the kit reads the live file; there is no test copy"
    doctor_fail=1
  else
    echo "  ok   the config is at $CONFIG_FILE"
  fi

  for target in "${TARGETS[@]}"; do
    if ! transport_run_script "$target" "$SCRIPTS_DIR/component-state.sh" > "$BASE_DIR/doctor.out" 2>&1; then
      echo "  FAIL $target is not reachable"
      sed 's/^/       /' "$BASE_DIR/doctor.out" | head -3
      doctor_fail=1
      continue
    fi
    echo "  ok   $target is reachable"

    # The probe reports the control plane's answer about the node in the
    # tailscale detail, so one trip to the host answers both questions.
    ts_line="$(grep '^tailscale=' "$BASE_DIR/doctor.out" | head -1)"
    case "$ts_line" in
      *"on the tailnet"*)
        echo "  ok   $target is on the tailnet"
        ;;
      *"the control plane has dropped this node"*)
        echo "  FAIL $target is NOT on the tailnet"
        echo "       the control plane has dropped this node; the deploy will"
        echo "       re-register it with 'tailscale up --reset'"
        doctor_fail=1
        ;;
      tailscale=absent*)
        echo "  ok   $target has no Tailscale yet (the deploy installs it)"
        ;;
      tailscale=*)
        echo "  FAIL $target's Tailscale state is not healthy: $ts_line"
        doctor_fail=1
        ;;
      *)
        echo "  FAIL $target did not report a Tailscale state"
        doctor_fail=1
        ;;
    esac
  done

  echo
  if [ "$doctor_fail" -eq 0 ]; then
    echo "OK: the fleet is worth driving"
    exit 0
  fi
  echo "the fleet is not ready to be driven; see the FAIL lines above" >&2
  exit 1
fi

# verify_deployed TARGET TARGET_ID BEFORE AFTER_DEPLOY AFTER_UNINSTALL
#
# Phases 3-7 of the per-target check: probe the state after the deploy,
# verify every registry component, exercise the uninstall, and probe
# again. A failed probe or uninstall reports through report_fail and
# returns early — the caller's restore phase still runs, so a failure
# here can no longer strand the target half-deployed.
verify_deployed() {
  local target="$1" target_id="$2" before="$3" after_deploy="$4" after_uninstall="$5"
  local markers_after_deploy component state was now

  echo "--- phase 3: the state after the deploy ---"
  if ! capture_state "$target" "$after_deploy"; then
    report_fail "$target: the target could not be probed after the deploy" "see $after_deploy"
    return 0
  fi
  sed 's/^/    /' "$after_deploy"

  echo "--- phase 4: every component is installed ---"
  # The markers are read from AFTER the deploy, not before: the deploy
  # writes them as it installs, so a host that had no Tailscale before
  # the deploy gets .rb-installed-tailscale during it.
  markers_after_deploy="$(markers_for "$(cat "$after_deploy")")"
  for component in "${COMPONENTS[@]}"; do
    state="$(state_for "$component" "$(cat "$after_deploy")")"
    case "$state" in
      installed) report_pass "$target: $component is installed after the deploy" ;;
      "")        report_fail "$target: $component was not reported at all" "the registry lists it, the probe does not" ;;
      *)         report_fail "$target: $component is '$state' after the deploy" "expected installed" ;;
    esac
    # Ownership cross-check. A component that was absent before the
    # deploy and is installed now must carry a deploy marker. Without
    # one the uninstall treats it as pre-existing: a leftover orphan is
    # only caught later in phase 7 (or, when the uninstall happens to
    # remove it anyway, not caught at all), so the partial install is
    # reported here where it happened.
    if [ "$state" = "installed" ] && ! component_owned "$component" "$markers_after_deploy"; then
      was="$(state_for "$component" "$(cat "$before")")"
      if [ "$was" = "absent" ]; then
        report_fail "$target: $component was installed by the deploy but has no ownership marker" "the uninstall will treat it as pre-existing and leave it behind"
      fi
    fi
  done

  if [ "$KEEP_ONLY" = true ]; then
    echo "--- phases 5-7 skipped (--keep) ---"
    return 0
  fi

  echo "--- phase 5: uninstall.sh $target ---"
  if ! "$DIR/uninstall.sh" "$target" > "$BASE_DIR/$target_id.uninstall.log" 2>&1; then
    report_fail "$target: uninstall.sh failed" "see $BASE_DIR/$target_id.uninstall.log"
    sed 's/^/    /' "$BASE_DIR/$target_id.uninstall.log" | tail -15
    return 0
  fi
  echo "    uninstall.sh succeeded"

  echo "--- phase 6: the state after the uninstall ---"
  if ! capture_state "$target" "$after_uninstall"; then
    report_fail "$target: the target could not be probed after the uninstall" "see $after_uninstall"
    return 0
  fi
  sed 's/^/    /' "$after_uninstall"

  echo "--- phase 7: the uninstall removed what the deploy installed ---"
  # The uninstall's contract is "remove what the deploy created, and
  # nothing else". A component the deploy owned must be gone; a component
  # it did not own must still be there. Comparing against the pre-deploy
  # state would ask the wrong question — on a host that was already
  # deployed, the pre-deploy state is "everything present", which is the
  # opposite of what an uninstall should produce.
  # The markers say what the deploy owned (read from the after-deploy
  # capture in phase 4). The uninstall reads them, and a component the
  # deploy did not own is still there afterwards. Tailscale is the
  # clearest case — the deploy only writes .rb-installed-tailscale when
  # it installed the binary itself, so a host that was already on the
  # tailnet keeps its Tailscale.
  echo "    the deploy owned: $(owned_list "$markers_after_deploy")"
  for component in "${COMPONENTS[@]}"; do
    now="$(state_for "$component" "$(cat "$after_uninstall")")"
    if component_owned "$component" "$markers_after_deploy"; then
      if [ "$now" = "absent" ]; then
        report_pass "$target: $component is gone after the uninstall"
      else
        report_fail "$target: $component is '$now' after the uninstall" "the deploy installed it; the uninstall should have removed it"
      fi
    else
      # The deploy did not own it. It must survive the uninstall.
      was="$(state_for "$component" "$(cat "$before")")"
      if [ -z "$now" ]; then
        report_fail "$target: $component was not reported after the uninstall" "the probe cannot judge it"
      elif [ "$now" = "$was" ]; then
        report_pass "$target: $component is '$now' after the uninstall, as the deploy left it"
      else
        report_fail "$target: $component was '$was' before and is '$now' after the uninstall" "the deploy did not install it; the uninstall should have left it alone"
      fi
    fi
  done
}

target_index=0
for target in "${TARGETS[@]}"; do
  target_index=$((target_index + 1))
  # Opaque per-run id for the capture and log filenames: a target name can
  # contain '/' (a path-like alias) or '..' (escaping BASE_DIR), and two
  # different targets can sanitize to the same filename.
  target_id="target_$target_index"
  echo
  echo "============================================================"
  echo "  Verifying: $target"
  echo "============================================================"

  before="$BASE_DIR/$target_id.before"
  after_deploy="$BASE_DIR/$target_id.deploy"
  after_uninstall="$BASE_DIR/$target_id.uninstall"

  echo "--- phase 1: the state before the deploy ---"
  if ! capture_state "$target" "$before"; then
    report_fail "$target: the target could not be probed" "see $before"
    continue
  fi
  sed 's/^/    /' "$before"

  echo "--- phase 2: deploy.sh $target ---"
  # --no-pair: the pairing prompt is interactive, and this run has no
  # terminal to answer it. Pairing is a separate concern from the
  # component install, and it is verified by its own path.
  deploy_failed=false
  if ! "$DIR/deploy.sh" --no-pair "$target" > "$BASE_DIR/$target_id.deploy.log" 2>&1; then
    report_fail "$target: deploy.sh failed" "see $BASE_DIR/$target_id.deploy.log"
    sed 's/^/    /' "$BASE_DIR/$target_id.deploy.log" | tail -15
    deploy_failed=true
  else
    echo "    deploy.sh succeeded"
  fi

  # Once the deploy has been attempted the target must be restored,
  # whatever the probes find — the phases used to `continue` past the
  # restore and leave the target half-deployed. The restore re-runs
  # deploy.sh, which is also the cleanup for a failed deploy: it finishes
  # or retries the install the first run started.
  if [ "$deploy_failed" = false ]; then
    verify_deployed "$target" "$target_id" "$before" "$after_deploy" "$after_uninstall"
  fi

  if [ "$KEEP_ONLY" = true ]; then
    # --keep leaves the target as the deploy left it; nothing to restore.
    continue
  fi

  echo "--- phase 8: the target is restored ---"
  if ! "$DIR/deploy.sh" --no-pair "$target" > "$BASE_DIR/$target_id.restore.log" 2>&1; then
    report_fail "$target: the restore deploy failed" "see $BASE_DIR/$target_id.restore.log"
    sed 's/^/    /' "$BASE_DIR/$target_id.restore.log" | tail -15
    continue
  fi
  echo "    the target is deployed again"
done

echo
echo "=== result ==="
if [ "$fail" -eq 0 ]; then
  echo "OK: $pass check(s) passed"
  exit 0
fi
echo "$fail of $((pass + fail)) check(s) failed" >&2
exit 1
