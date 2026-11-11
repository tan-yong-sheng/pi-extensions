#!/usr/bin/env bash
# t3-pair.sh — Prepare a remote T3 Code environment for pairing and print the
# commands the operator runs on their own machine to complete the link.
#
# Runs on the CONTROL machine and drives the REMOTE over SSH.
#
# Pairing is two-sided:
#   1. The remote mints a short-lived pairing token (`t3 pair`).
#   2. The operator's machine consumes it (`t3 environment link <url> --pairing-code <token>`).
#
# This script does step 1 remotely and prints step 2. It never runs the link
# itself, because the linking machine is by definition the machine the operator
# is sitting at, which we may not have shell access to.
#
# See docs/decisions/ADR-008-t3-environment-pairing.md
#
# Usage:
#   ./t3-pair.sh [--host <alias>] [--ttl <duration>] [--access <mode>]
#                 [--label <text>] [--dry-run]
#
# Options:
#   --host <alias>    Remote SSH target (default: first entry in vms.txt)
#   --ttl <duration>  Pairing token lifetime, e.g. 10m, 1h (default: 15m)
#   --access <mode>   Access level for the link command (default: full-access)
#   --label <text>    Label shown in the remote's connections list
#   --dry-run         Print what would happen without touching the remote
#   -h, --help        Show this help
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VMS_FILE="$DIR/vms.txt"

# Bounded so an unreachable host or a stalled remote command cannot leave the
# pairing session hanging forever.
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=3)

TTL="15m"
ACCESS="full-access"
LABEL=""
DRY_RUN=false
HOST=""

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="${2:-}"; shift 2 ;;
    --host=*) HOST="${1#*=}"; shift ;;
    --ttl) TTL="${2:-}"; shift 2 ;;
    --ttl=*) TTL="${1#*=}"; shift ;;
    --access) ACCESS="${2:-}"; shift 2 ;;
    --access=*) ACCESS="${1#*=}"; shift ;;
    --label) LABEL="${2:-}"; shift 2 ;;
    --label=*) LABEL="${1#*=}"; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help)
      grep '^# ' "$0" | cut -c 3-
      exit 0
      ;;
    *) echo "[!] Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [ -z "$HOST" ]; then
  if [ -f "$VMS_FILE" ]; then
    HOST="$(grep -vE '^\s*(#|$)' "$VMS_FILE" | head -1)"
  fi
fi
if [ -z "$HOST" ]; then
  echo "[!] No target host. Use --host <alias> or add one to vms.txt." >&2
  exit 1
fi

# The host goes to ssh as a bare argument and into the saved filename below.
# Reject anything that is not a host spec: a leading '-' would be parsed by ssh
# as an option, and path separators or quotes would corrupt the output path.
# A port suffix is not accepted either: ssh reads "host:port" as a hostname,
# so ports belong in ~/.ssh/config.
if [[ ! "$HOST" =~ ^[A-Za-z0-9][A-Za-z0-9._@-]*$ ]]; then
  echo "[!] Invalid host '$HOST'." >&2
  echo "    Expected a host or user@host (use ~/.ssh/config for ports)." >&2
  exit 1
fi

# The access mode is echoed into a command the operator copies into a shell.
# Restrict it to the values `t3 environment link` accepts so a crafted value
# cannot become shell syntax.
case "$ACCESS" in
  read-only|approval-required|auto-accept-edits|auto|full-access) ;;
  *)
    echo "[!] Invalid --access '$ACCESS'." >&2
    echo "    Expected one of: read-only, approval-required, auto-accept-edits, auto, full-access" >&2
    exit 1
    ;;
esac

if [ -z "$LABEL" ]; then
  LABEL="from-$(hostname -s 2>/dev/null || echo control)"
fi

echo "=========================================================="
echo "            T3 ENVIRONMENT PAIRING (remote preparation)"
echo "=========================================================="
echo "  Remote host : $HOST"
echo "  Token TTL   : $TTL"
echo "  Access mode : $ACCESS"
echo "  Label       : $LABEL"
echo "  Transport   : Tailscale Serve HTTPS"
echo ""

if [ "$DRY_RUN" = true ]; then
  echo "[dry-run] Would ensure 't3 serve' is running on $HOST."
  echo "[dry-run] Would publish the T3 endpoint over Tailscale Serve HTTPS on $HOST."
  echo "[dry-run] Would mint a pairing token on $HOST and print the link command."
  exit 0
fi

# ---------------------------------------------------------------------------
# 1. Ensure the remote's T3 server is running.
# ---------------------------------------------------------------------------
echo "[1/3] Checking t3 serve on $HOST..."
SERVE_STATE="$(ssh -n "${SSH_OPTS[@]}" "$HOST" '
  export PATH="$HOME/.local/bin:$PATH"
  if ! command -v t3 >/dev/null 2>&1; then echo "NO_T3"; exit 0; fi
  if systemctl --user is-active --quiet t3code 2>/dev/null; then echo "ACTIVE"; else echo "INACTIVE"; fi
' 2>/dev/null || echo "UNREACHABLE")"

case "$SERVE_STATE" in
  ACTIVE)
    echo "      t3 serve is active."
    ;;
  INACTIVE)
    echo "      t3 serve is inactive — starting it..."
    ssh -n "${SSH_OPTS[@]}" "$HOST" 'systemctl --user start t3code && sleep 2 && systemctl --user is-active t3code'
    ;;
  NO_T3)
    echo "[!] t3 is not installed on $HOST. Run the bootstrap with --t3 first." >&2
    exit 1
    ;;
  *)
    echo "[!] Cannot reach $HOST over SSH." >&2
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# 2. Publish over Tailscale Serve HTTPS.
#
# `t3 pair --tailscale` publishes the endpoint over the tailnet HTTPS URL and
# mints the token against that URL. The LAN/localhost URL is deliberately not
# used: the pairing URL must be the tailnet HTTPS endpoint.
# ---------------------------------------------------------------------------
echo "[2/3] Publishing T3 over Tailscale Serve HTTPS..."
PAIR_CMD="t3 pair --tailscale"

# ---------------------------------------------------------------------------
# 3. Mint the pairing token and print the operator's link command.
# ---------------------------------------------------------------------------
echo "[3/3] Minting pairing token on $HOST (TTL $TTL)..."
echo ""

REMOTE_OUT="$(ssh -n "${SSH_OPTS[@]}" "$HOST" "
  export PATH=\"\$HOME/.local/bin:\$PATH\"
  timeout 60 $PAIR_CMD --ttl $(printf '%q' "$TTL") --label $(printf '%q' "$LABEL") 2>&1
" 2>&1 || true)"

# Print the full remote output including its native QR code.
echo "----------------------------------------------------------"
echo "  Remote Pairing Output (includes QR code for mobile/camera):"
echo "----------------------------------------------------------"
echo "$REMOTE_OUT"
echo "----------------------------------------------------------"
echo ""

TOKEN="$(echo "$REMOTE_OUT" | awk -F': ' '/^[[:space:]]*Token:/ {print $2}' | tail -1 | tr -d '[:space:]')"
PAIR_URL="$(echo "$REMOTE_OUT" | awk -F': ' '/^[[:space:]]*Pairing URL:/ {print $2}' | tail -1 | tr -d '[:space:]')"
EXPIRES="$(echo "$REMOTE_OUT" | awk -F': ' '/^[[:space:]]*Expires:/ {print $2}' | tail -1 | tr -d '[:space:]')"

if [ -z "$TOKEN" ]; then
  echo "[!] Could not parse a pairing token from the remote output." >&2
  echo "    Raw output follows:" >&2
  echo "$REMOTE_OUT" >&2
  exit 1
fi

# The link URL is the environment's base URL (the /pair#token= fragment is
# only used by the browser/app flow); t3 environment link takes the base.
BASE_URL="$(echo "$PAIR_URL" | sed 's|/pair#.*||')"

# Guard: the environment URL must be the tailnet HTTPS endpoint, not the
# LAN/localhost address. A plain http:// URL would send credentials in clear.
case "$BASE_URL" in
  https://*.ts.net/*|https://*.ts.net) : ;;
  *)
    echo "[!] Expected a Tailscale HTTPS URL, got: ${BASE_URL:-<empty>}" >&2
    echo "    Ensure 't3 pair --tailscale' ran and Tailscale Serve is provisioned." >&2
    exit 1
    ;;
esac

echo "=========================================================="
echo "  PAIRING READY — run these on YOUR machine"
echo "=========================================================="
echo ""
echo "  Remote environment : $HOST"
if [ -n "$BASE_URL" ]; then
  echo "  Environment URL    : $BASE_URL"
fi
echo "  Pairing code       : $TOKEN"
if [ -n "$EXPIRES" ]; then
  echo "  Expires            : $EXPIRES"
fi
echo ""
echo "  1) Link it from the machine you want to drive it from:"
echo ""
# Quote every value that lands in the copy-paste command: the token and URL
# come from remote output, and a metacharacter there would run on the
# operator's machine when the line is pasted.
echo "     t3 environment link $(printf '%q' "$BASE_URL") \\"
echo "       --pairing-code $(printf '%q' "$TOKEN") \\"
echo "       --access $(printf '%q' "$ACCESS")"
echo ""
echo "  2) Confirm the link:"
echo ""
echo "     t3 environment list"
echo ""
echo "  The pairing code expires at the time above. Re-run this script"
echo "  for a fresh code if it has lapsed."
echo "=========================================================="

# ---------------------------------------------------------------------------
# 4. Save pairing details to ~/Downloads so they are never lost.
# ---------------------------------------------------------------------------
DOWNLOADS_DIR="$HOME/Downloads"
mkdir -p "$DOWNLOADS_DIR"

TIMESTAMP="$(date +'%Y%m%d-%H%M%S')"
# The file holds a live pairing code. mktemp creates it exclusively with 0600,
# so a pre-existing permissive file (or a symlink) at a predictable path cannot
# capture the credential.
SAVE_FILE="$(mktemp "$DOWNLOADS_DIR/t3-pair-${HOST}-${TIMESTAMP}.XXXXXX.txt")"

cat <<EOF > "$SAVE_FILE"
==========================================================
             T3 CODE PAIRING CREDENTIALS
==========================================================
Host            : $HOST
Environment URL : $BASE_URL
Pairing URL     : $PAIR_URL
Pairing Code    : $TOKEN
Expires         : $EXPIRES
Access Level    : $ACCESS
Label           : $LABEL
Generated At    : $(date -u +'%Y-%m-%dT%H:%M:%SZ')

--- LINK COMMAND ---
t3 environment link $BASE_URL \\
  --pairing-code $TOKEN \\
  --access $ACCESS

--- VERIFY COMMAND ---
t3 environment list

--- FULL REMOTE OUTPUT (including terminal QR code) ---
$REMOTE_OUT
==========================================================
EOF

echo ""
echo "[+] Saved pairing details to: $SAVE_FILE"
