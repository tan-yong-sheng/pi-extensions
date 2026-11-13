#!/usr/bin/env bash
# status.sh — Check fleet health from the control machine.
#
# The columns come from lib/components.tsv, the registry that deploy.sh also
# reads. A component that deploy.sh installs is therefore always reported
# here. See docs/ADR-003-component-parity.md.
#
# Usage:
#   ./status.sh                         # compact overview for all hosts
#   ./status.sh <host>...               # compact overview for specific hosts
#   ./status.sh <component> [host...]   # component drill-down
#   ./status.sh --all                   # all hosts in vms.txt or ssh_config
#
# Components: see lib/components.tsv, or run
#   ./status.sh --list
#
# A target is a traditional SSH host, or a provider target written
# "<transport>:<name>", for example "instabox:dev-box".
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config or vms.txt
#   Override: SSH_CONFIG_FILE=... VMS_FILE=... ./status.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}
# shellcheck source=lib/transport.sh
source "$DIR/lib/transport.sh"
# shellcheck source=lib/ssh.sh
source "$DIR/lib/ssh.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.env}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"
SCRIPTS_DIR="$DIR/scripts"
REGISTRY="$DIR/lib/components.tsv"
PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
MODE="overview"
SERVICE=""
TARGETS=()
TARGET=""
LIST_ONLY=false

# ---------------------------------------------------------------------------
# Load config file if it exists (does not override existing env vars)
# ---------------------------------------------------------------------------
if [ -f "$CONFIG_FILE" ]; then
  # A config file the user cannot read must not abort the run: --help and
  # diagnostics still need to work. `if !` disables errexit for the source,
  # so an unreadable file is reported, not fatal.
  if ! { set -a; . "$CONFIG_FILE"; } 2>/dev/null; then
    echo "WARNING: $CONFIG_FILE is not readable; its settings are ignored." >&2
  fi
  set +a
fi

# ---------------------------------------------------------------------------
# Registry access
#
# The registry is a pipe-separated table. Values must not contain "|".
# ---------------------------------------------------------------------------

# registry_rows — print the registry rows, comments and blank lines removed.
registry_rows() {
  grep -v '^[[:space:]]*#' "$REGISTRY" | grep -v '^[[:space:]]*$'
}

# registry_field KEY FIELD — print one field of the row whose key is KEY.
registry_field() {
  local want_key="$1" want_field="$2" row
  while IFS='|' read -r key label probe_mode kind install notes; do
    [ "$key" = "$want_key" ] || continue
    case "$want_field" in
      key) printf '%s' "$key" ;;
      label) printf '%s' "$label" ;;
      probe_mode) printf '%s' "$probe_mode" ;;
      kind) printf '%s' "$kind" ;;
      install) printf '%s' "$install" ;;
      notes) printf '%s' "$notes" ;;
    esac
    return 0
  done < "$REGISTRY"
  return 1
}

# registry_keys — print every component key, in registry order.
registry_keys() {
  registry_rows | cut -d'|' -f1
}

# registry_mode KEY — the probe mode for a component, or the key itself.
registry_mode() {
  local m
  m="$(registry_field "$1" probe_mode 2>/dev/null || true)"
  printf '%s' "${m:-$1}"
}

# registry_is_key CANDIDATE — true when CANDIDATE names a component.
registry_is_key() {
  registry_field "$1" key >/dev/null 2>&1
}

# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --all)
      shift
      ;;
    --list)
      LIST_ONLY=true
      shift
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      # The first bare word is a component if it names one; anything else
      # is a host.
      if [ "$MODE" = "overview" ] && registry_is_key "$1"; then
        MODE="service"
        SERVICE="$1"
      else
        TARGETS+=("$1")
      fi
      shift
      ;;
  esac
done

if [ "$LIST_ONLY" = true ]; then
  printf "%-18s %-12s %-10s %s\n" "KEY" "LABEL" "KIND" "PROBE MODE"
  printf "%-18s %-12s %-10s %s\n" "------------------" "------------" "----------" "----------"
  while IFS='|' read -r key label probe_mode kind install notes; do
    printf "%-18s %-12s %-10s %s\n" "$key" "$label" "$kind" "$probe_mode"
  done < <(registry_rows)
  exit 0
fi

load_targets() {
  if [ ${#TARGETS[@]} -ne 0 ]; then
    return
  fi
  if [ -r "$VMS_FILE" ]; then
    while IFS= read -r line; do
      line="${line%%#*}"; line="$(echo "$line" | xargs)"
      [ -n "$line" ] && TARGETS+=("$line")
    done < "$VMS_FILE"
  elif [ -r "$SSH_CONFIG_FILE" ]; then
    while IFS= read -r line; do
      case "$line" in
        Host\ *|host\ *)
          for h in ${line#*[Hh][Oo][Ss][Tt] }; do
            [ "$h" != "*" ] && [[ "$h" != *"*"* ]] && TARGETS+=("$h")
          done ;;
      esac
    done < "$SSH_CONFIG_FILE"
  else
    echo "No targets. Create $SSH_CONFIG_FILE, $VMS_FILE, or pass hosts as arguments." >&2
    exit 1
  fi
}

load_targets
if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "No targets configured." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Probe helpers
# ---------------------------------------------------------------------------

# probe_remote MODE [ARG...] — run the probe script on the target and return
# its pipe-separated output.
#
# The probe stages a script over the transport and runs it, which is two
# round trips. A busy or briefly unreachable target can fail the staging
# without the target being down, so one retry keeps a transient blip from
# showing up as an unknown service.
probe_remote() {
  local mode="$1"
  shift
  if transport_run_script "$TARGET" "$SCRIPTS_DIR/probe.sh" "$mode" "$@"; then
    return 0
  fi
  sleep 2
  transport_run_script "$TARGET" "$SCRIPTS_DIR/probe.sh" "$mode" "$@"
}

# overview_value KEY OUT — read one component's status out of the overview
# probe output, which is "key:value|key:value|...".
#
# Reading by key rather than by position means a new component in the
# registry cannot silently shift the columns of an existing one.
overview_value() {
  local want_key="$1" out="$2" pair
  local IFS='|'
  for pair in $out; do
    case "$pair" in
      "$want_key":*) printf '%s' "${pair#*:}"; return 0 ;;
    esac
  done
  return 1
}

# dotfiles_manifest DIR — build the manifest of tracked dotfiles with their
# checksums, and print its path. The probe compares the target's copies
# against it.
#
# The manifest is written under a private temp directory and removed by the
# caller.
dotfiles_manifest() {
  local dir="$1"
  mkdir -p "$dir"
  local manifest="$dir/dotfiles.manifest"
  : > "$manifest"
  (
    cd "$PI_AGENT_DIR" || exit 1
    local rel sha
    while IFS= read -r rel; do
      [ -n "$rel" ] || continue
      sha="$(sha256sum "$rel" 2>/dev/null | cut -d' ' -f1)"
      [ -n "$sha" ] || continue
      # dotfiles/.config/x -> .config/x, relative to $HOME on the target.
      printf '%s  %s\n' "$sha" ".${rel#dotfiles}" >> "$manifest"
    done < <(git ls-files 'dotfiles/.config/*' 2>/dev/null || true)
  )
  printf '%s' "$manifest"
}

print_summary() {
  echo "============================================================"
  echo "  $ONLINE online, $OFFLINE offline, ${#TARGETS[@]} total"
  echo "============================================================"
}

ONLINE=0
OFFLINE=0

if [ "$MODE" = "overview" ]; then
  # The overview has one column per registry component, in registry order.
  # The header is built from the registry so a new component shows up here
  # without a second edit.
  OVERVIEW_KEYS=()
  while IFS= read -r k; do OVERVIEW_KEYS+=("$k"); done < <(registry_keys)

  echo "============================================================"
  echo "  Fleet Status — $(date '+%Y-%m-%d %H:%M:%S')"
  echo "============================================================"

  # HOST, PROV, SSH, then one column per component.
  header="HOST PROV SSH"
  sep="------------------ ------ --------"
  for k in "${OVERVIEW_KEYS[@]}"; do
    label="$(registry_field "$k" label)"
    header="$header $label"
    sep="$sep ---------"
  done
  printf "%s\n" "$header"
  printf "%s\n" "$sep"

  for host in "${TARGETS[@]}"; do
    TARGET="$host"
    DISPLAY_HOST="$host"
    # Provenance: a provider target was created and managed by that
    # provider; a bare name is a host the operator runs themselves.
    prov="manual"
    case "$host" in
      *:*) prov="${host%%:*}" ;;
    esac

    if ! transport_reachable "$TARGET"; then
      row="$DISPLAY_HOST $prov DOWN"
      for k in "${OVERVIEW_KEYS[@]}"; do row="$row -"; done
      printf "%s\n" "$row"
      OFFLINE=$((OFFLINE + 1))
      continue
    fi
    out="$(probe_remote overview 2>/dev/null || echo '')"
    row="$DISPLAY_HOST $prov UP"
    for k in "${OVERVIEW_KEYS[@]}"; do
      v="$(overview_value "$k" "$out" 2>/dev/null || true)"
      row="$row ${v:--}"
    done
    printf "%s\n" "$row"
    ONLINE=$((ONLINE + 1))
  done
  print_summary
  echo "  Components: $(registry_keys | tr '\n' ' ')"
  echo "  Hint: ./status.sh <component> [host...] for details"
  echo "============================================================"
  exit 0
fi

echo "============================================================"
echo "  Component Status: $SERVICE — $(date '+%Y-%m-%d %H:%M:%S')"
echo "============================================================"

# The drill-down shape differs per component: a provider test and a daemon
# are not the same kind of fact as a version string. Each case prints the
# columns that say something about that component.
case "$SERVICE" in
  tailscale)
    printf "%-18s %-10s %-16s %-20s %s\n" "HOST" "PRESENT" "TAILSCALE_IP" "STATE" "VERSION"
    printf "%-18s %-10s %-16s %-20s %s\n" "------------------" "----------" "----------------" "--------------------" "-------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-16s %-20s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote tailscale 2>/dev/null || echo '0|||')"
      IFS='|' read -r present state ip ver <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-16s %-20s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-10s %-16s %-20s %s\n" "$DISPLAY_HOST" "OK" "${ip:--}" "${state:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  magpie)
    printf "%-18s %-9s %-9s %-8s %-24s %s\n" "HOST" "PROVIDER" "DAEMON" "AGENTS" "VERSION" "SYNC/MODEL"
    printf "%-18s %-9s %-9s %-8s %-24s %s\n" "------------------" "---------" "---------" "--------" "------------------------" "----------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-9s %-9s %-8s %-24s %s\n" "$DISPLAY_HOST" "-" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote magpie 2>/dev/null || echo '0|?|?|?|?|?')"
      IFS='|' read -r present prov daemon agents ver sync_sig <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-9s %-9s %-8s %-24s %s\n" "$DISPLAY_HOST" "MISSING" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-9s %-9s %-8s %-24s %s\n" "$DISPLAY_HOST" "${prov:--}" "${daemon:--}" "${agents:--}" "${ver:--}" "${sync_sig:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  magpie-daemon)
    printf "%-18s %-10s %-10s %s\n" "HOST" "PRESENT" "SERVICE" "VERSION"
    printf "%-18s %-10s %-10s %s\n" "------------------" "----------" "----------" "-------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-10s %s\n" "$DISPLAY_HOST" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote magpie-daemon 2>/dev/null || echo '0||')"
      IFS='|' read -r present daemon ver <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-10s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-"
      else
        printf "%-18s %-10s %-10s %s\n" "$DISPLAY_HOST" "OK" "${daemon:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  provider)
    printf "%-18s %-10s %-10s %s\n" "HOST" "PRESENT" "PROVIDER" "SYNC/MODEL"
    printf "%-18s %-10s %-10s %s\n" "------------------" "----------" "----------" "----------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-10s %s\n" "$DISPLAY_HOST" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote provider 2>/dev/null || echo '0||')"
      IFS='|' read -r present prov sync_sig <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-10s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-"
      else
        printf "%-18s %-10s %-10s %s\n" "$DISPLAY_HOST" "OK" "${prov:--}" "${sync_sig:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  t3)
    printf "%-18s %-10s %-12s %-8s %s\n" "HOST" "PRESENT" "SERVICE" "MODE" "VERSION"
    printf "%-18s %-10s %-12s %-8s %s\n" "------------------" "----------" "------------" "--------" "-------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-12s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote t3 2>/dev/null || echo '0||||')"
      IFS='|' read -r present ver svc mode <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-12s %-8s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-10s %-12s %-8s %s\n" "$DISPLAY_HOST" "OK" "${svc:--}" "${mode:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  pi|coding-agent)
    printf "%-18s %-10s %-12s %-12s %s\n" "HOST" "PRESENT" "EXTENSIONS" "RUNTIME" "VERSION"
    printf "%-18s %-10s %-12s %-12s %s\n" "------------------" "----------" "------------" "------------" "-------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-12s %-12s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote pi 2>/dev/null || echo '0|||')"
      IFS='|' read -r present ver ext_count runtime <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-12s %-12s %s\n" "$DISPLAY_HOST" "MISSING" "${ext_count:-0}" "${runtime:--}" "-"
      else
        printf "%-18s %-10s %-12s %-12s %s\n" "$DISPLAY_HOST" "OK" "${ext_count:-0}" "${runtime:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  extensions)
    printf "%-18s %-10s %-12s %s\n" "HOST" "PRESENT" "EXTENSIONS" "VERSION"
    printf "%-18s %-10s %-12s %s\n" "------------------" "----------" "------------" "-------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-12s %s\n" "$DISPLAY_HOST" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote extensions 2>/dev/null || echo '0|0|-')"
      IFS='|' read -r present count expected <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-12s %s\n" "$DISPLAY_HOST" "MISSING" "${count:-0}" "-"
      else
        printf "%-18s %-10s %-12s %s\n" "$DISPLAY_HOST" "OK" "${count:-0}" "${expected:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  agent-routing)
    printf "%-18s %-10s %s\n" "HOST" "PRESENT" "AGENTS ROUTED"
    printf "%-18s %-10s %s\n" "------------------" "----------" "---------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %s\n" "$DISPLAY_HOST" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote agent-routing 2>/dev/null || echo '0')"
      count="$(printf '%s' "${out%%|*}" | tr -d '[:space:]')"
      if [ "${count:-0}" -gt 0 ] 2>/dev/null; then p="OK"; else p="NONE"; fi
      printf "%-18s %-10s %s\n" "$DISPLAY_HOST" "$p" "${count:-0}"
      ONLINE=$((ONLINE + 1))
    done
    ;;
  dotfiles-repo)
    printf "%-18s %-10s %-12s %s\n" "HOST" "PRESENT" "FILES" "PATH"
    printf "%-18s %-10s %-12s %s\n" "------------------" "----------" "------------" "------------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-12s %s\n" "$DISPLAY_HOST" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote dotfiles-repo 2>/dev/null || echo '0|0')"
      IFS='|' read -r present count <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-12s %s\n" "$DISPLAY_HOST" "MISSING" "${count:-0}" "~/.pi/agent/dotfiles"
      else
        printf "%-18s %-10s %-12s %s\n" "$DISPLAY_HOST" "OK" "${count:-0}" "~/.pi/agent/dotfiles"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  ext-deps)
    printf "%-18s %-10s %-8s %-8s %s\n" "HOST" "PRESENT" "HAVE" "TOTAL" "MISSING"
    printf "%-18s %-10s %-8s %-8s %s\n" "------------------" "----------" "--------" "--------" "-------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-8s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      out="$(probe_remote ext-deps 2>/dev/null || echo '0|0|')"
      IFS='|' read -r have total missing <<< "$out"
      if [ "${have:-0}" -gt 0 ] 2>/dev/null; then p="OK"; else p="MISSING"; fi
      printf "%-18s %-10s %-8s %-8s %s\n" "$DISPLAY_HOST" "$p" "${have:-0}" "${total:-0}" "${missing:--}"
      ONLINE=$((ONLINE + 1))
    done
    ;;
  dotfiles)
    # Drift is measured against the control machine's tracked dotfiles, so
    # the manifest is staged on the target before the probe runs.
    printf "%-18s %-10s %-8s %-8s %s\n" "HOST" "PRESENT" "MATCHED" "TOTAL" "DRIFTED PATHS"
    printf "%-18s %-10s %-8s %-8s %s\n" "------------------" "----------" "--------" "--------" "-------------"
    TMPDIR_BASE="$(mktemp -d "${TMPDIR:-/tmp}/rb-dotfiles.XXXXXX")"
    trap 'rm -rf "$TMPDIR_BASE"' EXIT
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$host"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-8s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "SSH DOWN"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      manifest="$TMPDIR_BASE/dotfiles.manifest"
      dotfiles_manifest "$TMPDIR_BASE" >/dev/null
      transport_put "$TARGET" "$manifest" "/tmp/.rb-dotfiles.manifest" >/dev/null 2>&1 || true
      out="$(probe_remote dotfiles "/tmp/.rb-dotfiles.manifest" 2>/dev/null || echo '0|0|0|')"
      IFS='|' read -r present matched total drift <<< "$out"
      if [ "${present:-0}" = "1" ]; then p="OK"; else p="MISSING"; fi
      printf "%-18s %-10s %-8s %-8s %s\n" "$DISPLAY_HOST" "$p" "${matched:-0}" "${total:-0}" "${drift:--}"
      ONLINE=$((ONLINE + 1))
    done
    ;;
  *)
    echo "Unknown component: $SERVICE" >&2
    echo "Run './status.sh --list' to see the components." >&2
    exit 1
    ;;
esac

print_summary
