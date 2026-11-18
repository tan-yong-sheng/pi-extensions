# shellcheck shell=bash
# lib/ssh.sh — the traditional SSH transport.
#
# This is the behaviour that lived inside deploy.sh, status.sh and t3-pair.sh
# before the transport split: the same target parsing, the same
# `ssh -F <ssh_config>` handling, the same scp-based file transfer.
#
# Configuration:
#   SSH_CONFIG_FILE  ~/.config/remote-agent-bootstrap/ssh_config

# ssh_parse_target RAW
#
# Split an optional ":port" suffix off a target and set SSH_OPTS, SCP_OPTS
# and SSH_TARGET_HOST. The options carry -F when the config file exists.
#
# ssh and scp spell the port option differently: ssh takes -p, scp takes
# -P, and scp's -p means "preserve attributes" instead. One shared option
# list sent the wrong flag to one of them, so a host:port transfer used the
# default port. The two lists are built separately for that reason.
ssh_parse_target() {
  local raw="$1" port="" suffix=""
  SSH_OPTS=()
  SCP_OPTS=()
  if [ -r "$SSH_CONFIG_FILE" ]; then
    SSH_OPTS=(-F "$SSH_CONFIG_FILE")
    SCP_OPTS=(-F "$SSH_CONFIG_FILE")
  fi
  case "$raw" in
    *@*:*)
      suffix="${raw##*:}"
      if [[ "$suffix" =~ ^[0-9]+$ ]]; then
        port="$suffix"; raw="${raw%:*}"
      fi ;;
    *:*)
      suffix="${raw##*:}"
      if [[ "$suffix" =~ ^[0-9]+$ ]]; then
        port="$suffix"; raw="${raw%:*}"
      fi ;;
  esac
  if [ -n "$port" ]; then
    SSH_OPTS+=(-p "$port")
    SCP_OPTS+=(-P "$port")
  fi
  SSH_TARGET_HOST="$raw"
}

# ssh_reachable TARGET — true when the target answers a trivial command.
ssh_reachable() {
  local target="$1"
  ssh_parse_target "$target"
  ssh -n "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET_HOST" 'echo ok' >/dev/null 2>&1
}

# ssh_run TARGET COMMAND [STDIN_FILE]
ssh_run() {
  local target="$1" cmd="$2" stdin_file="${3:-}"
  ssh_parse_target "$target"
  if [ -n "$stdin_file" ]; then
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET_HOST" "$cmd" < "$stdin_file"
  else
    ssh -n "${SSH_OPTS[@]}" "$SSH_TARGET_HOST" "$cmd"
  fi
}

# ssh_run_script TARGET LOCAL_SCRIPT [ARG...]
#
# Stage a script on the target and run it there.
ssh_run_script() {
  local target="$1" script_file="$2"
  shift 2
  ssh_parse_target "$target"
  local remote_script
  remote_script="/tmp/.rb-script-$(od -An -N8 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n').sh"
  local args=() a
  for a in "$@"; do
    args+=("$(printf '%q' "$a")")
  done
  scp "${SCP_OPTS[@]}" "$script_file" "$SSH_TARGET_HOST:$remote_script" || return 1
  ssh -n "${SSH_OPTS[@]}" "$SSH_TARGET_HOST" \
    "bash '$remote_script' ${args[*]}; rc=\$?; rm -f '$remote_script'; exit \$rc"
}

# ssh_put TARGET LOCAL REMOTE
ssh_put() {
  local target="$1" local="$2" remote="$3"
  ssh_parse_target "$target"
  scp "${SCP_OPTS[@]}" "$local" "$SSH_TARGET_HOST:$remote"
}

# ssh_get TARGET REMOTE LOCAL
ssh_get() {
  local target="$1" remote="$2" local="$3"
  ssh_parse_target "$target"
  scp "${SCP_OPTS[@]}" "$SSH_TARGET_HOST:$remote" "$local"
}

# ssh_extract_tar TARGET LOCAL_TAR REMOTE_DIR
#
# Stream a tar archive into the target and extract it there.
ssh_extract_tar() {
  local target="$1" local_tar="$2" remote_dir="$3"
  ssh_parse_target "$target"
  cat "$local_tar" | ssh "${SSH_OPTS[@]}" "$SSH_TARGET_HOST" \
    "mkdir -p '$remote_dir' && tar -x -C '$remote_dir'"
}

# ssh_ssh_argv TARGET — print the ssh invocation, one argument per line.
ssh_ssh_argv() {
  local target="$1"
  ssh_parse_target "$target"
  printf '%s\n' ssh
  local opt
  for opt in "${SSH_OPTS[@]}"; do
    printf '%s\n' "$opt"
  done
  printf '%s\n' "$SSH_TARGET_HOST"
}
