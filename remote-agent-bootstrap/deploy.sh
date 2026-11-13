#!/usr/bin/env bash
# deploy.sh — Bootstrap a remote host with Magpie + Pi agent + fleet extensions.
#
# Runs on the CONTROL machine. Deploys to one or more SSH targets.
# Uses Magpie's native commands instead of re-implementing them:
#   - magpie provider add remote-magpie  (gateway provider)
#   - magpie daemon install --web         (Magpie web daemon)
#   - magpie library sync                 (skills, MCP, instructions; opt-in)
#   - git archive                         (extensions/, dotfiles/)
#
# Usage:
#   ./deploy.sh <ssh-host> [ssh-host...]     Deploy to specific hosts
#   ./deploy.sh                             Deploy to all hosts (vms.txt or ssh_config)
#   ./deploy.sh --dry-run <ssh-host>         Show what would run, change nothing
#   ./deploy.sh --no-t3                      Skip the T3 Code install
#   ./deploy.sh --no-magpie-daemon           Skip the Magpie web daemon
#   ./deploy.sh --library                    Also run magpie library sync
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
# Host list: ~/.config/remote-agent-bootstrap/ssh_config (Host names) or vms.txt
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
DO_T3=true
DO_MAGPIE_DAEMON=true
DO_LIBRARY=false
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
    --all)             ALL=true; shift ;;
    --host)            HOST="${2:-}"; shift 2 ;;
    --host=*)          HOST="${1#*=}"; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    --no-t3)           DO_T3=false; shift ;;
    --no-magpie-daemon) DO_MAGPIE_DAEMON=false; shift ;;
    --library)         DO_LIBRARY=true; shift ;;
    -h|--help)
      grep '^# ' "$0" | cut -c 3-
      exit 0
      ;;
    *)                 TARGETS+=("$1"); shift ;;
  esac
done

ALL=false
HOST="${HOST:-}"

# Resolve targets
if [ -n "$HOST" ]; then
  TARGETS+=("$HOST")
fi

# With no explicit host, default to every configured host.
if [ ${#TARGETS[@]} -eq 0 ]; then
  ALL=true
fi

if [ "$ALL" = true ]; then
  if [ -r "$VMS_FILE" ]; then
    while IFS= read -r line; do
      line="${line%%#*}"; line="$(echo "$line" | xargs)"
      [ -n "$line" ] && TARGETS+=("$line")
    done < "$VMS_FILE"
  elif [ -r "$SSH_CONFIG_FILE" ]; then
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
  echo "Usage: $0 [--all] [--dry-run] [--host <ssh-target>] [--no-t3] [--no-magpie-daemon] [--library] [ssh-host...]" >&2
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
    read -r -s -p "Magpie gateway API key (sk-...): " MAGPIE_GATEWAY_KEY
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
# The Magpie web daemon is bound to localhost unless --lan is given. The
# fleet reaches it over Tailscale, so --lan is the default here.
MAGPIE_DAEMON_FLAGS="${MAGPIE_DAEMON_FLAGS:---web --lan}"

# Stage secrets on the remote via stdin (0600 file) instead of the command
# line, where they would be visible in `ps` output.
stage_secret() {
  local remote_path="$1" value="$2"
  printf '%s' "$value" | ssh "${SSH_OPTS[@]}" -o BatchMode=yes "$TARGET_HOST" "umask 077; cat > $remote_path"
}

# An ssh target may carry a port: user@host:2222 or host:2222. Split it out
# so every ssh call below uses -p <port> and the bare host for the hostname.
SSH_OPTS=()
if [ -r "$SSH_CONFIG_FILE" ]; then
  SSH_OPTS=(-F "$SSH_CONFIG_FILE")
fi
parse_target() {
  local raw="$1" port="" suffix=""
  SSH_OPTS=()
  if [ -r "$SSH_CONFIG_FILE" ]; then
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
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would install tailscale, enable tailscaled, and 'tailscale up' with TAILSCALE_AUTH_KEY"
  else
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
  # tailscale up echoes its own invocation, including --auth-key. Redact it
  # so the secret never reaches the deploy log.
  sudo tailscale up --auth-key="$(cat /tmp/.ts_key)" 2>&1 \
    | sed -E 's/--auth-key=[^ ]*/--auth-key=***REDACTED***/g' | tail -3 || true
  rm -f /tmp/.ts_key
else
  echo "    [!] No TAILSCALE_AUTH_KEY; run 'sudo tailscale up' manually if needed"
fi
REMOTE_EOF
  fi

  # 3. Install Magpie
  echo "  [*] Magpie..."
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would install the magpie binary (--tui) if missing"
  else
    ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
if ! command -v magpie >/dev/null 2>&1; then
  curl -fsSL https://usemagpie.ai/install.sh | sh -s -- --tui
  export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
fi
command -v magpie >/dev/null 2>&1 || { echo "    [FAIL] magpie not on PATH after install"; exit 1; }
magpie --version 2>/dev/null | head -1 || true
REMOTE_EOF
  fi

  # 4. Magpie web daemon (systemd --user service)
  if [ "$DO_MAGPIE_DAEMON" = true ]; then
    echo "  [*] Magpie web daemon..."
    if [ "$DRY_RUN" = true ]; then
      echo "    [dry-run] would run 'magpie daemon install $MAGPIE_DAEMON_FLAGS' and restart it"
    else
      ssh "${SSH_OPTS[@]}" "$TARGET_HOST" "bash -s -- '$MAGPIE_DAEMON_FLAGS'" <<'REMOTE_EOF'
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
FLAGS="${1:---web --lan}"
sudo loginctl enable-linger "$USER" 2>/dev/null || true
magpie daemon install $FLAGS 2>&1 | tail -3 || true
magpie daemon restart 2>&1 | tail -3 || true
magpie daemon status 2>&1 | tail -5 || true
REMOTE_EOF
    fi
  else
    echo "  [skip] Magpie web daemon (--no-magpie-daemon)"
  fi

  # 5. Add remote-magpie provider (hub gateway)
  echo "  [*] Provider 'hub' -> $GATEWAY_URL"
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would add provider 'hub' (key from MAGPIE_GATEWAY_KEY) and run 'magpie provider test hub'"
  else
    stage_secret /tmp/.gw_key "$MAGPIE_GATEWAY_KEY"
    ssh "${SSH_OPTS[@]}" "$TARGET_HOST" "bash -s -- '$GATEWAY_URL'" <<'REMOTE_EOF'
set -e
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
GATEWAY_URL="${1:?gateway url required}"
magpie provider rm hub 2>/dev/null || true
magpie provider add remote-magpie "$(cat /tmp/.gw_key)" url="$GATEWAY_URL" id=hub
rm -f /tmp/.gw_key
magpie provider test hub
REMOTE_EOF
  fi

  # 6. T3 Code (headless CLI + t3 serve user service)
  if [ "$DO_T3" = true ]; then
    echo "  [*] T3 Code..."
    if [ "$DRY_RUN" = true ]; then
      echo "    [dry-run] would install the t3 CLI, enable the t3code systemd user service, and set the tailscale operator"
    else
      ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
set -e
export PATH="$HOME/.local/bin:$PATH"
if ! command -v t3 >/dev/null 2>&1; then
  curl -fsSL https://t3.codes/install.sh | bash
  export PATH="$HOME/.local/bin:$PATH"
fi
if command -v t3 >/dev/null 2>&1; then
  echo "    [OK] t3 installed: $(t3 --version 2>/dev/null | head -1)"
  mkdir -p "$HOME/.config/systemd/user"
  cat <<EOF > "$HOME/.config/systemd/user/t3code.service"
[Unit]
Description=T3 Code Headless Server
After=network.target

[Service]
Type=simple
ExecStart=$HOME/.local/bin/t3 serve --host 0.0.0.0 --port 3773 --lan
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload || true
  systemctl --user enable --now t3code || true
  sudo loginctl enable-linger "$USER" 2>/dev/null || true
  # Tailscale Serve config is denied unless this user is a node operator.
  # `t3 pair --tailscale` calls `tailscale serve` as the user, so grant the
  # operator role once or pairing fails with "serve config denied".
  if command -v tailscale >/dev/null 2>&1; then
    if sudo -n tailscale set --operator="$USER" 2>/dev/null; then
      echo "    [OK] tailscale operator set for $USER"
    else
      echo "    [WARN] could not set tailscale operator; 't3 pair --tailscale' will fail"
    fi
  fi
else
  echo "    [WARN] t3 not on PATH after install; skipping service setup"
fi
REMOTE_EOF
    fi
  else
    echo "  [skip] T3 Code (--no-t3)"
  fi

  # 7. Sync extensions + dotfiles via git archive
  echo "  [*] Syncing extensions/ and dotfiles/..."
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would run: git archive HEAD extensions dotfiles | ssh ${SSH_OPTS[*]:-} $TARGET_HOST 'tar -x -C ~/.pi/agent'"
  else
    git -C "$PI_AGENT_DIR" archive --format=tar HEAD extensions dotfiles | \
      ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'mkdir -p ~/.pi/agent && tar -x -C ~/.pi/agent'
  fi

  # 8. Magpie library sync (opt-in)
  if [ "$DO_LIBRARY" = true ]; then
    echo "  [*] Magpie library sync..."
    if [ "$DRY_RUN" = true ]; then
      echo "    [dry-run] would run 'magpie library sync'"
    else
      ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"; magpie library sync' || {
        echo "  [WARN] library sync had issues on $TARGET_HOST"
      }
    fi
  else
    echo "  [skip] Magpie library sync (pass --library to enable)"
  fi

  # 9. Agent routing: set key agents to hub models
  echo "  [*] Agent routing..."
  if [ "$DRY_RUN" = true ]; then
    echo "    [dry-run] would point pi, claude, codex, opencode, dsh, hermes at hub/group/router-coding"
  else
    ssh "${SSH_OPTS[@]}" "$TARGET_HOST" 'bash -s' <<'REMOTE_EOF'
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"
# Set agents that need the hub gateway. Adjust as needed.
magpie pi hub/group/router-coding 2>/dev/null || true
magpie claude hub/group/router-coding 2>/dev/null || true
magpie codex hub/group/router-coding 2>/dev/null || true
magpie opencode hub/group/router-coding 2>/dev/null || true
magpie dsh hub/group/router-coding 2>/dev/null || true
magpie hermes hub/group/router-coding 2>/dev/null || true
REMOTE_EOF
  fi

  if [ "$DRY_RUN" = true ]; then
    echo "  [OK] $TARGET_HOST dry-run complete (nothing changed)"
  else
    echo "  [OK] $TARGET_HOST deployed"
  fi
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
