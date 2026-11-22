# shellcheck shell=bash
# lib/ssh.sh — the traditional SSH transport.
#
# This is the behaviour that lived inside deploy.sh, status.sh and t3-pair.sh
# before the transport split: the same target parsing, the same
# `ssh -F <ssh_config>` handling, the same scp-based file transfer.
#
# Configuration:
#   SSH_CONFIG_FILE  ~/.config/remote-agent-bootstrap/ssh_config

# Default the config path so consumers that source this file without
# defining SSH_CONFIG_FILE do not abort under `set -u`.
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$HOME/.config/remote-agent-bootstrap/ssh_config}"

# ssh_parse_target RAW
#
# Split an optional ":port" suffix off a target and set RB_SSH_OPTS,
# RB_SCP_OPTS and RB_SSH_TARGET_HOST. The options carry -F when the config
# file exists.
#
# ssh and scp spell the port option differently: ssh takes -p, scp takes
# -P, and scp's -p means "preserve attributes" instead. One shared option
# list sent the wrong flag to one of them, so a host:port transfer used the
# default port. The two lists are built separately for that reason.
ssh_parse_target() {
  local raw="$1" port="" suffix="" rest
  RB_SSH_OPTS=()
  RB_SCP_OPTS=()
  if [ -r "$SSH_CONFIG_FILE" ]; then
    RB_SSH_OPTS=(-F "$SSH_CONFIG_FILE")
    RB_SCP_OPTS=(-F "$SSH_CONFIG_FILE")
  fi
  # A numeric ":suffix" is a port only when what precedes it is not itself
  # colon-separated: bare IPv6 literals like 2001:db8::1 end in a numeric
  # group but have no port. user@host:port and [v6]:port still match.
  case "$raw" in
    *@*:*|*:*)
      suffix="${raw##*:}"
      rest="${raw%:*}"
      # rest must still contain a host part and, for the unbracketed form,
      # must not contain another colon (that would make raw an IPv6 literal
      # or a malformed target rather than host:port).
      if [[ "$suffix" =~ ^[0-9]+$ ]] && [ -n "$rest" ] && [ "$rest" != "$raw" ]; then
        case "$rest" in
          *:*)
            # Only a bracketed IPv6 literal may keep an inner colon.
            case "$rest" in
              *\]*|*\[*) ;;
              *) rest="" ;;
            esac ;;
        esac
        if [ -n "$rest" ]; then
          port="$suffix"; raw="$rest"
        fi
      fi ;;
  esac
  if [ -n "$port" ]; then
    RB_SSH_OPTS+=(-p "$port")
    RB_SCP_OPTS+=(-P "$port")
  fi
  RB_SSH_TARGET_HOST="$raw"
}

# ssh_reachable TARGET — true when the target answers a trivial command.
ssh_reachable() {
  local target="$1"
  ssh_parse_target "$target"
  ssh -n "${RB_SSH_OPTS[@]+"${RB_SSH_OPTS[@]}"}" -o BatchMode=yes -o ConnectTimeout=10 "$RB_SSH_TARGET_HOST" 'echo ok' >/dev/null 2>&1
}

# ssh_run TARGET COMMAND [STDIN_FILE]
ssh_run() {
  local target="$1" cmd="$2" stdin_file="${3:-}"
  ssh_parse_target "$target"
  if [ -n "$stdin_file" ]; then
    ssh "${RB_SSH_OPTS[@]+"${RB_SSH_OPTS[@]}"}" "$RB_SSH_TARGET_HOST" "$cmd" < "$stdin_file"
  else
    ssh -n "${RB_SSH_OPTS[@]+"${RB_SSH_OPTS[@]}"}" "$RB_SSH_TARGET_HOST" "$cmd"
  fi
}

# ssh_run_script TARGET LOCAL_SCRIPT [ARG...]
#
# Stage a script on the target and run it there.
ssh_run_script() {
  local target="$1" script_file="$2"
  shift 2
  ssh_parse_target "$target"
  local rand remote_script
  rand="$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
  # Fall back to pid+RANDOM so a missing od never degrades every run to the
  # same predictable /tmp path.
  [ -n "$rand" ] || rand="$$-$RANDOM"
  remote_script="/tmp/.rb-script-$rand.sh"
  local args=() a
  for a in "$@"; do
    args+=("$(printf '%q' "$a")")
  done
  scp "${RB_SCP_OPTS[@]+"${RB_SCP_OPTS[@]}"}" "$script_file" "$RB_SSH_TARGET_HOST:$remote_script" || return 1
  ssh -n "${RB_SSH_OPTS[@]+"${RB_SSH_OPTS[@]}"}" "$RB_SSH_TARGET_HOST" \
    "bash '$remote_script' ${args[*]+"${args[*]}"}; rc=\$?; rm -f '$remote_script'; exit \$rc"
}

# ssh_put TARGET LOCAL REMOTE
ssh_put() {
  local target="$1" local="$2" remote="$3"
  ssh_parse_target "$target"
  scp "${RB_SCP_OPTS[@]+"${RB_SCP_OPTS[@]}"}" "$local" "$RB_SSH_TARGET_HOST:$remote"
}

# ssh_get TARGET REMOTE LOCAL
ssh_get() {
  local target="$1" remote="$2" local="$3"
  ssh_parse_target "$target"
  scp "${RB_SCP_OPTS[@]+"${RB_SCP_OPTS[@]}"}" "$RB_SSH_TARGET_HOST:$remote" "$local"
}

# ssh_extract_tar TARGET LOCAL_TAR REMOTE_DIR
#
# Stream a tar archive into the target and extract it there.
ssh_extract_tar() {
  local target="$1" local_tar="$2" remote_dir="$3"
  ssh_parse_target "$target"
  # Escape single quotes for the remote shell: ' -> '\''
  local dir_sq
  dir_sq="$(printf '%s' "$remote_dir" | sed "s/'/'\\\\''/g")"
  ssh -n "${RB_SSH_OPTS[@]+"${RB_SSH_OPTS[@]}"}" "$RB_SSH_TARGET_HOST" \
    "mkdir -p '$dir_sq' && tar -x -C '$dir_sq'" < "$local_tar"
}

# ssh_ssh_argv TARGET — print the ssh invocation, one argument per line.
ssh_ssh_argv() {
  local target="$1"
  ssh_parse_target "$target"
  printf '%s\n' ssh
  local opt
  for opt in ${RB_SSH_OPTS[@]+"${RB_SSH_OPTS[@]}"}; do
    printf '%s\n' "$opt"
  done
  printf '%s\n' "$RB_SSH_TARGET_HOST"
}
