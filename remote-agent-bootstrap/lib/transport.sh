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
# unless the ssh transport's own config says otherwise — or unless the
# kit knows the name as one of its InstaBox machines, in which case the
# InstaBox transport is used (see transport_resolve).

# transport_display_name TARGET
#
# Print the name of TARGET without its transport prefix. Discovery emits
# `instabox:<name>` for a machine reached through the API (ADR-014
# decision 2), and the operator sees the machine name, not the prefix.
transport_display_name() {
  local raw="$1"
  case "$raw" in
    ssh:*)      printf '%s' "${raw#ssh:}" ;;
    instabox:*) printf '%s' "${raw#instabox:}" ;;
    *)          printf '%s' "$raw" ;;
  esac
}

# transport_resolve TARGET
#
# Sets TRANSPORT, TRANSPORT_TARGET and TRANSPORT_ID.
#
# For an InstaBox target this also resolves the API KEY for the account
# that owns the machine (ADR-011 decision 2) and exports it for the
# duration of the target's work. The key is resolved once per target,
# before any API call, so the transport itself stays free of provider and
# account logic.
#
# The operator may pin the account explicitly with RB_ACCOUNT; without it,
# the account is discovered from the API. A machine that no account lists
# is an error naming the accounts that were searched, and the transport
# fails rather than deploying with no key.
transport_resolve() {
  local raw="$1"
  # A key exported for a previous target must not leak into this one:
  # an SSH target would otherwise still carry the last InstaBox key.
  unset INSTABOX_API_KEY

  case "$raw" in
    ssh:*)
      TRANSPORT="ssh"
      TRANSPORT_TARGET="${raw#ssh:}"
      TRANSPORT_ID="$TRANSPORT_TARGET"
      TRANSPORT_KEY=""
      return 0
      ;;
    instabox:*)
      TRANSPORT="instabox"
      TRANSPORT_TARGET="${raw#instabox:}"
      TRANSPORT_ID="$TRANSPORT_TARGET"
      TRANSPORT_KEY=""
      transport_resolve_key "$TRANSPORT_TARGET" || return 1
      return 0
      ;;
    # A bare name is an SSH host by default, and that default is wrong
    # for a machine that only exists in InstaBox. The operator wrote
    # "work-box-01", and the kit's own fleet declarations and API
    # discovery both name that machine "instabox:work-box-01".
    # Resolving the bare name over SSH asks the DNS for a host that has
    # no DNS name, so the target came back offline and the report said
    # nothing about why.
    #
    # The fix is to try the InstaBox transport before giving up on the
    # bare name, not to change the default: a bare name that IS an SSH
    # host still resolves over SSH, and an InstaBox machine with no SSH
    # route is exactly the case this repairs.
    #
    # A bare name is only re-read as an InstaBox machine when the
    # operator named a machine the kit knows about. An unknown bare name
    # stays an SSH host, so a typo is still a DNS failure and not a
    # silent attempt to create a machine.
    #
    # A pinned account does NOT change this. The pin says which account
    # to use for a machine the kit already knows; it says nothing about
    # what a bare name IS. A bare name the kit does not know stays an SSH
    # host, so `--account` cannot reroute a traditional SSH host into a
    # machine-create attempt — the sandbox would be billed from the
    # moment it exists.
    #
    # A machine that does not exist yet is created through the explicit
    # prefix: `./deploy.sh instabox:new-box --account work`. The pin
    # still names the account that owns it (ADR-013 decision 1); the
    # prefix is what says the target is an InstaBox machine.
    *)
      local owns_rc=0
      rb_account_owns_machine "$raw" || owns_rc=$?
      # rc=2 is ownership UNKNOWN — an account's machine list could not be
      # read — not "not ours". Falling through to SSH would report an
      # unexplained DNS failure for a machine that may well be ours.
      if [ "$owns_rc" -eq 2 ] && ! rb_transport_ssh_host "$raw"; then
        echo "ERROR: cannot tell whether '$raw' is an InstaBox machine: its account's machine list could not be read." >&2
        return 1
      fi
      if [ "$owns_rc" -eq 0 ]; then
        TRANSPORT="instabox"
        TRANSPORT_TARGET="$raw"
        TRANSPORT_ID="$raw"
        TRANSPORT_KEY=""
        transport_resolve_key "$raw" || return 1
        return 0
      fi
      TRANSPORT="ssh"
      TRANSPORT_TARGET="$raw"
      TRANSPORT_ID="$raw"
      TRANSPORT_KEY=""
      return 0
      ;;
  esac
}

# rb_transport_ssh_host NAME
#
# True when NAME is declared in the operator's SSH config, i.e. the bare
# name is an SSH host and must not be re-read as an InstaBox machine.
#
# lib/sshconfig.sh is not a dependency of this file, and the config need
# not exist yet; when either is missing nothing declares the name, so it
# is not an SSH host.
rb_transport_ssh_host() {
  local name="$1"
  [ -n "${SSH_CONFIG_FILE:-}" ] || return 1
  [ -f "$SSH_CONFIG_FILE" ] || return 1
  # lib/sshconfig.sh reads the managed-block markers, which
  # lib/markedfile.sh defines. Load them when this file is used without
  # that module, so a marker the caller did not source cannot turn into
  # an unbound-variable abort inside the probe.
  local lib
  lib="$(dirname "${BASH_SOURCE[0]}")"
  ( if [ -f "$lib/markedfile.sh" ]; then . "$lib/markedfile.sh"; fi
    if [ -f "$lib/sshconfig.sh" ]; then . "$lib/sshconfig.sh"; fi
    rb_ssh_host_extract "$SSH_CONFIG_FILE" "$name" >/dev/null 2>&1 )
}

# transport_resolve_key MACHINE
#
# Resolve the API key for an InstaBox machine, and export it as
# INSTABOX_API_KEY for the calls that follow.
#
# The key is found by the account that owns the machine:
#
#   1. RB_ACCOUNT pins it (the operator's explicit choice).
#   2. Otherwise the account is discovered from the API (ADR-011 decision 2).
#
# The key is exported for the duration of the target's work only, and
# transport_release_key drops it afterwards: a provider key left in the
# environment is how the wrong workspace gets chosen silently.
transport_resolve_key() {
  local machine="$1"
  TRANSPORT_KEY=""
  local key rc
  if [ -n "${RB_ACCOUNT:-}" ]; then
    # An account for a provider this kit cannot drive must not have its
    # key exported as INSTABOX_API_KEY: that key belongs to another
    # system, and sending it to InstaBox is how the wrong workspace gets
    # used silently. Check the provider before the key is resolved.
    ib_account_provider "$RB_ACCOUNT" >/dev/null || return 1
    key="$(ib_key_for_account "$RB_ACCOUNT")" || return 1
  else
    key="$(ib_key_for_machine "$machine")"
    rc=$?
    if [ "$rc" -eq 1 ]; then
      # No account lists the machine. It may simply not exist yet: the
      # deploy is about to create it (ADR-013 decision 1). The account
      # that would OWN it is the only account that can create it.
      #
      # That is unambiguous when a single account is configured, and it
      # asks the operator to name one when several are.
      local account
      account="$(ib_account_for_new_machine "$machine")" || return 1
      key="$(ib_key_for_account "$account")" || return 1
    elif [ "$rc" -ne 0 ]; then
      # The machine is ambiguous, or its account is unusable. Creating a
      # second machine with the same name would be wrong, so this is
      # never a "create it" case.
      return 1
    fi
  fi
  TRANSPORT_KEY="$key"
  export INSTABOX_API_KEY="$key"
  return 0
}

# transport_release_key
#
# Drop the resolved key from the environment. Called after the target's
# work is done, so the key does not outlive the target it belongs to.
transport_release_key() {
  unset INSTABOX_API_KEY
  TRANSPORT_KEY=""
}

# transport_ensure_ready TARGET
#
# Make the target reachable. For a traditional SSH host this is a no-op
# (the host is expected to be up). For InstaBox it creates the sandbox if
# it does not exist (ADR-013 decision 1) and starts it if it is stopped,
# then waits until it is running and ready.
#
# Creation is skipped when RB_NO_CREATE is set: the operator asked for a
# deploy that does not spend money.
transport_ensure_ready() {
  local target="$1"
  transport_resolve "$target" || return 1
  case "$TRANSPORT" in
    instabox)
      if [ "${RB_NO_CREATE:-false}" != true ]; then
        instabox_ensure_created "$TRANSPORT_TARGET" >/dev/null || return 1
      fi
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
  transport_resolve "$target" || return 1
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
  transport_resolve "$target" || return 1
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
  transport_resolve "$target" || return 1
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
  transport_resolve "$target" || return 1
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
  transport_resolve "$target" || return 1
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
  transport_resolve "$target" || return 1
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
  transport_resolve "$target" || return 1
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
