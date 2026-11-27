set -euo pipefail
# probe.sh — report the state of one fleet component (or all of them).
#
# Runs on the target. The mode argument selects what to report; see
# lib/components.tsv for the component list, the group each component
# belongs to, and its probe mode.
#
# Two kinds of mode exist:
#
#   <component>      one component's fields, pipe-separated.
#                    e.g. "pi" -> present|version|extensions|runtime
#
#   group:<group>    one top-level product group's wide schema,
#                    pipe-separated. A group schema carries the overview
#                    fields first, then the drill-down detail, so a
#                    drill-down needs one remote round trip per host.
#
#   overview         one "<group>:<status>" pair per group, so the caller
#                    reads a column by key and a new group cannot shift
#                    the columns of an existing one. Its second argument is
#                    the magpie sync section set (see below).
#
#   packs            one "name|present|version" line per enabled pack
#                    (ADR-018). The enabled list arrives as the second
#                    argument, one "name<TAB>probe-command" line per pack:
#                    the target has no pack manifests, so the control
#                    machine decides what to run and this side only runs it.
#
# The second argument is mode-specific:
#   extensions      the number of tracked extension entries the control
#                   machine expects to have synced
#   group:pi        the same expected extension count
#   dotfiles        a manifest file staged on the target: one
#                   "<sha256>  <relative-path>" line per tracked dotfile,
#                   where the relative path is under $HOME
#   group:dotfiles  the same manifest path
#   packs           the enabled pack list, one "name<TAB>probe-command"
#                   line per pack
#   overview        the magpie sync section set (see below)
#   group:magpie    the same
#
# The magpie sync section set is the control machine's configured
# [services.magpie.sync] sections csv; empty means the library-only shape.
mode="${1:-overview}"

export PATH="$HOME/.local/bin:$HOME/.magpie/bin:$PATH"

safe() { printf '%s' "${1:-}" | tr '\n\r\t|' '    ' | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//'; }

magpie_present=0
if command -v magpie >/dev/null 2>&1; then magpie_present=1; fi
t3_present=0
if command -v t3 >/dev/null 2>&1; then t3_present=1; fi
ts_present=0
if command -v tailscale >/dev/null 2>&1; then ts_present=1; fi
pi_present=0
if command -v pi >/dev/null 2>&1; then pi_present=1; fi

# --- magpie ---------------------------------------------------------------
daemon="MISSING"; magpie_ver=""
if [ "$magpie_present" -eq 1 ]; then
  magpie_ver="$(safe "$(magpie --version 2>/dev/null | head -1 || true)")"
  # `magpie daemon status` exits 0 even when the service is not installed,
  # so its output decides, not its exit code. The output is captured before
  # it is truncated: piping a multi-line command straight into `head` gives
  # it a SIGPIPE, and under `pipefail` that fails the whole probe.
  daemon_out="$(magpie daemon status 2>&1 || true)"
  daemon_out="$(printf '%s' "$daemon_out" | head -1)"
  case "$daemon_out" in
    *"isn't installed"*|*"not installed"*|"") daemon="DOWN" ;;
    # OK only on an explicit running signal. Any other nonempty output —
    # an error, a usage message, an unexpected status line — is DOWN, not
    # OK: the probe must not launder a broken daemon into a healthy one.
    *running*|*Running*|*active*|*Active*|*healthy*|*Healthy*|*ready*|*Ready*)
      daemon="OK" ;;
    *) daemon="DOWN" ;;
  esac
fi

# --- t3 -------------------------------------------------------------------
t3_ver=""; t3_svc=""; t3_mode=""
if [ "$t3_present" -eq 1 ]; then
  t3_ver="$(safe "$(t3 --version 2>/dev/null | head -1 || true)")"
  if pgrep -f 't3 serve' >/dev/null 2>&1; then
    t3_svc="active"
  elif pgrep -x t3 >/dev/null 2>&1; then
    t3_svc="active"
  else
    t3_svc="inactive"
  fi
  if [ "$t3_svc" = "active" ]; then
    if pgrep -f 't3 serve' >/dev/null 2>&1; then
      t3_mode="daemon"
    elif pgrep -x t3 >/dev/null 2>&1 && ! pgrep -f 't3 serve' >/dev/null 2>&1; then
      t3_mode="gui"
    else
      t3_mode="unknown"
    fi
  else
    t3_mode="-"
  fi
fi

# --- tailscale ------------------------------------------------------------
#
# The backend state alone is not health. A wedged tailscaled answers
# `tailscale status` with exit 0 and BackendState=Running while its control
# connection is dead (observed live 2026-11-15: `map response long-poll
# timed out` for hours, Self.Online=false, non-empty Health[], Serve HTTPS
# dead — the status still read OK). So the probe also reads Self.Online and
# Health[] from the same JSON, and the column degrades when either says the
# control connection is broken.
ts_state=""; ts_ip=""; ts_ver=""; ts_online=""; ts_health=""; ts_via_json="0"
if [ "$ts_present" -eq 1 ]; then
  ts_ver="$(safe "$(tailscale version 2>/dev/null | head -1 || true)")"
  ts_ip="$(safe "$(tailscale ip -4 2>/dev/null | head -1 || true)")"
  if command -v python3 >/dev/null 2>&1; then
    ts_json="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  state=d.get("BackendState","")
  online=(d.get("Self") or {}).get("Online")
  health=d.get("Health") or []
  print(state)
  print("true" if online is True else "false" if online is False else "")
  print(" | ".join(str(h) for h in health))
except Exception:
  pass' 2>/dev/null || true)"
    ts_state="$(printf '%s\n' "$ts_json" | sed -n '1p')"
    ts_online="$(printf '%s\n' "$ts_json" | sed -n '2p')"
    ts_health="$(printf '%s\n' "$ts_json" | sed -n '3p')"
    # Only the JSON path carries Self.Online and Health[]; the text
    # fallback below cannot prove the control connection is alive.
    [ -n "$ts_state" ] && ts_via_json="1"
  fi
  if [ -z "$ts_state" ]; then
    ts_state="$(tailscale status --peers=false 2>&1 | head -1 || true)"
  fi
  ts_state="$(safe "$ts_state")"
  ts_health="$(safe "$ts_health")"
fi

# --- pi coding agent ------------------------------------------------------
pi_ver=""; pi_ext_count="0"; pi_runtime=""
if [ "$pi_present" -eq 1 ]; then
  pi_ver="$(safe "$(pi --version 2>/dev/null | head -1 || true)")"
  if command -v bun >/dev/null 2>&1; then
    pi_runtime="bun $(bun --version 2>/dev/null | head -1 || true)"
  elif command -v node >/dev/null 2>&1; then
    pi_runtime="node $(node --version 2>/dev/null | head -1 || true)"
  fi
  pi_runtime="$(safe "$pi_runtime")"
fi

# The extensions tree is synced independently of the pi CLI
# (--no-coding-agent deployments still get it), so count it outside
# the pi_present branch.
if [ -d "$HOME/.pi/agent/extensions" ]; then
  pi_ext_count="$(find "$HOME/.pi/agent/extensions" -maxdepth 1 -mindepth 1 \( -type d -o -name '*.ts' -o -name '*.js' \) 2>/dev/null | wc -l | tr -d ' ' || echo 0)"
fi

# --- extensions -----------------------------------------------------------
# The second argument is the number of tracked extension directories the
# control machine expects to have synced. Comparing the two turns "the
# directory exists" into "the directory holds what we sent".
ext_present=0
[ -d "$HOME/.pi/agent/extensions" ] && ext_present=1
ext_count="$pi_ext_count"
ext_expected="${2:-}"

# --- dotfiles -------------------------------------------------------------
# The dotfiles group owns two facts: the tracked tree that the deploy
# synced into ~/.pi/agent/dotfiles, and the ~/.config mirror derived from
# it.
#
# The comparison is self-contained: the target holds both halves, so the
# probe walks the synced payload under ~/.pi/agent/dotfiles/.config and
# compares each file with its mirror under ~/.config. No manifest has to be
# staged from the control machine, which means the overview can report
# drift as well as the drill-down.
dot_present=0
[ -d "$HOME/.config" ] && dot_present=1
dot_matched="0"; dot_total="0"; dot_drift=""; dot_payload_present="0"
dot_payload="$HOME/.pi/agent/dotfiles/.config"
if [ -d "$dot_payload" ]; then
  dot_payload_present="1"
  dot_total="$(find "$dot_payload" -type f 2>/dev/null | wc -l | tr -d ' ' || echo 0)"
  matched=0
  drift=""
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    rel="${f#"$dot_payload"/}"
    want="$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1)"
    if [ -f "$HOME/.config/$rel" ]; then
      got="$(sha256sum "$HOME/.config/$rel" 2>/dev/null | cut -d' ' -f1)"
      if [ "$got" = "$want" ]; then
        matched=$((matched + 1))
      else
        drift="$drift $rel"
      fi
    else
      drift="$drift $rel"
    fi
  done < <(find "$dot_payload" -type f 2>/dev/null | sort)
  dot_matched="$matched"
  dot_drift="$(safe "$drift")"
fi

# --- extension binary dependencies ----------------------------------------
# The binaries the synced extensions need. dcg is the one that matters: its
# guard fails open, so a missing dcg means every command is allowed on the
# target with no warning.
deps_present=0
deps_total="0"
deps_missing=""
for dep in dcg pueue pueued; do
  if command -v "$dep" >/dev/null 2>&1; then
    deps_present=$((deps_present + 1))
  else
    deps_missing="$deps_missing $dep"
  fi
  deps_total=$((deps_total + 1))
done
deps_missing="$(safe "$deps_missing")"

# --- agent routing ---------------------------------------------------------
# The agents that were pointed at the hub gateway's routing group. The list
# mirrors scripts/agent-routing.sh; the check script keeps the two in step.
#
# Each agent is asked for its own model rather than grepped out of the
# table `magpie ls` prints. The table shows the agent's settings file
# beside its model, so a row can match on the path instead of the agent:
# "hub/group/router-coding ... ~/.pi/agent/settings.json" contains both
# "hub/" and "pi", which counted the Pi row for every agent whose name
# appears in a path. It also misses an agent whose CLI is not installed,
# because such a row carries "CLI not found" in the model column and no
# model at all.
routing_count="0"
if command -v magpie >/dev/null 2>&1; then
  for a in pi claude codex opencode dsh hermes; do
    case "$(magpie "$a" model 2>&1 | head -1)" in
      *hub/*) routing_count=$((routing_count + 1)) ;;
    esac
  done
fi

# --- magpie sync -----------------------------------------------------------
# magpie writes its s3 sync state to $HOME/.config/magpie/sync.json, a flat
# JSON object. The probe has no jq on the target guaranteed, so the values
# are pulled with sed. Only the fields the status surface needs are read;
# anything else in the file is ignored.
#
# sync_stat is the group-level word: OK when the machine is a follower that
# syncs exactly the library (the fleet shape), PARTIAL when sync is
# configured but carries more than the library, OFF when sync.json is
# absent, MISSING when magpie itself is absent.
sync_json="${XDG_CONFIG_HOME:-$HOME/.config}/magpie/sync.json"
sync_conf="0"
sync_transport="-"
sync_library="-"
sync_providers="-"
sync_settings="-"
sync_profiles="-"
sync_agents="-"
sync_memory="-"
sync_usage="-"
sync_signins="-"
sync_keys="-"
sync_follow="-"
sync_auto="-"
sync_stat="OFF"
if [ "$magpie_present" -eq 1 ] && [ -r "$sync_json" ]; then
  # `|| true` on every helper: a sed failure (unreadable file, malformed
  # JSON) must not kill the probe — an unreadable sync.json is simply
  # reported as unconfigured.
  jstr() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$sync_json" 2>/dev/null | head -1 || true; }
  jbool() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\(true\|false\).*/\1/p" "$sync_json" 2>/dev/null | head -1 || true; }
  jnum() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$sync_json" 2>/dev/null | head -1 || true; }
  yn() { case "$1" in true) printf 'yes' ;; false) printf 'no' ;; *) printf '%s' "${1:--}" ;; esac; }
  # magpie omits a section from sync.json until it is set, so an absent key
  # means the section's built-in default, not "unknown". Verified against
  # magpie 0.1.4759: providers/settings/profiles/agents/library/keys/memory
  # default to synced, usage/signIns default to off. jsec applies that
  # default so the fleet-shape check below sees the effective state.
  jsec() { case "$(jbool "$1")" in true) printf 'yes' ;; false) printf 'no' ;; *) printf '%s' "$2" ;; esac; }
  url="$(jstr url)"
  sync_transport="${url%%://*}"
  [ -n "$sync_transport" ] && [ "$sync_transport" != "$url" ] || sync_transport="-"
  sync_conf="1"
  sync_library="$(jsec library yes)"
  sync_providers="$(jsec providers yes)"
  sync_settings="$(jsec settings yes)"
  sync_profiles="$(jsec profiles yes)"
  sync_agents="$(jsec agents yes)"
  sync_memory="$(jsec memory yes)"
  sync_usage="$(jsec usage no)"
  sync_signins="$(jsec signIns no)"
  sync_keys="$(jsec keys yes)"
  if [ "$(jbool followServer)" = "true" ]; then sync_follow="on"; else sync_follow="off"; fi
  sync_auto="$(jnum autoEvery)"
  [ -n "$sync_auto" ] || sync_auto="off"
  # The caller's csv ($2) is the expected section set; empty keeps the
  # library-only fleet shape. keys and follow are not sections.
  sync_expected="${2:-library}"
  sw() { case ",$sync_expected," in *",$1,"*) printf yes ;; *) printf no ;; esac; }
  live="|$sync_providers|$sync_settings|$sync_profiles|$sync_agents|$sync_library|$sync_memory|$sync_usage|$sync_signins"
  want="|$(sw providers)|$(sw settings)|$(sw profiles)|$(sw agents)|$(sw library)|$(sw memory)|$(sw usage)|$(sw sign-ins)"
  if [ "$live" = "$want" ] && [ "$sync_follow" = "on" ] && [ "$sync_keys" = "no" ]; then
    sync_stat="OK"
  else
    sync_stat="PARTIAL"
  fi
elif [ "$magpie_present" -eq 1 ]; then
  sync_stat="OFF"
else
  sync_stat="MISSING"
fi

# --- dotfiles repo tree ----------------------------------------------------
# The tracked dotfiles tree as synced into ~/.pi/agent/dotfiles. This is the
# payload; whether it has been mirrored into $HOME is the dotfiles mode
# above.
dotrepo_present=0
[ -d "$HOME/.pi/agent/dotfiles" ] && dotrepo_present=1
dotrepo_count="0"
if [ "$dotrepo_present" -eq 1 ]; then
  dotrepo_count="$(find "$HOME/.pi/agent/dotfiles" -type f 2>/dev/null | wc -l | tr -d ' ' || echo 0)"
fi

# ---------------------------------------------------------------------------
# Group summary statuses
#
# A group's overview cell is OK only when every fact the group owns is
# healthy. A group with several components is PARTIAL when some of them
# are, and FAIL when the group's primary component is broken. A group with
# one component keeps that component's own status.
# ---------------------------------------------------------------------------
ts_col="MISSING"
if [ "$ts_present" -eq 1 ]; then
  case "$ts_state" in
    *NeedsLogin*|*Stopped*|*Logged* ) ts_col="AUTH" ;;
    * )
      # A backend that reports itself Running can still have a dead control
      # connection. Online=false, or any Health[] entry, means the tailnet
      # is not actually working even though the process is up. Without the
      # JSON fields there is no evidence either way, so the state degrades
      # rather than claiming OK.
      if [ "$ts_via_json" != "1" ] || [ "$ts_online" = "false" ] || [ -n "$ts_health" ]; then
        ts_col="DEGRADED"
      else
        ts_col="OK"
      fi
      ;;
  esac
fi

magpie_col="MISSING"
if [ "$magpie_present" -eq 1 ]; then
  if [ "$daemon" != "OK" ]; then
    magpie_col="DOWN"
  elif ! magpie provider test hub >/dev/null 2>&1; then
    magpie_col="FAIL"
  elif [ "$routing_count" -eq 0 ]; then
    magpie_col="PARTIAL"
  else
    magpie_col="OK"
  fi
  # A configured sync that carries more than the library is a fleet-health
  # problem, not a detail-table footnote: fold it into the group cell. An
  # unconfigured target (sync_conf=0) keeps sync optional and is untouched.
  if [ "$sync_conf" = "1" ] && [ "$sync_stat" = "PARTIAL" ] && [ "$magpie_col" = "OK" ]; then
    magpie_col="PARTIAL"
  fi
fi

t3_col="MISSING"; [ "$t3_present" -eq 1 ] && t3_col="OK"

# A partial extension sync (fewer tracked extensions than expected) is
# PARTIAL, not OK: the directory existing does not mean it holds what the
# control machine sent.
pi_ext_count_ok="1"
if [ -n "$ext_expected" ] && [ "$ext_count" != "$ext_expected" ]; then
  pi_ext_count_ok="0"
fi

pi_col="MISSING"
if [ "$pi_present" -eq 1 ]; then
  if [ "$ext_present" -eq 1 ] && [ "$deps_present" -eq "$deps_total" ] && [ "$pi_ext_count_ok" -eq 1 ]; then
    pi_col="OK"
  elif [ "$ext_present" -eq 1 ] || [ "$deps_present" -gt 0 ]; then
    pi_col="PARTIAL"
  else
    pi_col="FAIL"
  fi
fi

dot_col="MISSING"
if [ "$dot_present" -eq 1 ]; then
  if [ "$dot_payload_present" -eq 1 ]; then
    if [ "$dot_total" -gt 0 ] 2>/dev/null; then
      if [ "$dot_matched" = "$dot_total" ]; then dot_col="OK"; else dot_col="DRIFT"; fi
    else
      dot_col="OK"
    fi
  else
    # ~/.config exists but the synced payload that would verify it is
    # gone. Missing is not the same as an empty payload: the mirror
    # cannot be checked, so this stays MISSING rather than claiming OK.
    dot_col="MISSING"
  fi
fi

# The dotfiles group owns two facts: the synced tree, and the ~/.config
# mirror derived from it. It is OK only when both hold, and DRIFT when the
# mirror does not match the payload.
dotfiles_col="MISSING"
if [ "$dotrepo_present" -eq 1 ] && [ "$dot_present" -eq 1 ]; then
  if [ "$dot_col" = "OK" ]; then
    dotfiles_col="OK"
  elif [ "$dot_col" = "MISSING" ]; then
    # The tree synced and ~/.config exists, but the payload needed to
    # verify the mirror is absent: partially verifiable, not drifted.
    dotfiles_col="PARTIAL"
  else
    dotfiles_col="DRIFT"
  fi
elif [ "$dotrepo_present" -eq 1 ] || [ "$dot_present" -eq 1 ]; then
  dotfiles_col="PARTIAL"
fi

case "$mode" in
  packs)
    # The probe command is the manifest's, not this script's: the kit ships
    # no pack knowledge to the target. Empty output counts as absent, since
    # a command that answers nothing cannot confirm an install, and a failing
    # command must not abort the list -- one broken pack would otherwise hide
    # the state of every pack after it.
    pack_list="${2:-}"
    while IFS=$'\t' read -r pack_name pack_probe; do
      [ -n "$pack_name" ] || continue
      pack_state=0; pack_ver=""
      if pack_out="$(sh -c "$pack_probe" 2>/dev/null)" && [ -n "$pack_out" ]; then
        pack_state=1
        pack_ver="$(safe "$(printf '%s\n' "$pack_out" | head -n 1)")"
      fi
      printf '%s|%s|%s\n' "$pack_name" "$pack_state" "$pack_ver"
    done <<PACKLIST
$pack_list
PACKLIST
    ;;
  overview)
    echo "tailscale:$ts_col|magpie:$magpie_col|t3:$t3_col|pi:$pi_col|dotfiles:$dotfiles_col"
    ;;
  group:tailscale)
    # present|state|ip|version|online|health
    echo "$ts_present|$ts_state|$ts_ip|$ts_ver|$ts_online|$ts_health"
    ;;
  group:magpie)
    # present|daemon|sync|version
    echo "$magpie_present|$daemon|$sync_stat|$magpie_ver"
    ;;
  magpie-sync)
    # configured|transport|library|providers|settings|profiles|agents|
    # memory|usage|sign-ins|keys|follow|auto
    echo "$sync_conf|$sync_transport|$sync_library|$sync_providers|$sync_settings|$sync_profiles|$sync_agents|$sync_memory|$sync_usage|$sync_signins|$sync_keys|$sync_follow|$sync_auto"
    ;;
  group:t3)
    # present|version|service|mode
    echo "$t3_present|$t3_ver|$t3_svc|$t3_mode"
    ;;
  group:pi)
    # present|version|extensions|expected|runtime|deps-have|deps-total|deps-missing
    echo "$pi_present|$pi_ver|$ext_count|${ext_expected:--}|$pi_runtime|$deps_present|$deps_total|$deps_missing"
    ;;
  group:dotfiles)
    # repo-present|repo-files|mirror-present|matched|total|drift
    echo "$dotrepo_present|$dotrepo_count|$dot_present|$dot_matched|$dot_total|$dot_drift"
    ;;
  tailscale)
    # present|state|ip|version|online|health
    echo "$ts_present|$ts_state|$ts_ip|$ts_ver|$ts_online|$ts_health"
    ;;
  magpie)
    echo "$magpie_present|${prov:-}|$daemon|${agents:-0}|$magpie_ver|${sync_sig:-}"
    ;;
  magpie-daemon)
    echo "$magpie_present|$daemon|$magpie_ver"
    ;;
  provider)
    echo "$magpie_present|${prov:-}|${sync_sig:-}"
    ;;
  t3)
    echo "$t3_present|$t3_ver|$t3_svc|$t3_mode"
    ;;
  t3-daemon)
    # present|state — the t3code.service user unit, or the bare process
    # when the unit file is gone but `t3 serve` still runs.
    if systemctl --user list-unit-files 2>/dev/null | grep -q '^t3code.service'; then
      if systemctl --user is-active --quiet t3code 2>/dev/null; then
        echo "1|active"
      else
        echo "1|inactive"
      fi
    elif pgrep -f 't3 serve' >/dev/null 2>&1; then
      echo "1|process"
    else
      echo "0|-"
    fi
    ;;
  pi)
    echo "$pi_present|$pi_ver|$pi_ext_count|$pi_runtime"
    ;;
  extensions)
    echo "$ext_present|$ext_count|${ext_expected:--}"
    ;;
  ext-deps)
    echo "$deps_present|$deps_total|$deps_missing"
    ;;
  dotfiles-repo)
    echo "$dotrepo_present|$dotrepo_count"
    ;;
  dotfiles)
    echo "$dot_present|$dot_matched|$dot_total|$dot_drift"
    ;;
  agent-routing)
    echo "$routing_count"
    ;;
  *)
    echo "UNKNOWN_MODE"
    ;;
esac
