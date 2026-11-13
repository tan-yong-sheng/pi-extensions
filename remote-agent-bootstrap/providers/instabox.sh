#!/usr/bin/env bash
# providers/instabox.sh — manage InstaBox sandboxes: create, start, stop,
# delete, list, and their local SSH config entries.
#
# This is the provider lifecycle CLI. The bootstrap (deploy.sh) is a separate
# program that only reaches a target; this one creates and removes targets.
#
# Usage:
#   ./providers/instabox.sh auth                      Save an API key to config.env
#   ./providers/instabox.sh list                     List sandboxes and local state
#   ./providers/instabox.sh create --name <name>     Create a sandbox
#   ./providers/instabox.sh start  <name|id>          Start a sandbox, wait until ready
#   ./providers/instabox.sh stop   <name|id>          Stop a sandbox (SSH entry kept)
#   ./providers/instabox.sh delete <name|id>          Delete a sandbox and its SSH entry
#   ./providers/instabox.sh snapshot <name|id>        Save a sandbox as a snapshot
#   ./providers/instabox.sh snapshots                List your snapshots
#   ./providers/instabox.sh ssh-config <name|id>      Show the local SSH config entry
#
# Options:
#   --name NAME       Name for a new sandbox (also the local SSH alias)
#   --snapshot-name NAME  Name for a new snapshot (default: <sandbox>-snapshot)
#   --root-only       Snapshot the system files only, not the storage
#   --template ID     Template to create from (default: the server's default)
#   --snapshot ID     Create from one of your snapshots instead of a template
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
#   ~/.config/remote-agent-bootstrap/config.env   INSTABOX_API_KEY
#   ~/.config/remote-agent-bootstrap/ssh_config   the one SSH config file
#   ~/.config/remote-agent-bootstrap/ssh.d/       one file per managed sandbox
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.env}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
SSH_D_DIR="${SSH_D_DIR:-$CONFIG_DIR/ssh.d}"
SSH_KNOWN_HOSTS="${SSH_KNOWN_HOSTS:-$CONFIG_DIR/ssh_known_hosts}"

if [ -f "$CONFIG_FILE" ]; then
  # A config file the user cannot read must not abort the run: --help and
  # diagnostics still need to work. `if !` disables errexit for the source,
  # so an unreadable file is reported, not fatal.
  if ! { set -a; . "$CONFIG_FILE"; } 2>/dev/null; then
    echo "WARNING: $CONFIG_FILE is not readable; its settings are ignored." >&2
  fi
  set +a
fi

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

CMD=""
NAME=""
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

while [ $# -gt 0 ]; do
  case "$1" in
    auth|list|create|start|stop|delete|ssh-config|snapshot|snapshots) CMD="$1"; shift ;;
    --name)            NAME="${2:-}"; shift 2 ;;
    --name=*)          NAME="${1#*=}"; shift ;;
    --snapshot-name)   SNAPSHOT_NAME="${2:-}"; shift 2 ;;
    --snapshot-name=*) SNAPSHOT_NAME="${1#*=}"; shift ;;
    --root-only)       ROOT_ONLY=true; shift ;;
    --template)        TEMPLATE="${2:-}"; shift 2 ;;
    --template=*)      TEMPLATE="${1#*=}"; shift ;;
    --snapshot)        SNAPSHOT="${2:-}"; shift 2 ;;
    --snapshot=*)      SNAPSHOT="${1#*=}"; shift ;;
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
    *)                 TARGET="${1:-}"; shift ;;
  esac
done

TARGET="${TARGET:-}"

# ---------------------------------------------------------------------------
# Local SSH config management
#
# Every managed sandbox gets one file in ssh.d/. The parent ssh_config holds
# a single Include line. Deleting a sandbox is then `rm` of one file, which
# cannot damage a neighbouring host's entry.
# ---------------------------------------------------------------------------
ensure_ssh_include() {
  local include_line="Include $SSH_D_DIR/*.conf"
  mkdir -p "$SSH_D_DIR"
  chmod 700 "$SSH_D_DIR"
  # The known_hosts file lives beside the config, not in ~/.ssh, so this
  # toolchain never touches the user's own SSH state.
  if [ ! -f "$SSH_KNOWN_HOSTS" ]; then
    : > "$SSH_KNOWN_HOSTS"
  fi
  chmod 600 "$SSH_KNOWN_HOSTS"
  if [ ! -f "$SSH_CONFIG_FILE" ]; then
    mkdir -p "$(dirname "$SSH_CONFIG_FILE")"
    {
      echo "# Managed by remote-agent-bootstrap. InstaBox sandboxes live in ssh.d/."
      echo "$include_line"
    } > "$SSH_CONFIG_FILE"
    chmod 600 "$SSH_CONFIG_FILE"
    return 0
  fi
  grep -Fq "$include_line" "$SSH_CONFIG_FILE" && return 0
  # Prepend so the include is read before any hand-written Host blocks.
  local tmp
  tmp="$(mktemp)"
  {
    echo "# Managed by remote-agent-bootstrap. InstaBox sandboxes live in ssh.d/."
    echo "$include_line"
    cat "$SSH_CONFIG_FILE"
  } > "$tmp"
  cat "$tmp" > "$SSH_CONFIG_FILE"
  rm -f "$tmp"
}

# ssh_conf_path ALIAS — the file that holds ALIAS's SSH entry.
ssh_conf_path() {
  printf '%s/%s.conf' "$SSH_D_DIR" "$1"
}

# write_ssh_entry ALIAS HOST PORT USER
write_ssh_entry() {
  local alias="$1" host="$2" port="$3" user="$4" path
  path="$(ssh_conf_path "$alias")"
  ensure_ssh_include
  cat > "$path" <<EOF
# Managed by remote-agent-bootstrap (instabox:$alias).
# Removed automatically when the sandbox is deleted.
Host $alias
    HostName $host
    Port $port
    User $user
    StrictHostKeyChecking accept-new
    UserKnownHostsFile $SSH_KNOWN_HOSTS
    IdentitiesOnly yes
    PasswordAuthentication no
EOF
  chmod 600 "$path"
}

# remove_ssh_entry ALIAS
remove_ssh_entry() {
  local alias="$1" path
  path="$(ssh_conf_path "$alias")"
  if [ -f "$path" ]; then
    rm -f "$path"
    echo "  Removed SSH config: $path"
  fi
}

# ---------------------------------------------------------------------------
# auth
# ---------------------------------------------------------------------------
cmd_auth() {
  local key="${1:-}"
  if [ -z "$key" ]; then
    if [ -t 0 ]; then
      read -r -s -p "InstaBox API key (ibk_...): " key
      echo ""
    else
      echo "ERROR: no API key given and stdin is not a TTY." >&2
      exit 1
    fi
  fi
  case "$key" in
    ibk_*) : ;;
    *) echo "ERROR: that does not look like an InstaBox API key (expected ibk_...)." >&2; exit 1 ;;
  esac

  # Verify before saving, so a typo is not written to disk.
  local saved="${INSTABOX_API_KEY:-}"
  INSTABOX_API_KEY="$key"
  local status
  status="$(ib_request GET /v1/me)"
  if ! ib_ok "$status"; then
    echo "ERROR: the API key was rejected." >&2
    ib_error
    exit 1
  fi
  INSTABOX_API_KEY="$saved"

  mkdir -p "$(dirname "$CONFIG_FILE")"
  chmod 700 "$(dirname "$CONFIG_FILE")" 2>/dev/null || true
  touch "$CONFIG_FILE"
  chmod 600 "$CONFIG_FILE"
  # Replace an existing line for the key, or append one.
  if grep -q '^INSTABOX_API_KEY=' "$CONFIG_FILE"; then
    local tmp
    tmp="$(mktemp)"
    awk -v k="$key" '
      /^INSTABOX_API_KEY=/ { print "INSTABOX_API_KEY=" k; next }
      { print }
    ' "$CONFIG_FILE" > "$tmp"
    cat "$tmp" > "$CONFIG_FILE"
    rm -f "$tmp"
  else
    printf 'INSTABOX_API_KEY=%s\n' "$key" >> "$CONFIG_FILE"
  fi
  echo "Saved INSTABOX_API_KEY to $CONFIG_FILE (mode 0600)."
}

# ---------------------------------------------------------------------------
# list
# ---------------------------------------------------------------------------
cmd_list() {
  ib_require_key || exit 1
  local status
  status="$(ib_request GET /v1/machines)"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  printf "%-24s %-30s %-12s %-10s %s\n" "NAME" "ID" "STATE" "DESIRED" "SSH CONFIG"
  printf "%-24s %-30s %-12s %-10s %s\n" \
    "------------------------" "------------------------------" "------------" "----------" "-----------"
  jq -r '.machines[] | [.name, .id, .state, .desiredState] | @tsv' "$(ib_body_file)" | while IFS=$'\t' read -r n i s d; do
    local marker="-"
    [ -f "$(ssh_conf_path "$n")" ] && marker="ssh.d/$n.conf"
    printf "%-24s %-30s %-12s %-10s %s\n" "$n" "$i" "$s" "$d" "$marker"
  done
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
      snap_state="$(ib_request GET "/v1/snapshots/$snap_id" >/dev/null 2>&1; jq -r '.status // "unknown"' "$(ib_body_file)")"
    done
    if [ "$snap_state" != "ready" ]; then
      echo "WARNING: snapshot $snap_id is '$snap_state', not 'ready'. Check 'snapshots'." >&2
    fi
  fi

  echo "Snapshot '$snap_name' saved ($snap_id, $snap_state)."
  echo "  Recreate from it: $DIR/providers/instabox.sh create --name <new-name> --snapshot $snap_id"
}

# ---------------------------------------------------------------------------
# snapshots
# ---------------------------------------------------------------------------
cmd_snapshots() {
  ib_require_key || exit 1
  local status
  status="$(ib_request GET /v1/snapshots)"
  if ! ib_ok "$status"; then
    ib_error
    exit 1
  fi
  printf "%-28s %-30s %-10s %s\n" "NAME" "ID" "STATUS" "SOURCE"
  printf "%-28s %-30s %-10s %s\n" \
    "----------------------------" "------------------------------" "----------" "------------------"
  jq -r '(.snapshots // [])[] | [.name, .id, .status, (.sourceMachineId // "-")] | @tsv' \
    "$(ib_body_file)" | while IFS=$'\t' read -r n i s src; do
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
    --arg snapshot "$SNAPSHOT" \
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

  cmd_write_ssh_entry "$resolved"
  # The name is what the operator uses everywhere else (the SSH alias, the
  # deploy target), so the instructions must name it, not the ID.
  echo "Sandbox '$NAME' is ready."
  if [ "$BOOTSTRAP" = true ]; then
    echo
    echo "Bootstrapping $NAME ..."
    "$DIR/deploy.sh" "instabox:$NAME" ${DEPLOY_ARGS:+"$DEPLOY_ARGS"}
    return $?
  fi
  echo "Run: $DIR/deploy.sh instabox:$NAME"
}

# cmd_write_ssh_entry MACHINE_ID
#
# Mint an SSH token and write the local SSH config entry for a sandbox.
cmd_write_ssh_entry() {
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

  write_ssh_entry "$name" "$host" "$port" "$token"
  echo "  SSH entry: $(ssh_conf_path "$name")"
  echo "  ssh $name   (token expires $((SSH_TTL / 86400))d)"
}

# ---------------------------------------------------------------------------
# start
# ---------------------------------------------------------------------------
cmd_start() {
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
      if [ "$DRY_RUN" = true ]; then
        echo "[dry-run] Would wake $TARGET."
        return 0
      fi
      status="$(ib_request POST "/v1/machines/$id/wake")"
      if ! ib_ok "$status"; then
        ib_error
        exit 1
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

  # Refresh the SSH entry: the old token may have expired while the sandbox
  # was stopped.
  cmd_write_ssh_entry "$id" || true
}

# ---------------------------------------------------------------------------
# stop
# ---------------------------------------------------------------------------
cmd_stop() {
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
# delete
# ---------------------------------------------------------------------------
cmd_delete() {
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }

  local id name
  id="$(ib_resolve_id "$TARGET")" || exit 1
  [ -n "$id" ] || { echo "ERROR: no InstaBox sandbox named '$TARGET'." >&2; exit 1; }
  name="$(ib_get_machine "$id" | jq -r '.name')"

  echo "About to DELETE InstaBox sandbox '$name' ($id)."
  echo "  Its system files and storage are removed. Snapshots saved from it are kept."
  if [ "$DRY_RUN" = true ]; then
    echo "[dry-run] Would delete '$name' and remove $(ssh_conf_path "$name")."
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

  # Revoke the SSH tokens first, so the credential dies with the sandbox.
  local status
  status="$(ib_request DELETE "/v1/machines/$id/ssh-tokens")"
  if ib_ok "$status"; then
    echo "  Revoked SSH tokens."
  fi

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

  remove_ssh_entry "$name"
  echo "Deleted '$name'."
}

# ---------------------------------------------------------------------------
# ssh-config
# ---------------------------------------------------------------------------
cmd_ssh_config() {
  ib_require_key || exit 1
  [ -n "$TARGET" ] || { echo "ERROR: name or id required." >&2; exit 1; }
  local id name path
  id="$(ib_resolve_id "$TARGET")" || exit 1
  name="$(ib_get_machine "$id" | jq -r '.name')"
  path="$(ssh_conf_path "$name")"
  if [ -f "$path" ]; then
    cat "$path"
  else
    echo "No SSH config entry for '$name'. Run 'start $name' to create one." >&2
    exit 1
  fi
}

case "$CMD" in
  auth)       cmd_auth "${TARGET:-}" ;;
  list)       cmd_list ;;
  create)     cmd_create ;;
  start)      cmd_start ;;
  stop)       cmd_stop ;;
  delete)     cmd_delete ;;
  snapshot)   cmd_snapshot ;;
  snapshots)  cmd_snapshots ;;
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
