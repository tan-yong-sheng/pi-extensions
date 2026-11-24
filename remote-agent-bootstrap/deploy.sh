#!/usr/bin/env bash
# deploy.sh — Bootstrap a remote host with Magpie + Pi agent + fleet extensions.
#
# Runs on the CONTROL machine. Deploys to one or more targets.
# Uses Magpie's native commands instead of re-implementing them:
#   - magpie provider add remote-magpie  (gateway provider)
#   - magpie daemon install --web         (Magpie web daemon)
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
#   ./deploy.sh --account <name>             Pin the account for a new machine
#   ./deploy.sh --no-create                  Never create a machine; use what exists
#   ./deploy.sh --skip-preflight             Skip the credential checks (ADR-015)
#   ./deploy.sh --no-pair                    Skip the T3 pairing step
#   ./deploy.sh --no-open                    Print the app link instead of opening it
#   ./deploy.sh --pair-ttl <dur>             Pairing token lifetime (default 15m)
#   ./deploy.sh --pair-access <mode>         Pairing access (default full-access)
#
# A deploy also pairs: after every host is installed, the T3 environment
# is minted on the target and linked into the local T3 Code app, so one
# command leaves the host usable. --no-pair skips it; see
# docs/ADR-004-user-surface.md for the inverse (--uninstall drops the
# link).
#
# Pairing runs as its own phase after all the installs, and asks once per
# host. The T3 Code app must approve each environment, and several
# approval dialogs at once cannot be told apart — so the operator is asked
# which host to pair, one at a time. A host that fails to deploy is never
# offered.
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
# shellcheck source=lib/preflight.sh
source "$DIR/lib/preflight.sh"
# shellcheck source=lib/t3.sh
source "$DIR/lib/t3.sh"
# shellcheck source=lib/magpie-sync.sh
source "$DIR/lib/magpie-sync.sh"
# shellcheck source=lib/packs.sh
source "$DIR/lib/packs.sh"

PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
SCRIPTS_DIR="$DIR/scripts"
DRY_RUN=false
UNINSTALL=false
CODING_AGENT="${CODING_AGENT:-pi}"
PAIR=true
PAIR_TTL="15m"
PAIR_ACCESS="full-access"
# Whether to hand the app link to the desktop app's URL handler. On by
# default: a linked environment the app never hears about is exactly the
# "linked but invisible" state this flag exists to avoid. It still needs one
# Allow click in the app, so `--no-open` is available for scripted deploys
# that should not touch the desktop session.
RB_OPEN_APP_LINKS=true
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
# The names come from RB_CONTROL_KEYS (lib/config.sh), the single list of
# [control] keys the kit consumes, so adding a key there is enough for the
# deploy to export it. rb_config_get maps an environment variable name to
# the file's key: `MAGPIE_GATEWAY_KEY` finds `magpie_gateway_key` (ADR-009
# writes control keys in lowercase). A value already in the environment
# wins (ADR-009 decision 5), so the operator's shell overrides the file.
#
# The export lives in lib/config.sh (rb_control_export) so the tests can
# drive it without running the deploy.
load_control() {
  rb_control_export "$CONFIG_FILE"
}
# load_magpie_sync, stage_magpie_sync_secrets and deploy_magpie_sync_component
# live in lib/magpie-sync.sh (sourced above).
# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --all)             ALL=true; shift ;;
    --host)            [ $# -ge 2 ] || { echo "ERROR: --host requires a value." >&2; usage >&2; exit 2; }; HOST="$2"; shift 2 ;;
    --host=*)          HOST="${1#*=}"; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    --uninstall)       UNINSTALL=true; shift ;;
    --no-create)       NO_CREATE=true; shift ;;
    --skip-preflight)  SKIP_PREFLIGHT=true; shift ;;
    --no-pair)         PAIR=false; shift ;;
    --no-open)         RB_OPEN_APP_LINKS=false; shift ;;
    --pair-ttl)        [ $# -ge 2 ] || { echo "ERROR: --pair-ttl requires a value." >&2; usage >&2; exit 2; }; PAIR_TTL="$2"; shift 2 ;;
    --pair-ttl=*)      PAIR_TTL="${1#*=}"; shift ;;
    --pair-access)     [ $# -ge 2 ] || { echo "ERROR: --pair-access requires a value." >&2; usage >&2; exit 2; }; PAIR_ACCESS="$2"; shift 2 ;;
    --pair-access=*)   PAIR_ACCESS="${1#*=}"; shift ;;
    --account)         [ $# -ge 2 ] || { echo "ERROR: --account requires a value." >&2; usage >&2; exit 2; }; RB_ACCOUNT="$2"; shift 2 ;;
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
eval "$(load_magpie_sync)"

if [ "$ALL" = true ]; then
  # ADR-014 decision 2: the declared fleet, then the API, then the
  # operator's ssh_config hosts. ssh_config is last: it is the only
  # source that carries route information the others cannot, so it
  # still serves traditional SSH hosts, but it is not a prerequisite.
  discovered="$(rb_discover_targets)" || true
  if [ -z "$discovered" ]; then
    # Nothing was found. The operator needs to know why: no account, a
    # broken account, or an empty fleet are different problems.
    rb_account_diagnostics || true
    exit 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && TARGETS+=("$line")
  done <<< "$discovered"
fi

if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "Usage: $0 [--all] [--dry-run] [--host <ssh-target>] [ssh-host...]" >&2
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

# hub_tailnet_ip — print this machine's own tailnet address, or fail.
#
# `tailscale ip -4` is not the test: it answers from a cached address even
# when the node is wedged or logged out (see scripts/tailscale.sh). The
# control plane's own record only counts while the daemon is Running.
hub_tailnet_ip() {
  command -v tailscale >/dev/null 2>&1 || return 1
  tailscale status --json 2>/dev/null | python3 -c '
import json, sys
status = json.load(sys.stdin)
if status.get("BackendState") != "Running":
    sys.exit(1)
addresses = (status.get("Self") or {}).get("TailscaleIPs") or []
if not addresses:
    sys.exit(1)
print(addresses[0])
' 2>/dev/null || return 1
}

# A loopback gateway is right for a single-machine deploy and wrong for
# every other kind: on a remote target 127.0.0.1 is the target, so the
# provider the deploy registers can never answer. The hub's tailnet
# address is reachable from both, so it replaces the default whenever the
# hub is actually on a running tailnet. When it is not, and a remote
# target is in the list, stop: deploying anyway would mint a provider
# that nothing can reach.
case "$GATEWAY_URL" in
  http://127.0.0.1:* | http://localhost:*)
    if hub_ip="$(hub_tailnet_ip)"; then
      GATEWAY_URL="http://$hub_ip:${GATEWAY_URL##*:}"
      echo "[config] gateway: $GATEWAY_URL (this machine's tailnet address; loopback is unreachable from a remote target)"
    elif rb_has_remote_target "${TARGETS[@]}"; then
      echo "  [!] GATEWAY_URL is $GATEWAY_URL and this machine is not on a running tailnet." >&2
      echo "      A remote target would record a provider it cannot reach, so the deploy is stopped." >&2
      echo "      Bring this machine onto the tailnet, or set MAGPIE_GATEWAY_URL to the" >&2
      echo "      hub's tailnet address in $CONFIG_FILE." >&2
      exit 1
    else
      echo "  [!] GATEWAY_URL is $GATEWAY_URL and this machine is not on a running tailnet." >&2
      echo "      Only this machine is a target, so the provider stays reachable." >&2
    fi
    ;;
esac

# --skip-preflight sets this during argument parsing; keep that value.
SKIP_PREFLIGHT="${SKIP_PREFLIGHT:-false}"
# The Magpie web daemon is bound to localhost unless --lan is given. The
# fleet reaches it over Tailscale, so --lan is the default here.
MAGPIE_DAEMON_FLAGS="${MAGPIE_DAEMON_FLAGS:---web --lan}"

# Preflight — validate the credentials before anything is created or
# contacted (ADR-015). A dead key must fail here, in one second, not
# after the machine was created and money spent. An uninstall skips it:
# it must work when credentials are broken. --skip-preflight bypasses
# loudly, for a temporary provider outage with a key the operator knows
# is good.
if [ "$UNINSTALL" != true ] && [ "$SKIP_PREFLIGHT" != true ] && [ "$DRY_RUN" != true ]; then
  echo "[preflight] checking credentials..."
  if ! rb_preflight_deploy; then
    echo "[preflight] credential checks failed; the deploy stopped before touching any machine." >&2
    echo "           Fix the keys above, or run with --skip-preflight to bypass." >&2
    exit 1
  fi
fi

# Stage secrets on the remote via stdin (0600 file) instead of the command
# line, where they would be visible in `ps` output.
#
# The value goes through a temp file and transport_run's STDIN_FILE
# argument, not a shell pipe. A pipe only works for a transport whose run
# forwards the caller's stdin (ssh does); the InstaBox exec API takes the
# command as JSON and never sees the pipe, so `cat > file` read EOF and
# staged an empty file — observed live: /tmp/.ts_key was 0 bytes after a
# deploy, and the hub provider registered with an empty gateway key.
stage_secret() {
  local remote_path="$1" value="$2"
  local tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/rb-secret.XXXXXX")"
  printf '%s' "$value" > "$tmp"
  # Remove the destination first. The staged paths are fixed, so a
  # regular file left from an earlier run — or a symlink planted by
  # another local user — would otherwise be followed, and `cat >` would
  # write the secret through the link into a file we did not choose.
  # `rm -f` unlinks a symlink itself rather than its target, and the
  # write is chained so a failed unlink stops it instead of silently
  # falling back to the old path.
  transport_run "$TARGET" "umask 077; rm -f $remote_path && cat > $remote_path" "$tmp"
  local rc=$?
  rm -f "$tmp"
  return "$rc"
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
            magpie-sync.sh)    deploy_magpie_sync_component || rc=$? ;;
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
          local archive manifest
          archive="$(mktemp "${TMPDIR:-/tmp}/rb-archive.XXXXXX.tar")"
          git -C "$PI_AGENT_DIR" archive --format=tar HEAD "$name" > "$archive"
          transport_extract_tar "$TARGET" "$archive" "$REMOTE_PI_DIR" || spec_failed=true
          if [ "$spec_failed" = false ]; then
            manifest="$(mktemp "${TMPDIR:-/tmp}/rb-manifest.XXXXXX")"
            # The manifest is SOURCED on the target at teardown time, so
            # member names must be shell-escaped: a crafted archive member
            # (spaces, quotes, `;`) would otherwise execute as the target
            # user. %q quotes for the target's shell.
            tar -tf "$archive" | grep '/' | grep -v '/$' | while IFS= read -r member; do
              printf 'rm -f -- %q\n' "$REMOTE_PI_DIR/$member"
            done > "$manifest"
            if [ -s "$manifest" ]; then
              transport_put "$TARGET" "$manifest" "$REMOTE_HOME/.rb-installed-$name" || spec_failed=true
            fi
            rm -f "$manifest"
          fi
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
# Packs
#
# A pack is an app or CLI the operator asked for by name in config.toml's
# [packs] table (ADR-018). Packs live outside the registry because their set
# is per-operator, but they obey the same rule: what deploy.sh installs,
# status.sh reports. See lib/packs.sh for the manifest contract.
# ---------------------------------------------------------------------------

# packs_install_host — install the enabled packs, in resolved order.
#
# Runs after every registry component: a pack is an addition to a working
# host, and a pack's `after` may name component keys, which are satisfied by
# then.
#
# A pack failure stops the host, for the same reason a component failure
# does -- a deploy that prints [OK] with a pack missing is the drift ADR-003
# exists to prevent. The status is checked explicitly because deploy_host
# runs under `if !`, which suspends `set -e`.
packs_install_host() {
  local list name dir version rc
  # Resolved even when no pack directory exists: an `enabled` name that
  # resolves to nothing is an error, and skipping resolution on a kit whose
  # pack directories are empty would install nothing and report success.
  # Captured rather than piped into the loop: a manifest that fails
  # validation prints to stderr and returns non-zero, and `< <(...)` would
  # hide that status and install whatever came out before the error.
  list="$(packs_enabled_list)" || return 1
  [ -n "$list" ] || return 0
  while IFS=$'\t' read -r name dir; do
    [ -n "$name" ] || continue
    if [ "$(packs_field "$dir" install)" != "script" ]; then
      echo "  [skip] pack '$name': installs nothing (install = \"none\")"
      continue
    fi
    version="$(packs_field "$dir" version)"
    echo "  [*] pack $name..."
    if [ "$DRY_RUN" = true ]; then
      echo "    [dry-run] would run $dir/install.sh ${version:-<no version>}"
      continue
    fi
    rc=0
    remote_run_script "$dir/install.sh" "$version" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "    [FAIL] pack '$name' failed on $TRANSPORT_TARGET (exit $rc)" >&2
      return 1
    fi
  done <<PACKS
$list
PACKS
}

# packs_uninstall_host — remove the enabled packs, in reverse install order.
#
# Reverse order is the inverse of packs_install_host, so a pack that ordered
# after another is removed before it.
#
# Best-effort like the rest of the uninstall, and a pack that declares
# `uninstall = "none"` is named rather than skipped quietly: scripts/
# teardown.sh cannot know about a pack, so leaving one in place has to be
# visible to the operator, not silent.
packs_uninstall_host() {
  local list entry name dir uninstall rc
  # No `2>/dev/null` and no silent success: removal that could not even
  # resolve what to remove has left packs on the host, and the summary at the
  # end of the uninstall has to say so.
  if ! list="$(packs_enabled_list)"; then
    echo "    [FAIL] packs: the enabled packs could not be resolved; nothing was removed" >&2
    remote_failed=true
    return 0
  fi
  [ -n "$list" ] || return 0
  local -a reversed=()
  while IFS=$'\t' read -r name dir; do
    [ -n "$name" ] || continue
    reversed=("$name"$'\t'"$dir" "${reversed[@]}")
  done <<PACKS
$list
PACKS
  for entry in "${reversed[@]}"; do
    name="${entry%%$'\t'*}"
    dir="${entry#*$'\t'}"
    uninstall="$(packs_field "$dir" uninstall)"
    if [ "$uninstall" = "none" ]; then
      echo "    [skip] pack '$name': declares uninstall = \"none\""
      continue
    fi
    echo "    [*] removing pack $name..."
    if [ "$DRY_RUN" = true ]; then
      echo "      [dry-run] would run $dir/uninstall.sh"
      continue
    fi
    rc=0
    remote_run_script "$dir/uninstall.sh" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "    [FAIL] pack '$name' uninstall failed on $TRANSPORT_TARGET (exit $rc)" >&2
      remote_failed=true
    fi
  done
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
# The local T3 link comes out too, and the remote T3 surface is torn down
# first: the t3code service and the Tailscale Serve mapping that pairing
# installed (scripts/t3-unpair.sh, run via transport_run_script). Without
# that teardown the Serve mapping used to survive the uninstall and keep a
# port published over the tailnet.
#
# The link is dropped whether or not the remote teardown succeeded, and
# whether or not the target was reachable at all: a link to a dead host is
# the problem the operator is trying to solve, so the local cleanup cannot
# be conditional on the remote part. ADR-004 states this rule.
uninstall_host() {
  echo "  [*] Removing what the deploy installed..."

  local remote_failed=false

  # 1. Tear down the remote T3 surface FIRST.
  #
  #    Order matters, and it is the reverse of what it looks like.
  #    scripts/t3-unpair.sh stops the t3code service and turns off the
  #    Tailscale Serve mapping that pairing installed. scripts/teardown.sh
  #    logs Tailscale out (step 5 there), and a Serve mapping cannot be
  #    cleared by a logged-out tailscaled. So the T3 teardown has to happen
  #    while the tailnet identity is still there.
  #
  #    Best-effort: a target that is unreachable is skipped without
  #    failing, because "already deleted" is the normal case here.
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would tear down the remote T3 surface"
  elif transport_run "$TARGET" 'true' >/dev/null 2>&1; then
    remote_run_script "$SCRIPTS_DIR/t3-unpair.sh" 2>&1 | sed 's/^/    /' || true
  else
    echo "    [skip] remote T3 teardown: $TRANSPORT_TARGET is unreachable"
  fi

  # 2. Remove the enabled packs FIRST, in reverse install order.
  #
  #    They went on last, so they come off first: a pack may wrap or extend a
  #    component that scripts/teardown.sh is about to remove underneath it.
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would remove the enabled packs"
    packs_uninstall_host
  elif transport_run "$TARGET" 'true' >/dev/null 2>&1; then
    packs_uninstall_host
  else
    echo "    [skip] pack removal: $TRANSPORT_TARGET is unreachable"
  fi

  # 3. Remove the rest of what the deploy installed, on the target.
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would run scripts/teardown.sh on the target"
  else
    if ! remote_run_script "$SCRIPTS_DIR/teardown.sh"; then
      echo "  [FAIL] the teardown script failed on $TRANSPORT_TARGET"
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
    echo "    [*] To delete it and its disk: ./delete.sh $TRANSPORT_TARGET"
  fi

  # 4. Drop the local T3 link.
  #
  #    The remote T3 surface was already torn down above (step 1), so this
  #    is the local half only.
  #
  #    Non-fatal: a control machine without a usable local t3 CLI, or a target
  #    that was never paired, must not fail the uninstall. The library (lib/t3.sh)
  #    reports the manual recovery command in that case.
  #
  #    The link is dropped whether or not the remote teardown succeeded: a
  #    link to a dead host is the problem the operator is trying to solve,
  #    so the local cleanup cannot be conditional on the remote part.
  #    ADR-004 states this rule.
  #
  #    $TARGET, not $TRANSPORT_TARGET: the provider prefix is one of the alias
  #    spellings the alias resolver matches the link label against
  #    ("instabox:dev-box" also tries "instabox-dev-box", which is what the
  #    T3 environment is labelled). The bare transport name matches nothing.
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would drop the local T3 link for $TARGET"
  else
    local t3_id
    t3_id="$(rb_t3_resolve_id $(rb_t3_alias_candidates "$TARGET") | head -1)"
    if [ -n "$t3_id" ]; then
      rb_t3_unlink "$t3_id" && echo "    [OK] dropped the local T3 link for $TARGET"
    elif [ -z "$(rb_t3_cli)" ]; then
      echo "    [!] no local 't3' CLI; drop the link by hand: t3 environment list"
    else
      echo "    [skip] no local T3 link matched $TARGET"
    fi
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
  # Secrets staged on the remote for a component (the Tailscale auth key and
  # the gateway key). The component script removes its own copy on success;
  # when a later component fails, these were never consumed and would sit on
  # the remote until an uninstall. A failed deploy clears them below.
  local staged=""
  TARGET="$host"
  # transport_resolve returns 1 without setting TRANSPORT_TARGET when it
  # cannot tell what the target is (an unreadable machine list and no SSH
  # route). Check the status: the banner below would crash on the unset
  # name under `set -u` instead of reporting the failure.
  if ! transport_resolve "$TARGET"; then
    echo "  [FAIL] $TARGET: could not resolve a transport" >&2
    return 1
  fi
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
    # An uninstall must never create the thing it was asked to remove: a
    # missing target is the case the local cleanup exists for, and
    # creating a machine only to tear it down is billed work for nothing.
    if [ "$UNINSTALL" != true ] && transport_ensure_ready "$TARGET" >/dev/null; then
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
  # has a matching removal in scripts/teardown.sh.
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
    # A dry run only reports what it would do, so it must not stage a
    # secret: the target is live, and writing the gateway key and the
    # Tailscale auth key into its /tmp is exactly the change a dry run
    # promises not to make.
    case "$key" in
      tailscale)
        if [ "$DRY_RUN" != true ] && [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then
          if stage_secret /tmp/.ts_key "$TAILSCALE_AUTH_KEY"; then
            staged="$staged /tmp/.ts_key"
          fi
        fi
        ;;
      provider)
        if [ "$DRY_RUN" != true ] && stage_secret /tmp/.gw_key "$MAGPIE_GATEWAY_KEY"; then
          staged="$staged /tmp/.gw_key"
        fi
        ;;
      magpie-sync)         staged="$staged$(stage_magpie_sync_secrets)" ;;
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
      if [ -n "$staged" ]; then
        transport_run "$TARGET" "rm -f$staged" >/dev/null 2>&1 || true
      fi
      return 1
    fi
  done < <(registry_rows)

  # 3. Install the enabled packs (ADR-018).
  #
  #    After the registry on purpose: a pack adds a tool to a working host,
  #    and its order only has to hold among packs. A pack failure fails the
  #    host.
  if ! packs_install_host; then
    echo "  [FAIL] a pack failed; stopping this host" >&2
    return 1
  fi

  # 4. Pairing happens AFTER every host is deployed (see pair_host and the
  #    pairing phase in the run section). Pairing is interactive — the
  #    desktop app asks the operator to approve each environment — so it
  #    cannot be interleaved with the installs: several dialogs opening at
  #    once are indistinguishable from each other.
  if [ "$DRY_RUN" = true ]; then
    echo "  [dry-run] would pair the T3 environment (mint token on target, link locally)"
  fi

  if [ "$DRY_RUN" = true ]; then
    echo "  [OK] $TRANSPORT_TARGET dry-run complete (nothing changed)"
  else
    echo "  [OK] $TRANSPORT_TARGET deployed"
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Pairing phase
# ---------------------------------------------------------------------------
#
# Pairing makes a deployed host usable from the T3 Code desktop app. It
# mints a one-time token on the remote (scripts/t3-pair.sh) and consumes it
# locally (rb_t3_link in lib/t3.sh).
#
# Two credentials come out of `t3 pair`, and both are one-time:
#
#   - the token, consumed by `t3 environment link` — the peer link, the
#     "Linked environments" half
#   - the app link (t3code://), consumed by the desktop app — the
#     "Environments" half, the one the app's switcher lists
#
# The app link has no CLI equivalent: the app's connection catalog is
# encrypted and app-private, so the only way in is for the app to open the
# URL and for a human to approve it. That approval is the one interactive
# step in the whole deploy, which is why pairing runs as its own phase at
# the end, one host at a time: several approval dialogs opening at once
# cannot be told apart, and a prompt per host makes the operator's intent
# explicit.

# The outcome of the last pairing attempt: PAIR_RESULT says what
# happened, PAIR_REASON says why, and PAIR_NOTE carries a caveat that
# does not stop the pairing but the operator has to know about.
#
# The pairing phase prints these in its summary. Without them the only
# record of a failed pairing was a line in the scrollback above the
# summary, which is the first thing an operator loses when the run is
# long or the output is piped.
PAIR_RESULT=""
PAIR_REASON=""
PAIR_NOTE=""
# PAIR_APP_PENDING — true once an app link exists that a human still has
# to open and approve. The peer link can be in place while the app's
# Environments list stays empty, and the summary counts that gap
# separately so "linked" never reads as "done in the app".
PAIR_APP_PENDING=false

# pair_host HOST — pair one host. Prints what happened; returns 0 on
# success, 1 when the host could not be paired.
pair_host() {
  local host="$1"
  # Any transport spelling: the fleet keeps a target as it was declared,
  # and "ssh:box" is as valid as "instabox:box" (lib/transport.sh:74).
  local target="${host#*:}"
  local pair_out pair_row pair_url pair_token
  local pair_state pair_fail existing_link

  PAIR_RESULT=""
  PAIR_REASON=""
  PAIR_NOTE=""
  PAIR_APP_PENDING=false

  # An existing PEER link means this host is already paired for the
  # CLI. Re-pairing would mint a fresh token for the same environment
  # and overwrite it, which is wasted work.
  #
  # It is NOT the same as the desktop app knowing about the host. The
  # peer link is one credential; the app's Environments catalog is a
  # second, separate one-time credential (the t3code:// app link), and
  # only the app link populates that catalog. So a host that is already
  # peer-linked can still be missing from the app, and short-circuiting
  # here is exactly why: the deploy never minted an app link, so the
  # app never had a reason to list it.
  #
  # The two are therefore handled separately. The peer link is left
  # alone; the app link is minted and offered every time.
  existing_link="$(rb_t3_resolve_id "$target" 2>/dev/null || true)"
  if [ -z "$existing_link" ]; then
    existing_link="$(rb_t3_resolve_id "instabox-$target" 2>/dev/null || true)"
  fi
  if [ -n "$existing_link" ]; then
    echo "    [OK] already linked: $existing_link"
    PAIR_RESULT="already linked"
    PAIR_REASON="$existing_link"
    # Fall through to the app link: the app's environment catalog is
    # populated by a different credential, and this host may not be in it.
    # set -u is on, so the peer-link fields are set explicitly.
    pair_peer_linked=true
  else
    pair_peer_linked=false
  fi

  pair_out="$(remote_run_script "$SCRIPTS_DIR/t3-pair.sh" "$PAIR_TTL" "from-$(hostname -s 2>/dev/null || echo control)" 2>&1 || true)"
  pair_row="$(printf '%s\n' "$pair_out" | awk -F'\t' '$1 == "URL" {print; exit}')"

  if [ -z "$pair_row" ]; then
    # The target minted no token. For a host that is already peer-linked
    # that is not a failure of the peer link — the peer link is there
    # and works. Only the app link is missing, and the operator needs to
    # know that, because the app's environment list will not show the
    # host.
    if [ "$pair_peer_linked" = true ]; then
      echo "    [WARN] already peer-linked, but the target minted no app link;" >&2
      echo "           the app's environment list will not show this host." >&2
      echo "           Run ./t3-pair.sh $host to mint one by hand." >&2
      PAIR_RESULT="already linked"
      PAIR_REASON="$existing_link"
      PAIR_NOTE="no app link was minted; the app's environment list will not show this host"
      return 0
    fi
    pair_state="$(printf '%s\n' "$pair_out" | awk -F': ' '/^SERVE_STATE:/ {print $2}' | tail -1)"
    # The remote script names the cause on its PAIR_FAIL line. That line
    # is the diagnosis; the state is the category it falls into.
    pair_fail="$(printf '%s\n' "$pair_out" | grep -a -m1 '^PAIR_FAIL:' | sed 's/^PAIR_FAIL: *//')"
    echo "    [WARN] pairing skipped: ${pair_state:-target unreachable or t3 absent}" >&2
    printf '%s\n' "$pair_out" | grep -a "PAIR_FAIL:" | sed 's/^/           /' >&2 || true
    if [ "$pair_state" = "DEGRADED" ]; then
      echo "           Tailscale on the target is up but wedged; the control connection is dead." >&2
      echo "           Fix it there: sudo systemctl restart tailscaled — then pair with ./t3-pair.sh $host."
    fi
    PAIR_RESULT="failed"
    PAIR_REASON="${pair_fail:-${pair_state:-the target did not mint a pairing token}}"
    return 1
  fi

  pair_url="$(printf '%s' "$pair_row" | awk -F'\t' '{print $2}')"
  pair_token="$(printf '%s' "$pair_row" | awk -F'\t' '{print $3}')"

  # The peer link itself. Skipped when the host is already linked: a
  # fresh link would overwrite a working one.
  if [ "$pair_peer_linked" = true ]; then
    echo "    [OK] the peer link is already in place; keeping it"
  else
    # The link error is kept, not discarded. The CLI prints the reason
    # (a PeerLinkError naming the peer and the syscall, for example) and
    # then a JavaScript stack trace; only the first line is useful to an
    # operator, and the rest is noise. Discarding the output with
    # >/dev/null 2>&1 left "the local link failed" with no cause, which is
    # what made a failed pairing on a live deploy look like an unexplained
    # failure.
    link_out=""
    # Turn the Labs gate on first, uncaptured: its note must reach the operator.
    rb_t3_enable_local_links
    if ! link_out="$(rb_t3_link "$pair_url" "$pair_token" "$PAIR_ACCESS" 2>&1)"; then
      link_reason="$(printf '%s\n' "$link_out" | grep -a -m1 -E 'PeerLinkError|Linked environments is off|did not answer|ERROR' || true)"
      echo "    [WARN] minted a token but the local link failed; pair by hand:" >&2
      if [ -n "$link_reason" ]; then
        printf '           %s\n' "$link_reason" >&2
      fi
      case "$link_reason" in
        *"Linked environments is off"*)
          echo "           The Labs beta gate is off and the kit could not turn it on" >&2
          echo "           (python3 missing, or ~/.t3/userdata/settings.json unreadable)." >&2
          echo "           Turn it on: Settings -> Labs -> Linked environments, re-run." >&2
          ;;
      esac
      printf '           t3 environment link %s --pairing-code %s --access %s\n' \
        "$(printf '%q' "$pair_url")" "$(printf '%q' "$pair_token")" "$(printf '%q' "$PAIR_ACCESS")" >&2
      PAIR_RESULT="failed"
      PAIR_REASON="${link_reason:-the local link failed}"
      return 1
    fi
    echo "    [OK] linked (Linked environments): $pair_url"
    PAIR_RESULT="linked"
    PAIR_REASON="$pair_url"
  fi

  # The app link: the second credential, for the app's environment
  # switcher. Offered by lib/t3.sh so deploy.sh stays small.
  rb_t3_offer_app_link "$pair_out"
  return 0
}

# report_link_expiry HOST... — print when each host's peer link expires.
#
# A peer link does not last forever. The CLI records an expiresAt, and
# when it passes the environment stops being reachable and the app's
# environment list shows an error with no explanation anywhere. An
# operator who has never seen the date finds out because the
# environment went dark.
#
# This runs on every deploy, not only the ones that pair: a deploy with
# --no-pair, or one on a machine that is not a terminal, still leaves
# links on a deadline that the operator has to know about.
#
# A host with no link, or a link whose expiry cannot be read, prints
# nothing. The report is a note, never a failure.
report_link_expiry() {
  local host expiry
  local -a rows=()
  for host in "$@"; do
    [ -n "$host" ] || continue
    expiry="$(rb_t3_link_expiry $(rb_t3_alias_candidates "$host") 2>/dev/null | head -1 || true)"
    [ -n "$expiry" ] || continue
    rows+=("$host|$expiry")
  done
  [ "${#rows[@]}" -gt 0 ] || return 0

  echo ""
  echo "------------------------------------------------------------"
  echo "  Peer link expiry — re-pair before these dates"
  echo "------------------------------------------------------------"
  local entry at
  for entry in "${rows[@]}"; do
    IFS='|' read -r host at <<< "$entry"
    printf '  %-28s %s\n' "$host" "$at"
  done
  echo "------------------------------------------------------------"
  echo "  A peer link that expires needs ./t3-pair.sh <host> to pair again."
}

# pair_phase — the interactive pairing phase, run after every host deployed.
#
# Asks once per host, in the order the targets were given. The operator
# can skip a host (n) and still pair it later with ./t3-pair.sh <host>.
#
# Every host's outcome is recorded with its cause, and the phase ends
# with a summary that repeats the cause. The detail lines above the
# summary are the first thing an operator loses in a long run or a
# piped log, and "pairing failed" without a cause is what sent this
# investigation in circles: the deploy reported a failure and nothing
# said why.
pair_phase() {
  local total="${#TARGETS[@]}"
  local index=0
  local host answer
  local -a pair_summary=()
  local linked=0 failed=0 skipped=0 app_pending=0

  echo ""
  echo "------------------------------------------------------------"
  echo "  Pairing T3 environments"
  echo ""
  echo "  Each host below becomes an environment in the T3 Code app."
  echo "  Linking asks you to approve it once, in the app."
  echo "------------------------------------------------------------"

  for host in "${TARGETS[@]}"; do
    index=$((index + 1))
    # A target that failed to deploy has nothing to pair.
    if ! host_deployed "$host"; then
      echo ""
      echo "  [$index/$total] $host — not deployed, skipping"
      skipped=$((skipped + 1))
      pair_summary+=("$host|not deployed|nothing to pair")
      continue
    fi

    echo ""
    printf '  [%s/%s] Pair %s? (Y/n) ' "$index" "$total" "$host"
    if ! read -r answer; then
      echo ""
      echo "  (no terminal input; pairing skipped)"
      return 0
    fi
    case "$answer" in
      [nN]|[nO]|[nN][oO])
        echo "  [$index/$total] $host — skipped (pair later with ./t3-pair.sh $host)"
        skipped=$((skipped + 1))
        pair_summary+=("$host|skipped|skipped at the prompt")
        continue
        ;;
    esac

    TARGET="$host"
    transport_resolve "$TARGET"
    TRANSPORT_TARGET="$TARGET"
    if pair_host "$host"; then
      linked=$((linked + 1))
      local shown_state="${PAIR_RESULT:-linked}"
      # An app link that still needs a human Allow is reported as its
      # own state, so a peer link never reads as "done in the app".
      if [ "$PAIR_APP_PENDING" = true ] && { [ "$shown_state" = "linked" ] || [ "$shown_state" = "already linked" ]; }; then
        shown_state="peer-linked, app pending"
        app_pending=$((app_pending + 1))
      fi
      pair_summary+=("$host|$shown_state|${PAIR_REASON:-}${PAIR_NOTE:+ — $PAIR_NOTE}")
    else
      failed=$((failed + 1))
      echo "  [$index/$total] $host — pairing failed" >&2
      pair_summary+=("$host|failed|${PAIR_REASON:-unknown cause}")
    fi
  done

  # The summary is the record. It names the cause for every host that
  # did not link, so the reason survives a long run, a piped log, and
  # a scrollback that has already moved on.
  if [ "${#pair_summary[@]}" -gt 0 ]; then
    echo ""
    echo "============================================================"
    echo "  Pairing: $linked linked, $app_pending awaiting Allow in the app, $failed failed, $skipped skipped"
    echo "------------------------------------------------------------"
    local entry host_state host_cause
    for entry in "${pair_summary[@]}"; do
      IFS='|' read -r host host_state host_cause <<< "$entry"
      printf '  %-28s %-26s %s\n' "$host" "$host_state" "$host_cause"
    done
    echo "============================================================"
    if [ "$failed" -gt 0 ]; then
      echo "  Fix the cause above, then pair again: ./t3-pair.sh <host>" >&2
    fi
  fi

  # The peer links expire. When they do, the environment stops being
  # reachable and the app's environment list shows an error, with no
  # explanation. The expiry date is recorded by the CLI and nowhere
  # else, so the summary is where it belongs.
  report_link_expiry "${DEPLOYED_HOSTS[@]}"
  echo ""
  return 0
}

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------
# Hosts that deployed successfully, in order. The pairing phase works from
# this list, so a host that failed to install is never offered for pairing.
DEPLOYED_HOSTS=()
host_deployed() {
  local h
  for h in "${DEPLOYED_HOSTS[@]:-}"; do
    [ "$h" = "$1" ] && return 0
  done
  return 1
}

FAILED=0
for host in "${TARGETS[@]}"; do
  if deploy_host "$host"; then
    DEPLOYED_HOSTS+=("$host")
  else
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

# The pairing phase runs after every host is installed. It is interactive
# (the desktop app asks the operator to approve each environment), so it
# needs a terminal and it needs the installs to be done first.
if [ "$UNINSTALL" != true ] && [ "$PAIR" = true ] && [ "$DRY_RUN" != true ] && [ "${#DEPLOYED_HOSTS[@]}" -gt 0 ]; then
  if [ -t 0 ]; then
    pair_phase
  else
    echo ""
    echo "  [*] Not a terminal — pairing skipped."
    echo "      Pair later with ./t3-pair.sh <host> (one host at a time)."
  fi
elif [ "$UNINSTALL" != true ] && [ "$DRY_RUN" != true ] && [ "${#DEPLOYED_HOSTS[@]}" -gt 0 ]; then
  # Pairing was skipped, but the links that already exist still have a
  # deadline. The operator needs it whether or not this run made them.
  report_link_expiry "${DEPLOYED_HOSTS[@]}"
fi

[ "$FAILED" -eq 0 ]
