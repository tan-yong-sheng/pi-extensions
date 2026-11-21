#!/usr/bin/env bash
# component-state.sh — report the presence of every deployed component on
# this target, one "key=STATE" line per component.
#
# Run on the target by scripts/verify-fleet.sh. The state vocabulary is
# fixed so the caller can compare it against what the deploy promised:
#
#   installed   the component is present and looks usable
#   absent      the component is not there
#   broken      the component is half-there (part of it is missing)
#
# The states describe what is ON THE TARGET. They say nothing about
# whether the component works; that is what the kit's own probe.sh is for.
# This script answers "is it there?", which is the question an uninstall
# has to answer and the question a deploy's parity check asks.
set -uo pipefail

export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

present=0
absent=0
broken=0

# report KEY STATE [DETAIL]
report() {
  local key="$1" state="$2" detail="${3:-}"
  case "$state" in
    installed) present=$((present + 1)) ;;
    absent)    absent=$((absent + 1)) ;;
    broken)    broken=$((broken + 1)) ;;
  esac
  if [ -n "$detail" ]; then
    echo "$key=$state ($detail)"
  else
    echo "$key=$state"
  fi
}

# sha256_of FILE — portable digest: sha256sum on Linux, shasum -a 256 on
# macOS. Prints nothing when the file cannot be read or no tool exists;
# callers must treat an empty result as "cannot compare", never as a match.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" 2>/dev/null | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1
  fi
}

# --- tailscale ------------------------------------------------------------
# The binary, the daemon and the node are three different things. The
# deploy installs the binary and logs the node in; the teardown removes
# the binary only if the deploy installed it.
#
# The daemon running is not the same as the node being on the tailnet. A
# node the control plane has deleted keeps its daemon and its cached
# address, so `tailscale ip -4` still answers. The control plane's own
# answer is the one that counts, and it is reported in the detail so the
# doctor can read it without a second trip to the host.
if command -v tailscale >/dev/null 2>&1; then
  ts_online="unknown"
  ts_json="$(tailscale status --json 2>/dev/null || true)"
  if [ -n "$ts_json" ]; then
    if command -v jq >/dev/null 2>&1; then
      if printf '%s' "$ts_json" | jq -e '.Self.Online == true' >/dev/null 2>&1; then
        ts_online="true"
      else
        ts_online="false"
      fi
    elif command -v python3 >/dev/null 2>&1; then
      ts_online="$(printf '%s' "$ts_json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print("true" if (d.get("Self") or {}).get("Online") is True else "false")
except Exception:
  print("unknown")' 2>/dev/null || echo unknown)"
    fi
  fi
  if systemctl is-active --quiet tailscaled 2>/dev/null; then
    case "$ts_online" in
      true)  report tailscale installed "daemon running, on the tailnet" ;;
      false) report tailscale broken "daemon running, but the control plane has dropped this node" ;;
      *)     report tailscale broken "daemon running, control plane state unknown" ;;
    esac
  else
    report tailscale broken "binary present, tailscaled not running"
  fi
else
  report tailscale absent
fi

# --- magpie (the CLI) ----------------------------------------------------
if command -v magpie >/dev/null 2>&1; then
  report magpie installed "$(magpie --version 2>/dev/null | head -1)"
else
  report magpie absent
fi

# --- magpie daemon (the web service) -------------------------------------
# The daemon is a systemd user service named magpie.service. Its presence
# and its process are asked separately: a unit file with no running
# process is the "half-there" state the teardown must not leave behind.
magpie_daemon=""
if command -v magpie >/dev/null 2>&1; then
  magpie_daemon="$(magpie daemon status 2>&1 | head -1 || true)"
fi
if systemctl --user list-unit-files 2>/dev/null | grep -q '^magpie.service'; then
  if systemctl --user is-active --quiet magpie 2>/dev/null; then
    report magpie-daemon installed "magpie.service active"
  else
    report magpie-daemon broken "magpie.service present but not active"
  fi
elif pgrep -f 'magpie serve' >/dev/null 2>&1; then
  report magpie-daemon installed "process running, no unit file"
else
  report magpie-daemon absent
fi

# --- provider (the hub gateway registration) -----------------------------
# The provider is a Magpie configuration entry, not a file. It is asked
# of Magpie's own store, because that is where it lives: `magpie ls` lists
# agents and their settings, so a substring match there misses a provider
# no agent uses yet and false-positives on any name or path containing
# "hub".
if command -v magpie >/dev/null 2>&1; then
  provider_json="${XDG_CONFIG_HOME:-$HOME/.config}/magpie/providers.json"
  provider_found=0
  if [ -f "$provider_json" ]; then
    if command -v jq >/dev/null 2>&1; then
      jq -e 'any(.providers[]?; .id == "hub")' "$provider_json" >/dev/null 2>&1 && provider_found=1
    elif command -v python3 >/dev/null 2>&1; then
      python3 -c 'import json,sys
try:
  d=json.load(open(sys.argv[1]))
  sys.exit(0 if any(p.get("id") == "hub" for p in d.get("providers", [])) else 1)
except Exception:
  sys.exit(1)' "$provider_json" && provider_found=1
    else
      # Last resort on a host with neither jq nor python3. The pattern can
      # also match a group's id, which is a known, accepted imprecision.
      grep -qE '"id"[[:space:]]*:[[:space:]]*"hub"' "$provider_json" && provider_found=1
    fi
  fi
  if [ "$provider_found" = 1 ]; then
    report provider installed "hub registered"
  else
    report provider absent "no hub provider"
  fi
else
  report provider absent "no magpie"
fi

# --- agent routing -------------------------------------------------------
# The agents pointed at the hub's routing group. The list is the one
# scripts/agent-routing.sh sets up.
#
# Each agent is asked for its own model rather than grepped out of the
# table `magpie ls` prints. The table shows the agent's settings file
# beside its model, so a row can match on the path instead of the agent:
# "hub/group/router-coding ... ~/.pi/agent/settings.json" contains both
# "hub/" and "pi", which counted the Pi row for every agent whose name
# appears in a path. It also misses an agent whose CLI is not installed,
# because such a row carries "CLI not found" in the model column and no
# model at all.
if command -v magpie >/dev/null 2>&1; then
  routed=0
  total=0
  for a in pi claude codex opencode dsh hermes; do
    total=$((total + 1))
    case "$(magpie "$a" model 2>&1 | head -1)" in
      *hub/*) routed=$((routed + 1)) ;;
    esac
  done
  # All or nothing: the deploy points every agent it knows at the group,
  # so a partial count means some routings failed — half-configured is
  # broken, not installed.
  if [ "$routed" -eq "$total" ]; then
    report agent-routing installed "$routed/$total agents routed"
  elif [ "$routed" -gt 0 ]; then
    report agent-routing broken "only $routed/$total agents routed"
  else
    report agent-routing absent "no agent routed at the hub"
  fi
else
  report agent-routing absent "no magpie"
fi

# --- t3 (the CLI) --------------------------------------------------------
if command -v t3 >/dev/null 2>&1; then
  report t3 installed "$(t3 --version 2>/dev/null | head -1)"
else
  report t3 absent
fi

# --- t3 daemon (the t3 serve service) ------------------------------------
if systemctl --user list-unit-files 2>/dev/null | grep -q '^t3code.service'; then
  if systemctl --user is-active --quiet t3code 2>/dev/null; then
    report t3-daemon installed "t3code.service active"
  else
    report t3-daemon broken "t3code.service present but not active"
  fi
elif pgrep -f 't3 serve' >/dev/null 2>&1; then
  report t3-daemon installed "process running, no unit file"
else
  report t3-daemon absent
fi

# --- pi (the coding agent) ----------------------------------------------
if command -v pi >/dev/null 2>&1; then
  report pi installed "$(pi --version 2>/dev/null | head -1)"
else
  report pi absent
fi

# --- extensions (the synced tree) ----------------------------------------
if [ -d "$HOME/.pi/agent/extensions" ]; then
  n="$(find "$HOME/.pi/agent/extensions" -maxdepth 1 -mindepth 1 \( -type d -o -name '*.ts' -o -name '*.js' \) 2>/dev/null | wc -l | tr -d ' ')"
  if [ "$n" -gt 0 ]; then
    report extensions installed "$n entries"
  else
    report extensions broken "the tree is empty"
  fi
else
  report extensions absent
fi

# --- ext-deps (the extension binaries) -----------------------------------
#
# The list of dependencies comes from the install marker, which records
# what ext-deps.sh actually installed. A hardcoded list is wrong twice
# over: it goes stale when binary-deps.ts changes, and it makes an
# uninstalled host look broken — every name in it would be "missing" when
# in fact the uninstall removed exactly what it should have.
#
# With no marker there is nothing to judge. The host may never have had the
# dependencies, or the uninstall may have taken them away on purpose. Both
# are "absent", not "broken".
DEP_MARKER="$HOME/.rb-installed-ext-deps"
if [ -f "$DEP_MARKER" ]; then
  deps="$(sed '/^$/d' "$DEP_MARKER")"
  if [ -z "$deps" ]; then
    # ext-deps.sh ran but installed nothing: every required binary was
    # already present, so the marker is empty on purpose. Judge by the
    # required set probe.sh checks instead of calling it broken.
    deps="dcg
pueue
pueued"
  fi
  missing=""
  while IFS= read -r dep; do
    [ -n "$dep" ] || continue
    command -v "$dep" >/dev/null 2>&1 || missing="$missing $dep"
  done <<< "$deps"
  if [ -n "$missing" ]; then
    report ext-deps broken "missing:$missing"
  else
    report ext-deps installed "$(printf '%s\n' "$deps" | tr '\n' ' ' | sed 's/ $//')"
  fi
else
  report ext-deps absent "no install marker"
fi

# --- dotfiles repo (the synced payload) ---------------------------------
if [ -d "$HOME/.pi/agent/dotfiles" ]; then
  n="$(find "$HOME/.pi/agent/dotfiles" -type f 2>/dev/null | wc -l | tr -d ' ')"
  if [ "$n" -gt 0 ]; then
    report dotfiles-repo installed "$n files"
  else
    report dotfiles-repo broken "the tree is empty"
  fi
else
  report dotfiles-repo absent
fi

# --- dotfiles (the ~/.config mirror) ------------------------------------
# The mirror is the payload's .config tree copied under ~/.config. It is
# checked by content: the same file, the same bytes.
payload="$HOME/.pi/agent/dotfiles/.config"
if [ ! -d "$payload" ]; then
  report dotfiles absent "no payload to mirror"
elif ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
  # Without a digest tool every comparison would be "" = "" — a silent
  # pass. Say so instead.
  report dotfiles broken "no sha256sum or shasum on this host"
else
  total=0; matched=0; drifted=""
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    total=$((total + 1))
    rel="${f#"$payload"/}"
    if [ -f "$HOME/.config/$rel" ]; then
      want="$(sha256_of "$f")"
      got="$(sha256_of "$HOME/.config/$rel")"
      [ -n "$want" ] && [ "$want" = "$got" ] && matched=$((matched + 1)) || drifted="$drifted $rel"
    else
      drifted="$drifted $rel"
    fi
  done < <(find "$payload" -type f 2>/dev/null | sort)
  if [ "$total" -eq 0 ]; then
    report dotfiles broken "the payload has no .config tree"
  elif [ "$matched" -eq "$total" ]; then
    report dotfiles installed "$matched/$total mirrored"
  else
    report dotfiles broken "$matched/$total mirrored, drifted:$drifted"
  fi
fi

# --- the deploy's own markers --------------------------------------------
# These are the files that tell the teardown what it owns. They are not a
# component, but their presence is what makes an uninstall able to undo
# the install, so the count is reported.
markers=""
for m in .rb-installed-tailscale .rb-installed-pi .rb-enabled-linger .rb-installed-ext-deps .rb-dotfiles-manifest; do
  [ -f "$HOME/$m" ] && markers="$markers $m"
done
echo "markers=${markers:-none}"

echo "SUMMARY present=$present absent=$absent broken=$broken"
