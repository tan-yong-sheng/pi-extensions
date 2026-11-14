#!/usr/bin/env bash
# deploy.sh — Bootstrap a remote host with Magpie + Pi agent + fleet extensions.
#
# Runs on the CONTROL machine. Deploys to one or more targets.
# Uses Magpie's native commands instead of re-implementing them:
#   - magpie provider add remote-magpie  (gateway provider)
#   - magpie daemon install --web         (Magpie web daemon)
#   - magpie library sync                 (skills, MCP, instructions; opt-in)
#   - git archive                         (extensions/, dotfiles/)
#
# A target is either a traditional SSH host (read from ssh_config) or a
# provider target written "<transport>:<name>", for example
# "instabox:dev-box". See docs/ADR-002-provider-abstraction.md.
#
# An InstaBox target that does not exist yet is CREATED before the deploy
# (ADR-013). The account that owns it must be resolvable: one configured
# account, or one named with --account.
#
# Usage:
#   ./deploy.sh <target> [target...]         Deploy to specific targets
#   ./deploy.sh                             Deploy to all targets (from ssh_config, else the API)
#   ./deploy.sh --dry-run <target>           Show what would run, change nothing
#   ./deploy.sh --uninstall <target>         Remove what the deploy installed
#   ./deploy.sh --coding-agent [name]        Install coding agent (default: pi)
#   ./deploy.sh --library                    Also run magpie library sync
#   ./deploy.sh --account <name>             Pin the account for a new machine
#   ./deploy.sh --no-create                  Never create a machine; use what exists
#
# Configuration (in order of precedence):
#   1. Environment variables already set in the shell
#   2. ~/.config/remote-agent-bootstrap/config.toml
#   3. Interactive prompts (for missing required values)
#
# Config file: ~/.config/remote-agent-bootstrap/config.toml
#   [control]
#   MAGPIE_GATEWAY_KEY=sk-...
#   MAGPIE_GATEWAY_URL=http://100.x.x.x:3425
#   TAILSCALE_AUTH_KEY=tskey-...
#   [accounts.<name>]
#   provider = "instabox"
#   api_key = ibk-...
#
# Host list: ~/.config/remote-agent-bootstrap/ssh_config (Host names),
# or the machines the configured accounts can see.
#
# Examples:
#   ./deploy.sh laptop-vm
#   ./deploy.sh instabox:dev-box
#   ./deploy.sh --all
#   ./deploy.sh instabox:new-box --account work
#   MAGPIE_GATEWAY_KEY=sk-... ./deploy.sh --host laptop-vm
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

PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
SCRIPTS_DIR="$DIR/scripts"
DRY_RUN=false
UNINSTALL=false
DO_LIBRARY=false
CODING_AGENT="${CODING_AGENT:-pi}"
TARGETS=()
TARGET=""
REMOTE_PI_DIR=""

# ---------------------------------------------------------------------------
# Load config.toml — parsed, never sourced (ADR-009 decision 6).
#
# Only the [control] values the deploy consumes are exported, and only when
# the environment does not already have them (environment wins, ADR-009
# decision 5). [target] values are never exported at all; the deploy reads
# them by name when it stages a secret.
# A config file that exists but does not parse is fatal: a deploy with a
# config the kit cannot read would run with half its settings missing.
# ---------------------------------------------------------------------------
ensure_config_parsed() {
  rb_config_require_python || exit 1
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  fi
}
# load_control — export the [control] values the deploy consumes.
#
# The names are the environment variable names the scripts and staged
# components already use. rb_config_get maps them to the file's keys:
# `MAGPIE_GATEWAY_KEY` finds `magpie_gateway_key` (ADR-009 writes control
# keys in lowercase). A value already in the environment wins (ADR-009
# decision 5), so the operator's shell overrides the file.
load_control() {
  local v
  for v in MAGPIE_GATEWAY_KEY MAGPIE_GATEWAY_URL TAILSCALE_AUTH_KEY; do
    [ -n "${!v:-}" ] && continue
    local value
    value="$(rb_config_get control "$v")" || return 1
    [ -n "$value" ] && printf 'export %s=%q\n' "$v" "$value"
  done
}
# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --all)             ALL=true; shift ;;
    --host)            HOST="${2:-}"; shift 2 ;;
    --host=*)          HOST="${1#*=}"; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    --uninstall)       UNINSTALL=true; shift ;;
    --no-create)       NO_CREATE=true; shift ;;
    --account)         RB_ACCOUNT="${2:-}"; shift 2 ;;
    --account=*)       RB_ACCOUNT="${1#*=}"; shift ;;
    --coding-agent)
      if [ $# -ge 2 ] && [[ "$2" != -* ]]; then
        CODING_AGENT="$2"
        shift 2
      else
        CODING_AGENT="pi"
        shift
      fi
      ;;
    --coding-agent=*)
      CODING_AGENT="${1#*=}"
      shift
      ;;
    --library)         DO_LIBRARY=true; shift ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)                 TARGETS+=("$1"); shift ;;
  esac
done

ALL=false
HOST="${HOST:-}"
NO_CREATE="${NO_CREATE:-false}"
RB_ACCOUNT="${RB_ACCOUNT:-}"

# The account pin reaches the transport and the provisioner, which both
# read it from the environment (ADR-013 decision 4).
[ -n "$RB_ACCOUNT" ] && export RB_ACCOUNT
# --no-create reaches the transport, which creates a machine when it is
# absent (ADR-013 decision 3).
[ "$NO_CREATE" = true ] && export RB_NO_CREATE=true

# Resolve targets
if [ -n "$HOST" ]; then
  TARGETS+=("$HOST")
fi

# With no explicit host, default to every configured host.
if [ ${#TARGETS[@]} -eq 0 ]; then
  ALL=true
fi

# The deploy needs [control] values, so the config is parsed here — after
# argument parsing, so --help works without a config file.
ensure_config_parsed
eval "$(load_control)"

if [ "$ALL" = true ]; then
  discovered="$(rb_targets_from_ssh_config "$SSH_CONFIG_FILE")" || true
  if [ -z "$discovered" ]; then
    # ssh_config names no hosts. For an InstaBox account the API knows
    # the fleet, and the deploy path does not need the Host blocks: the
    # transport runs over the Exec API (ADR-013 decision 6).
    #
    # So the fleet is discovered from the API instead. An account that
    # cannot be reached is reported, not fatal: one bad key must not
    # hide the fleet of another account.
    discovered="$(rb_api_target_list)" || true
    if [ -n "$discovered" ]; then
      echo "  Using $discovered machine(s) from the InstaBox API."
    fi
  fi
  if [ -z "$discovered" ]; then
    # Two different mistakes land here, and the operator needs to know
    # which one: a file that does not exist, and a file with no Host
    # blocks in it.
    if [ ! -f "$SSH_CONFIG_FILE" ]; then
      echo "ERROR: No hosts found. $SSH_CONFIG_FILE does not exist," >&2
    else
      echo "ERROR: No hosts found. $SSH_CONFIG_FILE has no Host blocks," >&2
    fi
    echo "       and no configured account can see a machine." >&2
    echo "       A target needs a Host block there, an explicit host argument," >&2
    echo "       or an account whose API lists a machine." >&2
    exit 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && TARGETS+=("$line")
  done <<< "$discovered"
fi

if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "Usage: $0 [--all] [--dry-run] [--host <ssh-target>] [--library] [ssh-host...]" >&2
  echo "  or:  $0 --help" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Validate prerequisites on the control machine
#
# magpie is only needed to mint a gateway key; an uninstall needs none of it.
REQUIRED_CMDS="ssh scp git"
if [ "$UNINSTALL" != true ]; then
  REQUIRED_CMDS="$REQUIRED_CMDS magpie"
fi
for cmd in $REQUIRED_CMDS; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: $cmd not found on control machine" >&2
    exit 1
  fi
done

# Prompt for required values if not set
#
# An uninstall does not install anything, so it needs no gateway key and no
# gateway URL. Only a deploy does.
if [ "$UNINSTALL" != true ] && [ -z "${MAGPIE_GATEWAY_KEY:-}" ]; then
  if [ -t 0 ]; then
    read -r -s -p "Magpie gateway API key (sk-...): " MAGPIE_GATEWAY_KEY
    echo ""
  else
    echo "ERROR: MAGPIE_GATEWAY_KEY not set." >&2
    echo "       Set it in $CONFIG_FILE or as an env var." >&2
    echo "       Get a key: magpie gateway-key add <name>" >&2
    exit 1
  fi
fi

if [ "$UNINSTALL" != true ] && [ -z "$MAGPIE_GATEWAY_KEY" ]; then
  echo "ERROR: MAGPIE_GATEWAY_KEY is empty." >&2
  exit 1
fi

GATEWAY_URL="${MAGPIE_GATEWAY_URL:-http://127.0.0.1:3425}"
# The Magpie web daemon is bound to localhost unless --lan is given. The
# fleet reaches it over Tailscale, so --lan is the default here.
MAGPIE_DAEMON_FLAGS="${MAGPIE_DAEMON_FLAGS:---web --lan}"

# Stage secrets on the remote via stdin (0600 file) instead of the command
# line, where they would be visible in `ps` output.
stage_secret() {
  local remote_path="$1" value="$2"
  printf '%s' "$value" | transport_run "$TARGET" "umask 077; cat > $remote_path"
}

# remote_home — print the remote's home directory. The bootstrap writes into
# it, so the path must be the remote's own, not a local guess.
remote_home() {
  transport_run "$TARGET" 'printf %s "$HOME"'
}

# remote_run_script — run a bash script on the target.
remote_run_script() {
  local script_file="$1"
  shift
  transport_run_script "$TARGET" "$script_file" "$@"
}

# ---------------------------------------------------------------------------
# Registry access
#
# deploy.sh and status.sh read the same registry (lib/components.tsv), so a
# component cannot be installed without being reported. See
# docs/ADR-003-component-parity.md.
# ---------------------------------------------------------------------------
REGISTRY="$DIR/lib/components.tsv"

# registry_rows — print the registry rows, comments and blank lines removed.
registry_rows() {
  grep -v '^[[:space:]]*#' "$REGISTRY" | grep -v '^[[:space:]]*$'
}

# registry_field KEY FIELD — print one field of the row whose key is KEY.
registry_field() {
  local want_key="$1" want_field="$2" row
  while IFS='|' read -r key label group probe_mode kind install notes; do
    [ "$key" = "$want_key" ] || continue
    case "$want_field" in
      key) printf '%s' "$key" ;;
      label) printf '%s' "$label" ;;
      group) printf '%s' "$group" ;;
      probe_mode) printf '%s' "$probe_mode" ;;
      kind) printf '%s' "$kind" ;;
      install) printf '%s' "$install" ;;
      notes) printf '%s' "$notes" ;;
    esac
    return 0
  done < "$REGISTRY"
  return 1
}

# deploy_component KEY — install one component, as described by the
# registry. The registry decides what runs; this function only knows how to
# carry out the two install kinds it defines.
#
# There is no opt-out: a deploy installs every component in the registry.
# A target that cannot take one of them fails the deploy rather than
# coming up half-configured.
deploy_component() {
  local key="$1" label install spec kind rest name
  label="$(registry_field "$key" label)"
  install="$(registry_field "$key" install)"
  kind="$(registry_field "$key" kind)"
  [ "$kind" = "deploy" ] || return 0
  [ "$install" != "-" ] || return 0

  local old_ifs="$IFS"
  local spec_failed=false
  IFS=','
  for spec in $install; do
    IFS="$old_ifs"
    case "$spec" in
      script:*)
        rest="${spec#script:}"
        name="${rest%%:*}"
        echo "  [*] $label..."
        if [ "$DRY_RUN" = true ]; then
          echo "    [dry-run] would run scripts/$name on the target"
        else
          # The status is checked explicitly. `set -e` is suspended inside a
          # function called from an `if` condition, so a failing script would
          # otherwise be ignored and the step would look successful.
          local rc=0
          case "$name" in
            magpie-daemon.sh) remote_run_script "$SCRIPTS_DIR/$name" "$MAGPIE_DAEMON_FLAGS" || rc=$? ;;
            provider.sh)       remote_run_script "$SCRIPTS_DIR/$name" "$GATEWAY_URL" || rc=$? ;;
            coding-agent.sh)   remote_run_script "$SCRIPTS_DIR/$name" "$CODING_AGENT" || rc=$? ;;
            *)                 remote_run_script "$SCRIPTS_DIR/$name" || rc=$? ;;
          esac
          if [ "$rc" -ne 0 ]; then
            echo "    [FAIL] scripts/$name failed on $TRANSPORT_TARGET (exit $rc)" >&2
            spec_failed=true
            break
          fi
        fi
        ;;
      archive:*)
        rest="${spec#archive:}"
        name="${rest%%:*}"
        echo "  [*] Syncing $name/..."
        if [ "$DRY_RUN" = true ]; then
          echo "    [dry-run] would extract 'git archive HEAD $name' into the remote ~/.pi/agent"
        else
          local archive
          archive="$(mktemp "${TMPDIR:-/tmp}/rb-archive.XXXXXX.tar")"
          git -C "$PI_AGENT_DIR" archive --format=tar HEAD "$name" > "$archive"
          transport_extract_tar "$TARGET" "$archive" "$REMOTE_PI_DIR" || spec_failed=true
          rm -f "$archive"
          [ "$spec_failed" = false ] || break
        fi
        ;;
      *)
        echo "  [WARN] unknown install spec for $key: $spec"
        ;;
    esac
    IFS=','
  done
  IFS="$old_ifs"
  [ "$spec_failed" = false ]
}

# ---------------------------------------------------------------------------
# Deploy to one target
# ---------------------------------------------------------------------------
# uninstall_host — remove what the deploy installed, on the target and in the
# local config.
#
# The sandbox itself is deliberately not touched. Deleting it destroys its
# disk and stays a separate, explicit command.
#
# The local T3 link comes out too. t3-pair.sh writes it into the local T3 Code
# database, and leaving it behind means the operator's client keeps an
# environment that can never answer. t3-unpair.sh owns that resolution, so this
# calls it with --local-only: the remote teardown has already run above.
#
# The link is dropped whether or not the remote teardown succeeded, and
# whether or not the target was reachable at all: a link to a dead host is
# the problem the operator is trying to solve, so the local cleanup cannot
# be conditional on the remote part. ADR-004 states this rule.
uninstall_host() {
  echo "  [*] Removing what the deploy installed..."

  local remote_failed=false
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would run scripts/uninstall.sh on the target"
  else
    if ! remote_run_script "$SCRIPTS_DIR/uninstall.sh"; then
      echo "  [FAIL] the uninstall script failed on $TRANSPORT_TARGET"
      remote_failed=true
    fi
  fi

  # The local SSH entry belongs to the toolkit, not the target. For an
  # InstaBox sandbox it is the one file that lets ssh reach the box, so it
  # goes with the rest.
  if [ "$TRANSPORT" = "instabox" ]; then
    local conf="$CONFIG_DIR/ssh.d/$TRANSPORT_TARGET.conf"
    if [ -f "$conf" ]; then
      if [ "$DRY_RUN" = true ]; then
        echo "    [dry-run] would remove $conf"
      else
        rm -f "$conf" && echo "    [OK] removed $conf"
      fi
    fi
    echo "    [*] The sandbox itself was left alone."
    echo "    [*] To delete it: providers/instabox.sh delete $TRANSPORT_TARGET"
  fi

  # 5. Drop the local T3 link.
  #
  #    Non-fatal: a control machine without a usable local t3 CLI, or a target
  #    that was never paired, must not fail the uninstall. t3-unpair.sh reports
  #    the manual recovery command in that case.
  #
  #    $TARGET, not $TRANSPORT_TARGET: the provider prefix is one of the alias
  #    spellings t3-unpair.sh matches the link label against ("instabox:dev-box"
  #    also tries "instabox-dev-box", which is what the T3 environment is
  #    labelled). The bare transport name matches nothing.
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would drop the local T3 link for $TARGET"
  elif [ -x "$DIR/t3-unpair.sh" ]; then
    if ! "$DIR/t3-unpair.sh" --host "$TARGET" --local-only; then
      echo "    [!] could not drop the local T3 link; run './t3-unpair.sh --host $TARGET' by hand."
    fi
  else
    echo "    [!] t3-unpair.sh not found; the local T3 link may remain."
  fi

  if [ "$remote_failed" = true ]; then
    echo "  [PARTIAL] $TRANSPORT_TARGET: the remote teardown failed, but the local T3 link was dropped."
    return 1
  fi

  echo "  [OK] $TRANSPORT_TARGET uninstalled"
  return 0
}

deploy_host() {
  local host="$1"
  TARGET="$host"
  transport_resolve "$TARGET"
  echo "============================================================"
  if [ "$UNINSTALL" = true ]; then
    echo "  Uninstalling from: $TRANSPORT_TARGET ($TRANSPORT transport)"
  else
    echo "  Deploying to: $TRANSPORT_TARGET ($TRANSPORT transport)"
  fi
  echo "============================================================"

  # 1. Make the target ready. An InstaBox target may not exist yet, or
  #    may be stopped; the transport creates it (ADR-013 decision 1) and
  #    starts it.
  #
  #    An uninstall does not need the target to answer. The remote teardown is
  #    best-effort, and the local cleanup — the SSH entry and the local T3
  #    link — is exactly what the operator needs when the target is already
  #    gone. So an unreachable target fails the remote part, and the local
  #    part still runs. ADR-004: the link is dropped "whether or not the
  #    remote teardown succeeded".
  #
  #    A dry run never creates anything: it says what it would do and
  #    stops.
  if [ "$DRY_RUN" = true ]; then
    if [ "$TRANSPORT" = "instabox" ]; then
      if [ "$NO_CREATE" = true ]; then
        echo "  [dry-run] would use $TRANSPORT_TARGET (existing machine only)"
      else
        echo "  [dry-run] would create $TRANSPORT_TARGET if it does not exist, then deploy to it"
      fi
    fi
  elif ! transport_reachable "$TARGET"; then
    if transport_ensure_ready "$TARGET" >/dev/null; then
      echo "  [OK] Target ready"
    fi
  fi
  if [ "$DRY_RUN" != true ] && ! transport_reachable "$TARGET"; then
    if [ "$UNINSTALL" = true ]; then
      echo "  [!] Cannot reach $TRANSPORT_TARGET; continuing with the local cleanup only."
      uninstall_host
      return $?
    fi
    echo "  [FAIL] Cannot reach $TRANSPORT_TARGET"
    return 1
  fi
  if [ "$DRY_RUN" != true ]; then
    echo "  [OK] Target reachable"
  fi

  # --uninstall stops here: everything below installs, and everything below
  # has a matching removal in scripts/uninstall.sh.
  if [ "$UNINSTALL" = true ]; then
    uninstall_host
    return $?
  fi

  # The remote's home directory differs between providers (an InstaBox
  # sandbox sees /data/home over exec), so ask the target rather than guess.
  #
  # A dry run asks a machine that may not exist. There is nothing to ask,
  # and that is not a failure of the dry run: the plan was already
  # printed. So the home directory is only needed for a real deploy.
  REMOTE_HOME=""
  if [ "$DRY_RUN" != true ]; then
    REMOTE_HOME="$(remote_home)"
    if [ -z "$REMOTE_HOME" ]; then
      echo "  [FAIL] Could not determine the remote home directory"
      return 1
    fi
    REMOTE_PI_DIR="$REMOTE_HOME/.pi/agent"
    echo "  [*] Remote home: $REMOTE_HOME"
  else
    REMOTE_PI_DIR="/data/home/.pi/agent"
  fi

  # 2. Install the components, in the order the registry lists them.
  #
  # The registry is the same file status.sh reads, so anything installed
  # here is also reported there. Steps that need a secret stage it first;
  # the secret never reaches the remote command line.
  while IFS='|' read -r key label group probe_mode kind install notes; do
    [ -n "$key" ] || continue
    case "$key" in
      tailscale)
        if [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then
          stage_secret /tmp/.ts_key "$TAILSCALE_AUTH_KEY"
        fi
        ;;
      provider)
        stage_secret /tmp/.gw_key "$MAGPIE_GATEWAY_KEY"
        ;;
    esac
    # A component that fails must stop the deploy.
    #
    # `set -e` is not enough here. deploy_host is called from
    # `if ! deploy_host "$host"`, and bash suspends `set -e` for every
    # command in a function invoked from an `if` condition. A failing
    # component script would therefore be ignored and the deploy would still
    # print "[OK] deployed". Verified: a function that calls `false` under an
    # `if !` continues past it.
    #
    # The status is checked explicitly and returned, and the caller counts
    # the host as failed.
    if ! deploy_component "$key"; then
      echo "  [FAIL] component '$key' failed; stopping this host" >&2
      return 1
    fi
  done < <(registry_rows)

  # 3. Magpie library sync (opt-in)
  if [ "$DO_LIBRARY" = true ]; then
    echo "  [*] Magpie library sync..."
    if [ "$DRY_RUN" = true ]; then
      echo "    [dry-run] would run 'magpie library sync'"
    else
      transport_run "$TARGET" 'export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"; magpie library sync' || {
        echo "  [WARN] library sync had issues on $TRANSPORT_TARGET"
      }
    fi
  else
    echo "  [skip] Magpie library sync (pass --library to enable)"
  fi

  # 4. Agent routing is a registry component (agent-routing), installed
  #    above. Nothing to do here.

  if [ "$DRY_RUN" = true ]; then
    echo "  [OK] $TRANSPORT_TARGET dry-run complete (nothing changed)"
  else
    echo "  [OK] $TRANSPORT_TARGET deployed"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------
FAILED=0
for host in "${TARGETS[@]}"; do
  if ! deploy_host "$host"; then
    FAILED=$((FAILED + 1))
  fi
done

echo ""
echo "============================================================"
if [ "$UNINSTALL" = true ]; then
  echo "  Uninstall complete: ${#TARGETS[@]} targets, $FAILED failed"
else
  echo "  Deploy complete: ${#TARGETS[@]} targets, $FAILED failed"
fi
echo "============================================================"
[ "$FAILED" -eq 0 ]
