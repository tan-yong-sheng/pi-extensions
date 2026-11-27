#!/usr/bin/env bash
# status.sh — Check fleet health from the control machine.
#
# The surface is organised by top-level product group, not by component.
# The groups, and the components each one owns, live in lib/components.tsv,
# the registry that deploy.sh also reads. A component that deploy.sh
# installs is therefore always reported here. See
# docs/ADR-003-component-parity.md and docs/ADR-005-grouped-status-surface.md.
#
# Usage:
#   ./status.sh                         # compact overview for all hosts
#   ./status.sh <host>...               # compact overview for specific hosts
#   ./status.sh <group> [host...]       # group drill-down
#   ./status.sh --all                   # all hosts in ssh_config
#   ./status.sh --list                  # list the groups and their components
#
# Groups: tailscale, magpie, t3, pi, dotfiles, packs
# Run ./status.sh --list to see what each group owns.
#
# `packs` exists only when config.toml enables at least one pack (ADR-018):
# a kit with no packs shows no empty column.
#
# A target is a traditional SSH host, or a provider target written
# "<transport>:<name>", for example "instabox:dev-box".
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config
#   Override: SSH_CONFIG_FILE=... ./status.sh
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
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
# shellcheck source=lib/packs.sh
source "$DIR/lib/packs.sh"
# shellcheck source=lib/magpie-sync.sh
source "$DIR/lib/magpie-sync.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
SCRIPTS_DIR="$DIR/scripts"
REGISTRY="$DIR/lib/components.tsv"
PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
MODE="overview"
GROUP=""
TARGETS=()
TARGET=""
LIST_ONLY=false
ALL=false
# The enabled packs as "name<TAB>dir" rows, resolved once below (ADR-018).
PACKS_ROWS=""

# ---------------------------------------------------------------------------
# Load config.toml — parsed, never sourced (ADR-009 decision 6). status.sh
# needs no credentials: it only resolves targets, so a missing or
# unparseable file is fatal only when discovery would need it.
#
# The python check is unconditional: target discovery now reads the
# accounts and their declared machines (ADR-014), so it needs a parser.
# ---------------------------------------------------------------------------
ensure_config_parsed() {
  rb_config_require_python || exit 1
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  fi
}

# ---------------------------------------------------------------------------
# Registry access
#
# The registry is a pipe-separated table. Values must not contain "|".
# ---------------------------------------------------------------------------

# registry_rows — print the registry rows, comments and blank lines removed.
registry_rows() {
  grep -v '^[[:space:]]*#' "$REGISTRY" | grep -v '^[[:space:]]*$'
}

# registry_groups — print every group, in registry order, without repeats.
#
# `packs` is appended when config.toml enables at least one pack. A pack is
# installed by deploy.sh without a registry row (ADR-018), so this is the one
# place that makes it visible in the overview, --list and the drill-down
# dispatch at once.
registry_groups() {
  registry_rows | cut -d'|' -f3 | awk '!seen[$0]++'
  # PACKS_ROWS was resolved once at startup, in this shell: a subshell would
  # only ever see a fresh, empty memo, and re-resolving here would either
  # cost a parse per call or hide a failure behind an empty answer.
  if [ -n "$PACKS_ROWS" ]; then
    echo packs
  fi
}

# group_components GROUP — print the component keys a group owns.
group_components() {
  if [ "$1" = "packs" ]; then
    printf '%s\n' "$PACKS_ROWS" | cut -f1
    return 0
  fi
  registry_rows | awk -F'|' -v g="$1" '$3 == g { print $1 }'
}

# registry_is_group CANDIDATE — true when CANDIDATE names a group.
#
# The producer runs into a variable, not a pipe: under `set -o pipefail`
# `registry_groups | grep -qx` breaks whenever the match is not the last line,
# because grep -q exits early and the still-writing awk takes SIGPIPE, so the
# pipeline reports 141 and the group is misread as a component. Feeding grep
# a here-string keeps the producer's exit status out of the answer.
registry_is_group() {
  local groups
  groups="$(registry_groups)" || return 1
  grep -qxF -- "$1" <<< "$groups"
}

# retired_component CANDIDATE — print the group that now owns a component
# that used to have its own drill-down, or nothing when the name was never
# a component.
#
# The narrow names are gone rather than aliased: a drill-down that only
# shows one column of a group's wide table teaches the operator less than
# the wide table does.
retired_component() {
  local cand="$1" key group
  while IFS='|' read -r key label grp probe_mode kind install notes; do
    [ -n "$key" ] || continue
    if [ "$key" = "$cand" ]; then
      # The component still exists, but it is not a drill-down on its own.
      # Field 3 is the group that owns it, so a new retired component
      # needs no code change here.
      printf '%s' "$grp"; return 0
    fi
  done < "$REGISTRY"
  return 1
}

# ---------------------------------------------------------------------------
# Resolve the enabled packs once, in this shell (ADR-018).
#
# Every helper below runs through command substitution, so the loader's memo
# lives in a subshell and evaporates on return. Resolving here costs one parse
# for the whole run, and a config the loader refuses is fatal: status must not
# answer "no packs" to a question it could only half read.
#
# This runs before the arguments are parsed: the parser asks
# registry_is_group whether an argument names a group, and the "packs" group
# only exists when a pack is enabled. Resolved later, "packs" would look like
# a host name and be probed as one.
#
# A help request parses no config, so the usage text stays readable even
# when the config is broken.
# ---------------------------------------------------------------------------
case " $* " in
  *" -h "*|*" --help "*) usage; exit 0 ;;
esac

magpie_sync_sections=""
if [ -f "$CONFIG_FILE" ]; then
  rb_config_require_python || exit 1
  rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  if ! PACKS_ROWS="$(packs_enabled_list)"; then
    echo "Cannot resolve the enabled packs from $CONFIG_FILE." >&2
    exit 1
  fi
  # The configured magpie sync sections; the probe compares the target's
  # live sync.json against them. Empty keeps the library-only fleet shape.
  eval "$(load_magpie_sync)"
  magpie_sync_sections="${MAGPIE_SYNC_SECTIONS:-}"
fi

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
      ALL=true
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
      # The first bare word is a group if it names one; anything else is
      # a host. Once a group is chosen every later bare word is a host —
      # a second group name or a retired component name is a mistake, not
      # a target.
      if [ "$MODE" = "overview" ] && registry_is_group "$1"; then
        MODE="group"
        GROUP="$1"
      elif owner="$(retired_component "$1")"; then
        echo "'$1' is no longer a drill-down; it is part of the '$owner' group." >&2
        echo "Run './status.sh $owner' for the wide table that includes it." >&2
        exit 2
      elif [ "$MODE" = "group" ] && registry_is_group "$1"; then
        echo "'$1' names a group; a group drill-down takes hosts, not groups." >&2
        exit 2
      else
        TARGETS+=("$1")
      fi
      shift
      ;;
  esac
done

if [ "$ALL" = true ] && [ ${#TARGETS[@]} -gt 0 ]; then
  echo "--all cannot be combined with explicit hosts." >&2
  exit 2
fi
if [ "$LIST_ONLY" = true ] && [ ${#TARGETS[@]} -gt 0 ]; then
  echo "--list cannot be combined with explicit hosts." >&2
  exit 2
fi

if [ ! -r "$REGISTRY" ]; then
  echo "Registry not found or unreadable: $REGISTRY" >&2
  exit 1
fi

if [ "$LIST_ONLY" = true ]; then
  printf "%-12s %-12s %s\n" "GROUP" "COMPONENTS"
  printf "%-12s %-12s %s\n" "------------" "------------------------------"
  while IFS= read -r g; do
    comps="$(group_components "$g" | tr '\n' ' ')"
    printf "%-12s %-12s %s\n" "$g" "$comps"
  done < <(registry_groups)
  exit 0
fi

load_targets() {
  if [ ${#TARGETS[@]} -ne 0 ]; then
    return
  fi
  local discovered
  # ADR-014 decision 2: declared fleet, then the API, then ssh_config.
  #
  # Status never creates anything: it reports, and a sandbox costs money
  # from the moment it exists (ADR-013 decision 2).
  ensure_config_parsed
  discovered="$(rb_discover_targets)" || true
  if [ -z "$discovered" ]; then
    # The operator needs to know why nothing was found: no account, a
    # broken account, or an empty fleet are different problems.
    rb_account_diagnostics || true
    exit 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && TARGETS+=("$line")
  done <<< "$discovered"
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

# overview_value KEY OUT — read one group's status out of the overview
# probe output, which is "key:value|key:value|...".
#
# Reading by key rather than by position means a new group in the registry
# cannot silently shift the columns of an existing one.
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

# packs_overview_cell — the `packs` column: "present/total" over the
# enabled packs, or ERROR when the target did not answer.
#
# The pack list lives on this machine (the target has no manifests), so this
# is the one group whose cell cannot come out of the shared `overview` call.
# It runs only on a kit with packs enabled.
packs_overview_cell() {
  local list out name state ver present=0 total=0
  [ -n "$PACKS_ROWS" ] || { printf '%s' "-"; return 0; }
  list="$(packs_probe_rows "$PACKS_ROWS")"
  # The total comes from the list, not from the reply: a target that answers
  # for fewer packs than were asked about must not shrink the column.
  total="$(printf '%s\n' "$PACKS_ROWS" | wc -l)"
  if ! out="$(probe_remote packs "$list" 2>/dev/null)"; then
    printf '%s' "ERROR"
    return 0
  fi
  while IFS='|' read -r name state ver; do
    [ -n "$name" ] || continue
    [ "$state" = "1" ] && present=$((present + 1))
  done <<PACKCELL
$out
PACKCELL
  printf '%s/%s' "$present" "$total"
}

print_summary() {
  echo "============================================================"
  echo "  $ONLINE online, $OFFLINE offline, $ERRORS error, ${#TARGETS[@]} total"
  echo "============================================================"
}

ONLINE=0
OFFLINE=0
ERRORS=0

if [ "$MODE" = "overview" ]; then
  # The overview has one column per group, in registry order. The header is
  # built from the registry so a new group shows up here without a second
  # edit.
  OVERVIEW_GROUPS=()
  while IFS= read -r g; do OVERVIEW_GROUPS+=("$g"); done < <(registry_groups)

  echo "============================================================"
  echo "  Fleet Status — $(date '+%Y-%m-%d %H:%M:%S')"
  echo "============================================================"

  # HOST, then one column per group with fixed-width alignment.
  # Column width is at least max(len(group), 8) + 2 so status strings like
  # MISSING / DEGRADED and group names never collide or misalign columns.
  fmt="%-18s"
  hdr_args=("HOST")
  sep_args=("------------------")
  for g in "${OVERVIEW_GROUPS[@]}"; do
    w="${#g}"
    [ "$w" -lt 8 ] && w=8
    w=$((w + 2))
    fmt="$fmt %-${w}s"
    hdr_args+=("$g")
    sep_args+=("$(printf "%*s" "$w" "" | tr ' ' '-')")
  done
  fmt="$fmt\n"

  # shellcheck disable=SC2059
  printf "$fmt" "${hdr_args[@]}"
  # shellcheck disable=SC2059
  printf "$fmt" "${sep_args[@]}"

  for host in "${TARGETS[@]}"; do
    TARGET="$host"
    DISPLAY_HOST="$(transport_display_name "$host")"

    if ! transport_reachable "$TARGET"; then
      row_args=("$DISPLAY_HOST")
      for g in "${OVERVIEW_GROUPS[@]}"; do row_args+=("OFFLINE"); done
      # shellcheck disable=SC2059
      printf "$fmt" "${row_args[@]}"
      OFFLINE=$((OFFLINE + 1))
      continue
    fi
    if ! out="$(probe_remote overview "$magpie_sync_sections" 2>/dev/null)"; then
      row_args=("$DISPLAY_HOST")
      for g in "${OVERVIEW_GROUPS[@]}"; do row_args+=("ERROR"); done
      # shellcheck disable=SC2059
      printf "$fmt" "${row_args[@]}"
      ERRORS=$((ERRORS + 1))
      continue
    fi
    row_args=("$DISPLAY_HOST")
    for g in "${OVERVIEW_GROUPS[@]}"; do
      if [ "$g" = "packs" ]; then
        # The pack list is resolved on this machine, so it cannot ride the
        # single `overview` call the registry groups share; the cell costs
        # one extra round trip and only on a kit that has packs.
        row_args+=("$(packs_overview_cell)")
        continue
      fi
      v="$(overview_value "$g" "$out" 2>/dev/null || true)"
      row_args+=("${v:--}")
    done
    # shellcheck disable=SC2059
    printf "$fmt" "${row_args[@]}"
    ONLINE=$((ONLINE + 1))
  done
  print_summary
  echo "  Groups: $(registry_groups | tr '\n' ' ')"
  echo "  Hint: ./status.sh <group> [host...] for details"
  echo "============================================================"
  exit 0
fi

echo "============================================================"
echo "  $GROUP status — $(date '+%Y-%m-%d %H:%M:%S')"
echo "============================================================"

# Each group owns one wide table. The narrow per-component tables are gone:
# the detail they carried now sits in one row per host, so the operator
# reads one table instead of four.
case "$GROUP" in
  tailscale)
    printf "%-18s %-10s %-16s %-20s %-8s %s\n" "HOST" "PRESENT" "TAILSCALE_IP" "STATE" "ONLINE" "HEALTH"
    printf "%-18s %-10s %-16s %-20s %-8s %s\n" "------------------" "----------" "----------------" "--------------------" "--------" "------------------------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$(transport_display_name "$host")"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-16s %-20s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "-" "OFFLINE"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      if ! out="$(probe_remote group:tailscale 2>/dev/null)"; then
        printf "%-18s %-10s %-16s %-20s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "-" "ERROR"
        ERRORS=$((ERRORS + 1)); continue
      fi
      IFS='|' read -r present state ip ver online health <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-16s %-20s %-8s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-" "-"
      else
        # The backend can report itself Running with a dead control
        # connection (observed live 2026-11-15), so the Online flag and
        # Health[] are shown, not the state alone.
        printf "%-18s %-10s %-16s %-20s %-8s %s\n" "$DISPLAY_HOST" "OK" "${ip:--}" "${state:--}" "${online:--}" "${health:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  magpie)
    printf "%-18s %-10s %-10s %-8s %s\n" "HOST" "PRESENT" "DAEMON" "SYNC" "VERSION"
    printf "%-18s %-10s %-10s %-8s %s\n" "------------------" "----------" "----------" "--------" "------------------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$(transport_display_name "$host")"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "OFFLINE"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      if ! out="$(probe_remote group:magpie "$magpie_sync_sections" 2>/dev/null)"; then
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "ERROR"
        ERRORS=$((ERRORS + 1)); continue
      fi
      IFS='|' read -r present daemon sync ver <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "OK" "${daemon:--}" "${sync:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  t3)
    printf "%-18s %-10s %-10s %-8s %s\n" "HOST" "PRESENT" "SERVICE" "MODE" "VERSION"
    printf "%-18s %-10s %-10s %-8s %s\n" "------------------" "----------" "----------" "--------" "----------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$(transport_display_name "$host")"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "OFFLINE"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      if ! out="$(probe_remote group:t3 2>/dev/null)"; then
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "-" "ERROR"
        ERRORS=$((ERRORS + 1)); continue
      fi
      IFS='|' read -r present ver svc mode <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "MISSING" "-" "-" "-"
      else
        printf "%-18s %-10s %-10s %-8s %s\n" "$DISPLAY_HOST" "OK" "${svc:--}" "${mode:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  pi)
    printf "%-18s %-10s %-14s %-14s %-22s %-12s %s\n" "HOST" "PRESENT" "EXTENSIONS" "DEPENDENCIES" "MISSING" "RUNTIME" "VERSION"
    printf "%-18s %-10s %-14s %-14s %-22s %-12s %s\n" "------------------" "----------" "--------------" "--------------" "----------------------" "------------" "-------"
    # The expected extension count is what the control machine tracks; the
    # probe compares it with what the target holds. It is the same for
    # every host, so derive it once before the loop.
    if ! expected="$(git -C "$PI_AGENT_DIR" ls-files 'extensions/*' 2>/dev/null | awk -F/ '{print $2}' | sort -u | wc -l | tr -d ' ')" || [ -z "$expected" ]; then
      echo "Cannot derive the expected extension count from $PI_AGENT_DIR" >&2
      echo "Is $PI_AGENT_DIR a git checkout of the kit?" >&2
      exit 1
    fi
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$(transport_display_name "$host")"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-10s %-14s %-14s %-22s %-12s %s\n" "$DISPLAY_HOST" "-" "-" "-" "-" "-" "OFFLINE"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      if ! out="$(probe_remote group:pi "$expected" 2>/dev/null)"; then
        printf "%-18s %-10s %-14s %-14s %-22s %-12s %s\n" "$DISPLAY_HOST" "-" "-" "-" "-" "-" "ERROR"
        ERRORS=$((ERRORS + 1)); continue
      fi
      IFS='|' read -r present ver ext_count exp runtime deps_have deps_total deps_missing <<< "$out"
      if [ "${present:-0}" != "1" ]; then
        printf "%-18s %-10s %-14s %-14s %-22s %-12s %s\n" "$DISPLAY_HOST" "MISSING" "${ext_count:-0}" "-" "-" "-" "-"
      else
        printf "%-18s %-10s %-14s %-14s %-22s %-12s %s\n" "$DISPLAY_HOST" "OK" "${ext_count:-0}/${exp:--}" "${deps_have:-0}/${deps_total:-0}" "${deps_missing:--}" "${runtime:--}" "${ver:--}"
      fi
      ONLINE=$((ONLINE + 1))
    done
    ;;
  dotfiles)
    # The comparison is self-contained: the target holds both the synced
    # payload and the ~/.config mirror, so the probe needs nothing staged.
    printf "%-18s %-12s %-14s %s\n" "HOST" "REPO" "SYNC" "DRIFTED"
    printf "%-18s %-12s %-14s %s\n" "------------------" "------------" "--------------" "------------------------------"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$(transport_display_name "$host")"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-12s %-14s %s\n" "$DISPLAY_HOST" "-" "-" "OFFLINE"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      if ! out="$(probe_remote group:dotfiles 2>/dev/null)"; then
        printf "%-18s %-12s %-14s %s\n" "$DISPLAY_HOST" "-" "-" "ERROR"
        ERRORS=$((ERRORS + 1)); continue
      fi
      IFS='|' read -r repo_present repo_files mirror_present matched total drift <<< "$out"
      if [ "${repo_present:-0}" = "1" ]; then repo="OK(${repo_files:-0})"; else repo="MISSING"; fi
      if [ "${mirror_present:-0}" = "1" ]; then sync="${matched:-0}/${total:-0}"; else sync="MISSING"; fi
      printf "%-18s %-12s %-14s %s\n" "$DISPLAY_HOST" "$repo" "$sync" "${drift:--}"
      ONLINE=$((ONLINE + 1))
    done
    ;;
  packs)
    # Packs are not registry rows: the set depends on config.toml, so both the
    # pack list and each probe command are resolved once at startup and handed
    # to the target (probe.sh mode `packs`).
    printf "%-18s %-18s %-8s %s\n" "HOST" "PACK" "STATE" "VERSION"
    printf "%-18s %-18s %-8s %s\n" "------------------" "------------------" "--------" "------------------------------"
    if [ -z "$PACKS_ROWS" ]; then
      echo "No packs are enabled in $CONFIG_FILE ([packs] enabled)."
      exit 0
    fi
    pack_list="$(packs_probe_rows "$PACKS_ROWS")"
    for host in "${TARGETS[@]}"; do
      TARGET="$host"; DISPLAY_HOST="$(transport_display_name "$host")"
      if ! transport_reachable "$TARGET"; then
        printf "%-18s %-18s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "OFFLINE"
        OFFLINE=$((OFFLINE + 1)); continue
      fi
      if ! out="$(probe_remote packs "$pack_list" 2>/dev/null)"; then
        printf "%-18s %-18s %-8s %s\n" "$DISPLAY_HOST" "-" "-" "ERROR"
        ERRORS=$((ERRORS + 1)); continue
      fi
      # Print against the list, not the reply: a pack the target skipped must
      # still get its own row, or the table quietly loses a pack.
      declare -A pack_state=() pack_version=()
      while IFS='|' read -r p_name p_state p_ver; do
        [ -n "$p_name" ] || continue
        pack_state["$p_name"]="$p_state"
        pack_version["$p_name"]="$p_ver"
      done <<PACKROWS
$out
PACKROWS
      while IFS=$'\t' read -r p_name p_cmd; do
        [ -n "$p_name" ] || continue
        if [ "${pack_state[$p_name]:-0}" = "1" ]; then p_state_s="OK"; else p_state_s="MISSING"; fi
        printf "%-18s %-18s %-8s %s\n" "$DISPLAY_HOST" "$p_name" "$p_state_s" "${pack_version[$p_name]:--}"
      done <<PACKLIST
$pack_list
PACKLIST
      unset pack_state pack_version
      ONLINE=$((ONLINE + 1))
    done
    ;;
  *)
    echo "Unknown group: $GROUP" >&2
    echo "Run './status.sh --list' to see the groups." >&2
    exit 1
    ;;
esac

print_summary
