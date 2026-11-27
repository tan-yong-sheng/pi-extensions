#!/usr/bin/env bash
# Configure magpie s3 sync on the target.
#
# Run on the target by deploy.sh. Reads [services.magpie.sync] from the
# control machine's config.toml; when that table is absent or disabled the
# script prints a skip notice and exits 0 — a deploy without sync config is
# unchanged from before this component existed.
#
# Usage: magpie-sync.sh <transport> <url> <endpoint> <region> <path-style>
#                       <access-key-id> <sections-csv> <keys> <follow>
#                       <auto-minutes> <enabled>
#
# The two secrets (secret_access_key, passphrase) arrive in staged files
# rather than in this script's arguments: they are briefly visible in the
# target's process table if passed as arguments. Same pattern as
# scripts/provider.sh.
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

TRANSPORT="${1:-}"
URL="${2:-}"
ENDPOINT="${3:-}"
REGION="${4:-auto}"
PATH_STYLE="${5:-no}"
ACCESS_KEY_ID="${6:-}"
SECTIONS="${7:-}"
KEYS="${8:-no}"
FOLLOW="${9:-off}"
AUTO_MINUTES="${10:-0}"
ENABLED="${11:-}"

SECRET_FILE="/tmp/.mg_sync_secret"
PASS_FILE="/tmp/.mg_sync_pass"
# The trap is set before any exit, so the staged secrets are always removed.
trap 'rm -f "$SECRET_FILE" "$PASS_FILE"' EXIT

# Arg 11 is the enabled flag from load_magpie_sync. A caller that omits it
# (a manual run) falls back to the old rule: configured means transport
# and url are both present.
if [ -z "$ENABLED" ]; then
  if [ -n "$TRANSPORT" ] && [ -n "$URL" ]; then ENABLED=yes; else ENABLED=no; fi
fi

if [ "$ENABLED" != "yes" ]; then
  echo "    [skip] magpie sync is not configured ([services.magpie.sync] absent or disabled)"
  exit 0
fi

# Enabled but incomplete is a deploy failure, not a skip: reporting success
# here would leave the host without the sync the config asked for.
if [ -z "$TRANSPORT" ] || [ -z "$URL" ]; then
  echo "    [FAIL] magpie sync is enabled but incomplete: transport='$TRANSPORT' url='$URL'" >&2
  exit 1
fi

if [ "$TRANSPORT" != "s3" ]; then
  echo "    [FAIL] magpie sync transport '$TRANSPORT' is not supported yet (only s3)" >&2
  exit 1
fi
command -v magpie >/dev/null 2>&1 || {
  echo "    [FAIL] magpie not on PATH; install it before enabling sync" >&2
  exit 1
}
if [ -z "${ACCESS_KEY_ID//[[:space:]]/}" ]; then
  echo "    [FAIL] access_key_id is empty; [services.magpie.sync.s3] needs it" >&2
  exit 1
fi
if [ -n "$AUTO_MINUTES" ] && [ "$AUTO_MINUTES" != "0" ]; then
  case "$AUTO_MINUTES" in
    3|15|30|60) ;;
    *)
      echo "    [FAIL] auto_minutes must be one of 3, 15, 30, 60 (or 0 for off); got '$AUTO_MINUTES'" >&2
      exit 1
      ;;
  esac
fi

# sections is a positive allowlist, so an empty one - or one naming only
# unknown sections - is a config error, not a request to sync the library.
# Reject it here, before `magpie s3 off` below changes anything on the
# target. Read one name per line so a stray glob character cannot expand.
if [ -z "$SECTIONS" ]; then
  echo "    [FAIL] sections is empty or not a list; set sections = [\"library\"] (or the sections to sync) in [services.magpie.sync]" >&2
  exit 1
fi
while IFS= read -r want; do
  [ -n "$want" ] || continue
  case " providers settings profiles agents library memory usage sign-ins " in
    *" $want "*) ;;
    *)
      echo "    [FAIL] unknown section '$want' in sections='$SECTIONS'; known: providers settings profiles agents library memory usage sign-ins (keys is a modifier on providers, not a section)" >&2
      exit 1
      ;;
  esac
done <<EOF
$(printf '%s\n' "$SECTIONS" | tr ',' '\n')
EOF

SECRET="$(cat "$SECRET_FILE" 2>/dev/null || true)"
PASS="$(cat "$PASS_FILE" 2>/dev/null || true)"
if [ -z "${SECRET//[[:space:]]/}" ] || [ -z "${PASS//[[:space:]]/}" ]; then
  echo "    [FAIL] $SECRET_FILE or $PASS_FILE is missing or empty; cannot configure magpie sync" >&2
  exit 1
fi
# Remove the staged secrets immediately, like provider.sh does: a later
# failure must not leave them on the target.
rm -f "$SECRET_FILE" "$PASS_FILE"

# --- order matters, and each step exists because of the step before it.
#
# 1. `magpie s3 off` clears whatever state a previous deploy left behind.
#    Without it, a machine that already follows the server fails the next
#    `s3 on` with "there is no setup on the server to follow yet" and the
#    deploy stops. It prompts for nothing and syncs nothing; the files in
#    the bucket stay where they are.
#
# 2. `magpie s3 on` turns sync on AND syncs at once. Its flags decide what
#    that first sync carries. Turning every section off here is what keeps
#    the control machine's providers — and their API keys — off this
#    machine: providers/settings/profiles come along by default, and the
#    copy they leave behind survives every later "s3 set providers=no".
#    Nothing is sent up either, so this machine's own providers stay here.
#
# 3. The passphrase is set explicitly. `s3 on` only saves one when it asks
#    (first time, or when the endpoint and access key change), so a
#    re-deploy that rotates the passphrase would otherwise keep the old one.
#
# 4. Follow is set before anything is widened. With follow on, every later
#    sync only downloads, so widening pulls the published library instead of
#    pushing this machine's library over it.
magpie s3 off < /dev/null >/dev/null 2>&1 || true

ON_ARGS=(on "$URL" "access-key-id=$ACCESS_KEY_ID")
[ -n "$ENDPOINT" ] && ON_ARGS+=("endpoint=$ENDPOINT")
[ -n "$REGION" ] && ON_ARGS+=("region=$REGION")
[ "$PATH_STYLE" = "yes" ] && ON_ARGS+=("path-style=yes")
# keys=no keeps provider API keys out of this first upload too, so a
# machine that already pulled keys does not push them back.
ON_ARGS+=("providers=no" "settings=no" "profiles=no" "keys=$KEYS" "agents=no" "library=no" "memory=no" "usage=no" "sign-ins=no")

if ! printf '%s\n%s\n' "$SECRET" "$PASS" | magpie s3 "${ON_ARGS[@]}"; then
  unset SECRET PASS
  echo "    [FAIL] magpie s3 on failed" >&2
  exit 1
fi
unset SECRET

if ! printf '%s\n' "$PASS" | magpie s3 set passphrase=; then
  unset PASS
  echo "    [FAIL] magpie s3 set passphrase= failed" >&2
  exit 1
fi
unset PASS

FOLLOW_ARG="on"
[ "$FOLLOW" = "off" ] && FOLLOW_ARG="off"
if [ "$FOLLOW_ARG" != "on" ]; then
  echo "    [WARN] follow=off: this machine will also push its own sections up. The fleet shape wants follow=on." >&2
fi
# Follow comes before every later `s3 set`, because each `set` syncs at
# once. With follow on, those syncs only download.
magpie s3 follow "$FOLLOW_ARG" || {
  echo "    [FAIL] magpie s3 follow $FOLLOW_ARG failed" >&2
  exit 1
}

# Belt and braces: state that survived the `s3 off` above, or defaults
# magpie applies on its own, is trimmed here as well. Every section is
# named; the ones not listed are turned off explicitly.
if ! magpie s3 set providers=no settings=no profiles=no agents=no \
  library=no memory=no usage=no sign-ins=no keys=$KEYS; then
  echo "    [FAIL] magpie s3 set (trim) failed" >&2
  exit 1
fi

# Widen only the sections the control machine asked for. With follow on
# this is a download, not an upload. Every requested section is known
# (checked above), so SET_ARGS is never empty here.
SET_ARGS=()
for s in providers settings profiles agents library memory usage sign-ins; do
  case ",$SECTIONS," in
    *",$s,"*)
      if [ "$s" != "library" ]; then
        echo "    [WARN] section '$s' is enabled on a fleet machine; ADR-016 wants library only." >&2
      fi
      SET_ARGS+=("$s=yes")
      ;;
  esac
done
if ! magpie s3 set "${SET_ARGS[@]}"; then
  echo "    [FAIL] magpie s3 set failed" >&2
  exit 1
fi

if [ "$AUTO_MINUTES" = "0" ] || [ -z "$AUTO_MINUTES" ]; then
  magpie s3 auto off || {
    echo "    [FAIL] magpie s3 auto off failed" >&2
    exit 1
  }
else
  magpie s3 auto "$AUTO_MINUTES" || {
    echo "    [FAIL] magpie s3 auto $AUTO_MINUTES failed" >&2
    exit 1
  }
fi

echo "    [OK] magpie s3 sync configured ($URL)"
