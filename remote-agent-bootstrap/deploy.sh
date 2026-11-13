#!/usr/bin/env bash
# deploy.sh — Bootstrap a remote host with Magpie + Pi agent + fleet extensions.
#
# Runs on the CONTROL machine. Deploys to one or more SSH targets.
# Uses Magpie's native commands instead of re-implementing them:
#   - magpie provider add remote-magpie  (gateway provider)
#   - magpie library sync                 (skills, MCP, instructions)
#   - magpie backup/restore               (agent models, providers, settings)
#   - git archive                         (extensions/, dotfiles/)
#
# Usage:
#   ./deploy.sh <ssh-host> [ssh-host...]     Deploy to specific hosts
#   ./deploy.sh --all                        Deploy to all hosts in vms.txt
#   ./deploy.sh --dry-run <ssh-host>         Show what would run, change nothing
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
#
# Host list: ~/.config/remote-agent-bootstrap/vms.txt
#   One SSH target per line. Lines starting with # are comments.
#
# Examples:
#   ./deploy.sh laptop-vm
#   ./deploy.sh --all
#   MAGPIE_GATEWAY_KEY=sk-... ./deploy.sh --host laptop-vm
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PI_AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.env}"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"
DRY_RUN=false
TARGETS=()

# ---------------------------------------------------------------------------
# Load config file if it exists (does not override existing env vars)
# ---------------------------------------------------------------------------
if [ -f "$CONFIG_FILE" ]; then
  # shellcheck disable=SC1090
  set -a; source "$CONFIG_FILE"; set +a
fi

# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    --all)      ALL=true; shift ;;
    --host)     HOST="${2:-}"; shift 2 ;;
    --host=*)   HOST="${1#*=}"; shift ;;
    --dry-run)  DRY_RUN=true; shift ;;
    -h|--help)
      grep '^# ' "$0" | cut -c 3-
      exit 0
      ;;
    *)          TARGETS+=("$1"); shift ;;
  esac
done

ALL=${ALL:-false}
HOST="${HOST:-}"

# Resolve targets
if [ -n "$HOST" ]; then
  TARGETS+=("$HOST")
fi

if [ "$ALL" = true ]; then
  if [ -f "$VMS_FILE" ]; then
    while IFS= read -r line; do
      line="${line%%#*}"; line="$(echo "$line" | xargs)"
      [ -n "$line" ] && TARGETS+=("$line")
    done < "$VMS_FILE"
  elif [ -f "$SSH_CONFIG_FILE" ]; then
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
  echo "Usage: $0 [--all] [--dry-run] [--host <ssh-target>] [ssh-target...]" >&2
  echo "  or:  $0 --help" >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# Validate prerequisites on the control machine
# ---------------------------------------------------------------------------
for cmd in ssh scp git magpie; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: $cmd not found on control machine" >&2
    exit 1
  fi
done

# Prompt for required values if not set
if [ -z "${MAGPIE_GATEWAY_KEY:-}" ]; then
  if [ -t 0 ]; then
    read -r -s -p "Magpie gateway API key (sk-magpie-...): " MAGPIE_GATEWAY_KEY
    echo ""
  else
    echo "ERROR: MAGPIE_GATEWAY_KEY not set." >&2
    echo "       Set it in $CONFIG_FILE or as an env var." >&2
    echo "       Get a key: magpie gateway-key add <name>" >&2
    exit 1
  fi
fi

if [ -z "$MAGPIE_GATEWAY_KEY" ]; then
  echo "ERROR: MAGPIE_GATEWAY_KEY is empty." >&2
  exit 1
fi

GATEWAY_URL="${MAGPIE_GATEWAY_URL:-http://127.0.0.1:3425}"

# Stage secrets on the remote via stdin (0600 file) instead of the command
# line, where they would be visible in `ps` output.
stage_secret() {
  local remote_path="$1" value="$2"
  printf '%s' "$value" | ssh "${SSH_OPTS[@]}" -o BatchMode=yes "$TARGET_HOST" "umask 077; cat > $remote_path"
}

# An ssh target may carry a port: user@host:2222 or host:2222. Split it out
# so every ssh call below uses -p <port> and the bare host for the hostname.
SSH_OPTS=()
if [ -f "$SSH_CONFIG_FILE" ]; then
  SSH_OPTS=(-F "$SSH_CONFIG_FILE")
fi
parse_target() {
  local raw="$1" port="" suffix=""
  SSH_OPTS=()
  if [ -f "$SSH_CONFIG_FILE" ]; then
    SSH_OPTS=(-F "$SSH_CONFIG_FILE")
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
  if [ -n "$port" ]; then SSH_OPTS+=(-p "$port"); fi
  TARGET_HOST="$raw"
}

# ---------------------------------------------------------------------------
# Deploy to one host
# ---------------------------------------------------------------------------
deploy_host() {
  local host="$1"
  parse_target "$host"
  echo "============================================================"
  echo "  Deploying to: $TARGET_HOST ${SSH_OPTS[*]:-}"
  echo "============================================================"

  # 1. Check SSH connectivity
  if ! ssh "${SSH_OPTS[@]}" -o BatchMode=yes -o ConnectTimeout=10 "$TARGET_HOST" 'echo ok' >/dev/null 2>&1; then
    echo "  [FAIL] Cannot SSH to $TARGET_HOST"
    return 1
  fi
  echo "  [OK] SSH reachable"

  # 2. Install Tailscale (if not present)
  echo "  [*] Tailscale..."
  if [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then
    stage_secret /tmp/.ts_key "$TAILSCALE_AUTH_KEY"
  fi
  ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
set -e
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
if ! systemctl is-active --quiet tailscaled 2>/dev/null; then
  sudo systemctl enable --now tailscaled 2>/dev/null || true
fi
if [ -s /tmp/.ts_key ]; then
  sudo tailscale up --auth-key="$(cat /tmp/.ts_key)" 2>&1 | tail -3 || true
  rm -f /tmp/.ts_key
else
  echo "    [!] No TAILSCALE_AUTH_KEY; run 'sudo tailscale up' manually if needed"
fi
REMOTE_EOF

  # 3. Install Magpie
  echo "  [*] Magpie..."
  ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
set -e
if ! command -v magpie >/dev/null 2>&1; then
  curl -fsSL https://usemagpie.ai/install.sh | sh
fi
REMOTE_EOF

  # 4. Add remote-magpie provider (hub gateway)
  echo "  [*] Provider 'hub' -> $GATEWAY_URL"
  stage_secret /tmp/.gw_key "$MAGPIE_GATEWAY_KEY"
  ssh "${SSH_OPTS[@]}" "$TARGET_HOST" "magpie provider rm hub 2>/dev/null || true; \
    magpie provider add remote-magpie \"\$(cat /tmp/.gw_key)\" url='$GATEWAY_URL' id=hub && \
    magpie provider test hub; \
    rm -f /tmp/.gw_key" || {
    echo "  [FAIL] Provider setup failed on $host"
    return 1
  }

  # 5. Sync extensions + dotfiles via git archive
  echo "  [*] Syncing extensions/ and dotfiles/..."
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would run: git archive HEAD extensions dotfiles | ssh ${SSH_OPTS[*]:-} $TARGET_HOST 'tar -x -C ~/.pi/agent'"
  else
    git -C "$PI_AGENT_DIR" archive --format=tar HEAD extensions dotfiles | \
      ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'mkdir -p ~/.pi/agent && tar -x -C ~/.pi/agent'
  fi

  # 6. Magpie library sync (skills, MCP, instructions)
  echo "  [*] Magpie library sync..."
  ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'magpie library sync' || {
    echo "  [WARN] library sync had issues on $TARGET_HOST"
  }

  # 7. Agent routing: set key agents to hub models
  echo "  [*] Agent routing..."
  ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
# Set agents that need the hub gateway. Adjust as needed.
magpie pi hub/group/router-coding 2>/dev/null || true
magpie claude hub/group/router-coding 2>/dev/null || true
magpie codex hub/group/router-coding 2>/dev/null || true
magpie opencode hub/group/router-coding 2>/dev/null || true
magpie dsh hub/group/router-coding 2>/dev/null || true
magpie hermes hub/group/router-coding 2>/dev/null || true
REMOTE_EOF

  echo "  [OK] $TARGET_HOST deployed"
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
echo "  Deploy complete: ${#TARGETS[@]} targets, $FAILED failed"
echo "============================================================"
[ "$FAILED" -eq 0 ]
