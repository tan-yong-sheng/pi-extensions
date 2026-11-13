#!/usr/bin/env bash
# t3-pair.sh — Mint T3 Code pairing tokens on remote hosts and print the
# commands the operator runs on their own machine to complete the link.
#
# Runs on the CONTROL machine and drives each REMOTE over its transport.
#
# Pairing is two-sided:
#   1. The remote mints a short-lived pairing token (`t3 pair`).
#   2. The operator's machine consumes it (`t3 environment link <url>
#      --pairing-code <token>`).
#
# This script does step 1 remotely and prints step 2. It never runs the link
# itself, because the linking machine is by definition the machine the
# operator is sitting at, which we may not have shell access to.
#
# Tailscale mode is the default: `t3 pair --tailscale` publishes the endpoint
# over Tailscale Serve HTTPS and mints the token against that URL. The
# LAN/localhost URL is deliberately not used — it is unreachable from the
# operator's machine across networks.
#
# Usage:
#   ./t3-pair.sh                       Pair every configured host
#   ./t3-pair.sh instabox-1            Pair one host
#   ./t3-pair.sh instabox:dev-box      Pair one provider target
#   ./t3-pair.sh --ttl 30m             Longer token lifetime
#   ./t3-pair.sh --no-tailscale        Mint a LAN URL instead (rarely reachable)
#   ./t3-pair.sh --dry-run             Print what would happen, change nothing
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config or vms.txt
#   Override: SSH_CONFIG_FILE=... VMS_FILE=... ./t3-pair.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/transport.sh
source "$DIR/lib/transport.sh"
# shellcheck source=lib/ssh.sh
source "$DIR/lib/ssh.sh"
# shellcheck source=lib/instabox.sh
source "$DIR/lib/instabox.sh"
# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.env}"
VMS_FILE="${VMS_FILE:-$CONFIG_DIR/vms.txt}"

TTL="15m"
ACCESS="full-access"
LABEL=""
DRY_RUN=false
USE_TAILSCALE=true
TARGETS=()

# ---------------------------------------------------------------------------
# Load config file if it exists (does not override existing env vars).
# INSTABOX_API_KEY lives here, and instabox: targets need it.
# ---------------------------------------------------------------------------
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

while [ $# -gt 0 ]; do
  case "$1" in
    --host)            TARGETS+=("${2:-}"); shift 2 ;;
    --host=*)          TARGETS+=("${1#*=}"); shift ;;
    --ttl)             TTL="${2:-}"; shift 2 ;;
    --ttl=*)           TTL="${1#*=}"; shift ;;
    --access)          ACCESS="${2:-}"; shift 2 ;;
    --access=*)        ACCESS="${1#*=}"; shift ;;
    --label)           LABEL="${2:-}"; shift 2 ;;
    --label=*)         LABEL="${1#*=}"; shift ;;
    --no-tailscale)    USE_TAILSCALE=false; shift ;;
    --tailscale)       USE_TAILSCALE=true; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    -h|--help)         usage; exit 0 ;;
    --)                shift; TARGETS+=("$@"); break ;;
    -*)                echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
    *)                 TARGETS+=("$1"); shift ;;
  esac
done

# ---------------------------------------------------------------------------
# Resolve targets: explicit hosts win, otherwise every configured host.
# ---------------------------------------------------------------------------
load_targets() {
  if [ ${#TARGETS[@]} -ne 0 ]; then
    return
  fi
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
    echo "No targets. Create $SSH_CONFIG_FILE, $VMS_FILE, or pass hosts as arguments." >&2
    exit 1
  fi
}

load_targets
if [ ${#TARGETS[@]} -eq 0 ]; then
  echo "No targets configured." >&2
  exit 1
fi

# The access mode is echoed into a command the operator copies into a shell.
# Restrict it to the values `t3 environment link` accepts so a crafted value
# cannot become shell syntax.
case "$ACCESS" in
  read-only|approval-required|auto-accept-edits|auto|full-access) ;;
  *)
    echo "Invalid --access '$ACCESS'." >&2
    echo "Expected one of: read-only, approval-required, auto-accept-edits, auto, full-access" >&2
    exit 1
    ;;
esac

# TTL is interpolated into a remote command line. Restrict it to a duration
# shape so a crafted value cannot become shell syntax.
if ! [[ "$TTL" =~ ^[0-9]+(s|m|h|d)$ ]]; then
  echo "Invalid --ttl '$TTL'. Expected a duration like 15m, 1h, 30s." >&2
  exit 1
fi


if [ -z "$LABEL" ]; then
  LABEL="from-$(hostname -s 2>/dev/null || echo control)"
fi

echo "============================================================"
echo "  T3 ENVIRONMENT PAIRING (remote preparation)"
echo "============================================================"
echo "  Targets     : ${#TARGETS[@]} (${TARGETS[*]})"
echo "  Token TTL   : $TTL"
echo "  Access mode : $ACCESS"
echo "  Label       : $LABEL"
if [ "$USE_TAILSCALE" = true ]; then
  echo "  Transport   : Tailscale Serve HTTPS"
else
  echo "  Transport   : LAN/localhost URL (not reachable off-host)"
fi
echo ""

if [ "$DRY_RUN" = true ]; then
  for host in "${TARGETS[@]}"; do
  DISPLAY_HOST="$host"
  echo "[dry-run] $DISPLAY_HOST: ensure 't3 serve' active, mint token, print link command."
  done
  exit 0
fi

# ---------------------------------------------------------------------------
# For each host: ensure t3 serve is up, mint the token, print the link command.
# ---------------------------------------------------------------------------
PAIR_FAILED=0
PAIR_OK=0

for host in "${TARGETS[@]}"; do
  TARGET="$host"
  DISPLAY_HOST="$host"

  echo "------------------------------------------------------------"
  echo "  Target: $DISPLAY_HOST"
  echo "------------------------------------------------------------"

  # 1. Ensure the remote's T3 server is running.
  SERVE_STATE="$(transport_run "$TARGET" '
    export PATH="$HOME/.local/bin:$PATH"
    if ! command -v t3 >/dev/null 2>&1; then echo "NO_T3"; exit 0; fi
    if systemctl --user is-active --quiet t3code 2>/dev/null; then echo "ACTIVE"; exit 0; fi
    if pgrep -f "t3 serve" >/dev/null 2>&1; then echo "ACTIVE"; exit 0; fi
    echo "INACTIVE"
  ' 2>/dev/null || echo "UNREACHABLE")"

  case "$SERVE_STATE" in
    ACTIVE)
      echo "  t3 serve is active."
      ;;
    INACTIVE)
      echo "  t3 serve is inactive — starting it..."
      if transport_run "$TARGET" \
        'systemctl --user start t3code 2>/dev/null || true; sleep 2; systemctl --user is-active t3code 2>/dev/null || pgrep -f "t3 serve" >/dev/null 2>&1 && echo ACTIVE || echo INACTIVE' \
        2>/dev/null | grep -q ACTIVE; then
        echo "  [WARN] could not confirm t3 serve started on $DISPLAY_HOST; trying the token anyway."
      fi
      ;;
    NO_T3)
      echo "  [SKIP] t3 is not installed on $DISPLAY_HOST. Deploy with T3 enabled first."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
    *)
      echo "  [SKIP] cannot reach $DISPLAY_HOST."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
  esac

  # 2. Mint the pairing token on the remote and capture its output.
  PAIR_CMD="t3 pair"
  if [ "$USE_TAILSCALE" = true ]; then
    PAIR_CMD="$PAIR_CMD --tailscale"
  fi

  REMOTE_OUT="$(transport_run "$TARGET" "
    export PATH=\"\$HOME/.local/bin:\$PATH\"
    timeout 90 $PAIR_CMD --ttl $(printf '%q' "$TTL") --label $(printf '%q' "$LABEL") 2>&1
  " 2>&1 || true)"

  TOKEN="$(printf '%s\n' "$REMOTE_OUT" | awk -F': ' '/^[[:space:]]*Token:/ {print $2}' | tail -1 | tr -d '[:space:]')"
  PAIR_URL="$(printf '%s\n' "$REMOTE_OUT" | awk -F': ' '/^[[:space:]]*Pairing URL:/ {print $2}' | tail -1 | tr -d '[:space:]')"
  EXPIRES="$(printf '%s\n' "$REMOTE_OUT" | awk -F': ' '/^[[:space:]]*Expires:/ {print $2}' | tail -1 | tr -d '[:space:]')"

  if [ -z "$TOKEN" ]; then
    echo "  [FAIL] could not parse a pairing token from the remote output."
    echo "  Remote output follows:"
    printf '%s\n' "$REMOTE_OUT" | sed 's/^/    /'
    PAIR_FAILED=$((PAIR_FAILED + 1))
    continue
  fi

  # The link URL is the environment's base URL (the /pair#token= fragment is
  # only used by the browser/app flow); t3 environment link takes the base.
  BASE_URL="$(printf '%s' "$PAIR_URL" | sed 's|/pair#.*||')"

  # Guard: in Tailscale mode the URL must be the tailnet HTTPS endpoint, not
  # the LAN/localhost address. A plain http:// URL would send credentials in
  # clear and be unreachable from the operator's machine.
  if [ "$USE_TAILSCALE" = true ]; then
    case "$BASE_URL" in
      https://*.ts.net/*|https://*.ts.net) : ;;
      *)
        echo "  [FAIL] expected a Tailscale HTTPS URL, got: ${BASE_URL:-<empty>}"
        echo "         Ensure 't3 pair --tailscale' ran and Tailscale Serve is provisioned."
        PAIR_FAILED=$((PAIR_FAILED + 1))
        continue
        ;;
    esac
  fi

  echo "  Environment URL : ${BASE_URL:-<empty>}"
  echo "  Pairing code    : $TOKEN"
  [ -n "$EXPIRES" ] && echo "  Expires         : $EXPIRES"
  echo ""
  echo "  Run this on YOUR machine to link:"
  echo ""
  printf "    t3 environment link %s --pairing-code %s --access %s\n" \
    "$(printf '%q' "$BASE_URL")" "$(printf '%q' "$TOKEN")" "$(printf '%q' "$ACCESS")"
  echo ""
  PAIR_OK=$((PAIR_OK + 1))
done

echo "============================================================"
echo "  $PAIR_OK paired, $PAIR_FAILED failed, ${#TARGETS[@]} total"
echo "  Verify with: t3 environment list"
echo "============================================================"

[ "$PAIR_FAILED" -gt 0 ] && exit 1
exit 0
