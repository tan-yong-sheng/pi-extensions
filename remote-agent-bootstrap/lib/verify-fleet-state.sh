#!/usr/bin/env bash
# lib/verify-fleet-state.sh — reading a target's component state.
#
# verify-fleet.sh asks each target what it holds (scripts/component-state.sh
# runs there and prints "key=state (detail)" lines) and compares the
# answers across the deploy and the uninstall. These helpers are that
# comparison, kept out of the driver so the driver reads as the sequence of
# phases rather than as a parsing library.
#
# Functions:
#   state_for COMPONENT TEXT      the state word of one component
#   capture_state TARGET OUT      run the probe on the target, into OUT
#   component_owned COMPONENT MARKERS  0 when the deploy owned it
#   markers_for TEXT              the ownership markers of one answer
#   owned_list MARKERS            the components the markers say were owned
#
# Dependencies: lib/transport.sh (transport_run_script), via the caller.

# The state vocabulary of component-state.sh and the component names of the
# registry do not line up one to one: the registry has "t3" and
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
