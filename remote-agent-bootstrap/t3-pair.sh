#!/usr/bin/env bash
# t3-pair.sh — Mint T3 Code pairing tokens on remote hosts and link them into
# the local T3 Code app.
#
# Runs on the CONTROL machine and drives each REMOTE over its transport.
#
# Pairing is two-sided:
#   1. The remote mints a short-lived pairing token (`t3 pair`).
#   2. This machine consumes it (`t3 environment link <url>
#      --pairing-code <token>`).
#
# This script does both. The local link is what makes the pairing useful: an
# operator who has to copy a command by hand has not finished the setup.
#
# Tailscale is always required. `t3 pair --tailscale` publishes the endpoint
# over Tailscale Serve HTTPS and mints the token against that URL. A LAN or
# loopback URL is not used, because it is unreachable from the operator's
# machine across networks. If the Tailscale Serve endpoint is missing the
# script stops with an explanation rather than minting a URL that will not
# work.
#
# Usage:
#   ./t3-pair.sh                       Pair every configured host
#   ./t3-pair.sh instabox-1            Pair one host
#   ./t3-pair.sh instabox:dev-box      Pair one provider target
#   ./t3-pair.sh --ttl 30m             Longer token lifetime
#   ./t3-pair.sh --no-link             Mint the token, print the link command
#   ./t3-pair.sh --dry-run             Print what would happen, change nothing
#
# Configuration:
#   Host list: ~/.config/remote-agent-bootstrap/ssh_config or vms.txt
#   Override: SSH_CONFIG_FILE=... VMS_FILE=... ./t3-pair.sh
set -uo pipefail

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
DO_LINK=true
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
    --no-link)         DO_LINK=false; shift ;;
    --link)            DO_LINK=true; shift ;;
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

# The access mode is echoed into a command the operator copies into a shell
# and passed to `t3 environment link`. Restrict it to the values the CLI
# accepts so a crafted value cannot become shell syntax.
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

# ---------------------------------------------------------------------------
# Local T3 Code CLI
#
# The same resolution t3-unpair.sh uses: PATH first, then ~/.local/bin/t3.
# ---------------------------------------------------------------------------
T3_CMD=""
if command -v t3 >/dev/null 2>&1; then
  T3_CMD="t3"
elif [ -x "$HOME/.local/bin/t3" ]; then
  T3_CMD="$HOME/.local/bin/t3"
fi

# The CLI can be present but not runnable: a sandbox that denies execution of
# ~/.t3, a file without the execute bit, a broken launcher. `command -v` says
# nothing about that, so ask the CLI itself once.
if [ -n "$T3_CMD" ]; then
  if ! "$T3_CMD" --version >/dev/null 2>&1; then
    echo "WARNING: found '$T3_CMD' but it cannot be run." >&2
    echo "         The local T3 Code CLI is needed to link and unlink." >&2
    T3_CMD=""
  fi
fi

if [ "$DO_LINK" = true ] && [ -z "$T3_CMD" ]; then
  echo "ERROR: no usable local 't3' CLI (looked on PATH and in ~/.local/bin)." >&2
  echo "       Linking needs the T3 Code CLI on this machine." >&2
  echo "       Use --no-link to mint the token and print the link command instead." >&2
  exit 1
fi

echo "============================================================"
echo "  T3 ENVIRONMENT PAIRING"
echo "============================================================"
echo "  Targets     : ${#TARGETS[@]} (${TARGETS[*]})"
echo "  Token TTL   : $TTL"
echo "  Access mode : $ACCESS"
echo "  Label       : $LABEL"
echo "  Transport   : Tailscale Serve HTTPS"
if [ "$DO_LINK" = true ]; then
  echo "  Local link  : yes (t3 environment link)"
else
  echo "  Local link  : no (--no-link; the command is printed instead)"
fi
echo ""

if [ "$DRY_RUN" = true ]; then
  for host in "${TARGETS[@]}"; do
    echo "[dry-run] $host: ensure 't3 serve' active, mint token, link locally."
  done
  exit 0
fi

# ---------------------------------------------------------------------------
# For each host: ensure t3 serve is up, mint the token, link it locally.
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

  # 2. Tailscale must be up and serving, or the URL we are about to mint is
  #    unreachable from this machine.
  #
  #    `tailscale serve status` prints "No serve config" when nothing is
  #    configured and exits 0, so the exit status alone proves nothing: the
  #    output has to be inspected. An empty JSON object is the same signal.
  TS_STATE="$(transport_run "$TARGET" '
    export PATH="$HOME/.local/bin:$PATH"
    if ! command -v tailscale >/dev/null 2>&1; then echo "NO_TAILSCALE"; exit 0; fi
    if ! tailscale status >/dev/null 2>&1; then echo "LOGGED_OUT"; exit 0; fi
    SERVE_JSON="$(tailscale serve status --json 2>/dev/null || true)"
    if [ -z "$SERVE_JSON" ]; then echo "NO_SERVE"; exit 0; fi
    case "$SERVE_JSON" in
      "{}"|"null"|"[]") echo "NO_SERVE"; exit 0 ;;
    esac
    echo "SERVING"
  ' 2>/dev/null || echo "UNREACHABLE")"

  case "$TS_STATE" in
    SERVING)
      echo "  Tailscale Serve is configured."
      ;;
    NO_TAILSCALE)
      echo "  [FAIL] Tailscale is not installed on $DISPLAY_HOST."
      echo "         Tailscale is required for pairing: it is the only way the"
      echo "         operator's machine can reach the remote. Deploy with"
      echo "         Tailscale enabled first."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
    LOGGED_OUT)
      echo "  [FAIL] Tailscale is logged out on $DISPLAY_HOST."
      echo "         Run 'sudo tailscale up' there, then pair again."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
    NO_SERVE)
      echo "  [FAIL] no Tailscale Serve endpoint on $DISPLAY_HOST."
      echo "         Pairing publishes the T3 server over Tailscale Serve HTTPS;"
      echo "         without it the only URL available is a loopback address that"
      echo "         this machine cannot reach."
      echo "         Run 't3 pair --tailscale' on $DISPLAY_HOST once, then pair again."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
    *)
      echo "  [FAIL] cannot check Tailscale on $DISPLAY_HOST."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
  esac

  # 3. Mint the pairing token on the remote and capture its output.
  #
  #    --tailscale is not optional: it is what makes the endpoint reachable
  #    and what puts a Tailscale HTTPS URL in the output.
  REMOTE_OUT="$(transport_run "$TARGET" "
    export PATH=\"\$HOME/.local/bin:\$PATH\"
    timeout 90 t3 pair --tailscale --ttl $(printf '%q' "$TTL") --label $(printf '%q' "$LABEL") 2>&1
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

  # Guard: the URL must be the tailnet HTTPS endpoint, not the LAN/localhost
  # address. A plain http:// URL would send credentials in clear and be
  # unreachable from the operator's machine.
  case "$BASE_URL" in
    https://*.ts.net/*|https://*.ts.net) : ;;
    *)
      echo "  [FAIL] expected a Tailscale HTTPS URL, got: ${BASE_URL:-<empty>}"
      echo "         Ensure 't3 pair --tailscale' ran and Tailscale Serve is provisioned."
      PAIR_FAILED=$((PAIR_FAILED + 1))
      continue
      ;;
  esac

  echo "  Environment URL : ${BASE_URL:-<empty>}"
  echo "  Pairing code    : $TOKEN"
  [ -n "$EXPIRES" ] && echo "  Expires         : $EXPIRES"
  echo ""

  if [ "$DO_LINK" = false ]; then
    echo "  Run this on YOUR machine to link:"
    echo ""
    printf "    t3 environment link %s --pairing-code %s --access %s\n" \
      "$(printf '%q' "$BASE_URL")" "$(printf '%q' "$TOKEN")" "$(printf '%q' "$ACCESS")"
    echo ""
    PAIR_OK=$((PAIR_OK + 1))
    continue
  fi

  # 4. Link it on THIS machine.
  #
  #    The link lands in the local T3 Code database, so t3-unpair.sh can find
  #    and drop it later without a separate ledger.
  LINK_CMD=("$T3_CMD" environment link "$BASE_URL" --pairing-code "$TOKEN" --access "$ACCESS")
  if LINK_OUT="$("${LINK_CMD[@]}" 2>&1)"; then
    printf '%s\n' "$LINK_OUT" | grep -avE "^\s*'" | sed 's/^/    /'
    echo "  [OK] Linked $DISPLAY_HOST."
  else
    printf '%s\n' "$LINK_OUT" | grep -avE "^\s*'" | sed 's/^/    /' >&2
    echo "  [FAIL] linking failed on this machine. The pairing code may have"
    echo "         expired or been refused. Link it by hand with:"
    echo ""
    printf "    %s\n" "${LINK_CMD[*]}"
    echo ""
    PAIR_FAILED=$((PAIR_FAILED + 1))
    continue
  fi

  echo "  Unlink it later with: ./t3-unpair.sh --host $DISPLAY_HOST"
  echo ""
  PAIR_OK=$((PAIR_OK + 1))
done

echo "============================================================"
echo "  $PAIR_OK paired, $PAIR_FAILED failed, ${#TARGETS[@]} total"
echo "  Verify with: t3 environment list"
echo "============================================================"

[ "$PAIR_FAILED" -gt 0 ] && exit 1
exit 0
