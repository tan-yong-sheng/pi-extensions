# shellcheck shell=bash
# lib/instabox.sh — the InstaBox transport.
#
# Reaches an InstaBox sandbox over the REST API instead of SSH. Commands go
# through POST /v1/machines/{id}/exec; file transfer goes through the Files
# API (PUT/GET /v1/machines/{id}/files), which is not subject to the exec
# stdin cap of 1 MiB.
#
# Two path views exist and they differ:
#
#   exec  runs as the login user with HOME=/data/home
#   ssh   runs as the same user but presents /home/<user>
#
# So a path written for one is not the same path in the other. Callers that
# need a real path (the bootstrap does) use the SSH view; callers that only
# need to run a command use exec.
#
# Machine lifecycle lives in providers/instabox.sh, not here.

# instabox_resolve REF — print the sandbox ID for an ID or a name.
instabox_resolve() {
  ib_resolve_id "$1"
}

# instabox_state REF — print the sandbox's state.
instabox_state() {
  ib_get_machine "$1" | jq -r '.state // empty'
}

# instabox_ensure_ready REF
#
# Start the sandbox if it is stopped, and wait until it is running and ready.
# A suspended sandbox is woken when the service paused it for idleness
# (autoSuspendedAt set) and resumed when the operator paused it — the API's
# wake does not wake a user-paused machine, so the two are told apart the
# same way providers/instabox.sh tells them apart.
instabox_ensure_ready() {
  local ref="$1" id state status

  id="$(instabox_resolve "$ref")" || return 1
  [ -n "$id" ] || { echo "Could not resolve InstaBox sandbox '$ref'." >&2; return 1; }

  state="$(instabox_state "$id")"
  case "$state" in
    running)
      # A running sandbox may still be booting; readyAt tells us.
      local ready
      ready="$(ib_get_machine "$id" | jq -r '.runtime.ready // false')"
      if [ "$ready" = "true" ]; then
        printf '%s' "$id"
        return 0
      fi
      ;;
    stopped)
      status="$(ib_request POST "/v1/machines/$id/start" --idem "$(ib_idem_key rb-start)")"
      if ! ib_ok "$status"; then
        ib_error
        return 1
      fi
      ;;
    suspended)
      if [ "$(ib_get_machine "$id" | jq -r '.autoSuspendedAt // empty')" != "" ]; then
        status="$(ib_request POST "/v1/machines/$id/wake" --idem "$(ib_idem_key rb-wake)")"
        # autoSuspendedAt can be stale, and a wake is refused for a
        # machine the operator paused; providers/instabox.sh cmd_start
        # falls back to resume for the same reason.
        if ! ib_ok "$status"; then
          status="$(ib_request POST "/v1/machines/$id/resume" --idem "$(ib_idem_key rb-resume)")"
        fi
      else
        status="$(ib_request POST "/v1/machines/$id/resume" --idem "$(ib_idem_key rb-resume)")"
      fi
      if ! ib_ok "$status"; then
        ib_error
        return 1
      fi
      ;;
    starting|creating|resuming)
      : # fall through to the wait below
      ;;
    stopping|deleting)
      echo "Sandbox '$ref' is $state; wait for it to settle before using it." >&2
      return 1
      ;;
    *)
      echo "Sandbox '$ref' is in state '$state'; cannot make it ready." >&2
      return 1
      ;;
  esac

  ib_wait_state "$id" running "${INSTABOX_READY_TIMEOUT:-300}" >/dev/null || return 1
  printf '%s' "$id"
}

# instabox_reachable REF — true when the sandbox answers a trivial command.
instabox_reachable() {
  local ref="$1" id
  id="$(instabox_resolve "$ref")" || return 1
  ib_exec "$id" 'echo ok' "" 30 >/dev/null 2>&1
}

# instabox_ensure_created REF
#
# Make sure the sandbox REF exists, and print its id.
#
# A sandbox that does not exist is CREATED (ADR-013 decision 1). The
# operator named a machine and the deploy has to reach it; a sandbox that
# is absent is a sandbox that cannot be deployed to.
#
# The account that owns the new machine must be known before the create:
# it is the account whose key the create is sent with, and it is the
# account the machine is billed to. When more than one account is
# configured and none is pinned, the command stops and asks (ADR-011
# decision 1).
#
# The creation is reported, not hidden: a sandbox costs money from the
# moment it exists, and the operator should see that one was made.
instabox_ensure_created() {
  local ref="$1" exists rc account key id

  exists=0
  # Keep the API error on stderr: the generic message below cannot say
  # whether the key was rejected or the network was down.
  ib_machine_exists "$ref" >/dev/null
  rc=$?
  case "$rc" in
    0) exists=1 ;;
    1) exists=0 ;;
    *)
      echo "ERROR: could not determine whether '$ref' exists." >&2
      return 1
      ;;
  esac

  if [ "$exists" = 1 ]; then
    instabox_resolve "$ref"
    return $?
  fi

  account="$(ib_account_for_new_machine "$ref")" || return 1
  key="$(ib_key_for_account "$account")" || return 1

  echo "  Creating sandbox '$ref' in account '$account' ..." >&2
  local saved="${INSTABOX_API_KEY:-}"
  INSTABOX_API_KEY="$key"
  ib_create_machine "$ref" "${IB_CREATE_BODY:-}"
  rc=$?
  INSTABOX_API_KEY="$saved"
  if [ "$rc" -ne 0 ]; then
    echo "ERROR: could not create the sandbox '$ref'." >&2
    return 1
  fi
  id="$IB_CREATED_MACHINE_ID"

  echo "  Created '$ref' (machine $id)." >&2
  printf '%s' "$id"
}

# instabox_run TARGET COMMAND [STDIN_FILE]
#
# Run a command via the exec API. Returns the command's exit code; an
# API failure returns 1. The code is also left in IB_EXIT_CODE.
instabox_run() {
  local ref="$1" cmd="$2" stdin_file="${3:-}"
  local id
  id="$(instabox_resolve "$ref")" || return 1
  ib_exec "$id" "$cmd" "$stdin_file" "${INSTABOX_EXEC_TIMEOUT:-300}" || return 1
  return "$IB_EXIT_CODE"
}

# instabox_run_script TARGET LOCAL_SCRIPT [ARG...]
#
# Stage a script on the sandbox through the Files API and run it there.
instabox_run_script() {
  local ref="$1" script_file="$2"
  shift 2
  local id status remote_script args=() a
  id="$(instabox_resolve "$ref")" || return 1

  remote_script="/tmp/.rb-script-$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n').sh"
  status="$(ib_request PUT "/v1/machines/$id/files" \
    --query "path=$remote_script" --query "parents=true" --query "mode=0700" --body-file "$script_file")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi

  for a in "$@"; do
    args+=("$(printf '%q' "$a")")
  done
  local q_script
  q_script="$(printf '%q' "$remote_script")"
  # ib_exec's return status is the transport's; IB_EXIT_CODE is the remote
  # command's. Reading only IB_EXIT_CODE turned an API failure into a
  # successful run. When the exec never reached the command, the staged
  # script is still on the sandbox: remove it best-effort.
  if ! ib_exec "$id" "bash $q_script ${args[*]}; rc=\$?; rm -f $q_script; exit \$rc" "" "${INSTABOX_EXEC_TIMEOUT:-300}"; then
    instabox_rm_remote_file "$id" "$remote_script" 2>/dev/null || true
    return 1
  fi
  local rc=$IB_EXIT_CODE
  return "$rc"
}

# instabox_put TARGET LOCAL REMOTE
#
# Upload a file. The remote path must be absolute.
instabox_put() {
  local ref="$1" local="$2" remote="$3"
  local id status
  id="$(instabox_resolve "$ref")" || return 1
  case "$remote" in
    /*) : ;;
    *) echo "Instabox file paths must be absolute: $remote" >&2; return 1 ;;
  esac
  status="$(ib_request PUT "/v1/machines/$id/files" \
    --query "path=$remote" \
    --query "parents=true" \
    --body-file "$local")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
}

# instabox_get TARGET REMOTE LOCAL
#
# Download a file. The remote path must be absolute.
instabox_get() {
  local ref="$1" remote="$2" local="$3"
  local id status
  id="$(instabox_resolve "$ref")" || return 1
  case "$remote" in
    /*) : ;;
    *) echo "Instabox file paths must be absolute: $remote" >&2; return 1 ;;
  esac
  status="$(ib_request GET "/v1/machines/$id/files/content" \
    --query "path=$remote" \
    --out "$local")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
}

# instabox_extract_tar TARGET LOCAL_TAR REMOTE_DIR
#
# Upload a tar archive through the Files API and extract it on the far side.
# The Files API has no size cap that matters here (5 GiB), unlike the exec
# stdin cap of 1 MiB.
instabox_extract_tar() {
  local ref="$1" local_tar="$2" remote_dir="$3"
  local id status remote_tmp quoted quoted_tmp
  id="$(instabox_resolve "$ref")" || return 1

  remote_tmp="/tmp/.rb-archive-$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n').tar"
  status="$(ib_request PUT "/v1/machines/$id/files" \
    --query "path=$remote_tmp" --query "parents=true" --body-file "$local_tar")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi

  quoted="$(printf '%q' "$remote_dir")"
  quoted_tmp="$(printf '%q' "$remote_tmp")"
  ib_exec "$id" "mkdir -p $quoted && tar -x -C $quoted -f $quoted_tmp && rm -f $quoted_tmp" "" 300 >/dev/null
  local rc=$IB_EXIT_CODE
  if [ "$rc" != 0 ]; then
    echo "ERROR: extracting the archive on $ref failed (exit $rc)." >&2
    instabox_rm_remote_file "$id" "$remote_tmp"
    return 1
  fi
}

# rb_trap_add — remove the token directory when the calling shell exits,
# without discarding the caller's own cleanup. See lib/cleanup.sh.
if ! declare -F rb_trap_add >/dev/null 2>&1; then
  # shellcheck source=lib/cleanup.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/cleanup.sh"
fi

# instabox_ssh_argv TARGET — print an ssh invocation, one argument per line.
#
# Mints a short-lived SSH token, writes a throwaway ssh_config for it, and
# points known_hosts at a throwaway file too, so the control machine's
# ~/.ssh/known_hosts is never touched. The token is short-lived on purpose:
# no long-lived credential is written to disk. The directory holding the
# token is removed when the calling shell exits (rb_trap_add), so it lives
# exactly as long as the SSH session it serves.
instabox_ssh_argv() {
  local ref="$1" id status token host port dir
  id="$(instabox_resolve "$ref")" || return 1

  status="$(ib_request POST "/v1/machines/$id/ssh-tokens" \
    --body "$(jq -n --arg n "remote-agent-bootstrap" --argjson t "${INSTABOX_SSH_TOKEN_TTL:-3600}" '{name: $n, ttlSeconds: $t}')")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
  token="$(jq -r '.token // empty' "$(ib_body_file)")"
  host="$(jq -r '.host // "ssh.instabox.sh"' "$(ib_body_file)")"
  port="$(jq -r '.port // 22' "$(ib_body_file)")"
  [ -n "$token" ] || { echo "InstaBox did not return an SSH token." >&2; return 1; }

  dir="$(mktemp -d "${TMPDIR:-/tmp}/ib-ssh.XXXXXX")"
  chmod 700 "$dir"
  : > "$dir/known_hosts"
  cat > "$dir/ssh_config" <<EOF
Host ib-instabox
    HostName $host
    Port $port
    User $token
    StrictHostKeyChecking accept-new
    UserKnownHostsFile $dir/known_hosts
    IdentitiesOnly yes
    PasswordAuthentication no
EOF
  chmod 600 "$dir/ssh_config"
  rb_trap_add "rm -rf $(printf '%q' "$dir")"

  printf '%s\n' ssh
  printf '%s\n' -F
  printf '%s\n' "$dir/ssh_config"
  printf '%s\n' ib-instabox
}
