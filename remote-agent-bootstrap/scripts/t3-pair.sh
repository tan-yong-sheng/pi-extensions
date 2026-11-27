#!/usr/bin/env bash
# t3-pair.sh — mint a T3 pairing token on THIS host.
#
# Run on the TARGET by deploy.sh and t3-pair.sh, via transport_run_script.
# This is the target half of pairing; the control half (consuming the token
# with `t3 environment link`) lives in lib/t3.sh and runs on the operator's
# machine.
#
# What it does here:
#   1. checks `t3 serve` is running (reports SERVE_STATE first, so the
#      caller can tell a dead server from a dead endpoint)
#   2. checks Tailscale is up and its control connection is healthy — a
#      node whose control connection is wedged is not trusted to mint a token
#   3. runs `t3 pair --tailscale` (which creates the serve mapping if needed)
#      and parses Token / Pairing URL / Expires
#
# Output, for the caller to parse:
#   SERVE_STATE: ACTIVE | INACTIVE | NO_T3 | NO_TAILSCALE | LOGGED_OUT | DEGRADED
#   URL<TAB>TOKEN<TAB>EXPIRES      (only when a token was minted)
#   APP<TAB>APP_LINK<TAB>EXPIRES   (only in "both" mode when the app link minted)
#
# MODE (third arg, default "both"):
#   peer  mint only the peer-link token; no second `t3 pair`, no APP row.
#         deploy.sh uses this: the deploy consumes the peer link and never
#         the app credential, so minting it would leave a live secret unused.
#   both  also mint the app-link token (t3-pair.sh default; needed when the
#         operator may want the app's Environments entry).
#
# Exit 0 when a token was minted; non-zero when it was not, with the reason
# on stderr as PAIR_FAIL: <reason>.
#
# Usage: t3-pair.sh [ttl] [label] [peer|both]
set -uo pipefail

TTL="${1:-15m}"
LABEL="${2:-from-control}"
MODE="${3:-both}"

export PATH="$HOME/.local/bin:$PATH"

case "$MODE" in
  peer|both) ;;
  *)
    echo "PAIR_FAIL: invalid mode '$MODE' (expected peer or both)" >&2
    exit 2
    ;;
esac

# The token lifetime is interpolated into a command line by the caller.
# Restrict it here too, at the last hop, so a crafted value cannot become
# shell syntax even if the caller's own guard is bypassed.
if ! [[ "$TTL" =~ ^[0-9]+(s|m|h|d)$ ]]; then
  echo "PAIR_FAIL: invalid ttl '$TTL'" >&2
  exit 2
fi

# --- 1. is the T3 server up? ------------------------------------------------
if ! command -v t3 >/dev/null 2>&1; then
  echo "SERVE_STATE: NO_T3"
  echo "PAIR_FAIL: t3 is not installed" >&2
  exit 3
fi
if systemctl --user is-active --quiet t3code 2>/dev/null || pgrep -f "t3 serve" >/dev/null 2>&1; then
  echo "SERVE_STATE: ACTIVE"
else
  echo "SERVE_STATE: INACTIVE"
  echo "PAIR_FAIL: t3 serve is not running" >&2
  exit 3
fi

# --- 2. is Tailscale up, healthy, and serving? ------------------------------
#
# `tailscale serve status` prints "No serve config" and exits 0 when nothing
# is configured, so the exit status alone proves nothing: the output has to
# be inspected. An empty JSON object is the same signal.
#
# A `tailscale status` that exits 0 is also not health. A wedged tailscaled
# answers status with exit 0 and BackendState=Running while its control
# connection is dead (observed live 2026-11-15 on a sandbox: Self.Online
# false, non-empty Health[], every Serve HTTPS request timing out). A token
# minted on such a node pairs an endpoint the operator cannot reach, so the
# control connection is checked the same way probe.sh checks it: Online
# must be true and Health[] must be empty.
if ! command -v tailscale >/dev/null 2>&1; then
  echo "SERVE_STATE: NO_TAILSCALE"
  echo "PAIR_FAIL: tailscale is not installed" >&2
  exit 4
fi
if ! tailscale status >/dev/null 2>&1; then
  echo "SERVE_STATE: LOGGED_OUT"
  echo "PAIR_FAIL: tailscale is logged out" >&2
  exit 4
fi
#
# python3 is required for this check: without it the gate cannot be
# evaluated, and skipping it would pair against a node whose control
# connection may be dead. There is no silent fallback.
if ! command -v python3 >/dev/null 2>&1; then
  echo "SERVE_STATE: UNKNOWN"
  echo "PAIR_FAIL: python3 is required to verify the tailscale control connection" >&2
  exit 4
fi
TS_WEDGE="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
except Exception as exc:
  print("INVALID_JSON: tailscale status --json did not return valid JSON (%s)" % exc)
  sys.exit(0)
if not isinstance(d, dict):
  print("INVALID_JSON: tailscale status --json did not return a JSON object")
  sys.exit(0)
online=(d.get("Self") or {}).get("Online")
health=d.get("Health") or []
if online is False:
  print("Self.Online is false")
for h in health:
  print(h)
if online is True and not health:
  print("HEALTHY")' 2>/dev/null || true)"
if printf '%s\n' "$TS_WEDGE" | grep -q '^INVALID_JSON:'; then
  echo "SERVE_STATE: UNKNOWN"
  echo "PAIR_FAIL: tailscale status --json did not return valid JSON:" >&2
  printf '%s\n' "$TS_WEDGE" | sed 's/^/           /' >&2
  exit 4
fi
if ! printf '%s\n' "$TS_WEDGE" | grep -qx 'HEALTHY'; then
  echo "SERVE_STATE: DEGRADED"
  echo "PAIR_FAIL: tailscale control connection is unhealthy:" >&2
  printf '%s\n' "$TS_WEDGE" | sed 's/^/           /' >&2
  echo "           Restart tailscaled on this host (sudo systemctl restart tailscaled) and pair again." >&2
  exit 4
fi
# Note: we do NOT check for an existing tailscale serve mapping here.
# `t3 pair --tailscale` creates the serve config automatically when it runs.
# The preflight only checks Tailscale health; the pairing call handles serve.

# --- 3. mint the tokens ------------------------------------------------------
#
# --tailscale is not optional: it is what makes the endpoint reachable and
# what puts a Tailscale HTTPS URL in the output. Output is parsed for
# `Token:`, `Pairing URL:`, `App link:` and `Expires:` lines, as t3-pair.sh
# has always parsed it.
#
# TWO tokens are minted, and they are different tokens.
#
# A pairing token is single-use: the first client to redeem it consumes
# it, and a second redemption is rejected with "auth_invalid". The peer
# link and the desktop app are two different clients, and each needs its
# own credential — the peer link for `t3 environment link`, the app link
# for the app's "Environments" catalog.
#
# `t3 pair` mints ONE token, and the app link it prints carries THAT same
# token. So one `t3 pair` cannot serve both: the peer link consumes the
# token, and the app's later exchange is refused with "auth_invalid" —
# which the desktop app reports as "The environment credential is
# invalid." Minting twice gives each consumer a token of its own, and
# both work.
#
# Verified on a live target: the peer link and the app's token exchange
# both return 200 against the two tokens this script emits.
PAIR_OUT="$(timeout 90 t3 pair --tailscale --ttl "$TTL" --label "$LABEL" 2>&1 || true)"

TOKEN="$(printf '%s\n' "$PAIR_OUT" | awk -F': ' '/^[[:space:]]*Token:/ {print $2}' | tail -1 | tr -d '[:space:]')"
PAIR_URL="$(printf '%s\n' "$PAIR_OUT" | awk -F': ' '/^[[:space:]]*Pairing URL:/ {print $2}' | tail -1 | tr -d '[:space:]')"
EXPIRES="$(printf '%s\n' "$PAIR_OUT" | awk -F': ' '/^[[:space:]]*Expires:/ {print $2}' | tail -1 | tr -d '[:space:]')"

if [ -z "$TOKEN" ]; then
  echo "PAIR_FAIL: no token in t3 pair output" >&2
  # The pairing output can carry the one-time credential URL; redact the
  # fragment before it lands in a deploy log.
  printf '%s\n' "$PAIR_OUT" \
    | sed -E 's|(pair#)[^[:space:]]+|\1<redacted>|g; s|([Tt]oken:?[[:space:]]+)[^[:space:]]+|\1<redacted>|g' \
    | sed 's/^/  /' >&2
  exit 5
fi

# The link URL is the environment's base URL (the /pair#token= fragment is
# only used by the browser/app flow); `t3 environment link` takes the base.
BASE_URL="$(printf '%s' "$PAIR_URL" | sed 's|/pair#.*||')"

# Guard: the URL must be the tailnet HTTPS endpoint, not the LAN/localhost
# address. A plain http:// URL would send credentials in clear and be
# unreachable from the operator's machine.
case "$BASE_URL" in
  https://*.ts.net/*|https://*.ts.net) : ;;
  *)
    echo "PAIR_FAIL: expected a tailscale HTTPS URL, got: ${BASE_URL:-<empty>}" >&2
    exit 5
    ;;
esac

# The second token, for the app. Its app link carries its own token, so it
# is a credential the peer link never touches.
#
# A failure here is not fatal: the peer link still works, and the app link
# is what puts the host in the app's environment list. The caller is told,
# so the operator knows to pair again for the app.
APP_LINK=""
if [ "$MODE" != "peer" ]; then
  APP_OUT="$(timeout 90 t3 pair --tailscale --ttl "$TTL" --label "$LABEL-app" 2>&1 || true)"
  APP_TOKEN="$(printf '%s\n' "$APP_OUT" | awk -F': ' '/^[[:space:]]*Token:/ {print $2}' | tail -1 | tr -d '[:space:]')"
  APP_LINK="$(printf '%s\n' "$APP_OUT" | awk -F': +' '/^[[:space:]]*App link:/ {print $2}' | tail -1 | tr -d '[:space:]')"

  # The app link has to carry the SECOND token, not the first. A t3 build
  # that prints an app link without one is not usable here: that link
  # would carry the peer link's token, which the peer link consumes, and
  # the app would report "The environment credential is invalid."
  if [ -n "$APP_LINK" ] && [ -n "$APP_TOKEN" ]; then
    case "$APP_LINK" in
      *"$APP_TOKEN"*) : ;;
      *)
        APP_LINK=""
        ;;
    esac
  elif [ -n "$APP_LINK" ]; then
    # A link with no parseable Token: cannot be proven to carry the second
    # token, so it is dropped rather than emitted unvalidated.
    APP_LINK=""
  fi
fi

printf 'URL\t%s\t%s\t%s\n' "$BASE_URL" "$TOKEN" "$EXPIRES"
# Emit the app link only when present: older t3 builds do not mint one, and
# consumers (deploy.sh) treat a missing row as "app flow unavailable". In
# "peer" mode the row is intentionally absent, not a failure.
if [ -n "$APP_LINK" ]; then
  printf 'APP\t%s\t%s\n' "$APP_LINK" "$EXPIRES"
elif [ "$MODE" != "peer" ]; then
  echo "APP_FAIL: no app link with its own token" >&2
fi
