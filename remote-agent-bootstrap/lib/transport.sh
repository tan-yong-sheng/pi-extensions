# shellcheck shell=bash
# lib/transport.sh — the transport interface every provider implements.
#
# A transport is how the bootstrap reaches a target. It answers six
# questions:
#
#   transport_resolve      TARGET   -> TRANSPORT, TRANSPORT_TARGET, TRANSPORT_ID
#   transport_ensure_ready TARGET   -> make the target reachable, wait for it
#   transport_reachable    TARGET   -> true when the target answers a command
#   transport_run          TARGET COMMAND [STDIN_FILE]
#   transport_run_script   TARGET LOCAL_SCRIPT [ARG...]
#   transport_put          TARGET LOCAL REMOTE
#   transport_get          TARGET REMOTE LOCAL
#   transport_ssh_argv     TARGET   -> argv for an interactive SSH session
#
# plus one bulk operation:
#
#   transport_extract_tar  TARGET LOCAL_TAR REMOTE_DIR
#
# The bulk operation exists because the extensions/dotfiles archive is far
# larger than the exec API's stdin cap, and because it must be extracted
# rather than merely written.
#
# The bootstrap scripts (deploy.sh, status.sh, t3-pair.sh) call only these
# functions, so they carry no provider-specific branches.
#
# Two transports ship today:
#
#   ssh       Traditional SSH to a host that already exists. Reads
#             ~/.config/remote-agent-bootstrap/ssh_config.
#   instabox  An InstaBox sandbox reached over the InstaBox API. Lifecycle
#             (create/start/stop/delete) lives in providers/instabox.sh.
#
# A target is written `<transport>:<name>` (for example `instabox:dev-box`)
# to select a transport explicitly. A bare name is a traditional SSH host,
# unless the ssh transport's own config says otherwise.

# transport_resolve TARGET
#
# Sets TRANSPORT, TRANSPORT_TARGET and TRANSPORT_ID.
transport_resolve() {
  local raw="$1"

  case "$raw" in
    ssh:*)
      TRANSPORT="ssh"
      TRANSPORT_TARGET="${raw#ssh:}"
      TRANSPORT_ID="$TRANSPORT_TARGET"
      return 0
      ;;
    instabox:*)
      TRANSPORT="instabox"
      TRANSPORT_TARGET="${raw#instabox:}"
      TRANSPORT_ID="$TRANSPORT_TARGET"
      return 0
      ;;
  esac

  TRANSPORT="ssh"
  TRANSPORT_TARGET="$raw"
  TRANSPORT_ID="$raw"
  return 0
}

# transport_ensure_ready TARGET
#
# Make the target reachable. For a traditional SSH host this is a no-op
# (the host is expected to be up). For InstaBox it starts the sandbox if it
# is stopped and waits until it is running and ready.
transport_ensure_ready() {
  local target="$1"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_ensure_ready "$TRANSPORT_TARGET"
      ;;
    ssh)
      return 0
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_reachable TARGET
#
# True when the target answers a trivial command. Used for the connectivity
# check before a deploy starts.
transport_reachable() {
  local target="$1"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_reachable "$TRANSPORT_TARGET"
      ;;
    ssh)
      ssh_reachable "$TRANSPORT_TARGET"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_run TARGET COMMAND [STDIN_FILE]
#
# Run COMMAND on the target. A trailing newline is appended to the output so
# callers that parse it stay happy.
transport_run() {
  local target="$1" cmd="$2" stdin_file="${3:-}"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_run "$TRANSPORT_TARGET" "$cmd" "$stdin_file"
      ;;
    ssh)
      ssh_run "$TRANSPORT_TARGET" "$cmd" "$stdin_file"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_run_script TARGET LOCAL_SCRIPT [ARG...]
#
# Run a bash script on the target. The script is staged in a temporary file
# on the target and run from there.
#
# Staging rather than piping through stdin keeps the script off the exec
# API's stdin path (which has a 1 MiB cap) and keeps it out of a command
# line (where it would need quoting twice).
transport_run_script() {
  local target="$1" script_file="$2"
  shift 2
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_run_script "$TRANSPORT_TARGET" "$script_file" "$@"
      ;;
    ssh)
      ssh_run_script "$TRANSPORT_TARGET" "$script_file" "$@"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_put TARGET LOCAL REMOTE
transport_put() {
  local target="$1" local="$2" remote="$3"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_put "$TRANSPORT_TARGET" "$local" "$remote"
      ;;
    ssh)
      ssh_put "$TRANSPORT_TARGET" "$local" "$remote"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_get TARGET REMOTE LOCAL
transport_get() {
  local target="$1" remote="$2" local="$3"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_get "$TRANSPORT_TARGET" "$remote" "$local"
      ;;
    ssh)
      ssh_get "$TRANSPORT_TARGET" "$remote" "$local"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_extract_tar TARGET LOCAL_TAR REMOTE_DIR
#
# Extract a local tar archive into a directory on the target.
transport_extract_tar() {
  local target="$1" local_tar="$2" remote_dir="$3"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_extract_tar "$TRANSPORT_TARGET" "$local_tar" "$remote_dir"
      ;;
    ssh)
      ssh_extract_tar "$TRANSPORT_TARGET" "$local_tar" "$remote_dir"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}

# transport_ssh_argv TARGET
#
# Print an argv-safe SSH invocation for an interactive session, one argument
# per line. The bootstrap uses this where a real PTY is needed (T3 pairing,
# interactive Magpie setup) and a plain exec will not do.
#
# For the InstaBox transport this mints a short-lived SSH token and writes an
# ssh_config fragment for it, so no permanent credential is needed.
transport_ssh_argv() {
  local target="$1"
  transport_resolve "$target"
  case "$TRANSPORT" in
    instabox)
      instabox_ssh_argv "$TRANSPORT_TARGET"
      ;;
    ssh)
      ssh_ssh_argv "$TRANSPORT_TARGET"
      ;;
    *)
      echo "Unknown transport: $TRANSPORT" >&2
      return 1
      ;;
  esac
}
