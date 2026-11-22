#!/usr/bin/env bash
# providers/instabox.sh — manage InstaBox sandboxes: create, start, stop,
# delete, list, and their local SSH config entries.
#
# This is the provider lifecycle CLI. The bootstrap (deploy.sh) is a separate
# program that only reaches a target; this one creates and removes targets.
#
# Usage:
#   ./providers/instabox.sh auth --account <name>    Save an API key to config.toml
#                                                    (prompted, or INSTABOX_API_KEY,
#                                                    or piped on stdin — never an argument)
#   ./providers/instabox.sh list                     List sandboxes and local state
#   ./providers/instabox.sh sync                     Reconcile the API's machines with
#                                                    the declarations in config.toml
#   ./providers/instabox.sh create --name <name>     Create a sandbox
#   ./providers/instabox.sh start  <name|id>          Start a sandbox, wait until ready
#   ./providers/instabox.sh stop   <name|id>          Stop a sandbox (SSH entry kept)
#   ./providers/instabox.sh suspend <name|id>          Pause a sandbox, keeping its running programs
#   ./providers/instabox.sh resume <name|id>           Resume a paused sandbox where it left off
#   ./providers/instabox.sh exists <name|id>          Report whether a sandbox exists
#   ./providers/instabox.sh delete <name|id>          Delete a sandbox and its SSH entry
#   ./providers/instabox.sh snapshot <name|id>        Save a sandbox as a snapshot
#   ./providers/instabox.sh snapshots                List your snapshots
#   ./providers/instabox.sh snapshot-delete <id|name>  Delete a snapshot
#   ./providers/instabox.sh snapshot-restore <name|id> --snapshot <id>
#                                                    Restore a sandbox's disks from a snapshot
#   ./providers/instabox.sh ssh-config <name|id>      Show the local SSH config entry
#
# Options:
#   --name NAME       Name for a new sandbox (also the local SSH alias)
#   --snapshot-name NAME  Name for a new snapshot (default: <sandbox>-snapshot)
#   --root-only       Snapshot the system files only, not the storage
#   --template ID     Template to create from (default: the server's default)
#   --snapshot ID     Create from one of your snapshots instead of a template,
#                     or (with snapshot-restore) the snapshot to restore
#   --stopped         Leave the sandbox stopped after a restore
#   --vcpus N         vCPU count; must be one of your org's allowed sizes
#   --mem-mib N       Memory in MiB; must match one of your org's allowed sizes
#   --disk-gib N      Persistent storage (/data) size in GiB
#   --root-disk-gib N System-files (root disk) size in GiB
#   --desired-state S running (default) or stopped
#   --org ID          Create in this workspace/org instead of your personal org
#   --max-run-minutes N   Stop the sandbox after this many minutes of running
#   --ssh-ttl SECONDS Lifetime of the SSH token written to ssh_config (default 2592000, 30 days)
#   --yes             Skip the delete confirmation prompt
#   --dry-run         Print what would happen; change nothing
#
# Configuration:
#   ~/.config/remote-agent-bootstrap/config.toml  account keys ([accounts.<name>])
#   ~/.config/remote-agent-bootstrap/ssh_config   the one SSH config file
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"
# shellcheck source=lib/markedfile.sh
source "$DIR/lib/markedfile.sh"
# shellcheck source=lib/sshconfig.sh
source "$DIR/lib/sshconfig.sh"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
SSH_KNOWN_HOSTS="${SSH_KNOWN_HOSTS:-$CONFIG_DIR/ssh_known_hosts}"

# The config file is parsed, never sourced (ADR-009 decision 6). The key
# for a command comes from [accounts.<name>] through ib_api_key below.
# The parse happens in ensure_config_parsed, called by the command verbs —
# --help must work without a config file.

# ensure_config_parsed — validate the config file once, before the first
# command that needs it. A file that exists but does not parse is fatal;
# a missing file is fine (auth creates it, other commands say so through
# ib_require_key).
ensure_config_parsed() {
  # Exit 2, not 1: `exists` reserves 1 for 'absent' and 2 for 'cannot
  # tell', and a broken config is the latter, not a missing machine.
  rb_config_require_python || exit 2
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 2
  fi
}

# ib_config_lock PATH — serialize a read-modify-write cycle on a managed
# file (config.toml, ssh_config). flock does not exist on stock macOS, so
# the lock is a directory created with mkdir, which is atomic on every
# filesystem the kit runs on. The directory holds the owner's PID so a
# lock left behind by a dead process is broken automatically.
#
# The writes themselves are already atomic (temp file + rename); the lock
# is what keeps two kit processes from reading the same base and then
# overwriting each other's change — a lost declaration or SSH block.
ib_config_lock() {
  local lock="$1" tries=0 owner
  while ! mkdir "$lock" 2>/dev/null; do
    owner="$(cat "$lock/pid" 2>/dev/null || true)"
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
      # The owner is gone: move the stale lock aside atomically so only
      # one contender breaks it, then retry the mkdir.
      mv "$lock" "$lock.stale.$$" 2>/dev/null && rm -rf "$lock.stale.$$"
      continue
    fi
    tries=$((tries + 1))
    if [ "$tries" -ge 300 ]; then
      echo "ERROR: timed out waiting for the config lock $lock" >&2
      return 1
    fi
    sleep 0.1 2>/dev/null || sleep 1
  done
  printf '%s\n' "$$" > "$lock/pid" 2>/dev/null || true
}

ib_config_unlock() {
  local lock="$1"
  [ -d "$lock" ] && rm -rf "$lock" 2>/dev/null
  return 0
}

# ib_api_key — the key for this command's account (ADR-011 decision 1).
#
# ACCOUNT is resolved by the argument parser: --account NAME sets it
# directly, a command with a machine target leaves it empty for discovery.
# There is no default account.
#
# The order below matters. An EXPLICIT --account wins over the
# environment: the operator named the account, so the operator's key is
# the one that must be used. The environment is only a fallback for a
# command that names no account.
#
# The reverse order — environment first — was a bug: with INSTABOX_API_KEY
# exported in the environment, `create --account work1` used the
# environment's key and created the machine in the WRONG org, while the
# declaration was written under work1. The command looked correct and
# was not. A provider key in the environment is how the wrong workspace
# gets chosen silently (ADR-009 decision 6), so an explicit account must
# not be overridden by it.
ib_api_key() {
  if [ -n "${ACCOUNT:-}" ]; then
    # rb_config_account_key prints an empty value for a missing key rather
    # than failing, so the exit status alone cannot be trusted: an account
    # with no api_key must fail here, or callers send an empty X-API-Key
    # and report success.
    local key
    key="$(rb_config_account_key "$ACCOUNT")" || key=""
    [ -n "$key" ] || return 1
    printf '%s' "$key"
    return 0
  fi
  # A machine target without --account: discover the account that declares
  # the machine (ADR-011 decision 2, as lib/transport.sh applies it). The
  # declaration lists are local, so this needs no API call.
  #
  # The guard matters: the discovery below reaches the API (a machine that
  # no account declares is found by listing the account's machines), and
  # that listing calls ib_request, which calls ib_api_key again. Without
  # the guard this recurses until the stack gives out — observed live
  # 2026-11-16: `resume no-such-box` ran for over three minutes instead
  # of failing with "not found".
  # snapshot-delete's TARGET is a snapshot name/id, not a machine: sending
  # it through machine discovery would either fail to resolve an account
  # or match a machine that happens to share the snapshot's name.
  if [ -z "${_IB_KEY_DISCOVERY_ACTIVE:-}" ] && [ -n "${TARGET:-}" ] && [ "$CMD" != auth ] && [ "$CMD" != create ] && [ "$CMD" != snapshot-delete ]; then
    local discovered
    _IB_KEY_DISCOVERY_ACTIVE=1
    discovered="$(ib_account_for_machine "$TARGET" 2>/dev/null)" || discovered=""
    unset _IB_KEY_DISCOVERY_ACTIVE
    if [ -n "$discovered" ]; then
      ACCOUNT="$discovered"
      local key
      key="$(rb_config_account_key "$ACCOUNT")" || key=""
      [ -n "$key" ] || return 1
      printf '%s' "$key"
      return 0
    fi
  fi
  if [ -n "${INSTABOX_API_KEY:-}" ]; then
    printf '%s' "$INSTABOX_API_KEY"
    return 0
  fi
  return 1
}

# ib_require_key — fail with a message that names the accounts configured.
ib_require_key() {
  if ! ib_api_key >/dev/null; then
    local accounts
    accounts="$(rb_config_accounts | tr '\n' ' ')"
    echo "ERROR: no InstaBox API key resolved for this command." >&2
    if [ -n "$accounts" ]; then
      echo "       Configured accounts: $accounts" >&2
      echo "       Pass --account <name>, or target a machine for account discovery." >&2
    else
      echo "       No accounts configured in $CONFIG_FILE." >&2
      echo "       Run: providers/instabox.sh auth --account <name>" >&2
    fi
    return 1
  fi
}

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

CMD=""
NAME=""
ACCOUNT=""
SNAPSHOT_NAME=""
ROOT_ONLY=false
TEMPLATE=""
SNAPSHOT=""
VCPUS=""
MEM_MIB=""
DISK_GIB=""
ROOT_DISK_GIB=""
DESIRED_STATE=""
ORG=""
MAX_RUN_MINUTES=""
SSH_TTL="${INSTABOX_SSH_TTL:-2592000}"
ASSUME_YES=false
DRY_RUN=false
STOPPED_AFTER=false
BOOTSTRAP=false
DEPLOY_ARGS=""
TARGET=""

while [ $# -gt 0 ]; do
  case "$1" in
    auth|list|sync|create|start|stop|suspend|resume|exists|delete|ssh-config|snapshot|snapshots|snapshot-delete|snapshot-restore) CMD="$1"; shift ;;
    --account)         ACCOUNT="${2:-}"; shift 2 ;;
    --account=*)       ACCOUNT="${1#*=}"; shift ;;
    --name)            NAME="${2:-}"; shift 2 ;;
    --name=*)          NAME="${1#*=}"; shift ;;
    --snapshot-name)   SNAPSHOT_NAME="${2:-}"; shift 2 ;;
    --snapshot-name=*) SNAPSHOT_NAME="${1#*=}"; shift ;;
    --root-only)       ROOT_ONLY=true; shift ;;
    --template)        TEMPLATE="${2:-}"; shift 2 ;;
    --template=*)      TEMPLATE="${1#*=}"; shift ;;
    --snapshot)        SNAPSHOT="${2:-}"; shift 2 ;;
    --snapshot=*)      SNAPSHOT="${1#*=}"; shift ;;
    --stopped)         STOPPED_AFTER=true; shift ;;
    --vcpus)           VCPUS="${2:-}"; shift 2 ;;
    --vcpus=*)         VCPUS="${1#*=}"; shift ;;
    --mem-mib)         MEM_MIB="${2:-}"; shift 2 ;;
    --mem-mib=*)       MEM_MIB="${1#*=}"; shift ;;
    --disk-gib)        DISK_GIB="${2:-}"; shift 2 ;;
    --disk-gib=*)      DISK_GIB="${1#*=}"; shift ;;
    --root-disk-gib)   ROOT_DISK_GIB="${2:-}"; shift 2 ;;
    --root-disk-gib=*) ROOT_DISK_GIB="${1#*=}"; shift ;;
    --desired-state)   DESIRED_STATE="${2:-}"; shift 2 ;;
    --desired-state=*) DESIRED_STATE="${1#*=}"; shift ;;
    --org)             ORG="${2:-}"; shift 2 ;;
    --org=*)           ORG="${1#*=}"; shift ;;
    --max-run-minutes) MAX_RUN_MINUTES="${2:-}"; shift 2 ;;
    --max-run-minutes=*) MAX_RUN_MINUTES="${1#*=}"; shift ;;
    --ssh-ttl)         SSH_TTL="${2:-}"; shift 2 ;;
    --ssh-ttl=*)       SSH_TTL="${1#*=}"; shift ;;
    --yes|-y)          ASSUME_YES=true; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    --bootstrap)       BOOTSTRAP=true; shift ;;
    --deploy-args)     DEPLOY_ARGS="${2:-}"; shift 2 ;;
    --deploy-args=*)   DEPLOY_ARGS="${1#*=}"; shift ;;
    -h|--help)         usage; exit 0 ;;
    -*)                echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
    *)
      # A second positional would silently replace the target. The
      # confirmation prompt names the machine from the API, so an operator
      # who typed two names would never see which one was dropped.
      if [ -n "$TARGET" ]; then
        echo "ERROR: unexpected argument '$1' (target is already '$TARGET')." >&2
        usage >&2
        exit 1
      fi
      TARGET="${1:-}"; shift ;;
  esac
done

TARGET="${TARGET:-}"

# ---------------------------------------------------------------------------
# Local SSH config management
#
# Every managed sandbox is one Host block in ssh_config, marked as the kit's
# by the managed-marker comment above the Host line. lib/sshconfig.sh does
# the block arithmetic: a write or a removal touches exactly one block and
# leaves every other block byte-identical, so the operator's blocks survive
# untouched.
# ---------------------------------------------------------------------------
ensure_ssh_defaults() {
  # The kit's global defaults — IdentityFile none and the kit's own
  # known_hosts file — sit at the top of ssh_config inside their own marked
  # region. Idempotent: written once, left alone after that.
  mkdir -p "$(dirname "$SSH_CONFIG_FILE")"
  if [ ! -f "$SSH_KNOWN_HOSTS" ]; then
    : > "$SSH_KNOWN_HOSTS"
  fi
  chmod 600 "$SSH_KNOWN_HOSTS"

  local head
  head="$(head -n 1 "$SSH_CONFIG_FILE" 2>/dev/null || true)"
  if [ "$head" = "$RB_MANAGED_MARKER" ] && grep -q '^IdentityFile none$' "$SSH_CONFIG_FILE"; then
    return 0
  fi

  local composed
  composed="$(mktemp "$(dirname "$SSH_CONFIG_FILE")/.rb-defs.XXXXXX")" || return 1
  {
    rb_ssh_global_defaults
    [ -f "$SSH_CONFIG_FILE" ] && cat "$SSH_CONFIG_FILE"
  } > "$composed"
  rb_sshconfig_replace "$SSH_CONFIG_FILE" "$composed"
  rm -f "$composed"
}

# write_ssh_entry ALIAS HOST PORT USER
#
# The compose+replace below is a read-modify-write on ssh_config; the lock
# keeps two kit processes from losing each other's block.
write_ssh_entry() {
  local alias="$1" host="$2" port="$3" user="$4"
  local block composed
  (
    # Serialize the read-modify-write on ssh_config. The lock helpers are
    # defined later in this file; function-extraction test harnesses pull
    # this function out alone, so the lock is optional. The body runs in
    # a subshell so the EXIT trap releases the lock on every exit path.
    if declare -F ib_config_lock >/dev/null 2>&1; then
      ib_config_lock "$SSH_CONFIG_FILE.lock" || exit 1
      trap 'ib_config_unlock "$SSH_CONFIG_FILE.lock"' EXIT
    fi
    ensure_ssh_defaults
    block="$(mktemp "$(dirname "$SSH_CONFIG_FILE")/.rb-block.XXXXXX")" || exit 1
    composed="$(mktemp "$(dirname "$SSH_CONFIG_FILE")/.rb-compose.XXXXXX")" || { rm -f "$block"; exit 1; }
    # rb_ssh_managed_block prints nothing and fails on an empty alias,
    # host, or user, or a non-numeric port. Composing with that empty
    # block would DELETE the existing entry and still report success.
    if ! rb_ssh_managed_block "$alias" "$host" "$port" "$user" > "$block"; then
      echo "ERROR: cannot build the SSH config block for '$alias': alias, host, and user must be non-empty and port numeric." >&2
      rm -f "$block" "$composed"
      exit 1
    fi
    if ! rb_ssh_host_compose "$SSH_CONFIG_FILE" "$alias" "$block" > "$composed"; then
      rm -f "$block" "$composed"
      exit 1
    fi
    rm -f "$block"
    if ! rb_sshconfig_replace "$SSH_CONFIG_FILE" "$composed"; then
      echo "ERROR: cannot replace $SSH_CONFIG_FILE." >&2
      rm -f "$composed"
      exit 1
    fi
    rm -f "$composed"
    echo "  Wrote SSH config: $SSH_CONFIG_FILE (Host $alias)"
  )
}

# remove_ssh_entry ALIAS
remove_ssh_entry() {
  local alias="$1" block composed
  (
    if declare -F ib_config_lock >/dev/null 2>&1; then
      ib_config_lock "$SSH_CONFIG_FILE.lock" || exit 1
      trap 'ib_config_unlock "$SSH_CONFIG_FILE.lock"' EXIT
    fi
    if rb_ssh_host_extract "$SSH_CONFIG_FILE" "$alias" >/dev/null 2>&1; then
      block="$(mktemp)" && : > "$block"
      composed="$(mktemp "$(dirname "$SSH_CONFIG_FILE")/.rb-compose.XXXXXX")" || { rm -f "$block"; exit 1; }
      rb_ssh_host_compose "$SSH_CONFIG_FILE" "$alias" "$block" > "$composed"
      rm -f "$block"
      rb_sshconfig_replace "$SSH_CONFIG_FILE" "$composed"
      rm -f "$composed"
      echo "  Removed SSH config entry: Host $alias (in $SSH_CONFIG_FILE)"
    fi
  )
}

# refresh_known_host ALIAS — re-record the host key of a managed sandbox.
#
# A restore gives the sandbox new SSH host keys, so the key this tool
# recorded for it no longer matches and the next ssh call fails with a
# host-key warning. The entry is replaced with the key the sandbox
# presents now. Only the key for this one host is touched, and only the
# file this tool owns.
refresh_known_host() {
  local alias="$1" block host port line
  block="$(rb_ssh_host_extract "$SSH_CONFIG_FILE" "$alias" 2>/dev/null)" || return 0
  [ -n "$block" ] || return 0
  host="$(printf '%s\n' "$block" | awk 'tolower($1)=="hostname" {print $2; exit}')"
  port="$(printf '%s\n' "$block" | awk 'tolower($1)=="port" {print $2; exit}')"
  [ -n "$host" ] || return 0
  [ -n "$port" ] || port=22

  command -v ssh-keyscan >/dev/null 2>&1 || return 0
  local scanned
  scanned="$(ssh-keyscan -p "$port" -T 10 "$host" 2>/dev/null | grep -v '^#' || true)"
  [ -n "$scanned" ] || return 0

  # Drop the old line for this host, keep every other one. ssh-keyscan
  # writes "[host]:port" for non-default ports but a bare "host" line for
  # 22, so both forms have to go — otherwise a port-22 host-key change
  # leaves the stale line behind and the next ssh still fails. awk does
  # the match because a grep pattern cannot be anchored AND fixed-string
  # at the same time, and $host may contain regex metacharacters.
  # The rewrite is atomic. An awk failure used to leave the temp file
  # empty and the following `cat` then wiped every other host's key; the
  # temp file is created beside the target so the rename stays on one
  # filesystem.
  local tmp
  tmp="$(mktemp "$(dirname "$SSH_KNOWN_HOSTS")/.rb-known-hosts.XXXXXX")" || return 1
  if [ -f "$SSH_KNOWN_HOSTS" ]; then
    if ! RB_H="$host" RB_P="$port" awk '
      index($0, "[" ENVIRON["RB_H"] "]:" ENVIRON["RB_P"] " ") == 1 { next }
      ENVIRON["RB_P"] == "22" && index($0, ENVIRON["RB_H"] " ") == 1 { next }
      { print }
    ' "$SSH_KNOWN_HOSTS" > "$tmp"; then
      echo "WARNING: cannot rewrite $SSH_KNOWN_HOSTS; the host key was not refreshed." >&2
      rm -f "$tmp"
      return 1
    fi
  fi
  printf '%s\n' "$scanned" >> "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$SSH_KNOWN_HOSTS"
  echo "  Refreshed the host key for $host:$port."
}

# ---------------------------------------------------------------------------
# auth
# ---------------------------------------------------------------------------
# rb_config_write_account ACCOUNT KEY [FILE]
#
# Write [accounts.<name>] into the marked region of config.toml, composing
# first and validating the composed file with tomllib before anything is
# written. An existing account table is replaced; a new one is added. The
# region lives between the kit's markers so the operator's own tables are
# never touched.
#
# The table written is the GENERAL layout (ADR-012 decision 2):
#
#   [accounts.<name>]
#   provider = "instabox"
#   api_key  = "..."
#
# An account saved in the legacy layout (instabox_api_key, no provider) is
# migrated to the general layout when it is written again. A config the
# operator never rewrites keeps working: the readers still accept
# instabox_api_key.
#
# A config file that does not parse is quarantined and the command stops:
# the kit never overwrites a file it cannot read back.
rb_config_write_account() {
  local account="$1" key="$2" file="${3:-$CONFIG_FILE}"
  local key_toml content composed existing
  (
    if declare -F ib_config_lock >/dev/null 2>&1; then
      ib_config_lock "$file.lock" || exit 1
      trap 'ib_config_unlock "$file.lock"' EXIT
    fi
  # The account name lands in a TOML table header and a grep pattern;
  # keep it to characters that cannot corrupt either.
  case "$account" in
    ''|*[!a-zA-Z0-9_-]*)
      echo "ERROR: invalid account name '$account' (letters, digits, '_' and '-' only; a '.' would nest the TOML table)." >&2
      exit 1
      ;;
  esac
  mkdir -p "$(dirname "$file")"
  chmod 700 "$(dirname "$file")" 2>/dev/null || true

  if [ -f "$file" ] && ! rb_config_parse "$file" >/dev/null 2>&1; then
    echo "ERROR: $file does not parse; it will not be modified." >&2
    rb_region_quarantine "$file"
    exit 1
  fi

  # TOML basic-string escaping for the key: backslash first, then quote.
  # Anything left over (control characters) fails the tomllib check below
  # rather than writing a corrupt file.
  key_toml="${key//\\/\\\\}"
  key_toml="${key_toml//\"/\\\"}"

  content="$(mktemp "$(dirname "$file")/.rb-acct.XXXXXX")" || exit 1
  composed="$(mktemp "$(dirname "$file")/.rb-acct.XXXXXX")" || { rm -f "$content"; exit 1; }

  # The region content: one account table, or several. Compose the new
  # content for THIS account out of the existing region, replacing that
  # account's table if it is already there.
  existing=""
  rb_region_extract "$file" > "$content" 2>/dev/null && existing=1 || : > "$content"

  if [ "$existing" = 1 ] && grep -q "^\\[accounts\\.$account\\]\$" "$content"; then
    # Replace that account's whole table inside the region: from its header
    # to the line before the next table header. The key goes through
    # ENVIRON, not `awk -v`: a -v value sits in the process argument list,
    # readable by every local user through ps, which is exactly what
    # ib_request avoids by writing the key to a 0600 header file.
    RB_ACCT="$account" RB_KEY="$key_toml" awk '
      $0 == "[accounts." ENVIRON["RB_ACCT"] "]" {
        print "[accounts." ENVIRON["RB_ACCT"] "]"
        print "provider = \"instabox\""
        print "api_key = " "\"" ENVIRON["RB_KEY"] "\""
        skip=1; next
      }
      skip && /^\[/ { skip=0 }
      !skip { print }
    ' "$content" > "$content.new"
  else
    # Append the new account after any existing accounts in the region.
    cp "$content" "$content.new"
    [ -s "$content.new" ] && printf '\n' >> "$content.new"
    printf '[accounts.%s]\nprovider = "instabox"\napi_key = "%s"\n' "$account" "$key_toml" >> "$content.new"
  fi
  mv "$content.new" "$content"

  # Compose, validate, write.
  rb_region_compose "$file" "$content" > "$composed"
  if ! python3 -c 'import tomllib,sys; tomllib.load(open(sys.argv[1],"rb"))' "$composed" 2>/dev/null; then
    echo "ERROR: the composed config.toml does not parse; nothing was written." >&2
    rm -f "$content" "$composed"
    exit 1
  fi
  rb_atomic_write "$file" "$composed" 600
  rm -f "$content"
  exit 0
  )
}

# rb_config_write_machine ACCOUNT NAME [FILE]
#
# Add or remove the `[[accounts.<name>.machines]]` declaration for a
# machine in the marked region of config.toml (ADR-014 decision 3).
#
# The declaration is the operator's stated fleet: a declared machine is a
# target, and `deploy.sh --all` finds it without an ssh_config. It is
# INTENT, not a cache of provider state — the API still decides whether
# the machine exists.
#
# The writer works on the managed region as text, so it needs no TOML
# writer. It composes first and validates the composed file with tomllib
# before anything is written, and a config it cannot read is quarantined
# rather than overwritten.
#
# Usage: rb_config_write_machine ACCOUNT NAME add|remove [FILE]
rb_config_write_machine() {
  local account="$1" name="$2" action="$3" file="${4:-$CONFIG_FILE}"
  local name_toml content composed
  (
    if declare -F ib_config_lock >/dev/null 2>&1; then
      ib_config_lock "$file.lock" || exit 1
      trap 'ib_config_unlock "$file.lock"' EXIT
    fi
  # The account name lands in a TOML table header; keep it to characters
  # that cannot corrupt the header (a '.' would nest the table).
  case "$account" in
    ''|*[!a-zA-Z0-9_-]*)
      echo "ERROR: invalid account name '$account' (letters, digits, '_' and '-' only)." >&2
      exit 1
      ;;
  esac
  case "$action" in
    add|remove) : ;;
    *) echo "ERROR: rb_config_write_machine action must be add or remove, got '$action'." >&2; exit 1 ;;
  esac
  # The machine name is written as a TOML string; escape it the same way
  # the api_key is escaped in rb_config_write_account.
  name_toml="${name//\\/\\\\}"
  name_toml="${name_toml//\"/\\\"}"
  mkdir -p "$(dirname "$file")"
  chmod 700 "$(dirname "$file")" 2>/dev/null || true

  if [ -f "$file" ] && ! rb_config_parse "$file" >/dev/null 2>&1; then
    echo "ERROR: $file does not parse; it will not be modified." >&2
    rb_region_quarantine "$file"
    exit 1
  fi

  content="$(mktemp "$(dirname "$file")/.rb-mach.XXXXXX")" || exit 1
  composed="$(mktemp "$(dirname "$file")/.rb-mach.XXXXXX")" || { rm -f "$content"; exit 1; }

  rb_region_extract "$file" > "$content" 2>/dev/null || : > "$content"

  # The declarations live in an array-of-tables nested under the account:
  #
  #   [accounts.work]
  #   provider = "instabox"
  #   api_key = "..."
  #
  #   [[accounts.work.machines]]
  #   name = "dev-box"
  #
  # One awk pass rewrites the region. A declaration block is the
  # `[[accounts.<acct>.machines]]` header plus the lines up to the next
  # table header. Every block is copied through except the one named by
  # `name`, which is dropped. An addition appends a new block at the end
  # of the region, so adding the same machine twice is idempotent.
  # Values go through ENVIRON, not `awk -v`: a -v value sits in the
  # process argument list, readable by every local user through ps.
  RB_ACCT="$account" RB_NAME="$name_toml" RB_ACTION="$action" awk '
    # A declaration block starts at a `[[accounts.<who>.machines]]` header
    # and runs to the next table header. The whole block is buffered so
    # it can be kept or dropped as a unit — dropping only the `name =`
    # line would leave a header with no name under it.
    function flush(   keep) {
      keep = 1
      if (is_ours && block_name == ENVIRON["RB_NAME"]) keep = 0
      if (keep) printf "%s", buf
      buf = ""
      is_ours = 0
      block_name = ""
    }
    /^\[\[accounts\.[^]]+\.machines\]\]$/ {
      flush()
      is_ours = ($0 == "[[accounts." ENVIRON["RB_ACCT"] ".machines]]")
      in_block = 1
      buf = $0 "\n"
      next
    }
    in_block && /^\[/ {
      flush()
      in_block = 0
      print
      next
    }
    in_block {
      buf = buf $0 "\n"
      if ($0 ~ /^name[[:space:]]*=[[:space:]]*"/) {
        line = $0
        sub(/^name[[:space:]]*=[[:space:]]*"/, "", line)
        sub(/"[[:space:]]*$/, "", line)
        block_name = line
      }
      next
    }
    { print }
    END {
      if (in_block) flush()
      if (ENVIRON["RB_ACTION"] == "add") {
        print ""
        print "[[accounts." ENVIRON["RB_ACCT"] ".machines]]"
        print "name = \"" ENVIRON["RB_NAME"] "\""
      }
    }
  ' "$content" > "$content.new"

  # Compose, validate, write.
  rb_region_compose "$file" "$content.new" > "$composed"
  if ! python3 -c 'import tomllib,sys; tomllib.load(open(sys.argv[1],"rb"))' "$composed" 2>/dev/null; then
    echo "ERROR: the composed config.toml does not parse; nothing was written." >&2
    rm -f "$content" "$content.new" "$composed"
    exit 1
  fi
  rb_atomic_write "$file" "$composed" 600
  rm -f "$content" "$content.new"
  exit 0
  )
}

# ---------------------------------------------------------------------------
# sync
# ---------------------------------------------------------------------------

# cmd_sync — reconcile the API's machine list with the declarations in
# config.toml.
#
# A declaration is the operator's stated fleet (ADR-014 decision 5): a
# declared machine is a target, so `deploy.sh --all` finds it without an
# ssh_config. The API is the authority on what exists.
#
# The sync is one-directional and conservative:
#
#   - A machine the API knows but the file does not declare is ADDED.
#   - A declaration the API does not know is REPORTED as missing and
#     left alone. The file is the operator's intent; only `delete` removes
#     a declaration, because the operator asked for that by name.
#
# It writes config.toml, not ssh_config: an SSH block carries a
# short-lived token that expires, so a synced file of them would be stale
# the moment it was written.
cmd_sync() {
  ensure_config_parsed
  local -a accounts=()
  if [ -n "$ACCOUNT" ]; then
    accounts=("$ACCOUNT")
  else
    # mapfile needs bash 4; the kit runs on macOS's bash 3.2.
    local acct
    while IFS= read -r acct; do
      [ -n "$acct" ] && accounts+=("$acct")
    done < <(rb_config_accounts)
  fi
  if [ ${#accounts[@]} -eq 0 ]; then
    echo "No accounts configured in $CONFIG_FILE." >&2
    echo "Run: providers/instabox.sh auth --account <name>" >&2
    exit 1
  fi

  local acct key status added=0 missing=0
  for acct in "${accounts[@]}"; do
    # ADR-012: only an InstaBox account's key may be sent to the InstaBox
    # API. An account naming another (or an unknown) provider is skipped
    # here rather than leaking its key to the wrong service.
    if ! ib_account_provider "$acct" >/dev/null 2>&1; then
      echo "ACCOUNT  $acct"
      echo "  SKIP: this account's provider is not instaBox." >&2
      continue
    fi
    key="$(rb_config_account_key "$acct")" || key=""
    if [ -z "$key" ]; then
      echo "ACCOUNT  $acct"
      echo "  ERROR: no api_key configured for this account." >&2
      continue
    fi

    local saved="${INSTABOX_API_KEY:-}"
    INSTABOX_API_KEY="$key"
    status="$(ib_request GET /v1/machines)"
    if ! ib_ok "$status"; then
      # One unusable key must not hide another account's fleet.
      echo "ACCOUNT  $acct"
      ib_error
      INSTABOX_API_KEY="$saved"
      continue
    fi

    local -a live=()
    while IFS= read -r n; do
      [ -n "$n" ] && live+=("$n")
    done < <(jq -r '.machines[]?.name // empty' "$(ib_body_file)")
    INSTABOX_API_KEY="$saved"

    # Read this account's declarations once. rb_config_account_machines
    # re-parses the whole config file (python3 + jq) on every call, so
    # asking it per live machine costs two processes per machine.
    local -a declared=()
    local dn
    while IFS= read -r dn; do
      [ -n "$dn" ] && declared+=("$dn")
    done < <(rb_config_account_machines "$acct")

    echo "ACCOUNT  $acct"
    local n
    for n in "${live[@]}"; do
      if printf '%s\n' "${declared[@]:-}" | grep -Fxq "$n"; then
        printf '  %-24s declared\n' "$n"
        continue
      fi
      if [ "$DRY_RUN" = true ]; then
        printf '  %-24s [dry-run] would declare\n' "$n"
        continue
      fi
      if rb_config_write_machine "$acct" "$n" add "$CONFIG_FILE"; then
        printf '  %-24s declared\n' "$n"
        added=$((added + 1))
      else
        printf '  %-24s [FAIL] could not declare\n' "$n" >&2
      fi
    done

    # A declaration the API does not know is reported, not removed.
    # ${declared[@]+...} keeps an empty array safe under set -u on bash 3.2.
    for dn in ${declared[@]+"${declared[@]}"}; do
      [ -n "$dn" ] || continue
      if printf '%s\n' "${live[@]:-}" | grep -Fxq "$dn"; then
        continue
      fi
      printf '  %-24s MISSING (declared, but the API does not know it)\n' "$dn"
      missing=$((missing + 1))
    done
  done

  echo ""
  if [ "$DRY_RUN" = true ]; then
    echo "Dry run: nothing was written."
  else
    echo "Sync complete: $added declared, $missing missing."
  fi
}

cmd_auth() {
  ensure_config_parsed
  # The API key never travels as an argument: argv is visible to every
  # local user through ps and the value lands in shell history. Sources,
  # in order: a TTY prompt, INSTABOX_API_KEY, or one line of piped stdin.
  if [ -n "${TARGET:-}" ]; then
    echo "ERROR: the API key is not accepted as an argument." >&2
    echo "       Export INSTABOX_API_KEY, pipe the key on stdin, or let auth prompt." >&2
    exit 1
  fi
  local key=""
  if [ -t 0 ]; then
    read -r -s -p "InstaBox API key (ibk_...): " key
    echo ""
  elif [ -n "${INSTABOX_API_KEY:-}" ]; then
    key="$INSTABOX_API_KEY"
  else
    IFS= read -r key || true
    key="${key%$'\r'}"
  fi
  [ -n "$key" ] || {
    echo "ERROR: no API key given (set INSTABOX_API_KEY or pipe it on stdin)." >&2
    exit 1
  }
  case "$key" in
    ibk_*) : ;;
    *) echo "ERROR: that does not look like an InstaBox API key (expected ibk_...)." >&2; exit 1 ;;
  esac
  [ -n "$ACCOUNT" ] || {
    echo "ERROR: auth needs an account. Run: providers/instabox.sh auth --account <name>" >&2
    exit 1
  }

  # Verify before saving, so a typo is not written to disk. ACCOUNT has to
  # be cleared for the check: ib_api_key prefers a configured account key
  # over INSTABOX_API_KEY, so leaving it set validates the OLD stored key —
  # or an empty one on first auth — instead of the candidate.
  local saved_key="${INSTABOX_API_KEY:-}"
  local saved_account="${ACCOUNT:-}"
  INSTABOX_API_KEY="$key"
  ACCOUNT=""
  local status
  status="$(ib_request GET /v1/me)"
  ACCOUNT="$saved_account"
  INSTABOX_API_KEY="$saved_key"
  if ! ib_ok "$status"; then
    echo "ERROR: the API key was rejected." >&2
    ib_error
    exit 1
  fi

  rb_config_write_account "$ACCOUNT" "$key" || exit 1
  chmod 600 "$CONFIG_FILE"
  echo "Saved the key for account '$ACCOUNT' to $CONFIG_FILE (mode 0600)."
}

# ---------------------------------------------------------------------------
# list
# ---------------------------------------------------------------------------
cmd_list() {
  ensure_config_parsed
  # ADR-011 decision 4: no --account lists every account; one narrows.
  local -a accounts=()
  if [ -n "$ACCOUNT" ]; then
    accounts=("$ACCOUNT")
  else
    local acct
    while IFS= read -r acct; do
      [ -n "$acct" ] && accounts+=("$acct")
    done < <(rb_config_accounts)
  fi
  if [ ${#accounts[@]} -eq 0 ]; then
    echo "No accounts configured in $CONFIG_FILE." >&2
    echo "Run: providers/instabox.sh auth --account <name>" >&2
    exit 1
  fi

  local acct status
  for acct in "${accounts[@]}"; do
    # ADR-012: only an InstaBox account's key may be sent to the InstaBox
    # API. An account naming another (or an unknown) provider is skipped
    # here rather than leaking its key to the wrong service.
    if ! ib_account_provider "$acct" >/dev/null 2>&1; then
      echo ""
      echo "ACCOUNT  $acct"
      echo "  SKIP: this account's provider is not instaBox." >&2
      continue
    fi
    local key
    key="$(rb_config_account_key "$acct")" || key=""
    if [ -z "$key" ]; then
      echo ""
      echo "ACCOUNT  $acct"
      echo "  ERROR: no api_key configured for this account." >&2
      continue
    fi
    INSTABOX_API_KEY="$key"
    # ib_list_machines walks every page of the list route; a single
    # request would show only the first page and hide the rest.
    local machines_json
    machines_json="$(ib_list_machines)" || {
      # One unusable key must not hide another account's fleet.
      continue
    }
    echo ""
    echo "ACCOUNT  $acct"
    printf "%-24s %-30s %-12s %-10s %s\n" "NAME" "ID" "STATE" "DESIRED" "SSH CONFIG"
    printf "%-24s %-30s %-12s %-10s %s\n" \
      "------------------------" "------------------------------" "------------" "----------" "-----------"
    jq -r '(.machines // [])[] | [.name, .id, .state, .desiredState] | @tsv' <<<"$machines_json" | while IFS=$'\t' read -r n i s d; do
      local marker="-"
      rb_ssh_host_extract "$SSH_CONFIG_FILE" "$n" >/dev/null 2>&1 && marker="$SSH_CONFIG_FILE"
      printf "%-24s %-30s %-12s %-10s %s\n" "$n" "$i" "$s" "$d" "$marker"
    done
  done
  unset INSTABOX_API_KEY
}

# ---------------------------------------------------------------------------
# snapshot
# ---------------------------------------------------------------------------
# cmd_snapshot — save a sandbox's system files and storage as a snapshot.
#
# A snapshot is the way back: create a sandbox from it with
# `create --snapshot <id>`, or restore it onto an existing sandbox with
# POST /v1/machines/{id}/restore. Snapshots survive a sandbox's deletion.
cmd_snapshot() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id name snap_name
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }
  name="$(ib_get_machine "$id" | jq -r '.name')"

  snap_name="${SNAPSHOT_NAME:-$name-snapshot}"
  if ! [[ "$snap_name" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
    echo "ERROR: '$snap_name' is not a valid snapshot name." >&2
    echo "       Use lowercase letters, digits and dashes, starting with a letter or digit." >&2
    exit 1
  fi

  local body
  body="$(jq -n --arg n "$snap_name" --argjson root "$ROOT_ONLY" \
    '{name: $n} + (if $root then {rootOnly: true} else {} end)')"

  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would snapshot '$name' as '$snap_name' (rootOnly=$ROOT_ONLY)."
    echo "[dry-run] Request body: $body"
    return 0
  fi

  # A stopped sandbox is saved synchronously and quickly. A running one
  # needs the server to allow live snapshots and returns an operation.
  local state status
  state="$(ib_get_machine "$id" | jq -r '.state')"
  status="$(ib_request POST "/v1/machines/$id/snapshots" \
    --idem "$(ib_idem_key rb-snapshot)" --body "$body")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi

  local snap_id
  snap_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  if [ -z "$snap_id" ]; then
    echo "ERROR: InstaBox returned no snapshot id." >&2
    exit 1
  fi

  # A running sandbox gives an operation whose snapshot becomes 'ready'
  # later; a stopped one is ready already.
  local snap_state
  snap_state="$(jq -r '.status // "unknown"' "$(ib_body_file)")"
  if [ "$snap_state" != "ready" ]; then
    echo "Snapshot $snap_id is '$snap_state'; waiting..."
    local waited=0
    while [ "$snap_state" != "ready" ] && [ "$waited" -lt 300 ]; do
      sleep 5
      waited=$((waited + 5))
      # A failed status read used to look like "unknown", kept the loop
      # running for the full five minutes, and still exited 0.
      if ! ib_request GET "/v1/snapshots/$snap_id" >/dev/null 2>&1; then
        echo "ERROR: cannot read the status of snapshot $snap_id." >&2
        exit 1
      fi
      snap_state="$(jq -r '.status // "unknown"' "$(ib_body_file)")"
    done
    if [ "$snap_state" != "ready" ]; then
      echo "ERROR: snapshot $snap_id is '$snap_state', not 'ready' after 300s." >&2
      echo "  Check '$0 snapshots'." >&2
      exit 1
    fi
  fi

  echo "Snapshot '$snap_name' saved ($snap_id, $snap_state)."
  echo "  Recreate from it: $DIR/providers/instabox.sh create --name <new-name> --snapshot $snap_id"
}

# ---------------------------------------------------------------------------
# snapshot-delete
# ---------------------------------------------------------------------------
# cmd_snapshot_delete — delete a snapshot.
#
# The inverse of `snapshot`. Deleting a snapshot does not touch the
# sandboxes that were made from it, but a sandbox that was *created* from a
# snapshot can still need that snapshot's data: the API keeps the data
# until no sandbox needs it. So the guard below asks before deleting a
# snapshot a live sandbox was created from.
cmd_snapshot_delete() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: a snapshot id or name is required." >&2; exit 1; }

  local snap_id snap_name
  snap_id="$(ib_resolve_snapshot "$TARGET")" || {
    echo "ERROR: no InstaBox snapshot named '$TARGET'." >&2
    exit 1
  }
  [ -n "$snap_id" ] || { echo "ERROR: no InstaBox snapshot named '$TARGET'." >&2; exit 1; }

  local snap_json
  snap_json="$(ib_get_snapshot "$snap_id")" || exit 1
  snap_name="$(printf '%s' "$snap_json" | jq -r '.name // ""')"
  local snap_status
  snap_status="$(printf '%s' "$snap_json" | jq -r '.status // "unknown"')"

  # Find the sandboxes that were created from this snapshot. A sandbox
  # created from a template has no snapshot, so it is not a match.
  local machines_json dependents
  machines_json="$(ib_list_machines)" || exit 1
  dependents="$(printf '%s' "$machines_json" | jq -r --arg s "$snap_id" \
    '[(.machines // [])[] | select((.snapshot.id // "") == $s) | {id: .id, name: .name, state: .state}]')"

  echo "About to DELETE InstaBox snapshot '$snap_name' ($snap_id, $snap_status)."
  local n
  n="$(printf '%s' "$dependents" | jq 'length')"
  if [ "$n" -gt 0 ]; then
    echo "  $n sandbox(es) were created from it:"
    printf '%s' "$dependents" | jq -r '.[] | "    \(.name) (\(.id), state \(.state))"'
    echo "  Deleting it does not stop them, but their data may be cleaned up."
  fi

  # A snapshot a live sandbox was created from needs an explicit --yes:
  # the sandbox's data depends on it, and that dependency is not obvious
  # from the snapshot's own fields.
  if [ "$n" -gt 0 ] && [ "$ASSUME_YES" != true ]; then
    echo "ERROR: $n live sandbox(es) were created from this snapshot." >&2
    echo "       Deleting it may clean up the data they still need." >&2
    echo "       Re-run with --yes to confirm, or delete those sandboxes first." >&2
    exit 1
  fi

  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would delete snapshot '$snap_name' ($snap_id)."
    return 0
  fi

  if [ "$ASSUME_YES" != true ]; then
    if [ ! -t 0 ]; then
      echo "ERROR: stdin is not a TTY; pass --yes to confirm the delete." >&2
      exit 1
    fi
    local reply
    read -r -p "  Type the snapshot name to confirm: " reply
    if [ "$reply" != "$snap_name" ]; then
      echo "Not confirmed. Nothing was deleted."
      exit 1
    fi
  fi

  local status
  status="$(ib_request DELETE "/v1/snapshots/$snap_id" \
    --idem "$(ib_idem_key rb-snapshot-delete)" \
    --header "X-Confirm-Delete: $snap_id")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  echo "Deleted snapshot '$snap_name' ($snap_id)."
}

# ---------------------------------------------------------------------------
# snapshot-restore
# ---------------------------------------------------------------------------
# cmd_snapshot_restore — put a sandbox's disks back to a snapshot's.
#
# The restore is in place: the sandbox keeps its ID, name, hostname and
# SSH configuration, but everything on its root disk and /data since the
# snapshot is gone. A running sandbox is stopped first and booted again
# afterwards, and its SSH host keys are new afterwards — so the local SSH
# entry is rewritten with a fresh token.
cmd_snapshot_restore() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: a sandbox name or id is required." >&2; exit 1; }

  local id name
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }
  name="$(ib_get_machine "$id" | jq -r '.name')"

  # An absent --snapshot means the snapshot the sandbox was created from,
  # which is what the API does too.
  local snap_id="" snap_name=""
  if [ -n "$SNAPSHOT" ]; then
    snap_id="$(ib_resolve_snapshot "$SNAPSHOT")" || {
      echo "ERROR: no InstaBox snapshot named '$SNAPSHOT'." >&2
      exit 1
    }
    [ -n "$snap_id" ] || { echo "ERROR: no InstaBox snapshot named '$SNAPSHOT'." >&2; exit 1; }
    snap_name="$(ib_get_snapshot "$snap_id" | jq -r '.name // ""')"
  fi

  echo "About to restore sandbox '$name' ($id)."
  if [ -n "$snap_id" ]; then
    echo "  Its disks will be put back to snapshot '$snap_name' ($snap_id)."
  else
    echo "  Its disks will be put back to the snapshot it was created from."
  fi
  echo "  Everything written to its disks since that snapshot is gone, running programs included."

  local body
  body="$(jq -n --arg s "$snap_id" --argjson stopped "$STOPPED_AFTER" \
    '{} + (if $s == "" then {} else {snapshotId: $s} end) + (if $stopped then {desiredState: "stopped"} else {} end)')"

  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would restore '$name'."
    echo "[dry-run] Request body: $body"
    return 0
  fi

  if [ "$ASSUME_YES" != true ]; then
    if [ ! -t 0 ]; then
      echo "ERROR: stdin is not a TTY; pass --yes to confirm the restore." >&2
      exit 1
    fi
    local reply
    read -r -p "  Type the sandbox name to confirm: " reply
    if [ "$reply" != "$name" ]; then
      echo "Not confirmed. Nothing was restored."
      exit 1
    fi
  fi

  local status op_id
  status="$(ib_request POST "/v1/machines/$id/restore" \
    --idem "$(ib_idem_key rb-snapshot-restore)" --body "$body")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  echo "Restore accepted (operation $op_id). Waiting..."
  if ! ib_wait_operation "$op_id" 600 >/dev/null; then
    echo "ERROR: the restore operation failed." >&2
    exit 1
  fi

  if [ "$STOPPED_AFTER" = true ]; then
    # A restore gives the sandbox new SSH host keys, so the key this tool
    # recorded no longer matches. It is refreshed when the sandbox is next
    # started (cmd_start), not now: ssh-keyscan against a stopped sandbox
    # prints nothing and would leave the stale line in place anyway.
    echo "  Restored. The sandbox is left stopped."
    return 0
  fi

  ib_wait_state "$id" running 300 >/dev/null || {
    echo "WARNING: the sandbox did not reach the running state." >&2
    return 1
  }
  echo "  Restored and running."

  # A restore gives the sandbox new SSH host keys, so the key this tool
  # recorded no longer matches. Refresh it now that the sandbox is
  # reachable; the stopped path above defers this to cmd_start.
  refresh_known_host "$name" || true

  # The SSH token is minted fresh as well, so the entry never points at a
  # credential that outlived the restore.
  cmd_write_ssh_entry "$id" || true
}

# ---------------------------------------------------------------------------
# snapshots
# ---------------------------------------------------------------------------
cmd_snapshots() {
  ensure_config_parsed
  ib_require_key || exit 1
  # The list route is paginated: one call returns a single page, and
  # snapshots past it would be invisible. Walk the cursor the same way
  # ib_list_machines does.
  local status cursor="" page acc
  acc='{"snapshots":[]}'
  while :; do
    if [ -n "$cursor" ]; then
      status="$(ib_request GET /v1/snapshots --query \"cursor=$cursor\")"
    else
      status="$(ib_request GET /v1/snapshots)"
    fi
    if ! ib_ok "$status"; then
      ib_error
      exit 1
    fi
    page="$(ib_body_file)"
    acc="$(jq -c --argjson page "$(jq -c '.snapshots // []' "$page")" \
      '{snapshots: (.snapshots + $page)}' <<<"$acc")"
    cursor="$(jq -r '.nextCursor // empty' "$page")"
    [ -n "$cursor" ] || break
  done
  printf "%-28s %-30s %-10s %s\n" "NAME" "ID" "STATUS" "SOURCE"
  printf "%-28s %-30s %-10s %s\n" \
    "----------------------------" "------------------------------" "----------" "------------------"
  jq -r '(.snapshots // [])[] | [.name, .id, .status, (.sourceMachineId // "-")] | @tsv' <<<"$acc" | while IFS=$'\t' read -r n i s src; do
    printf "%-28s %-30s %-10s %s\n" "$n" "$i" "$s" "$src"
  done
}

# ---------------------------------------------------------------------------
# create
# ---------------------------------------------------------------------------
# ib_check_positive_int VALUE FIELD — reject a value the API would refuse.
ib_check_positive_int() {
  local val="$1" field="$2"
  [ -n "$val" ] || return 0
  if ! [[ "$val" =~ ^[0-9]+$ ]] || [ "$val" -lt 1 ]; then
    echo "ERROR: the value for '$field' must be a positive integer (got '$val')." >&2
    exit 1
  fi
}

cmd_create() {
  ensure_config_parsed
  ib_require_key || exit 1
  if [ -z "$NAME" ]; then
    echo "ERROR: --name is required." >&2
    exit 1
  fi
  if ! [[ "$NAME" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
    echo "ERROR: '$NAME' is not a valid sandbox name." >&2
    echo "       Use lowercase letters, digits and dashes, starting with a letter or digit." >&2
    exit 1
  fi
  if [ -n "$TEMPLATE" ] && [ -n "$SNAPSHOT" ]; then
    echo "ERROR: use --template or --snapshot, not both." >&2
    exit 1
  fi
  # The API's snapshotId field takes the snapshot ID, not its name.
  # ib_resolve_snapshot accepts either, so a documented name works here
  # the same way it does for snapshot-restore.
  local snap_id=""
  if [ -n "$SNAPSHOT" ]; then
    snap_id="$(ib_resolve_snapshot "$SNAPSHOT")" || {
      echo "ERROR: could not resolve snapshot '$SNAPSHOT'." >&2
      exit 1
    }
  fi
  # The API refuses an unknown body key (additionalProperties: false), so a
  # typo here would fail server-side with a confusing message.
  ib_check_positive_int "$VCPUS" "vcpus"
  ib_check_positive_int "$MEM_MIB" "memMiB"
  ib_check_positive_int "$DISK_GIB" "persistentDiskGiB"
  ib_check_positive_int "$ROOT_DISK_GIB" "rootDiskGiB"
  ib_check_positive_int "$MAX_RUN_MINUTES" "maxRunMinutes"
  if [ -n "$DESIRED_STATE" ] && [ "$DESIRED_STATE" != running ] && [ "$DESIRED_STATE" != stopped ]; then
    echo "ERROR: --desired-state must be 'running' or 'stopped'." >&2
    exit 1
  fi

  local body
  body="$(jq -n \
    --arg name "$NAME" \
    --arg template "$TEMPLATE" \
    --arg snapshot "$snap_id" \
    --arg org "$ORG" \
    --arg desired "$DESIRED_STATE" \
    --arg vcpus "$VCPUS" \
    --arg mem "$MEM_MIB" \
    --arg disk "$DISK_GIB" \
    --arg rootdisk "$ROOT_DISK_GIB" \
    --arg maxrun "$MAX_RUN_MINUTES" \
    '{
      name: $name
    }
    + (if $template == "" then {} else {templateId: $template} end)
    + (if $snapshot == "" then {} else {snapshotId: $snapshot} end)
    + (if $org == "" then {} else {orgId: $org} end)
    + (if $desired == "" then {} else {desiredState: $desired} end)
    + (if $vcpus == "" then {} else {vcpus: ($vcpus|tonumber)} end)
    + (if $mem == "" then {} else {memMiB: ($mem|tonumber)} end)
    + (if $disk == "" then {} else {persistentDiskGiB: ($disk|tonumber)} end)
    + (if $rootdisk == "" then {} else {rootDiskGiB: ($rootdisk|tonumber)} end)
    + (if $maxrun == "" then {} else {maxRunMinutes: ($maxrun|tonumber)} end)')"

  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would create InstaBox sandbox '$NAME'."
    echo "[dry-run] Request body: $body"
    if [ "$BOOTSTRAP" = true ]; then
      echo "[dry-run] Would then run: $DIR/deploy.sh instabox:$NAME ${DEPLOY_ARGS:+$DEPLOY_ARGS}"
    fi
    return 0
  fi

  local status
  status="$(ib_request POST /v1/machines --body "$body" --idem "$(ib_idem_key rb-create)")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  local op_id machine_id
  op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  machine_id="$(jq -r '.machineId // empty' "$(ib_body_file)")"
  echo "Create accepted (operation $op_id, sandbox $machine_id). Waiting for it to run..."

  if ! ib_wait_operation "$op_id" 600 >/dev/null; then
    echo "ERROR: the create operation failed." >&2
    exit 1
  fi

  local resolved
  resolved="$(ib_resolve_id "$machine_id")"
  echo "Sandbox ready: $NAME ($resolved)"

  if ! ib_wait_state "$resolved" running 300 >/dev/null; then
    echo "ERROR: the sandbox did not reach the running state." >&2
    exit 1
  fi

  # The declaration in config.toml is the operator's stated fleet
  # (ADR-014 decision 3): a declared machine is a target, so
  # `deploy.sh --all` finds it without an ssh_config. The account is
  # the one the machine belongs to — the operator's --account, or the
  # sole configured account.
  #
  # It comes before the token mint below: a mint failure then leaves a
  # running sandbox that stays visible to `deploy.sh --all`.
  local owner
  owner="$ACCOUNT"
  if [ -z "$owner" ]; then
    owner="$(ib_account_for_new_machine "$NAME" 2>/dev/null)" || owner=""
  fi
  if [ -n "$owner" ]; then
    if rb_config_write_machine "$owner" "$NAME" add "$CONFIG_FILE"; then
      echo "  Declared in $CONFIG_FILE: [[accounts.$owner.machines]] name = \"$NAME\""
    else
      echo "  [!] could not declare '$NAME' in $CONFIG_FILE; add it by hand." >&2
    fi
  fi

  cmd_write_ssh_entry "$resolved" || return 1

  # The name is what the operator uses everywhere else (the SSH alias, the
  # deploy target), so the instructions must name it, not the ID.
  echo "Sandbox '$NAME' is ready."
  if [ "$BOOTSTRAP" = true ]; then
    echo
    echo "Bootstrapping $NAME ..."
    # DEPLOY_ARGS is one string; pass it as separate words, not a single
    # quoted argument. set -f keeps a glob character in it from expanding
    # against the local filesystem. Quoting inside DEPLOY_ARGS is not
    # processed — the value is whitespace-split like unquoted shell words.
    local -a dargs=()
    local had_f=0
    case $- in *f*) had_f=1 ;; esac
    set -f
    # shellcheck disable=SC2206
    dargs=( $DEPLOY_ARGS )
    if [ "$had_f" = 0 ]; then set +f; fi
    "$DIR/deploy.sh" "instabox:$NAME" ${dargs[@]+"${dargs[@]}"}
    return $?
  fi
  echo "Run: $DIR/deploy.sh instabox:$NAME"
}

# cmd_write_ssh_entry MACHINE_ID
#
# Mint an SSH token and write the local SSH config entry for a sandbox.
cmd_write_ssh_entry() {
  ensure_config_parsed
  local id="$1" name status token host port
  name="$(ib_get_machine "$id" | jq -r '.name')"

  status="$(ib_request POST "/v1/machines/$id/ssh-tokens" \
    --body "$(jq -n --arg n "remote-agent-bootstrap" --argjson t "$SSH_TTL" '{name: $n, ttlSeconds: $t}')")"
  if ! ib_ok "$status"; then
    ib_error
    echo "ERROR: could not mint an SSH token for '$name'." >&2
    return 1
  fi
  token="$(jq -r '.token // empty' "$(ib_body_file)")"
  host="$(jq -r '.host // "ssh.instabox.sh"' "$(ib_body_file)")"
  port="$(jq -r '.port // 22' "$(ib_body_file)")"
  [ -n "$token" ] || { echo "ERROR: InstaBox returned no SSH token." >&2; return 1; }

  write_ssh_entry "$name" "$host" "$port" "$token" || return 1
  echo "  SSH entry: $SSH_CONFIG_FILE (Host $name)"
  echo "  ssh $name   (token expires $((SSH_TTL / 86400))d)"
}

# ---------------------------------------------------------------------------
# start
# ---------------------------------------------------------------------------
cmd_start() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id status
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }

  local state
  state="$(ib_get_machine "$id" | jq -r '.state')"
  echo "Sandbox $TARGET is '$state'."

  case "$state" in
    running)
      echo "  Already running."
      ;;
    stopped)
      if [ "$DRY_RUN" = true ]; then
        echo "[dry-run] Would start $TARGET."
        return 0
      fi
      status="$(ib_request POST "/v1/machines/$id/start" --idem "$(ib_idem_key rb-start)")"
      if ! ib_ok "$status"; then
        ib_error
        exit 1
      fi
      local op_id
      op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
      echo "  Start accepted (operation $op_id). Waiting..."
      ib_wait_operation "$op_id" 300 >/dev/null || { echo "ERROR: the start operation failed." >&2; exit 1; }
      ;;
    suspended)
      # A suspended sandbox is either idle-suspended (wake works) or
      # paused by the operator (only resume works — the API's wake does
      # not wake a user-paused machine, observed in the API docs). Telling
      # them apart: autoSuspendedAt is set when the service paused it
      # itself. Both verbs are tried, wake first because it is the cheaper
      # and older one; a 409/400 from wake on a user-paused machine falls
      # through to resume.
      if [ "$DRY_RUN" = true ]; then
        echo "[dry-run] Would wake or resume $TARGET."
        return 0
      fi
      local woken=false wstatus
      if [ "$(ib_get_machine "$id" | jq -r '.autoSuspendedAt // empty')" != "" ]; then
        wstatus="$(ib_request POST "/v1/machines/$id/wake" --idem "$(ib_idem_key rb-wake)")"
        if ib_ok "$wstatus"; then
          woken=true
        fi
      fi
      if [ "$woken" != true ]; then
        status="$(ib_request POST "/v1/machines/$id/resume" --idem "$(ib_idem_key rb-resume)")"
        if ! ib_ok "$status"; then
          ib_error
          exit 1
        fi
        local op_id
        op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
        echo "  Resume accepted (operation $op_id). Waiting..."
        ib_wait_operation "$op_id" 300 >/dev/null || { echo "ERROR: the resume operation failed." >&2; exit 1; }
      fi
      ;;
    *)
      echo "ERROR: cannot start a sandbox in state '$state'." >&2
      exit 1
      ;;
  esac

  if [ "$DRY_RUN" = true ]; then
    return 0
  fi

  ib_wait_state "$id" running 300 >/dev/null || { echo "ERROR: the sandbox did not reach the running state." >&2; exit 1; }
  echo "  Running."

  # A snapshot restore replaces the sandbox's SSH host keys while it is
  # stopped, so the key this tool recorded can be stale by the time it
  # runs again. Refresh it now that the sandbox is reachable.
  local mname
  mname="$(ib_get_machine "$id" | jq -r '.name // empty')"
  [ -n "$mname" ] && refresh_known_host "$mname" || true

  # Refresh the SSH entry: the old token may have expired while the sandbox
  # was stopped.
  cmd_write_ssh_entry "$id" || true
}

# ---------------------------------------------------------------------------
# stop
# ---------------------------------------------------------------------------
cmd_stop() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id state
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }
  state="$(ib_get_machine "$id" | jq -r '.state')"

  case "$state" in
    stopped)
      echo "Sandbox $TARGET is already stopped."
      return 0
      ;;
    suspended)
      echo "ERROR: '$TARGET' is paused, not stopped. Resume it first." >&2
      exit 1
      ;;
  esac

  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would stop $TARGET."
    echo "[dry-run] The SSH config entry would be kept: a stopped sandbox keeps its disk and identity."
    return 0
  fi

  local status op_id
  status="$(ib_request POST "/v1/machines/$id/stop" --idem "$(ib_idem_key rb-stop)")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  echo "Stop accepted (operation $op_id). Waiting..."
  ib_wait_operation "$op_id" 300 >/dev/null || { echo "ERROR: the stop operation failed." >&2; exit 1; }
  ib_wait_state "$id" stopped 120 >/dev/null || true
  echo "  Stopped. The SSH config entry is kept; run 'start $TARGET' to bring it back."
}

# ---------------------------------------------------------------------------
# suspend / resume — pause a running sandbox, keeping its running programs.
# ---------------------------------------------------------------------------
# `stop` shuts the sandbox down (its programs end, its files are kept);
# `suspend` pauses it where it is (its programs keep running when it
# resumes). A paused sandbox does not wake on use and `wake` does not
# wake it either — the API is explicit about that — so resuming it is a
# client-side act: `resume`, or `start`, which boots it fresh.
# ---------------------------------------------------------------------------

# cmd_suspend — pause the sandbox. The inverse is `resume`.
cmd_suspend() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id state
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }
  state="$(ib_get_machine "$id" | jq -r '.state')"

  case "$state" in
    suspended)
      echo "Sandbox $TARGET is already paused."
      return 0
      ;;
    stopped)
      echo "Sandbox $TARGET is stopped, not paused. 'stop' is already the deeper sleep; nothing to do."
      return 0
      ;;
    running)
      : # the normal case: a running machine is what gets paused
      ;;
    *)
      echo "ERROR: cannot pause a sandbox in state '$state'." >&2
      exit 1
      ;;
  esac

  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would pause $TARGET (programs kept; SSH entry and Tailscale state untouched)."
    return 0
  fi

  local status op_id
  status="$(ib_request POST "/v1/machines/$id/suspend" --idem "$(ib_idem_key rb-suspend)")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  echo "Pause accepted (operation $op_id). Waiting..."
  ib_wait_operation "$op_id" 300 >/dev/null || { echo "ERROR: the suspend operation failed." >&2; exit 1; }
  ib_wait_state "$id" suspended 120 >/dev/null || true
  echo "  Paused. Programs are kept; nothing on the sandbox was shut down."
  echo "  The Tailscale node and the T3 environment in the local app stay as they are —"
  echo "  they come back with 'resume $TARGET'."
}

# cmd_resume — bring a paused sandbox back where it left off.
#
# A sandbox paused by the operator (or by max-run / memory pressure) is
# 'suspended' with autoSuspendedAt unset, and only resume revives it. A
# sandbox the service paused for idleness is the same state with
# autoSuspendedAt set, and wake also works. resume covers both, so it is
# the one verb this command uses; wake stays the concern of cmd_start,
# which uses it for the idle case.
cmd_resume() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id status
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }

  local state
  state="$(ib_get_machine "$id" | jq -r '.state')"
  echo "Sandbox $TARGET is '$state'."

  case "$state" in
    running)
      echo "  Already running."
      ;;
    suspended)
      if [ "$DRY_RUN" = true ]; then
        echo "[dry-run] Would resume $TARGET where it left off."
        return 0
      fi
      status="$(ib_request POST "/v1/machines/$id/resume" --idem "$(ib_idem_key rb-resume)")"
      if ! ib_ok "$status"; then
        ib_error
        exit 1
      fi
      ;;
    stopped)
      # A stopped sandbox cannot resume — its programs are gone. start is
      # the verb that brings it back, and it boots fresh.
      echo "  '$TARGET' is stopped, not paused: its programs are gone."
      echo "  Starting it instead (a fresh boot, not a resume)..."
      cmd_start
      return $?
      ;;
    *)
      echo "ERROR: cannot resume a sandbox in state '$state'." >&2
      exit 1
      ;;
  esac

  if [ "$DRY_RUN" = true ]; then
    return 0
  fi

  ib_wait_state "$id" running 300 >/dev/null || { echo "ERROR: the sandbox did not reach the running state." >&2; exit 1; }
  echo "  Running (resumed where it left off)."

  # The SSH token may have expired while the sandbox was paused.
  cmd_write_ssh_entry "$id" || true
}

# ---------------------------------------------------------------------------
# exists
# ---------------------------------------------------------------------------
# cmd_exists — report whether a sandbox exists.
#
# The answer has three states, not two: a sandbox can be there, absent, or
# the kit cannot tell (a bad key, a network failure). "Cannot tell" is
# not "absent" — a caller that treats it as absence would create a machine
# that already exists (ib_machine_exists says the same thing).
#
# The exit code carries the answer, because a caller acts on it:
#
#   0  the sandbox exists
#   1  the sandbox does not exist
#   2  the answer could not be determined
#
# Nothing is printed on success except the state, so the output is usable
# by a script:
cmd_exists() {
  ensure_config_parsed
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 2; }

  # Asking "does this machine exist?" needs a key. Which key depends on
  # the machine:
  #
  #   - An account owns it (declared, or the API says it is there): ask
  #     that account.
  #   - No account owns it: it may not exist yet, and the question is
  #     asked of every configured account. "Does not exist" is only true
  #     when NO account can see it — one account answering "absent" while
  #     another can see the machine would be a wrong answer.
  #
  # Asking every account also sidesteps the ambiguity that stops a
  # create: a machine that does not exist yet has no owner, so there is
  # no owner to ask. The question is the same for each of them.
  local -a accounts=()
  if [ -n "${ACCOUNT:-}" ]; then
    accounts=("$ACCOUNT")
  else
    local acct
    while IFS= read -r acct; do
      [ -n "$acct" ] && accounts+=("$acct")
    done < <(rb_config_accounts)
  fi
  if [ ${#accounts[@]} -eq 0 ]; then
    echo "ERROR: no accounts configured in $CONFIG_FILE." >&2
    exit 2
  fi

  local acct key status saw_unknown=0
  for acct in "${accounts[@]}"; do
    # ADR-012: only an InstaBox account's key may be sent to the InstaBox
    # API; skip accounts that name another provider.
    if ! ib_account_provider "$acct" >/dev/null 2>&1; then
      continue
    fi
    key="$(rb_config_account_key "$acct" 2>/dev/null)" || key=""
    if [ -z "$key" ]; then
      echo "WARNING: account '$acct' has no api_key; skipping it." >&2
      saw_unknown=1
      continue
    fi
    INSTABOX_API_KEY="$key"
    # A transport failure (ib_request rc 4) must not abort under set -e:
    # it is the same 'cannot tell' answer as any other non-404 failure.
    status="$(ib_request GET "/v1/machines/$(ib_urlencode "$TARGET")")" || status="000"
    if ib_ok "$status"; then
      jq -r '.state // "unknown"' "$(ib_body_file)" 2>/dev/null
      return 0
    fi

    # A 404 is the answer "absent", not a failure. The HTTP status is the
    # signal: matching on the error body's wording reported proxy and
    # gateway errors that happened to say "not found" as absent, which
    # would let a caller create a machine that already exists.
    if [ "$status" = "404" ]; then
      continue
    fi

    # Any other failure (a bad key, a network error) is not "absent":
    # the kit cannot tell, and treating that as absence would report a
    # machine that exists as missing.
    ib_error >&2
    saw_unknown=1
  done

  if [ "$saw_unknown" = 1 ]; then
    echo "unknown" >&2
    return 2
  fi
  echo "absent"
  return 1
}

# ---------------------------------------------------------------------------
# delete
# ---------------------------------------------------------------------------
cmd_delete() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id name
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }
  name="$(ib_get_machine "$id" | jq -r '.name')"

  echo "About to DELETE InstaBox sandbox '$name' ($id)."
  echo "  Its system files and storage are removed. Snapshots saved from it are kept."
  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would delete '$name' and remove its Host block from $SSH_CONFIG_FILE."
    return 0
  fi

  if [ "$ASSUME_YES" != true ]; then
    if [ ! -t 0 ]; then
      echo "ERROR: stdin is not a TTY; pass --yes to confirm the delete." >&2
      exit 1
    fi
    local reply
    read -r -p "  Type the sandbox name to confirm: " reply
    if [ "$reply" != "$name" ]; then
      echo "Not confirmed. Nothing was deleted."
      exit 1
    fi
  fi

  local status
  status="$(ib_request DELETE "/v1/machines/$id" \
    --idem "$(ib_idem_key rb-delete)" \
    --header "X-Confirm-Delete: $id")"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  local op_id
  op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  echo "Delete accepted (operation $op_id). Waiting..."
  ib_wait_operation "$op_id" 300 >/dev/null || { echo "ERROR: the delete operation failed." >&2; exit 1; }

  # The tokens go only after the machine is gone. Revoking them first left
  # a still-running sandbox with dead credentials whenever the delete then
  # failed, which reads as a broken key on the operator's side. A sandbox
  # deleted with live tokens takes them with it.
  status="$(ib_request DELETE "/v1/machines/$id/ssh-tokens")"
  if ib_ok "$status"; then
    echo "  Revoked SSH tokens."
  fi

  remove_ssh_entry "$name"

  # The declaration goes with the machine (ADR-014 decision 3): a
  # declaration is intent, and a machine that no longer exists must not
  # stay in the stated fleet.
  local owner
  owner="$(ib_account_for_machine "$name" 2>/dev/null)" || owner=""
  if [ -z "$owner" ]; then
    owner="$ACCOUNT"
  fi
  if [ -n "$owner" ]; then
    if rb_config_write_machine "$owner" "$name" remove "$CONFIG_FILE"; then
      echo "  Removed the declaration for '$name' from $CONFIG_FILE."
    else
      echo "  [!] could not remove '$name' from $CONFIG_FILE; remove it by hand." >&2
    fi
  fi

  echo "Deleted '$name'."
}

# ---------------------------------------------------------------------------
# ssh-config
# ---------------------------------------------------------------------------
cmd_ssh_config() {
  ensure_config_parsed
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }
  local id name
  id="$(ib_resolve_id "$TARGET")" || exit 1
  name="$(ib_get_machine "$id" | jq -r '.name')"
  if block="$(rb_ssh_host_extract "$SSH_CONFIG_FILE" "$name" 2>/dev/null)" && [ -n "$block" ]; then
    printf '%s\n' "$block"
  else
    echo "No SSH config entry for '$name'. Run 'start $name' to create one." >&2
    exit 1
  fi
}

case "$CMD" in
  auth)       cmd_auth ;;
  list)       cmd_list ;;
  sync)       cmd_sync ;;
  create)     cmd_create ;;
  start)      cmd_start ;;
  stop)       cmd_stop ;;
  suspend)    cmd_suspend ;;
  resume)     cmd_resume ;;
  exists)     cmd_exists ;;
  delete)     cmd_delete ;;
  snapshot)   cmd_snapshot ;;
  snapshots)  cmd_snapshots ;;
  snapshot-delete)  cmd_snapshot_delete ;;
  snapshot-restore) cmd_snapshot_restore ;;
  ssh-config) cmd_ssh_config ;;
  "")
    usage >&2
    exit 1
    ;;
  *)
    echo "Unknown command: $CMD" >&2
    usage >&2
    exit 1
    ;;
esac
