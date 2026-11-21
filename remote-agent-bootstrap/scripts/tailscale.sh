#!/usr/bin/env bash
# Install Tailscale on the target and make sure the node is on the tailnet.
#
# Run on the target by deploy.sh. The auth key is read from a staged file
# rather than a command line, so it never shows up in `ps` output.
# The vendor installer is downloaded, digest-checked against the pin
# below, and only then executed — a changed upstream script fails closed.
set -eo pipefail

# The staged auth key, captured login output, and the downloaded installer
# must not outlive the script, on any exit path — including trap-covered
# ones. The login output and installer files are only assigned later; the
# guards handle that.
ts_login_out=""
ts_install_sh=""
trap 'rm -f /tmp/.ts_key; [ -z "$ts_login_out" ] || rm -f "$ts_login_out"; [ -z "$ts_install_sh" ] || rm -f "$ts_install_sh"' EXIT

# sha256 of https://tailscale.com/install.sh as reviewed on 2026-11-22.
# Tailscale ships installer updates; when this pin fails, fetch the new
# script, review the diff, and update the pin deliberately.
TS_INSTALL_SHA256="4207f322e10ad26b3054abe7c99dfb54da09843c8d0a50d0a82f8eff4972a0d1"

if ! command -v tailscale >/dev/null 2>&1; then
  ts_install_sh="$(mktemp "${TMPDIR:-/tmp}/rb-ts-install.XXXXXX")"
  curl -fsSL https://tailscale.com/install.sh -o "$ts_install_sh"
  got="$( { sha256sum "$ts_install_sh" 2>/dev/null || shasum -a 256 "$ts_install_sh" 2>/dev/null; } | cut -d' ' -f1)"
  if [ "$got" != "$TS_INSTALL_SHA256" ]; then
    echo "    [FAIL] tailscale install.sh digest $got != pinned $TS_INSTALL_SHA256" >&2
    echo "    [FAIL] The vendor script changed; review https://tailscale.com/install.sh" >&2
    echo "    [FAIL] and update TS_INSTALL_SHA256 in scripts/tailscale.sh." >&2
    exit 1
  fi
  sh "$ts_install_sh"
  rm -f "$ts_install_sh"; ts_install_sh=""
  # Mark that the deploy installed Tailscale, so --uninstall knows to remove
  # it. A host that already had Tailscale gets no marker and is left alone.
  touch "$HOME/.rb-installed-tailscale"
fi
if ! systemctl is-active --quiet tailscaled 2>/dev/null; then
  # A failed start leaves `tailscale status` empty, which the ladder
  # below can misread as "needs login" and answer with --reset —
  # minting a new node id for a daemon that only needed starting.
  # Surface the failure instead of swallowing it.
  if ! sudo systemctl enable --now tailscaled 2>/dev/null; then
    echo "    [!] could not start tailscaled; the status check below may misread the daemon" >&2
  fi
fi

# --- reading the control plane's answer ------------------------------------
#
# `tailscale ip -4` is NOT the test for "is this host on the tailnet". It
# prints the node's cached address even when the control plane has deleted
# the node, so the deploy called a dead node "already logged in" and moved
# on. Observed live on both fleet boxes: `tailscale ip -4` exited 0 and
# printed 100.120.234.65 while `tailscale status --json` said Online=false
# and the daemon logged "PollNetMap: initial fetch failed 404: node not
# found" every 15 seconds.
#
# The control plane's own answer is the only one that counts. A missing or
# unparsable answer counts as "not online", because the point of this check
# is to notice trouble early.
#
# Neither jq nor python3 is a declared dependency of the kit, so both are
# tried. The answer is the same either way, so which one runs does not
# matter — only that one of them does.

# ts_status_json — the control plane's view of this node, as JSON.
#
# The exit status is meaningful: an unreadable answer (daemon down,
# binary broken) is NOT the same as "no node login", and the recovery
# ladder below repairs them differently. Callers that only want the text
# get an empty string on failure.
ts_status_json() {
  tailscale status --json 2>/dev/null
}

# ts_json_online JSON — true when the JSON says the node is online.
ts_json_online() {
  local json="$1"
  [ -n "$json" ] || return 1
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$json" | jq -e '.Self.Online == true' >/dev/null 2>&1
    return $?
  fi
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  sys.exit(0 if (d.get("Self") or {}).get("Online") is True else 1)
except Exception:
  sys.exit(1)' 2>/dev/null
    return $?
  fi
  # Neither jq nor python3 is guaranteed on a minimal target, so the
  # answer is read textually as a last resort instead of always reporting
  # "not online" — which would send every deploy down the --reset path
  # and mint a new node id on a healthy node.
  #
  # `status --json` lays the Self object out before the Peer and User
  # members, so the Self block is what remains after cutting everything
  # up to `"Self":{` and everything from the next top-level member on.
  # Newlines are folded first because the output may be pretty-printed.
  # A `"Self": null` (no node identity) leaves no `"Online":true` behind
  # once Peer is cut, so it correctly reads as not online.
  local self_json
  self_json="$(printf '%s' "$json" \
    | tr -d '\n' \
    | sed -e 's/.*"Self"[[:space:]]*:[[:space:]]*{//' \
          -e 's/"Peer"[[:space:]]*:[[:space:]]*{.*//' \
          -e 's/"User"[[:space:]]*:[[:space:]]*{.*//')"
  printf '%s' "$self_json" | grep -q '"Online"[[:space:]]*:[[:space:]]*true'
}

# ts_json_backend_state JSON — print .BackendState, empty when absent.
ts_json_backend_state() {
  local json="$1"
  [ -n "$json" ] || return 0
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$json" | jq -r '.BackendState // empty' 2>/dev/null
    return
  fi
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c 'import json,sys
try:
  print(json.load(sys.stdin).get("BackendState") or "")
except Exception:
  pass' 2>/dev/null
  fi
}

# ts_json_needs_login JSON — true when the daemon has no usable node login.
#
# `tailscale status --json` does not expose `Self.LoggedOut`. BackendState
# carries NeedsLogin/Stopped for an unregistered host, and an empty
# Self.ID means there is no node identity worth preserving. A Running node
# with an ID is the only case where restarting tailscaled can preserve it.
ts_json_needs_login() {
  local json="$1" state id
  state="$(ts_json_backend_state "$json")"
  case "$state" in
    *NeedsLogin*|*NeedsMachineAuth*|*Stopped*|*NoState*) return 0 ;;
  esac
  if command -v jq >/dev/null 2>&1; then
    id="$(printf '%s' "$json" | jq -r '.Self.ID // empty' 2>/dev/null)"
  elif command -v python3 >/dev/null 2>&1; then
    id="$(printf '%s' "$json" | python3 -c 'import json,sys
try:
  print((json.load(sys.stdin).get("Self") or {}).get("ID") or "")
except Exception:
  pass' 2>/dev/null)"
  else
    return 1
  fi
  [ -z "$id" ]
}

# ts_self_id JSON — the node's id in the control plane, or nothing.
#
# It is how the step tells "the same node came back" from "a different node
# replaced it".
ts_self_id() {
  local json="$1"
  [ -n "$json" ] || return 1
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$json" | jq -r '.Self.ID // empty' 2>/dev/null
    return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print((d.get("Self") or {}).get("ID") or "")
except Exception:
  pass' 2>/dev/null
    return 0
  fi
  return 1
}

# ts_control_plane_online — true when the control plane has this node now.
ts_control_plane_online() {
  ts_json_online "$(ts_status_json)"
}

# ts_wait_online SECONDS — wait up to SECONDS for the node to come online.
#
# The wait is bounded and short by default: a reconnected node is in the
# tailnet within a couple of seconds, and a longer wait only delays the
# failure. The bound is an environment variable so the test can run it
# without sleeping.
ts_wait_online() {
  local limit="$1" waited=0 step
  while [ "$waited" -lt "$limit" ]; do
    if ts_control_plane_online; then
      return 0
    fi
    step=3
    [ $((waited + step)) -gt "$limit" ] && step=$((limit - waited))
    [ "$step" -gt 0 ] || break
    sleep "$step"
    waited=$((waited + step))
  done
  ts_control_plane_online
}

ts_wait_max="${RB_TS_ONLINE_WAIT:-30}"
# A non-numeric override makes the arithmetic in ts_wait_online error out
# (or, for a negative, skip the wait entirely). Clamp to the default.
case "$ts_wait_max" in
  ''|*[!0-9]*) ts_wait_max=30 ;;
esac

# --- the recovery ladder ---------------------------------------------------
#
# The node is not on the tailnet. Two different faults look the same from
# here, and they need different repairs, so the ladder walks from the cheap
# one to the expensive one.
#
# Fault A — the daemon is wedged. The sandbox was suspended (the fleet's
# idle timeout is 30 minutes) and the daemon came back holding a stale
# long-poll: it keeps asking the coordination server for the network map
# and the request is cancelled before it completes.
#
# Observed live on work-box-01 after a suspend/resume cycle: `PollNetMap:
# ... context canceled` every two minutes, `health(warnable=not-in-map-
# poll)`, and `Online=false` — while the control plane still had the node.
# A peer on the same tailnet listed it as offline with `expired: null` and
# a recent `lastSeen`, so the node was never deleted. Restarting tailscaled
# brought it back within a second, with the SAME node id and the SAME
# `Created` timestamp.
#
# Fault B — the node is gone from the control plane, or its key expired and
# the tailnet no longer authorizes it. Then the daemon logs "404: node not
# found" or "machineAuthorized=false", and only a fresh registration brings
# a node back.
#
# The ladder tries A before B, so a wedged node keeps its identity and the
# `--reset` that mints a new node id is used only when it is the only thing
# that can work. Healing a fleet by resetting every node changes every
# node's identity, and the peers' own view of each other goes stale with it.

ts_status=""
ts_status_rc=0
ts_status="$(ts_status_json)" || ts_status_rc=$?
ts_id_before="$(ts_self_id "$ts_status" || true)"

if ts_json_online "$ts_status"; then
  # A healthy, already-authorized node must not be re-authenticated: the
  # login changes the machine's identity, and a fleet of boxen that mint a
  # new node id on every deploy is a fleet whose peers keep disappearing.
  echo "    [OK] tailscale already logged in"
else
  ts_ip="$(tailscale ip -4 2>/dev/null || true)"

  # --- step A: restart the daemon -----------------------------------------
  #
  # The daemon re-runs its login with the node key it already has, so the
  # control plane keeps the same node. This needs no auth key, which is why
  # it is tried first: a wedged node is fixed by a restart even on a host
  # the operator has not configured a key for.
  #
  # Only a node with an identity worth preserving gets the restart. A
  # node with no login (NeedsLogin/Stopped or no Self.ID) has nothing to
  # preserve and needs the login, not a restart.
  # An unreadable status answer is its own case: it says nothing about
  # whether a node identity exists, so it must not be conflated with
  # "needs login" (which skips the restart) nor trusted as "has an
  # identity". The identity-preserving restart is still the cheapest
  # first step — if the daemon was merely down the node returns with its
  # identity, and --reset is reached only when that fails.
  ts_restart_first=false
  if [ "$ts_status_rc" -ne 0 ]; then
    echo "    [*] tailscale status could not be read; the daemon may be down"
    ts_restart_first=true
  elif ts_json_needs_login "$ts_status"; then
    if [ -n "$ts_ip" ]; then
      echo "    [*] tailscale is logged out of the control plane (stale IP $ts_ip); logging in again"
    else
      echo "    [*] tailscale is not logged in; logging in"
    fi
  else
    if [ -n "$ts_ip" ]; then
      echo "    [*] tailscale is offline but still has a node identity (stale IP $ts_ip); restarting tailscaled first"
    else
      echo "    [*] tailscale is offline but still has a node identity; restarting tailscaled first"
    fi
    ts_restart_first=true
  fi

  if [ "$ts_restart_first" = true ]; then
    echo "    [*] restarting tailscaled (keeps the node's identity)"
    sudo systemctl restart tailscaled >/dev/null 2>&1 || true
    if ts_wait_online "$ts_wait_max"; then
      ts_id_after="$(ts_self_id "$(ts_status_json)" || true)"
      if [ -n "$ts_id_before" ] && [ -n "$ts_id_after" ] && [ "$ts_id_before" = "$ts_id_after" ]; then
        echo "    [OK] tailscale reconnected after the restart (node identity preserved)"
      elif [ -n "$ts_id_before" ] && [ -n "$ts_id_after" ]; then
        echo "    [!] tailscale reconnected after the restart, but the node identity changed"
        echo "    [!] (was $ts_id_before, now $ts_id_after)"
      else
        echo "    [OK] tailscale reconnected after the restart"
      fi
      rm -f /tmp/.ts_key
      exit 0
    fi
    echo "    [*] the restart did not bring the node back; the node has to be registered again"
  fi

  # --- step B: register the node ------------------------------------------
  #
  # The node is not coming back on its own, so it is either gone from the
  # control plane or no longer authorized. Registering it again is the only
  # repair left, and it needs the auth key.
  if [ ! -s /tmp/.ts_key ]; then
    # Exit 0 on purpose: a key-less deploy is a supported degraded mode
    # (preflight warns, deploy.sh continues). But the node is NOT on the
    # tailnet — say that plainly so "deployed" is not read as "connected".
    echo "    [!] No TAILSCALE_AUTH_KEY; this host is NOT on the tailnet." >&2
    echo "        Run 'sudo tailscale up --reset --auth-key=...' on the host to connect it." >&2
    exit 0
  fi

  # The captured login output goes to a private mktemp file, not a fixed
  # /tmp path: a predictable name can be pre-created as a symlink and the
  # redirect would write through it. mktemp also creates it 0600, so the
  # plaintext key tailscale echoes never sits world-readable.
  ts_login_out="$(mktemp /tmp/.ts_login_out.XXXXXX)"
  # `tailscale up` echoes its own invocation. --auth-key=file: reads the
  # key from the staged file, so the secret is in neither the process
  # list nor the echoed command line. The sed below stays as a second
  # layer in case a future tailscale version echoes the resolved key.
  #
  # The exit status is read from the command, not from the pipeline. In a
  # pipeline the status is the LAST command's, so `... | tail -3` reports
  # tail's success and hides a failed login. With `|| true` on top, the
  # failure was invisible entirely: the deploy printed "[OK] deployed"
  # while Tailscale was still "Logged out". A failed login must fail the
  # step.
  #
  # The login is retried once. On a fresh install, tailscaled may still be
  # starting when the first attempt runs, and the attempt fails with a
  # transient error even though the key is valid. Observed on a live
  # sandbox: the deploy's attempt left the host logged out, and the same
  # key applied by hand one minute later succeeded.
  #
  # --reset drops the stale node identity first. Without it, `tailscale up`
  # on a host whose node the control plane has deleted refuses to
  # re-register and the login fails where a fresh registration would have
  # worked. This is the one place a new node id is minted, and it is only
  # reached when the identity-preserving restart did not work.
  # `tailscale up --reset` clears every setting it is not told
  # about — advertised routes and the exit node included — so
  # re-registering would silently drop the operator's config. Snapshot
  # the prefs and hand the supported ones back as flags. Without jq or
  # python3 the prefs cannot be read and the login behaves as before.
  ts_up_args=(--reset)
  ts_prefs_file="$(mktemp /tmp/.ts_prefs.XXXXXX 2>/dev/null || true)"
  if [ -n "$ts_prefs_file" ]; then
    sudo tailscale debug prefs > "$ts_prefs_file" 2>/dev/null || : > "$ts_prefs_file"
    ts_status_file="$ts_prefs_file.status"
    printf '%s' "$ts_status" > "$ts_status_file"
    ts_routes=""
    ts_exit_ip=""
    if command -v jq >/dev/null 2>&1; then
      { IFS= read -r ts_routes || true
        IFS= read -r ts_exit_ip || true
      } < <(jq -rs --slurpfile st "$ts_status_file" '
        .[0] as $prefs | $st[0] as $st |
        ([( $prefs.AdvertiseRoutes // [] )[]] | join(",")),
        ((( $prefs.ExitNodeID // "" ) | select(. != "")) as $id |
          ( $st.Peer[$id].TailscaleIPs // [] )[0] // "")
      ' "$ts_prefs_file" 2>/dev/null)
    elif command -v python3 >/dev/null 2>&1; then
      { IFS= read -r ts_routes || true
        IFS= read -r ts_exit_ip || true
      } < <(python3 - "$ts_prefs_file" "$ts_status_file" 2>/dev/null <<'PY'
import json, sys
try:
    prefs = json.load(open(sys.argv[1]))
except Exception:
    prefs = {}
try:
    st = json.load(open(sys.argv[2]))
except Exception:
    st = {}
routes = ",".join(prefs.get("AdvertiseRoutes") or [])
eid = prefs.get("ExitNodeID") or ""
ip = ""
if eid:
    peer = (st.get("Peer") or {}).get(eid) or {}
    ips = peer.get("TailscaleIPs") or []
    ip = ips[0] if ips else ""
print(routes)
print(ip)
PY
)
    fi
    [ -n "$ts_routes" ] && ts_up_args+=(--advertise-routes="$ts_routes")
    [ -n "$ts_exit_ip" ] && ts_up_args+=(--exit-node="$ts_exit_ip")
    rm -f "$ts_prefs_file" "$ts_status_file"
  fi
  echo "    [*] registering the node (this gives the host a new node id)"
  ts_login_ok=false
  for attempt in 1 2; do
    [ "$attempt" -gt 1 ] && echo "    [*] retrying tailscale login..."
    set +e
    sudo tailscale up "${ts_up_args[@]}" --auth-key="file:/tmp/.ts_key" > "$ts_login_out" 2>&1
    ts_rc=$?
    set -e
    # Redact the key from the captured output before printing it.
    sed -E 's/--auth-key=[^ ]*/--auth-key=***REDACTED***/g' "$ts_login_out" | tail -3
    if [ "$ts_rc" -eq 0 ]; then
      ts_login_ok=true
      break
    fi
    echo "    [!] tailscale up failed (exit $ts_rc)"
    # Give tailscaled a moment to finish starting before the retry — but
    # not after the last attempt, where nothing follows the sleep.
    if [ "$attempt" -lt 2 ]; then
      sleep 3
    fi
  done
  rm -f "$ts_login_out"
  if [ "$ts_login_ok" != true ]; then
    rm -f /tmp/.ts_key
    echo "    [FAIL] Tailscale login failed. The host is not connected." >&2
    echo "           Run 'sudo tailscale up --auth-key=...' on the host by hand." >&2
    exit 1
  fi
  # The login can succeed while the node is still not in the tailnet. The
  # control plane is asked again, so a login that did not take is a failure
  # of this step rather than a failure discovered three components later as
  # an unreachable gateway.
  if ! ts_wait_online "$ts_wait_max"; then
    rm -f /tmp/.ts_key
    echo "    [FAIL] Tailscale logged in but the control plane does not have the node." >&2
    echo "           The node may be expired or removed in the Tailscale admin console." >&2
    exit 1
  fi
  echo "    [OK] tailscale logged in and the control plane has the node"
fi
rm -f /tmp/.ts_key
