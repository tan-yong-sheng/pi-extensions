#!/usr/bin/env bash
# t3-pair.sh — Mint T3 Code pairing tokens on remote hosts and link them into
# the local T3 Code app.
#
# Runs on the CONTROL machine and drives each REMOTE over its transport.
#
# Pairing is two-sided:
#   1. The remote mints a short-lived pairing token (scripts/t3-pair.sh,
#      delivered by transport_run_script — it checks `t3 serve`, checks the
#      Tailscale Serve mapping, and runs `t3 pair --tailscale`).
#   2. This machine consumes it (`t3 environment link <url>
#      --pairing-code <token>`), via lib/t3.sh.
#
# The local link is what makes the pairing useful: an operator who has to
# copy a command by hand has not finished the setup.
#
# Tailscale is always required. `t3 pair --tailscale` publishes the endpoint
# over Tailscale Serve HTTPS and mints the token against that URL. A LAN or
# loopback URL is not used, because it is unreachable from the operator's
# machine across networks. If the Tailscale Serve endpoint is missing the
# pairing stops with an explanation rather than minting a URL that will not
# work.
#
# Usage:
#   ./t3-pair.sh                       Pair every configured host
#   ./t3-pair.sh instabox-1            Pair one host
#   ./t3-pair.sh instabox:dev-box      Pair one provider target
#   ./t3-pair.sh --ttl 30m             Longer token lifetime
#   ./t3-pair.sh --no-link             Mint the token, print the link command
#   ./t3-pair.sh --app-only            Re-offer the app link without re-linking
#   ./t3-pair.sh --dry-run             Print what would happen, change nothing
#
# On a terminal with no mode flags, each host asks which credential to
# mint: [1] peer link only  [2] app link only  [3] both  [n] skip
# (Enter takes the default, both). Flags and non-TTY runs keep the
# old behavior: both, no prompt.
#
# Configuration:
#   Host list: resolved by ADR-014: declared machines, then the API, then
#   ~/.config/remote-agent-bootstrap/ssh_config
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
# shellcheck source=lib/targets.sh
source "$DIR/lib/targets.sh"
# shellcheck source=lib/config.sh
source "$DIR/lib/config.sh"
# shellcheck source=lib/accounts.sh
source "$DIR/lib/accounts.sh"
# shellcheck source=lib/t3.sh
source "$DIR/lib/t3.sh"

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap"
SSH_CONFIG_FILE="${SSH_CONFIG_FILE:-$CONFIG_DIR/ssh_config}"
CONFIG_FILE="${CONFIG_FILE:-$CONFIG_DIR/config.toml}"

TTL="15m"
ACCESS="full-access"
LABEL=""
DRY_RUN=false
DO_LINK=true
APP_ONLY=false
# LINK_SET — true once --link/--no-link was passed explicitly, so the
# interactive chooser knows the operator already fixed the mode.
LINK_SET=false
TARGETS=()

# ---------------------------------------------------------------------------
# Load config.toml — parsed, never sourced (ADR-009 decision 6).
# The InstaBox key lives in [accounts.<name>], selected per target, not
# exported wholesale. A target-plane value never becomes an environment
# variable.
# ---------------------------------------------------------------------------
ensure_config_parsed() {
  rb_config_require_python || exit 1
  if [ -f "$CONFIG_FILE" ]; then
    rb_config_parse "$CONFIG_FILE" >/dev/null || exit 1
  fi
}

usage() {
  awk 'NR>1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "$0"
}

# A flag that takes a separate value must have one. Without this guard,
# `shift 2` on a trailing flag fails under `set -u` (this script runs
# without `set -e`), $1 is never consumed, and the loop below never ends.
need_value() {
  if [ "$2" -lt 2 ]; then
    echo "ERROR: $1 requires a value." >&2
    usage >&2
    exit 1
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host)            need_value "$1" "$#"; TARGETS+=("$2"); shift 2 ;;
    --host=*)          TARGETS+=("${1#*=}"); shift ;;
    --ttl)             need_value "$1" "$#"; TTL="$2"; shift 2 ;;
    --ttl=*)           TTL="${1#*=}"; shift ;;
    --access)          need_value "$1" "$#"; ACCESS="$2"; shift 2 ;;
    --access=*)        ACCESS="${1#*=}"; shift ;;
    --label)           need_value "$1" "$#"; LABEL="$2"; shift 2 ;;
    --label=*)         LABEL="${1#*=}"; shift ;;
    --no-link)         DO_LINK=false; LINK_SET=true; shift ;;
    --link)            DO_LINK=true; LINK_SET=true; shift ;;
    --app-only)        APP_ONLY=true; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    -h|--help)         usage; exit 0 ;;
    --)                shift; TARGETS+=("$@"); break ;;
    -*)                echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
    *)                 TARGETS+=("$1"); shift ;;
  esac
done

# `--host=` (an empty value) would otherwise be treated as a real target.
for t in ${TARGETS[@]+"${TARGETS[@]}"}; do
  if [ -z "$t" ]; then
    echo "ERROR: empty target name." >&2
    usage >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# Resolve targets: explicit hosts win, otherwise every configured host.
# ---------------------------------------------------------------------------
load_targets() {
  # Config is validated even for explicit targets: a broken config.toml or a
  # missing python3 must fail here, not surface later as an unowned machine.
  # --help already exited during option parsing.
  ensure_config_parsed
  if [ ${#TARGETS[@]} -ne 0 ]; then
    return
  fi
  local discovered
  # ADR-014 decision 2: declared fleet, then the API, then ssh_config.
  discovered="$(rb_discover_targets)" || true
  if [ -z "$discovered" ]; then
    rb_account_diagnostics || true
    exit 1
  fi
  while IFS= read -r line; do
    [ -n "$line" ] && TARGETS+=("$line")
  done <<< "$discovered"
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

# TTL is passed as an argument to the target script, which validates it
# again at the last hop.
if ! [[ "$TTL" =~ ^[0-9]+(s|m|h|d)$ ]]; then
  echo "Invalid --ttl '$TTL'. Expected a duration like 15m, 1h, 30s." >&2
  exit 1
fi

if [ -z "$LABEL" ]; then
  LABEL="from-$(hostname -s 2>/dev/null || echo control)"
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

# PAIR_CHOOSE — ask per host which credential to mint. Only on a terminal
# and only when no mode flag fixed it: --app-only, --no-link and --link
# keep their meaning, and a non-TTY run (cron, CI, a pipe) pairs both
# without asking, exactly as before.
PAIR_CHOOSE=false
if [ "$APP_ONLY" = false ] && [ "$LINK_SET" = false ] && [ -t 0 ]; then
  PAIR_CHOOSE=true
fi

# A dry run never invokes the local CLI, so it must not require one. With
# --app-only or the per-host chooser the CLI is only needed when a peer
# link is actually attempted, which is decided per host below.
if [ "$DO_LINK" = true ] && [ "$DRY_RUN" != true ] && [ "$APP_ONLY" != true ] && [ "$PAIR_CHOOSE" != true ] && [ -z "$(rb_t3_cli)" ]; then
  echo "ERROR: no usable local 't3' CLI (looked on PATH and in ~/.local/bin)." >&2
  echo "       Linking needs the T3 Code CLI on this machine." >&2
  echo "       Use --no-link to mint the token and print the link command instead." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# pair_app_link REMOTE_OUT — the t3code:// app link in the remote's output.
#
# The remote mints two credentials in one run: the peer-link token and
# the app link. They are separate — only the app link puts a host in the
# desktop app's "Environments" catalog, and only after a human clicks
# Allow. So the app link is read here and never dropped.
#
# Prints nothing when the remote minted none.
#
# The link goes straight to the platform opener (lib/t3.sh rb_t3_open_app_link),
# so anything the remote prints in that field would be handed to the OS. The
# remote is a separate machine and this output is not trusted to name a scheme:
# only a t3code:// link with no whitespace or control characters is passed on.
# A rejected link is reported rather than silently dropped, because an operator
# whose app link vanished would otherwise have nothing to act on.
# ---------------------------------------------------------------------------
pair_app_link() {
  local link
  link="$(printf '%s\n' "$1" | awk -F'\t' '$1 == "APP" {print $2; exit}')"
  [ -n "$link" ] || return 0
  case "$link" in
    *[[:space:][:cntrl:]]*)
      echo "  [WARN] ignoring a malformed app link from the remote" >&2
      return 0
      ;;
    t3code://*) printf '%s' "$link" ;;
    *)
      echo "  [WARN] ignoring an app link from the remote that is not a t3code:// link" >&2
      return 0
      ;;
  esac
}

# ---------------------------------------------------------------------------
# pair_offer_app_link LINK — show the app link and hand it to the app.
#
# The link is printed as well as opened: the opener consumes it, and it
# is one-time, so an operator whose app did not come to the foreground
# has no other way to use it.
# ---------------------------------------------------------------------------
pair_offer_app_link() {
  local link="$1"
  if [ -z "$link" ]; then
    echo "  [note] this t3 build minted no app link; the app's environment list"
    echo "         will not show this host. Re-pair with a newer t3 to get one."
    return 0
  fi
  echo "  [OK] app link (open this in T3 Code, then click Allow):"
  echo "        $link"
  # The app can only show the Allow prompt while it is running, so a
  # host paired while it is off ends up peer-linked with the app side
  # never set up. The catalog cannot be read back, so this check is the
  # one early warning the kit can give.
  if ! rb_t3_desktop_app_running; then
    echo "  [WARN] the T3 Code desktop app does not appear to be running;"
    echo "         start it, then open the link above and click Allow."
  fi
  if rb_t3_open_app_link "$link"; then
    echo "  [*] T3 Code is asking to add this environment — click Allow to finish."
    echo "      Until then the app's environment list will not show this host."
  else
    echo "  [WARN] could not open the app link; open it by hand."
    echo "         The app's environment list will not show this host until you do."
  fi
}

# ---------------------------------------------------------------------------
# For each host: mint the token on the remote, link it locally.
#
# The remote half is scripts/t3-pair.sh, delivered by transport_run_script;
# it prints SERVE_STATE first (so a dead server is told apart from a dead
# endpoint) and then a URL<TAB>TOKEN<TAB>EXPIRES line when it minted one.
# The local half is rb_t3_link in lib/t3.sh.
# ---------------------------------------------------------------------------
PAIR_FAILED=0
PAIR_OK=0
PAIR_SKIPPED=0

for host in "${TARGETS[@]}"; do
  TARGET="$host"
  DISPLAY_HOST="$host"

  echo "------------------------------------------------------------"
  echo "  Target: $DISPLAY_HOST"
  echo "------------------------------------------------------------"

  # Per-host mode. The flags decide it; on a terminal the chooser asks.
  # HOST_APP_ONLY mirrors --app-only for this host; HOST_OFFER_APP gates
  # every app-link offer below, so "peer link only" never prints one.
  HOST_APP_ONLY="$APP_ONLY"
  HOST_OFFER_APP=true
  if [ "$PAIR_CHOOSE" = true ]; then
    CHOICE=""
    printf '  Pair %s? [1] peer link only  [2] app link only  [3] both  [n] skip (default 3): ' "$DISPLAY_HOST"
    IFS= read -r CHOICE || CHOICE=""
    case "$CHOICE" in
      1)
        HOST_OFFER_APP=false
        ;;
      2)
        HOST_APP_ONLY=true
        ;;
      3|"")
        : # both, the default
        ;;
      n|N|no|NO)
        echo "  skipped"
        PAIR_SKIPPED=$((PAIR_SKIPPED + 1))
        continue
        ;;
      *)
        echo "  unrecognized choice; pairing both"
        ;;
    esac
  fi

  # The chooser can pick "app link only" for every host; the local CLI is
  # only needed when this host will actually attempt a peer link.
  if [ "$DO_LINK" = true ] && [ "$DRY_RUN" != true ] && [ "$HOST_APP_ONLY" != true ] && [ -z "$(rb_t3_cli)" ]; then
    echo "  [FAIL] no usable local 't3' CLI; a peer link needs it."
    echo "         Install the T3 Code CLI, or choose app link only / skip."
    PAIR_FAILED=$((PAIR_FAILED + 1))
    continue
  fi

  # Peer-link-only hosts never see the app credential, so ask the remote
  # to skip minting it. App-only and "both" still need it.
  REMOTE_MODE="both"
  if [ "$HOST_OFFER_APP" = false ]; then
    REMOTE_MODE="peer"
  fi

  # The remote's exit status is kept rather than discarded: a run that prints a
  # code but then fails (for example while recording the link) still has to be
  # reported, so the operator knows to re-pair instead of debugging the app.
  # The output is collected even on failure because SERVE_STATE and PAIR_FAIL:
  # on stderr are what explain the failure.
  REMOTE_RC=0
  REMOTE_OUT="$(transport_run_script "$TARGET" "$DIR/scripts/t3-pair.sh" "$TTL" "$LABEL" "$REMOTE_MODE" 2>&1)" || REMOTE_RC=$?

  STATE="$(printf '%s\n' "$REMOTE_OUT" | awk -F': ' '/^SERVE_STATE:/ {print $2}' | tail -1)"
  ROW="$(printf '%s\n' "$REMOTE_OUT" | awk -F'\t' '$1 == "URL" {print; exit}')"

  if [ -z "$ROW" ]; then
    echo "  [FAIL] could not mint a pairing token on $DISPLAY_HOST."
    case "$STATE" in
      NO_T3)        echo "         t3 is not installed there. Deploy with T3 enabled first." ;;
      INACTIVE)     echo "         t3 serve is not running there. Deploy again to install and start it." ;;
      NO_TAILSCALE) echo "         Tailscale is not installed there. Tailscale is required for pairing." ;;
      LOGGED_OUT)   echo "         Tailscale is logged out there. Run 'sudo tailscale up' there, then pair again." ;;
      DEGRADED)     echo "         Tailscale there is up but its control connection is unhealthy.";
                    echo "         Restart tailscaled there (sudo systemctl restart tailscaled), then pair again." ;;
      NO_SERVE)     echo "         No Tailscale Serve endpoint there. Run 't3 pair --tailscale' there once, then pair again." ;;
      *)            echo "         could not reach $DISPLAY_HOST or the pairing failed." ;;
    esac
    printf '%s\n' "$REMOTE_OUT" | grep -a "PAIR_FAIL:" | sed 's/^/         /'
    PAIR_FAILED=$((PAIR_FAILED + 1))
    continue
  fi

  BASE_URL="$(printf '%s' "$ROW" | awk -F'\t' '{print $2}')"
  TOKEN="$(printf '%s' "$ROW" | awk -F'\t' '{print $3}')"
  EXPIRES="$(printf '%s' "$ROW" | awk -F'\t' '{print $4}')"

  if [ "$REMOTE_RC" -ne 0 ]; then
    echo "  [WARN] the remote minted a pairing code but its script exited $REMOTE_RC."
    echo "         If linking fails, pair again — the code may not be recorded there."
  fi

  # The app link is a SECOND, one-time credential: the peer link above
  # makes the host usable from the CLI, but only the app link puts it in
  # the desktop app's "Environments" catalog. It is minted by the remote
  # alongside the token, so it arrives in the same output and must not be
  # dropped here — a host that is peer-linked but missing from the app is
  # exactly the state that made it look like it had vanished.
  APP_LINK="$(pair_app_link "$REMOTE_OUT")"

  if [ "$HOST_APP_ONLY" = true ]; then
    # --app-only (or chooser 2) re-triggers just the app side: the peer
    # link is reported but never re-linked, and a fresh app link is
    # minted and offered. The peer token the remote minted goes unused —
    # it is single-use and expires on its own.
    if [ -n "$(rb_t3_cli)" ]; then
      if rb_t3_host_linked "$host"; then
        echo "  [OK] peer link already in place (kept; --app-only does not re-link)."
      else
        echo "  [note] no peer link for $host; run without --app-only to link it."
      fi
    fi
    pair_offer_app_link "$APP_LINK"
    echo ""
    PAIR_OK=$((PAIR_OK + 1))
    continue
  fi

  echo "  Environment URL : $BASE_URL"
  echo "  Pairing code    : $TOKEN"
  [ -n "$EXPIRES" ] && echo "  Expires         : $EXPIRES"
  echo ""

  if [ "$DO_LINK" = false ]; then
    echo "  Run this on YOUR machine to link:"
    echo ""
    printf "    t3 environment link %s --pairing-code %s --access %s\n" \
      "$(printf '%q' "$BASE_URL")" "$(printf '%q' "$TOKEN")" "$(printf '%q' "$ACCESS")"
    echo ""
    # The app link does not depend on the local peer link, so it is
    # offered even when the peer link is left for the operator to do by
    # hand — unless the chooser said peer link only.
    if [ "$HOST_OFFER_APP" = true ]; then
      pair_offer_app_link "$APP_LINK"
    fi
    echo ""
    PAIR_OK=$((PAIR_OK + 1))
    continue
  fi

  # Link it on THIS machine, through the library seam.
  if LINK_OUT="$(rb_t3_link "$BASE_URL" "$TOKEN" "$ACCESS" 2>&1)"; then
    printf '%s\n' "$LINK_OUT" | grep -avE "^\s*'" | sed 's/^/    /'
    echo "  [OK] Linked $DISPLAY_HOST."
  else
    printf '%s\n' "$LINK_OUT" | grep -avE "^\s*'" | sed 's/^/    /' >&2
    case "$LINK_OUT" in
      *"Linked environments is off"*)
        echo "  [FAIL] linking failed: the Labs \"Linked environments\" beta is off on"
        echo "         this machine and the kit could not turn it on (python3 missing,"
        echo "         or ~/.t3/userdata/settings.json unreadable). Turn it on in T3"
        echo "         Code: Settings -> Labs -> Linked environments, then pair again."
        ;;
      *)
        echo "  [FAIL] linking failed on this machine. The pairing code may have"
        echo "         expired or been refused. Link it by hand with:"
        ;;
    esac
    echo ""
    printf "    t3 environment link %s --pairing-code %s --access %s\n" \
      "$(printf '%q' "$BASE_URL")" "$(printf '%q' "$TOKEN")" "$(printf '%q' "$ACCESS")"
    echo ""
    # The app link is one-time and independent of the peer link, so it is
    # still offered when the local peer link failed — unless the chooser
    # said peer link only.
    if [ "$HOST_OFFER_APP" = true ]; then
      pair_offer_app_link "$APP_LINK"
    fi
    PAIR_FAILED=$((PAIR_FAILED + 1))
    continue
  fi

  echo "  Unlink it later with: ./t3-unpair.sh --host $(printf '%q' "$DISPLAY_HOST")"
  echo ""

  # The app link, offered and opened. It is printed as well as opened,
  # because the opener consumes it and a one-time link that the app
  # ignored cannot be reopened from anywhere else — unless the chooser
  # said peer link only.
  if [ "$HOST_OFFER_APP" = true ]; then
    pair_offer_app_link "$APP_LINK"
  fi
  echo ""

  PAIR_OK=$((PAIR_OK + 1))
done

echo "============================================================"
echo "  $PAIR_OK paired, $PAIR_FAILED failed, $PAIR_SKIPPED skipped, ${#TARGETS[@]} total"
echo "  Verify with: t3 environment list"
echo "============================================================"

[ "$PAIR_FAILED" -gt 0 ] && exit 1
exit 0
