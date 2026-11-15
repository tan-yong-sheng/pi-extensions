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
#   rb_t3_link URL TOKEN ACCESS LABEL
#   rb_t3_unlink ENV_ID
#   rb_t3_list_links          one TSV row per link: id, label, status, urls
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

# rb_t3_link URL TOKEN [ACCESS] — link an environment into the local app.
#
# URL and TOKEN come from the remote's `t3 pair --tailscale` output (see
# scripts/t3-pair.sh). ACCESS defaults to full-access, the same default
# t3-pair.sh has always used. Prints the CLI's output; returns the CLI's
# status.
rb_t3_link() {
  local url="$1" token="$2" access="${3:-full-access}"
  local cmd
  cmd="$(rb_t3_cli)"
  [ -n "$cmd" ] || {
    echo "ERROR: no usable local 't3' CLI (looked on PATH and in ~/.local/bin)." >&2
    return 1
  }
  "$cmd" environment link "$url" --pairing-code "$token" --access "$access"
}

# rb_t3_unlink ENV_ID — drop one local link.
#
# Idempotent: an unknown id prints a note and succeeds, because the caller
# usually cannot tell "already gone" from "never was" and does not need to.
rb_t3_unlink() {
  local id="$1"
  local cmd
  cmd="$(rb_t3_cli)"
  if [ -z "$cmd" ]; then
    echo "    [!] No local 't3' CLI. Finish manually: t3 environment unlink $id"
    return 0
  fi
  if "$cmd" environment unlink "$id" >/dev/null 2>&1; then
    return 0
  fi
  # Unlink of an id the database does not know fails; that is the
  # "already gone" case, not an error.
  echo "    [!] could not unlink $id (maybe already gone); check: t3 environment list"
  return 0
}

# rb_t3_list_links — the local link table, one TSV row per environment.
#
# Columns: environmentId, label, status, comma-joined urls. Empty output
# and status 0 when the CLI is missing or the JSON is unreadable — the
# caller distinguishes "no match" from "could not ask" by capturing the
# output, exactly as t3-unpair.sh always has.
#
# The JSON shape is confirmed against the real CLI (t3 0.1.9):
#   [{"environmentId":"<uuid>","label":"...","urls":["..."],
#     "access":"...","linkedAt":"...","expiresAt":"...",
#     "lastReachedAt":"...","lastError":null,"status":"reachable"}]
rb_t3_list_links() {
  local cmd
  cmd="$(rb_t3_cli)"
  [ -n "$cmd" ] || return 0
  { "$cmd" environment list --json 2>/dev/null || true; } | python3 -c '
import json, sys
try:
    items = json.load(sys.stdin)
except Exception:
    sys.exit(0)
if not isinstance(items, list):
    sys.exit(0)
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

# rb_t3_resolve_id ALIAS... — print the link id matching any alias.
#
# The peer is often already gone, so this cannot ask it anything. It matches
# on what the local database kept when the link was made: the peer's own
# label, and the host part of the URL it was linked at. A Tailscale URL is
# https://<alias>.<tailnet>.ts.net, so the alias is a hostname component.
#
# Several spellings of the same host are tried by the caller (see
# rb_t3_alias_candidates), because the toolkit uses a provider prefix
# ("instabox:dev-box") while the T3 link records the machine by its own
# label ("instabox-dev-box") or by the host component of its URL.
rb_t3_resolve_id() {
  rb_t3_list_links | python3 -c '
import sys

aliases = [a for a in sys.argv[1:] if a]

def url_host(url):
    if "//" not in url:
        return ""
    return url.split("//", 1)[1].split("/", 1)[0].split(":")[0]

def matches(alias, label, hosts):
    if label == alias:
        return True
    return any(h == alias or alias in h.split(".") for h in hosts)

for line in sys.stdin:
    parts = line.rstrip("\n").split("\t")
    if len(parts) < 4:
        continue
    eid, label, urls = parts[0], parts[1], parts[3]
    hosts = [url_host(u) for u in urls.split(",") if u]
    for alias in aliases:
        if matches(alias, label, hosts):
            print(eid)
            break
    else:
        continue
    break' "$@"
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
}
