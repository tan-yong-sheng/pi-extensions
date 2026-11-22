#!/usr/bin/env bash
# lib/t3.sh — the control-machine half of T3 pairing.
#
# Pairing is two-sided. The TARGET half (ensure `t3 serve` is up, mint the
# token with `t3 pair --tailscale`, tear the Serve mapping down again) runs
# on the remote host and lives in scripts/t3-pair.sh and
# scripts/t3-unpair.sh. This file is the CONTROL half: link the environment
# into the local T3 Code app, list the links, resolve a host alias to a
# link, and unlink it.
#
# Everything here drives the local `t3` CLI. Nothing here talks to a
# remote: the caller passes what the remote half produced (a URL, a token)
# or what the local database already knows (a link id).
#
# Functions:
#   rb_t3_cli                 print the local t3 command, empty when unusable
#   rb_t3_enable_local_links  turn on the Labs "Linked environments" gate
#   rb_t3_link URL TOKEN ACCESS LABEL
#   rb_t3_unlink ENV_ID
#   rb_t3_list_links          one TSV row per link: id, label, status, urls
#   rb_t3_link_expiry ALIAS  the expiry timestamp of the link matching ALIAS
#   rb_t3_resolve_id ALIAS... resolve a host alias to a link id, via the list
#
# Dependencies: python3 (for the JSON link table). The t3 CLI itself is
# resolved lazily by rb_t3_cli, so sourcing this file needs nothing.

# rb_t3_cli — print the local t3 command, empty when there is none.
#
# PATH first, then ~/.local/bin/t3. A CLI that is present but not runnable
# (a sandbox that denies executing ~/.t3, a broken launcher) counts as
# absent: `command -v` says nothing about that, so the CLI is asked once.
rb_t3_cli() {
  local cmd=""
  if command -v t3 >/dev/null 2>&1; then
    cmd="t3"
  elif [ -x "$HOME/.local/bin/t3" ]; then
    cmd="$HOME/.local/bin/t3"
  fi
  [ -n "$cmd" ] || return 0
  if ! "$cmd" --version >/dev/null 2>&1; then
    echo "WARNING: found '$cmd' but it cannot be run." >&2
    return 0
  fi
  printf '%s\n' "$cmd"
}

# rb_t3_enable_local_links — turn on the Labs "Linked environments" gate.
#
# Peer links are a Labs beta: the server refuses `t3 environment link` with
# "Linked environments is off on this machine" until the boolean is set in
# ~/.t3/userdata/settings.json. There is no CLI flag for it, but the file is
# the server's own settings file (settingsPath in the server config), and a
# running server watches it and revalidates within ~100ms of a write — so
# editing the file takes effect live, no restart.
#
# A gate that is already true is left alone. One that is off — or absent, which
# is the default install — is turned back on and the function says so on stderr,
# because the link cannot register without it: an operator who deliberately
# turned the gate off is overridden for the link and told, rather than left with
# a refusal that reads like a broken pairing code. JSON-mangled with python3; if
# python3 is missing or the file is unreadable JSON the function stays silent
# and the link attempt below surfaces the real error.
rb_t3_enable_local_links() {
  command -v python3 >/dev/null 2>&1 || return 0
  python3 - <<'PY' >/dev/null || return 0
import fcntl
import json
import os
import sys
import tempfile

path = os.path.expanduser("~/.t3/userdata/settings.json")
try:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    # flock serializes kit writers; the t3 server does not take this lock,
    # so the file is re-read inside it — the lost-update window is the dump.
    lock_fd = os.open(path + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
except OSError:
    raise SystemExit(0)
try:
    fcntl.flock(lock_fd, fcntl.LOCK_EX)
    try:
        with open(path) as f:
            settings = json.load(f)
    except FileNotFoundError:
        settings = {}
    except Exception:
        raise SystemExit(0)
    if settings.get("linkedEnvironmentsEnabled") is True:
        raise SystemExit(0)
    # An explicit false is a deliberate opt-out and gets a different note:
    # the operator set it, so say the kit overrode it rather than pretending
    # the gate was simply never configured.
    was_off = "linkedEnvironmentsEnabled" in settings
    settings["linkedEnvironmentsEnabled"] = True
    # Write-then-rename: a crash mid-dump must not leave a truncated
    # settings.json behind. mkstemp gives a unique name in the same
    # directory (same filesystem, so os.replace is atomic), then the
    # original mode is copied across before the rename.
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".settings-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(settings, f, indent=2)
            f.write("\n")
        try:
            os.chmod(tmp, os.stat(path).st_mode & 0o777)
        except OSError:
            pass
        os.replace(tmp, path)
        if was_off:
            sys.stderr.write(
                '    [note] Labs "Linked environments" was off; the kit turned it back on so this\n'
                '           link can register (turn it off again after pairing if that was deliberate).\n'
            )
        else:
            sys.stderr.write(
                '    [note] turned on Labs "Linked environments" in ~/.t3/userdata/settings.json\n'
                '           so the link can register.\n'
            )
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
finally:
    try:
        os.close(lock_fd)
    except OSError:
        pass
PY
}

# rb_t3_link URL TOKEN [ACCESS] — link an environment into the local app.
#
# URL and TOKEN come from the remote's `t3 pair --tailscale` output (see
# scripts/t3-pair.sh). ACCESS defaults to full-access, the same default
# t3-pair.sh has always used. Prints the CLI's output; returns the CLI's
# status. Enables the Labs gate first, because a default install has it off
# and the CLI has no other way to turn it on (verified live 2026-11-16:
# writing the key into settings.json is picked up by the running server
# without a restart).
rb_t3_link() {
  rb_t3_enable_local_links
  local url="$1" token="$2" access="${3:-full-access}"
  local cmd
  cmd="$(rb_t3_cli)"
  [ -n "$cmd" ] || {
    echo "ERROR: no usable local 't3' CLI (looked on PATH and in ~/.local/bin)." >&2
    return 1
  }
  "$cmd" environment link "$url" --pairing-code "$token" --access "$access"
}

# rb_t3_desktop_app_running — reports whether the T3 Code desktop app appears to
# be running on this machine. The app registers a host in its Environments list
# only after a human clicks Allow, and it can only show that prompt while it
# runs, so a host paired while the app is off ends up peer-linked with the app
# side never set up. This is the one app-side condition the kit can see; the
# catalog itself is encrypted and has no CLI (GUIDE.md).
#
# The signal is a process scan for the app's install path, the same path
# rb_t3_open_app_link launches. It is deliberately NOT the `t3code` systemd
# user unit: that unit runs `t3 serve` on a target, so it says nothing about
# the desktop app on the control machine.
rb_t3_desktop_app_running() {
  pgrep -f 'T3 Code' >/dev/null 2>&1
}

# rb_t3_offer_app_link PAIR_OUT — surface the app link from a remote
# pairing run: print it, warn when the desktop app is not running, try
# to open it, and record the outcome in PAIR_APP_PENDING / PAIR_NOTE for
# the caller's summary. The app link is the second, one-time credential;
# only it populates the desktop app's "Environments" catalog, and only
# after a human clicks Allow. Always returns 0 — a missing or
# unopenable app link never fails the pair.
rb_t3_offer_app_link() {
  local pair_out="$1"
  local app_row app_link

  app_row="$(printf '%s\n' "$pair_out" | awk -F'\t' '$1 == "APP" {print; exit}')"
  if [ -z "$app_row" ]; then
    echo "    [skip] no app link in the pairing output (older t3 build)"
    PAIR_NOTE="no app link in the pairing output; the app's environment list will not show it"
    return 0
  fi
  app_link="$(printf '%s' "$app_row" | awk -F'\t' '{print $2}')"

  # The app link is printed as well as opened. The opener consumes it, so
  # without this the operator has no way to open it again — and the link
  # is one-time, so "open it again" is exactly what they need when the
  # app does not come to the foreground.
  echo "    [OK] app link (open this in T3 Code, then click Allow):"
  echo "        $app_link"

  # From here on an app-side approval is outstanding: the link exists
  # and a human still has to open it and click Allow.
  PAIR_APP_PENDING=true

  # The app can only show the Allow prompt while it is running, so a
  # host paired while it is off ends up peer-linked with the app side
  # never set up. The catalog cannot be read back, so this check is the
  # one early warning the kit can give.
  if ! rb_t3_desktop_app_running; then
    echo "    [WARN] the T3 Code desktop app does not appear to be running;" >&2
    echo "           start it, then open the link above and click Allow." >&2
  fi

  if [ "$RB_OPEN_APP_LINKS" != true ]; then
    PAIR_NOTE="the app link was not opened (--no-open); the app's environment list will not show it yet"
    return 0
  fi

  # Open the URL with the desktop app's handler. gio handles custom
  # schemes on GNOME; xdg-open often does not; the binary itself is the
  # last resort and works everywhere.
  if rb_t3_open_app_link "$app_link"; then
    echo "    [*] T3 Code is asking to add this environment — click Allow to finish."
    # The app link is what populates the app's environment catalog. Until
    # a human clicks Allow, the host is still missing from the app even
    # though the peer link works — and that is the state that made a
    # peer-linked host look like it had vanished.
    PAIR_NOTE="the app link was opened; the app's environment list shows this host once Allow is clicked"
  else
    echo "    [WARN] could not open the app link; open it manually:" >&2
    PAIR_NOTE="the app link was not opened; the app's environment list will not show it until you open it and click Allow"
  fi
  return 0
}

# rb_t3_open_app_link LINK — hand a t3code:// app link to the desktop app.
#
# The app link is a second, one-time credential, separate from the peer
# link. Only the app link populates the desktop app's "Environments"
# catalog, and only after a human clicks Allow. Opening it is the whole
# of what the machine can do; the approval is the human's.
#
# Returns 0 when something took the URL, 1 when nothing did — the caller
# then prints the link so the operator can open it by hand.
rb_t3_open_app_link() {
  local link="$1"
  [ -n "$link" ] || return 1
  # The link must be a t3code:// URI: this value goes straight to
  # gio / xdg-open / the t3code binary, and deploy.sh passes whatever the
  # remote half printed. Anything else is refused before it can become an
  # arbitrary handler invocation.
  case "$link" in
    t3code://*) ;;
    *) return 1 ;;
  esac
  case "$link" in
    *[[:cntrl:]]*) return 1 ;;
  esac
  if command -v gio >/dev/null 2>&1 && gio open "$link" 2>/dev/null; then
    return 0
  fi
  if command -v xdg-open >/dev/null 2>&1 && xdg-open "$link" 2>/dev/null; then
    return 0
  fi
  if [ -x "/opt/T3 Code (Nightly)/t3code" ]; then
    "/opt/T3 Code (Nightly)/t3code" "$link" &
    local pid=$!
    # A background launch returns 0 before exec succeeds, so a missing
    # loader or bad interpreter would still read as "the app is asking".
    # Give the child a moment; if it is still alive, it took the link. If
    # it exited, its status says whether the handoff succeeded (an
    # already-running single-instance app exits 0 after forwarding).
    sleep 0.2
    if kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    local st=0
    wait "$pid" || st=$?
    return "$st"
  fi
  return 1
}

# rb_t3_unlink ENV_ID — drop one local link.
#
# Returns 1 when the CLI is unusable or the id is still listed afterwards.
# An id that is already absent from the link table counts as success: the
# desired end state is reached, and the caller cannot tell "already gone"
# from "never was" anyway.
rb_t3_unlink() {
  local id="$1"
  local cmd links
  cmd="$(rb_t3_cli)"
  if [ -z "$cmd" ]; then
    echo "    [!] No local 't3' CLI. Finish manually: t3 environment unlink $id"
    return 1
  fi
  if "$cmd" environment unlink "$id" >/dev/null 2>&1; then
    return 0
  fi
  # The unlink failed. That is only acceptable when the id is genuinely
  # gone from the link table; confirm before reporting success.
  if ! links="$(rb_t3_list_links)"; then
    echo "    [!] could not unlink $id and could not list links to confirm; check: t3 environment list"
    return 1
  fi
  if ! printf '%s\n' "$links" | awk -F '\t' -v id="$id" '$1 == id { found=1 } END { exit(found ? 0 : 1) }'; then
    return 0
  fi
  echo "    [!] could not unlink $id; check: t3 environment list"
  return 1
}

# rb_t3_list_links — the local link table, one TSV row per environment.
#
# Columns: environmentId, label, status, comma-joined urls. Returns 1
# when the CLI is missing, the list command fails, or the JSON cannot be
# parsed; an empty successful listing still returns 0.
#
# The JSON shape is confirmed against the real CLI (t3 0.1.9):
#   [{"environmentId":"<uuid>","label":"...","urls":["..."],
#     "access":"...","linkedAt":"...","expiresAt":"...",
#     "lastReachedAt":"...","lastError":null,"status":"reachable"}]
rb_t3_list_links() {
  local cmd json
  cmd="$(rb_t3_cli)"
  [ -n "$cmd" ] || return 1
  json="$("$cmd" environment list --json 2>/dev/null)" || return 1
  printf '%s\n' "$json" | python3 -c '
import json, sys
try:
    items = json.load(sys.stdin)
except Exception:
    sys.exit(1)
if not isinstance(items, list):
    sys.exit(1)
for i in items:
    if not isinstance(i, dict):
        continue
    print("\t".join([
        i.get("environmentId", ""),
        i.get("label", "") or "",
        i.get("status", "") or "",
        ",".join(i.get("urls") or []),
    ]))'
}

# rb_t3_link_expiry ALIAS... — print the expiry timestamp of the link that
# matches any of the aliases.
#
# A peer link does not last forever: the CLI records an expiresAt, and when
# it passes the environment stops being reachable. The operator has no other
# way to learn the date, because nothing in the deploy output says when the
# link they just made will die. So the summary reports it.
#
# The same alias matching as rb_t3_resolve_id, and the same tolerance for a
# missing CLI or a failed list command — those are real errors the caller
# can act on. An unparseable or matchless list still prints nothing and
# returns 0: an expiry that cannot be read is a note, never a failure.
rb_t3_link_expiry() {
  local cmd json
  cmd="$(rb_t3_cli)"
  [ -n "$cmd" ] || return 1
  json="$("$cmd" environment list --json 2>/dev/null)" || return 1
  printf '%s\n' "$json" | python3 -c '
import json, sys

try:
    items = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if not isinstance(items, list):
    sys.exit(0)

aliases = [a for a in sys.argv[1:] if a]

def url_host(url):
    if "//" not in url:
        return ""
    return url.split("//", 1)[1].split("/", 1)[0].split(":")[0]

def matches(alias, label, hosts):
    if label == alias:
        return True
    return any(h == alias or alias in h.split(".") for h in hosts)

for i in items:
    if not isinstance(i, dict):
        continue
    label = i.get("label", "") or ""
    hosts = [url_host(u) for u in (i.get("urls") or []) if u]
    for alias in aliases:
        if matches(alias, label, hosts):
            expiry = i.get("expiresAt") or ""
            if expiry:
                print(expiry)
            sys.exit(0)
' "$@"
}

# rb_t3_resolve_id ALIAS... — print the link id matching any alias.
#
# The peer is often already gone, so this cannot ask it anything. It matches
# on what the local database kept when the link was made: the peer's own
# label, and the host part of the URL it was linked at. A Tailscale URL is
# https://<alias>.<tailnet>.ts.net, so the alias is a hostname component.
# Exact label/host matches print before component matches.
#
# Returns 0 with empty output when the list cannot be read: deploy.sh calls
# this under `set -e` in a bare assignment, so a lookup failure must not
# abort the caller — "no match" and "could not ask" are the same answer
# here, and the caller checks rb_t3_cli separately when it needs to tell
# them apart.
#
# Several spellings of the same host are tried by the caller (see
# rb_t3_alias_candidates), because the toolkit uses a provider prefix
# ("instabox:dev-box") while the T3 link records the machine by its own
# label ("instabox-dev-box") or by the host component of its URL.
rb_t3_resolve_ids() {
  rb_t3_list_links | python3 -c '
import sys

aliases = [a for a in sys.argv[1:] if a]

def url_host(url):
    if "//" not in url:
        return ""
    return url.split("//", 1)[1].split("/", 1)[0].split(":")[0]

seen = set()
rows = []
for line in sys.stdin:
    parts = line.rstrip("\n").split("\t")
    if len(parts) < 4:
        continue
    eid, label, urls = parts[0], parts[1], parts[3]
    if not eid or eid in seen:
        continue
    hosts = [url_host(u) for u in urls.split(",") if u]
    rows.append((eid, label, hosts))
    seen.add(eid)

def strict(alias, label, hosts):
    return label == alias or alias in hosts

def loose(alias, label, hosts):
    return any(alias in h.split(".") for h in hosts)

# Strict matches are claimed first so a loose component hit never shadows
# an exact one; every matching row is still printed.
emitted = set()
for eid, label, hosts in rows:
    if any(strict(a, label, hosts) for a in aliases):
        print(eid)
        emitted.add(eid)
for eid, label, hosts in rows:
    if eid in emitted:
        continue
    if any(loose(a, label, hosts) for a in aliases):
        print(eid)
        emitted.add(eid)' "$@"
}

# rb_t3_resolve_id ALIAS... — print the first link id matching any alias.
#
# Callers that must not guess between several matches want
# rb_t3_resolve_ids instead: this one keeps the historical first-match
# behaviour for deploy.sh's best-effort cleanup path.
rb_t3_resolve_id() {
  rb_t3_resolve_ids "$@" | head -1
}

# rb_t3_host_linked HOST — 0 when the local T3 app holds a peer link for HOST.
#
# Pairing is a LOCAL credential (`t3 environment link`), not a remote
# component, so the target's component state cannot see it. A caller that
# tears the link down and does not put it back needs to know first whether
# the link was there.
#
# The host is tried in every spelling the link table may use: the target
# as written, the bare name, and the provider-prefixed label.
rb_t3_host_linked() {
  local host="$1" alias
  while IFS= read -r alias; do
    [ -n "$alias" ] || continue
    if [ -n "$(rb_t3_resolve_id "$alias" 2>/dev/null)" ]; then
      return 0
    fi
  done <<< "$(rb_t3_alias_candidates "$host")"
  return 1
}

# rb_t3_alias_candidates HOST — the alias spellings to try for one target.
#
# "instabox:dev-box" also has to match a link labelled "instabox-dev-box",
# and the sandbox's own hostname has that form.
rb_t3_alias_candidates() {
  local host="$1"
  printf '%s\n' "$host"
  case "$host" in
    *:*) printf '%s\n' "${host##*:}"; printf '%s\n' "${host%%:*}-${host##*:}" ;;
  esac
  # SSH spellings carry a port and/or login ("user@host:2222"); the T3
  # link records the machine by its hostname, so offer that too.
  local rest="${host%:*}" suffix="${host##*:}"
  if [[ "$suffix" =~ ^[0-9]+$ ]] && [ "$rest" != "$host" ] && [ -n "$rest" ]; then
    host="$rest"
  fi
  case "$host" in
    *@*) printf '%s\n' "${host##*@}" ;;
  esac
}
