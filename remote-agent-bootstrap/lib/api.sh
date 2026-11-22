# shellcheck shell=bash
# lib/api.sh — InstaBox REST API client.
#
# Sourced by lib/instabox.sh and providers/instabox.sh. Not executable on its
# own. Requires `curl` and `jq` on the control machine.
#
# Credentials come from INSTABOX_API_KEY (environment, or resolved by the
# caller from config.toml's [accounts.<name>]). The key is never written to a
# log, a config file it did not come from, or a process argument list.

IB_API_URL="${INSTABOX_API_URL:-https://api.instabox.sh}"

# rb_trap_add — add a command to the EXIT trap without discarding the
# caller's own cleanup. See lib/cleanup.sh.
if ! declare -F rb_trap_add >/dev/null 2>&1; then
  # shellcheck source=lib/cleanup.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/cleanup.sh"
fi

# Scratch directory for response bodies. Removed on exit.
#
# The path is fixed for the whole process so a caller can read the response
# body after ib_request ran inside a command substitution (a subshell cannot
# export a variable back to its parent, and the subshell's own cleanup would
# delete the body before the caller read it).
IB_TMP=""
IB_BODY_FILE=""

ib_tmp_init() {
  [ -n "$IB_TMP" ] && return 0
  IB_TMP="$(mktemp -d "${TMPDIR:-/tmp}/ib-api.XXXXXX")"
  IB_BODY_FILE="$IB_TMP/body"
  # The caller's own EXIT trap is kept: rb_trap_add adds to it instead of
  # replacing it. A trap set before this file was sourced would otherwise
  # be lost, and whatever it cleaned up would stay on disk.
  rb_trap_add "rm -rf $(printf '%q' "$IB_TMP")"
}

# ib_body_file — print the path of the last response body.
ib_body_file() {
  printf '%s' "$IB_BODY_FILE"
}

# Initialise now, at source time, so the path is stable across subshells.
ib_tmp_init

# ib_api_key — print the API key, or fail.
ib_api_key() {
  if [ -n "${INSTABOX_API_KEY:-}" ]; then
    printf '%s' "$INSTABOX_API_KEY"
    return 0
  fi
  return 1
}

# ib_require_key — fail with a helpful message when no key is configured.
ib_require_key() {
  if ! ib_api_key >/dev/null; then
    echo "ERROR: INSTABOX_API_KEY is not set." >&2
    echo "       Add it to [accounts.<name>] in $CONFIG_FILE (providers/instabox.sh auth)," >&2
    echo "       export it, or run: providers/instabox.sh auth --account <name>" >&2
    return 1
  fi
}

# ib_idem_key — a fresh Idempotency-Key. InstaBox requires 1-200 printable
# ASCII characters (no spaces) on every mutating request.
ib_idem_key() {
  local prefix="${1:-rb}"
  printf '%s-%s-%s' "$prefix" "$(date +%s)" "$(od -An -N6 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
}

# ib_urlencode STRING — percent-encode a query parameter value.
ib_urlencode() {
  printf '%s' "$1" | jq -sRr @uri
}

# ib_request METHOD PATH [options]
#
#   --body JSON      request body (JSON text)
#   --body-file FILE request body read from FILE
#   --idem KEY       send an Idempotency-Key header
#   --query k=v      add a query parameter (repeatable, URL-encoded)
#   --header k=v     add a request header (repeatable)
#   --out FILE       write the response body here (default: the shared body file)
#
# Prints the HTTP status code. The response body lands in the shared body
# file, whose path ib_body_file prints. The body is deliberately not on
# stdout: callers capture stdout as the status code.
ib_request() {
  local method="$1" path="$2"
  shift 2
  local body="" body_file="" idem="" out=""
  local -a query=() headers=()

  while [ $# -gt 0 ]; do
    case "$1" in
      --body)      body="$2"; shift 2 ;;
      --body-file) body_file="$2"; shift 2 ;;
      --idem)      idem="$2"; shift 2 ;;
      --out)       out="$2"; shift 2 ;;
      --query)     query+=("$2"); shift 2 ;;
      --header)    headers+=(-H "$2"); shift 2 ;;
      *) echo "ib_request: unknown option '$1'" >&2; return 2 ;;
    esac
  done

  [ -n "$out" ] || out="$IB_BODY_FILE"

  local key
  if ! key="$(ib_api_key)"; then
    ib_require_key >&2
    return 3
  fi

  # The body file and the key-header file are shared by every request this
  # process makes: a command-substitution subshell cannot hand a fresh path
  # back to the caller, so ib_body_file has to name one stable location.
  # The lock keeps two in-flight requests (background jobs, nested calls)
  # from overwriting each other's response body or key header mid-flight.
  # IB_TMP is per-process, so the lock only serializes this process.
  local lock="$IB_TMP/.req-lock" tries=0
  while ! mkdir "$lock" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -gt 600 ]; then
      echo "ERROR: timed out waiting for the API request lock." >&2
      return 5
    fi
    sleep 0.2 2>/dev/null || sleep 1
  done

  : > "$out"
  local -a args=(
    -sS -o "$out" -w '%{http_code}'
    -X "$method"
    # Bounded waits: a stalled connection must not hang a deploy forever.
    # --max-time covers the whole transfer; the wait=25s long-poll in
    # ib_wait_operation fits well under the default. Override with
    # IB_CURL_TIMEOUT for unusually slow links or large uploads.
    --connect-timeout 10 --max-time "${IB_CURL_TIMEOUT:-120}"
    -H "Accept: application/json"
  )
  # The key goes through a file, not argv: a header passed as an argument
  # shows up in `ps` output for every other user on the machine.
  local key_header="$IB_TMP/key-header"
  printf 'X-API-Key: %s\n' "$key" > "$key_header"
  chmod 600 "$key_header"
  args+=(-H "@$key_header")
  [ -n "$idem" ] && args+=(-H "Idempotency-Key: $idem")
  [ ${#headers[@]} -gt 0 ] && args+=("${headers[@]}")

  if [ -n "$body_file" ]; then
    args+=(--data-binary "@$body_file")
  elif [ -n "$body" ]; then
    args+=(--data-binary "$body")
  fi

  local url="$IB_API_URL$path"
  if [ ${#query[@]} -gt 0 ]; then
    # The query string goes into the URL, not the request body: a GET route
    # ignores a body, and curl's --get cannot be combined with a body.
    local sep="?" q k v
    for q in "${query[@]}"; do
      k="${q%%=*}"
      v="${q#*=}"
      url="$url$sep$(ib_urlencode "$k")=$(ib_urlencode "$v")"
      sep="&"
    done
  fi

  local status
  status="$(curl "${args[@]}" "$url")" || {
    local rc=$?
    rmdir "$lock"
    echo "ERROR: request to $url failed (curl exit $rc)." >&2
    return 4
  }
  rmdir "$lock"

  IB_OUT="$out"
  printf '%s' "$status"
}
# ib_error — print a readable error for the last response body, if any.
ib_error() {
  local body="${1:-}"
  [ -n "$body" ] || body="$(ib_body_file)"
  [ -n "$body" ] && [ -f "$body" ] || return 0
  local code msg
  code="$(jq -r '.error.code // empty' "$body" 2>/dev/null)"
  msg="$(jq -r '.error.message // empty' "$body" 2>/dev/null)"
  if [ -n "$code" ]; then
    echo "InstaBox error: $code" >&2
    [ -n "$msg" ] && echo "  $msg" >&2
  elif [ -s "$body" ]; then
    echo "InstaBox response:" >&2
    sed 's/^/  /' "$body" >&2
  fi
}

# ib_ok STATUS — true when the status is a 2xx.
ib_ok() {
  case "$1" in
    2*) return 0 ;;
    *)  return 1 ;;
  esac
}

# ib_resolve_id REF — print the sandbox ID for a machine ID or name.
# The API accepts a name on some routes and not others, so always resolve
# first and use the ID.
ib_resolve_id() {
  local ref="$1" status
  status="$(ib_request GET "/v1/machines/$(ib_urlencode "$ref")")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
  jq -r '.id // empty' "$(ib_body_file)"
}

# ib_get_machine REF — print the machine JSON to stdout.
ib_get_machine() {
  local ref="$1" status
  status="$(ib_request GET "/v1/machines/$(ib_urlencode "$ref")")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
  cat "$(ib_body_file)"
}

# ib_machine_exists REF — true when the account can see a machine named REF.
#
# The answer is whether the machine is THERE, not whether it is healthy:
# a stopped sandbox exists and can be started, and a missing one can be
# created. The deploy needs the difference between those two.
#
# This is a lookup by name, not a resolve-by-id: it must not fail loudly
# when the machine is simply not there.
ib_machine_exists() {
  local ref="$1" status
  status="$(ib_request GET "/v1/machines/$(ib_urlencode "$ref")")"
  if ib_ok "$status"; then
    return 0
  fi
  # Absence is a 404 and only a 404. Inferring it from the body's wording
  # would call a machine absent on any error page that happens to contain
  # "not found", and a 404 phrased differently would look like a hard
  # failure; either way the deploy could create a duplicate machine.
  if [ "$status" = "404" ]; then
    return 1
  fi
  # Any other failure (a bad key, a network error) is not "absent": it
  # means the kit cannot tell, and treating that as absence would create a
  # machine that already exists.
  ib_error >&2
  return 2
}

# ib_create_machine NAME [CREATE_BODY_JSON]
#
# Create a sandbox and print its id. The body is the API's create payload;
# the caller supplies it because the sizing and template are the caller's
# decision, not the API's.
#
# The API refuses an unknown body key (additionalProperties: false), so a
# typo here fails server-side with a confusing message. The body is
# validated before the request is sent.
#
# The id is returned in IB_CREATED_MACHINE_ID rather than on stdout: the
# caller reads it after the call, and a stdout contract would force the
# call into a subshell, where the caller's own bookkeeping does not
# survive.
ib_create_machine() {
  local name="$1" body="${2:-}" status op_id machine_id
  IB_CREATED_MACHINE_ID=""
  if [ -z "$body" ]; then
    body="$(jq -n --arg n "$name" '{name: $n}')"
  fi
  if ! jq -e . >/dev/null 2>&1 <<< "$body"; then
    echo "ERROR: the create body is not valid JSON." >&2
    return 1
  fi
  if ! jq -e 'has("name")' >/dev/null 2>&1 <<< "$body"; then
    echo "ERROR: the create body has no 'name'." >&2
    return 1
  fi

  status="$(ib_request POST /v1/machines --body "$body" --idem "$(ib_idem_key rb-create)")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
  op_id="$(jq -r '.id // empty' "$(ib_body_file)")"
  machine_id="$(jq -r '.machineId // empty' "$(ib_body_file)")"
  [ -n "$machine_id" ] || {
    echo "ERROR: InstaBox returned no machine id for the create." >&2
    return 1
  }

  if ! ib_wait_operation "$op_id" 600 >/dev/null; then
    echo "ERROR: the create operation failed." >&2
    return 1
  fi
  IB_CREATED_MACHINE_ID="$machine_id"
  return 0
}

# ib_list_machines — print the JSON of every sandbox in the caller's orgs.
#
# The list route is paginated and returns one page per call. The snapshot
# guards need every machine, not the first page, so this walks the pages.
ib_list_machines() {
  local status cursor="" page
  echo '{"machines":[],"nextCursor":null}' > "$IB_TMP/machines.json"
  while :; do
    if [ -n "$cursor" ]; then
      status="$(ib_request GET /v1/machines --query "limit=100" --query "cursor=$cursor")"
    else
      status="$(ib_request GET /v1/machines --query "limit=100")"
    fi
    if ! ib_ok "$status"; then
      ib_error
      return 1
    fi
    page="$(ib_body_file)"
    jq -c --slurpfile acc "$IB_TMP/machines.json" \
      '{machines: ($acc[0].machines + .machines), nextCursor: .nextCursor}' \
      "$page" > "$IB_TMP/machines.next.json"
    mv "$IB_TMP/machines.next.json" "$IB_TMP/machines.json"
    cursor="$(jq -r '.nextCursor // empty' "$IB_TMP/machines.json")"
    [ -n "$cursor" ] || break
  done
  cat "$IB_TMP/machines.json"
}

# ib_get_snapshot REF — print the snapshot JSON to stdout.
ib_get_snapshot() {
  local ref="$1" status
  status="$(ib_request GET "/v1/snapshots/$(ib_urlencode "$ref")")"
  if ! ib_ok "$status"; then
    ib_error
    return 1
  fi
  cat "$(ib_body_file)"
}

# ib_resolve_snapshot REF — print the snapshot ID for an ID or a name.
#
# A snapshot name is unique among the org's live snapshots, so the list is
# the only way to turn a name into an ID. The list route is paginated too.
ib_resolve_snapshot() {
  local ref="$1" status id name
  # An ID is used as-is: the list may not carry a snapshot the caller can see.
  case "$ref" in
    sn_*|im_*)
      status="$(ib_request GET "/v1/snapshots/$(ib_urlencode "$ref")")"
      if ib_ok "$status"; then
        jq -r '.id // empty' "$(ib_body_file)"
        return 0
      fi
      ib_error
      return 1
      ;;
  esac

  local cursor="" page
  while :; do
    if [ -n "$cursor" ]; then
      status="$(ib_request GET /v1/snapshots --query "cursor=$cursor")"
    else
      status="$(ib_request GET /v1/snapshots)"
    fi
    if ! ib_ok "$status"; then
      ib_error
      return 1
    fi
    page="$(ib_body_file)"
    id="$(jq -r --arg n "$ref" '(.snapshots // [])[] | select(.name == $n) | .id' "$page" | head -1)"
    if [ -n "$id" ]; then
      printf '%s' "$id"
      return 0
    fi
    cursor="$(jq -r '.nextCursor // empty' "$page")"
    [ -n "$cursor" ] || break
  done
  return 1
}

# ib_wait_operation OP_ID [TIMEOUT_SECONDS]
#
# Poll an operation until it is succeeded or failed. Prints the final
# operation JSON. Returns non-zero when the operation failed or the wait
# timed out.
ib_wait_operation() {
  # waited measures real elapsed time, not the nominal server-side wait:
  # a slow or retried request must still hit the timeout.
  local op_id="$1" timeout="${2:-300}" waited=0 started=$SECONDS
  while :; do
    local status body
    status="$(ib_request GET "/v1/operations/$(ib_urlencode "$op_id")" --query "wait=25s")"
    if ! ib_ok "$status"; then
      ib_error
      return 1
    fi
    body="$(ib_body_file)"
    local state phase
    state="$(jq -r '.state // empty' "$body")"
    phase="$(jq -r '.phase // empty' "$body")"
    case "$state" in
      succeeded)
        cat "$body"
        return 0
        ;;
      failed)
        cat "$body" >&2
        ib_error "$body"
        return 1
        ;;
    esac
    waited=$((SECONDS - started))
    if [ "$waited" -ge "$timeout" ]; then
      echo "Timed out after ${timeout}s waiting for operation $op_id (state=$state phase=$phase)." >&2
      cat "$body" >&2
      return 1
    fi
  done
}

# ib_wait_state MACHINE_ID STATE [TIMEOUT_SECONDS]
#
# Poll a sandbox until its `state` reaches STATE. Prints the machine JSON.
#
# Waiting for `running` also waits for `.runtime.ready`: the machine state
# flips to running before the runtime inside it accepts commands, so a
# state-only wait lets the next exec fail on a sandbox that is still
# booting. Other states have no ready flag and match on state alone.
ib_wait_state() {
  # waited measures real elapsed time (request latency plus the sleep),
  # not a nominal per-iteration count.
  local id="$1" want="$2" timeout="${3:-300}" waited=0 started=$SECONDS
  while :; do
    local status body
    status="$(ib_request GET "/v1/machines/$(ib_urlencode "$id")")"
    if ! ib_ok "$status"; then
      ib_error
      return 1
    fi
    body="$(ib_body_file)"
    local state
    state="$(jq -r '.state // empty' "$body")"
    if [ "$state" = "$want" ]; then
      if [ "$want" != running ] || [ "$(jq -r '.runtime.ready // false' "$body")" = true ]; then
        cat "$body"
        return 0
      fi
    fi
    case "$state" in
      error|deleted)
        echo "Sandbox $id reached state '$state' while waiting for '$want'." >&2
        cat "$body" >&2
        return 1
        ;;
    esac
    sleep 2
    waited=$((SECONDS - started))
    if [ "$waited" -ge "$timeout" ]; then
      echo "Timed out after ${timeout}s waiting for $id to reach '$want' (state=$state)." >&2
      return 1
    fi
  done
}

# ib_exec REF COMMAND [STDIN_FILE] [TIMEOUT_SECONDS]
#
# Run a command in a sandbox. Prints stdout; stderr goes to stderr. The
# command's exit code lands in $IB_EXIT_CODE (the function itself returns 0 on
# a successful API call, so check the variable, not the return status).
#
# stdin larger than 1 MiB, or not valid UTF-8, is uploaded through the Files
# API instead and piped into the command on the far side.
ib_exec() {
  local ref="$1" cmd="$2" stdin_file="${3:-}" timeout="${4:-120}"
  IB_EXIT_CODE=0
  local status body_file remote_tmp=""
  ib_tmp_init
  body_file="$IB_TMP/exec-req.json"

  if [ -z "$stdin_file" ]; then
    jq -n --arg cmd "$cmd" --argjson timeout "$timeout" \
      '{cmd: $cmd, timeoutSeconds: $timeout}' > "$body_file"
  elif [ "$(wc -c < "$stdin_file")" -le 1048576 ] \
    && iconv -f UTF-8 -t UTF-8 "$stdin_file" >/dev/null 2>&1; then
    jq -n --arg cmd "$cmd" --argjson timeout "$timeout" --rawfile stdin "$stdin_file" \
      '{cmd: $cmd, timeoutSeconds: $timeout, stdin: $stdin}' > "$body_file"
  else
    # Too large or not UTF-8: upload it and pipe it in remotely.
    remote_tmp="/tmp/.rb-stdin-$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
    status="$(ib_request PUT "/v1/machines/$(ib_urlencode "$ref")/files" \
      --query "path=$remote_tmp" --query "parents=true" --body-file "$stdin_file")"
    if ! ib_ok "$status"; then
      ib_error
      return 1
    fi
    local quoted
    quoted="$(printf '%q' "$cmd")"
    cmd="{ cat '$remote_tmp'; } | bash -lc $quoted"
    jq -n --arg cmd "$cmd" --argjson timeout "$timeout" \
      '{cmd: $cmd, timeoutSeconds: $timeout}' > "$body_file"
  fi

  status="$(ib_request POST "/v1/machines/$(ib_urlencode "$ref")/exec" --body-file "$body_file")"
  if ! ib_ok "$status"; then
    ib_error
    [ -n "$remote_tmp" ] && instabox_rm_remote_file "$ref" "$remote_tmp"
    return 1
  fi
  local body code
  body="$(ib_body_file)"
  code="$(jq -r '.exitCode // 0' "$body")"
  # The remote's stdout and stderr are printed straight through, without
  # being captured in a variable first. A command substitution strips
  # trailing newlines, so a captured stdout lost its last newline and the
  # next output ran into it. Observed live: a remote script printing
  # "SERVE_STATE: DEGRADED\n" on stdout and "PAIR_FAIL: ...\n" on stderr
  # arrived as "DEGRADEDPAIR_FAIL" on one line, and the deploy read
  # "DEGRADEDPAIR_FAIL" as the serve state. jq -j prints the string
  # exactly as the API returned it, and writing it directly keeps the
  # remote's own line structure.
  jq -j '.stdout // ""' "$body"
  jq -j '.stderr // ""' "$body" >&2
  [ -n "$remote_tmp" ] && instabox_rm_remote_file "$ref" "$remote_tmp"
  # Set IB_EXIT_CODE only after the remote_tmp cleanup: the cleanup runs
  # its own ib_exec, which resets and overwrites IB_EXIT_CODE, so an
  # earlier assignment would report the rm's exit code, not the command's.
  IB_EXIT_CODE="$code"
  return 0
}

# instabox_rm_remote_file REF PATH — remove a file the transport uploaded.
# The Files API has no delete route, so this runs `rm` over exec.
instabox_rm_remote_file() {
  local ref="$1" path="$2" quoted
  quoted="$(printf '%q' "$path")"
  ib_exec "$ref" "rm -f $quoted" "" 30 >/dev/null 2>&1 || true
}
