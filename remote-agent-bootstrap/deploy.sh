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
# Usage:
#   ./deploy.sh <target> [target...]         Deploy to specific targets
#   ./deploy.sh                             Deploy to all targets (vms.txt or ssh_config)
#   ./deploy.sh --dry-run <target>           Show what would run, change nothing
#   ./deploy.sh --uninstall <target>         Remove what the deploy installed
#   ./deploy.sh --no-t3                      Skip the T3 Code install
#   ./deploy.sh --no-magpie-daemon           Skip the Magpie web daemon
#   ./deploy.sh --coding-agent [name]        Install coding agent (default: pi)
#   ./deploy.sh --no-coding-agent            Skip coding agent install
#   ./deploy.sh --no-ext-deps                Skip extension binary dependencies
#   ./deploy.sh --library                    Also run magpie library sync
#
# Configuration (in order of precedence):
#   1. Environment variables already set in the shell
#   2. ~/.config/remote-agent-bootstrap/config.env
#   3. Interactive prompts (for missing required values)
#
# Config file: ~/.config/remote-agent-bootstrap/config.env
#   MAGPIE_GATEWAY_KEY=sk-...
#   MAGPIE_GATEWAY_URL=http://100.x.x.x:3425
#   TAILSCALE_AUTH_KEY=tskey-...
#   INSTABOX_API_KEY=ibk-...     (only for instabox: targets)
#
# Host list: ~/.config/remote-agent-bootstrap/ssh_config (Host names) or vms.txt
#
# Examples:
#   ./deploy.sh laptop-vm
#   ./deploy.sh instabox:dev-box
#   ./deploy.sh --all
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

PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.env}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"
SCRIPTS_DIR="$DIR/scripts"
DRY_RUN=false
UNINSTALL=false
DO_T3=true
DO_MAGPIE_DAEMON=true
DO_LIBRARY=false
CODING_AGENT="${CODING_AGENT:-pi}"
DO_CODING_AGENT=true
DO_EXT_DEPS=true
TARGETS=()
TARGET=""
REMOTE_PI_DIR=""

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
# Parse arguments
# ---------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --all)             ALL=true; shift ;;
    --host)            HOST="${2:-}"; shift 2 ;;
    --host=*)          HOST="${1#*=}"; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    --uninstall)       UNINSTALL=true; shift ;;
    --no-t3)           DO_T3=false; shift ;;
    --no-magpie-daemon) DO_MAGPIE_DAEMON=false; shift ;;
    --coding-agent)
      if [ $# -ge 2 ] && [[ "$2" != -* ]]; then
        CODING_AGENT="$2"
        DO_CODING_AGENT=true
        shift 2
      else
        CODING_AGENT="pi"
        DO_CODING_AGENT=true
        shift
      fi
      ;;
    --coding-agent=*)
      CODING_AGENT="${1#*=}"
      DO_CODING_AGENT=true
      shift
      ;;
    --no-coding-agent) DO_CODING_AGENT=false; shift ;;
    --no-ext-deps)     DO_EXT_DEPS=false; shift ;;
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

# Resolve targets
if [ -n "$HOST" ]; then
  TARGETS+=("$HOST")
fi

# With no explicit host, default to every configured host.
if [ ${#TARGETS[@]} -eq 0 ]; then
  ALL=true
fi

if [ "$ALL" = true ]; then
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
    echo "ERROR: Neither $VMS_FILE nor $SSH_CONFIG_FILE found." >&2
    echo "       Create one or use --host <ssh-target>." >&2
    exit 1
  fi
fi

if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "Usage: $0 [--all] [--dry-run] [--host <ssh-target>] [--no-t3] [--no-magpie-daemon] [--library] [ssh-host...]" >&2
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

# component_enabled SPEC — false when the spec carries an opt-out flag that
# the operator passed. SPEC is "script:name:flag" or "archive:path:flag".
component_enabled() {
  local spec="$1" flag="${spec##*:}"
  case "$spec" in
    *:*) ;;
    *) return 0 ;;
  esac
  [ "$flag" = "$spec" ] && return 0
  [ -n "$flag" ] || return 0
  case "$flag" in
    --no-*) eval "[ \"\${${flag#--no-}%%*}\" != true ]" 2>/dev/null || return 0 ;;
  esac
  return 0
}

# opt_out_variable FLAG — print the name of the deploy.sh variable that
# carries the opt-out flag, e.g. "--no-t3" -> "DO_T3".
opt_out_variable() {
  local flag="${1#--no-}"
  printf '%s' "DO_$(printf '%s' "$flag" | tr 'a-z-' 'A-Z_')"
}

# spec_opt_out FLAG — true when the operator passed this opt-out flag.
spec_opt_out() {
  local flag="$1" var
  [ -n "$flag" ] || return 1
  var="$(opt_out_variable "$flag")"
  eval "[ \"\${$var:-false}\" = false ]"
}

# deploy_component KEY — install one component, as described by the
# registry. The registry decides what runs; this function only knows how to
# carry out the two install kinds it defines.
deploy_component() {
  local key="$1" label install spec kind rest name flag
  label="$(registry_field "$key" label)"
  install="$(registry_field "$key" install)"
  kind="$(registry_field "$key" kind)"
  [ "$kind" = "deploy" ] || return 0
  [ "$install" != "-" ] || return 0

  local old_ifs="$IFS"
  IFS=','
  for spec in $install; do
    IFS="$old_ifs"
    case "$spec" in
      script:*)
        rest="${spec#script:}"
        name="${rest%%:*}"
        flag=""
        [ "$rest" != "$name" ] && flag="${rest#*:}"
        if spec_opt_out "$flag"; then
          echo "  [skip] $label (--${flag#--})"
          IFS=','
          continue
        fi
        echo "  [*] $label..."
        if [ "$DRY_RUN" = true ]; then
          echo "    [dry-run] would run scripts/$name on the target"
        else
          case "$name" in
            magpie-daemon.sh) remote_run_script "$SCRIPTS_DIR/$name" "$MAGPIE_DAEMON_FLAGS" ;;
            provider.sh)       remote_run_script "$SCRIPTS_DIR/$name" "$GATEWAY_URL" ;;
            coding-agent.sh)   remote_run_script "$SCRIPTS_DIR/$name" "$CODING_AGENT" ;;
            *)                 remote_run_script "$SCRIPTS_DIR/$name" ;;
          esac
        fi
        ;;
      archive:*)
        rest="${spec#archive:}"
        name="${rest%%:*}"
        flag=""
        [ "$rest" != "$name" ] && flag="${rest#*:}"
        if spec_opt_out "$flag"; then
          echo "  [skip] $label (--${flag#--})"
          IFS=','
          continue
        fi
        echo "  [*] Syncing $name/..."
        if [ "$DRY_RUN" = true ]; then
          echo "    [dry-run] would extract 'git archive HEAD $name' into the remote ~/.pi/agent"
        else
          local archive
          archive="$(mktemp "${TMPDIR:-/tmp}/rb-archive.XXXXXX.tar")"
          git -C "$PI_AGENT_DIR" archive --format=tar HEAD "$name" > "$archive"
          transport_extract_tar "$TARGET" "$archive" "$REMOTE_PI_DIR"
          rm -f "$archive"
        fi
        ;;
      *)
        echo "  [WARN] unknown install spec for $key: $spec"
        ;;
    esac
    IFS=','
  done
  IFS="$old_ifs"
}

# ---------------------------------------------------------------------------
# Deploy to one target
# ---------------------------------------------------------------------------
# uninstall_host — remove what the deploy installed, on the target and in the
# local config.
#
# The sandbox itself is deliberately not touched. Deleting it destroys its
# disk and stays a separate, explicit command.
uninstall_host() {
  echo "  [*] Removing what the deploy installed..."

  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would run scripts/uninstall.sh on the target"
  else
    remote_run_script "$SCRIPTS_DIR/uninstall.sh" || {
      echo "  [FAIL] the uninstall script failed on $TRANSPORT_TARGET"
      return 1
    }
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

  # 1. Check the target answers. A provider-managed target may be stopped;
  #    ask the transport to bring it up first.
  if ! transport_reachable "$TARGET"; then
    if [ "$DRY_RUN" != true ] && transport_ensure_ready "$TARGET" >/dev/null; then
      echo "  [OK] Target brought up"
    fi
  fi
  if ! transport_reachable "$TARGET"; then
    echo "  [FAIL] Cannot reach $TRANSPORT_TARGET"
    return 1
  fi
  echo "  [OK] Target reachable"

  # --uninstall stops here: everything below installs, and everything below
  # has a matching removal in scripts/uninstall.sh.
  if [ "$UNINSTALL" = true ]; then
    uninstall_host
    return $?
  fi

  # The remote's home directory differs between providers (an InstaBox
  # sandbox sees /data/home over exec), so ask the target rather than guess.
  REMOTE_HOME="$(remote_home)"
  if [ -z "$REMOTE_HOME" ]; then
    echo "  [FAIL] Could not determine the remote home directory"
    return 1
  fi
  REMOTE_PI_DIR="$REMOTE_HOME/.pi/agent"
  echo "  [*] Remote home: $REMOTE_HOME"

  # 2. Install the components, in the order the registry lists them.
  #
  # The registry is the same file status.sh reads, so anything installed
  # here is also reported there. Steps that need a secret stage it first;
  # the secret never reaches the remote command line.
  while IFS='|' read -r key label probe_mode kind install notes; do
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
    deploy_component "$key"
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
