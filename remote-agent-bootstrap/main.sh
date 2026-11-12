#!/usr/bin/env bash
# main.sh — Local orchestrator for Remote Agent Bootstrap
# Runs on the control machine. Manages targets, SSH probing, dry-runs, plan generation, and fleet deployment.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VMS_FILE="$DIR/vms.txt"
PLAN_FILE="$DIR/remote-agent-plan.sh"
SSH_CONFIG="${HOME}/.ssh/config"

# SSH connection multiplexing. A single connection to a Tailscale node costs
# ~2.3s of handshake; a reused master socket costs ~50ms. pi-extensions-sync.sh
# uses the same ControlPath, so the whole deploy runs over one connection.
CM_DIR="${CM_DIR:-/tmp/magpie-deploy-cm}"
if mkdir -p "$CM_DIR" 2>/dev/null; then chmod 700 "$CM_DIR" 2>/dev/null || true; fi
SSH_CM=(-o ControlMaster=auto -o ControlPath="$CM_DIR/%r@%h:%p" -o ControlPersist=120)

# Ensure vms.txt exists
if [ ! -f "$VMS_FILE" ]; then
  touch "$VMS_FILE"
fi

# Parse CLI flags
CLI_ACTION=""
CLI_UI=0
UI_ARGS=()
# Shift-based parsing so options that take a value can consume the next
# argument. A flat "for arg in $@" would see the value as an unknown flag.
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) CLI_ACTION="dry-run" ;;
    --emit-plan) CLI_ACTION="emit-plan" ;;
    --fleet-status) CLI_ACTION="fleet-status" ;;
    --deploy) CLI_ACTION="deploy" ;;
    --uninstall) CLI_ACTION="uninstall" ;;
    --ui) CLI_UI=1 ;;
    # Options the web server understands. Collected here and forwarded to
    # app.py; main.sh's own flags are not valid server flags. Only the
    # prefixed forms are accepted, so a future main.sh --port/--host cannot
    # collide with the server's.
    --ui-port|--ui-host|--ui-html)
      CLI_UI=1
      if [ "$#" -lt 2 ]; then
        echo "[!] $1 requires a value" >&2
        exit 2
      fi
      UI_ARGS+=("$1" "$2")
      shift
      ;;
    --ui-no-open) CLI_UI=1; UI_ARGS+=("$1") ;;
    --help|-h)
      echo "Usage: ./main.sh [OPTIONS]"
      echo ""
      echo "Options:"
      echo "  --dry-run       Probe targets and inspect install/config status without changes"
      echo "  --emit-plan     Generate '$PLAN_FILE' with non-interactive commands"
      echo "  --fleet-status  Print fleet status as JSON (measured, no placeholders)"
      echo "  --deploy        Deploy non-interactively to all targets in vms.txt"
      echo "  --uninstall     Uninstall Magpie, T3 Code, and configs from targets"
      echo "  --ui            Start the local web UI (loopback only) and open a browser"
      echo ""
      echo "  Equivalent: python3 app.py   (no environment variables needed)"
      echo ""
      echo "Web UI options:"
      echo "  --ui-port N     Serve on a fixed port (default: a free port)"
      echo "  --ui-html FILE  Serve a different UI file"
      echo "  --help, -h      Show this help message"
      exit 0
      ;;
  esac
  shift
done

# Web UI: additive skin over the same CLI actions. Hands off to app.py, which
# serves the operator page on 127.0.0.1 and runs main.sh flags on demand.
# "python3 app.py" is the preferred entry point; this keeps the flag working
# for anyone who expects it on main.sh.
if [ "$CLI_UI" -eq 1 ]; then
  exec python3 "$DIR/app.py" ${UI_ARGS+"${UI_ARGS[@]}"}
fi

# Helper: A target is a bare ssh destination. A leading '-' would be parsed by
# ssh as an option and quotes or metacharacters would corrupt the generated plan.
# A port suffix is not accepted: ssh and scp read "host:port" as a hostname, so
# operators route ports through ~/.ssh/config instead.
valid_target() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._@-]*$ ]]
}

# Helper: Read target list from vms.txt (ignoring comments and blank lines)
get_targets() {
  local targets=()
  while IFS= read -r line || [ -n "$line" ]; do
    line="$(echo "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [[ -z "$line" || "$line" =~ ^# ]] && continue
    if ! valid_target "$line"; then
      echo "[!] Ignoring invalid target '$line' in $VMS_FILE" >&2
      echo "    Expected a host or user@host (use ~/.ssh/config for ports)." >&2
      continue
    fi
    targets+=("$line")
  done < "$VMS_FILE"
  printf '%s\n' "${targets[@]}"
}

# Helper: Parse ~/.ssh/config host entries
get_ssh_config_hosts() {
  if [ ! -f "$SSH_CONFIG" ]; then
    return
  fi
  awk '
    /^[[:space:]]*Host[[:space:]]+/ {
      for (i=2; i<=NF; i++) {
        # Wildcards are not connectable destinations, and neither is a
        # negated pattern (!host): both are match rules, not hosts.
        if ($i !~ /\*/ && $i !~ /^!/) {
          print $i
        }
      }
    }
  ' "$SSH_CONFIG" | sort -u
}

# Helper: Probe SSH connectivity for a single target
probe_target() {
  local target="$1"
  local timeout=5
  if ssh -n -o BatchMode=yes -o ConnectTimeout=$timeout "$target" "uname -s" >/dev/null 2>&1; then
    echo "REACHABLE"
    return 0
  else
    echo "UNREACHABLE"
    return 1
  fi
}

# Action: Manage targets
manage_targets() {
  while true; do
    echo "=========================================================="
    echo "               SSH Target Management                     "
    echo "=========================================================="
    echo "Current targets in vms.txt:"
    local current
    current="$(get_targets | nl -ba | sed 's/^[[:space:]]*//')"
    if [ -z "$current" ]; then
      echo "  (No targets configured)"
    else
      echo "$current" | sed 's/^/  /'
    fi
    echo "----------------------------------------------------------"
    echo "Options:"
    echo "  [1] Load host from ~/.ssh/config"
    echo "  [2] Enter SSH host or alias manually"
    echo "  [3] Enter target with user (user@host)"
    echo "  [4] Remove a target by index"
    echo "  [5] Back to main menu"
    echo "=========================================================="
    read -r -p "Select option: " opt

    case "$opt" in
      1)
        local hosts
        hosts="$(get_ssh_config_hosts)"
        if [ -z "$hosts" ]; then
          echo "[!] No hosts found in ~/.ssh/config or file not present."
          continue
        fi
        echo ""
        echo "Available hosts in ~/.ssh/config:"
        local i=1
        while IFS= read -r h; do
          [ -z "$h" ] && continue
          echo "  [$i] $h"
          ((i++))
        done <<< "$hosts"
        read -r -p "Enter host number to add: " choice
        local selected
        selected="$(echo "$hosts" | sed -n "${choice}p")"
        if [ -n "$selected" ]; then
          echo "$selected" >> "$VMS_FILE"
          echo "[+] Added '$selected' to $VMS_FILE"
        fi
        ;;
      2)
        read -r -p "Enter SSH alias or host/IP: " h
        if [ -n "$h" ]; then
          if ! valid_target "$h"; then
            echo "[!] Invalid target '$h'. Use a host or user@host (ports go in ~/.ssh/config)." >&2
            continue
          fi
          echo "$h" >> "$VMS_FILE"
          echo "[+] Added '$h' to $VMS_FILE"
        fi
        ;;
      3)
        read -r -p "Enter target (user@host; set ports in ~/.ssh/config): " h
        if [ -n "$h" ]; then
          if ! valid_target "$h"; then
            echo "[!] Invalid target '$h'. Use a host or user@host (ports go in ~/.ssh/config)." >&2
            continue
          fi
          echo "$h" >> "$VMS_FILE"
          echo "[+] Added '$h' to $VMS_FILE"
        fi
        ;;
      4)
        local count
        count="$(get_targets | wc -l)"
        if [ "$count" -eq 0 ]; then
          echo "[!] No targets to remove."
          continue
        fi
        echo "Enter number of target to remove (1-$count):"
        get_targets | nl -ba
        read -r idx
        if [[ "$idx" =~ ^[0-9]+$ ]] && [ "$idx" -ge 1 ] && [ "$idx" -le "$count" ]; then
          local rem_host
          rem_host="$(get_targets | sed -n "${idx}p")"
          sed -i "/^${rem_host//\//\\/}$/d" "$VMS_FILE"
          echo "[-] Removed '$rem_host' from $VMS_FILE"
        else
          echo "[!] Invalid index."
        fi
        ;;
      5)
        break
        ;;
      *)
        echo "Invalid choice."
        ;;
    esac
  done
}

# Action: Emit machine-readable fleet status as JSON.
#
# The web UI needs per-host facts (reachability, OS, arch, installed software)
# to render its fleet table. The human-readable dry-run already collects these
# by SSH, but only as fixed-width text. This action collects the same facts and
# emits JSON so a UI never has to parse terminal output or guess values.
#
# Values are always measured. A field with no source is emitted as null, never
# as an invented placeholder.
fleet_status_json() {
  local targets
  targets="$(get_targets)"

  # json_escape keeps a host name with a quote or backslash from breaking
  # the document. Only characters that cannot appear in a validated target
  # need escaping here, but escaping is cheap and makes the output safe for
  # any target that later comes from a different source.
  json_escape() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\r'/\\r}"
    s="${s//$'\t'/\\t}"
    printf '%s' "$s"
  }

  printf '{"targets":['
  local first=true
  while IFS= read -r t; do
    [ -z "$t" ] && continue
    [ "$first" = false ] && printf ','
    first=false

    local reachable=false os="" arch="" tailscale="" t3="" magpie=""

    # One SSH session per host collects every fact. Opening six sessions per
    # host cost a full TCP+handshake each time and, without the control
    # socket, made a ten-host fleet exceed the API timeout.
    #
    # The remote prints the five values in a fixed order, tab separated.
    # Parsing them positionally avoids splitting on "=", which a version
    # string may itself contain.
    local probe_output
    if probe_output="$(
      ssh -n "${SSH_CM[@]}" -o BatchMode=yes -o ConnectTimeout=5 "$t" '
        os=$(uname -s 2>/dev/null) || os=""
        arch=$(uname -m 2>/dev/null) || arch=""
        if command -v tailscale >/dev/null 2>&1; then
          ts=$(tailscale version 2>/dev/null | head -1) || ts=""
          [ -n "$ts" ] || ts=installed
        else
          ts=not-installed
        fi
        export PATH="$HOME/.local/bin:$PATH"
        if command -v t3 >/dev/null 2>&1; then t3=cli; else t3=not-installed; fi
        if command -v magpie >/dev/null 2>&1; then
          mver=$(magpie --version 2>/dev/null | head -1) || mver=""
          [ -n "$mver" ] || mver=installed
          magpie=$mver
        else
          magpie=not-installed
        fi
        printf "%s\t%s\t%s\t%s\t%s\n" "$os" "$arch" "$ts" "$t3" "$magpie"
      ' 2>/dev/null
    )"; then
      reachable=true
      IFS=$'\t' read -r os arch tailscale t3 magpie <<< "$probe_output"
    fi

    # Empty means "not measured" and is emitted as JSON null. A literal
    # "null" string would make the field a string on some hosts and null on
    # others, so consumers would need two branches for one meaning.

    printf '{"host":"%s","reachable":%s,"os":%s,"arch":%s,"tailscale":%s,"t3":%s,"magpie":%s}' \
      "$(json_escape "$t")" \
      "$reachable" \
      "$(if [ -n "$os" ]; then printf '"%s"' "$(json_escape "$os")"; else printf 'null'; fi)" \
      "$(if [ -n "$arch" ]; then printf '"%s"' "$(json_escape "$arch")"; else printf 'null'; fi)" \
      "$(if [ -n "$tailscale" ]; then printf '"%s"' "$(json_escape "$tailscale")"; else printf 'null'; fi)" \
      "$(if [ -n "$t3" ]; then printf '"%s"' "$(json_escape "$t3")"; else printf 'null'; fi)" \
      "$(if [ -n "$magpie" ]; then printf '"%s"' "$(json_escape "$magpie")"; else printf 'null'; fi)"
  done <<< "$targets"
  printf ']}\n'
}

# Action: Probe targets
probe_targets() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE."
    return
  fi

  echo "[+] Probing SSH connectivity..."
  printf "%-20s %-15s %-20s\n" "TARGET" "STATUS" "OS"
  echo "-------------------------------------------------------"
  while IFS= read -r t; do
    [ -z "$t" ] && continue
    local status
    status="$(probe_target "$t")"
    local os_info="-"
    if [ "$status" = "REACHABLE" ]; then
      os_info="$(ssh -n -o BatchMode=yes -o ConnectTimeout=5 "$t" "uname -srm" 2>/dev/null || echo "Linux")"
    fi
    printf "%-20s %-15s %-20s\n" "$t" "$status" "$os_info"
  done <<< "$targets"
}

# Action: Dry-run inspection
run_dry_run() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE."
    return
  fi

  echo "=========================================================================================="
  echo "                             FLEET DRY-RUN INSPECTION                                     "
  echo "=========================================================================================="
  echo ""
  echo "--- [1] CORE SYSTEM SOFTWARE (Installed Status) ---"
  printf "%-22s %-16s %-26s %-18s\n" \
    "TARGET" "TAILSCALE" "T3 CODE" "MAGPIE BINARY"
  echo "------------------------------------------------------------------------------------------"

  while IFS= read -r t; do
    [ -z "$t" ] && continue
    if ! ssh -n -o BatchMode=yes -o ConnectTimeout=5 "$t" "true" 2>/dev/null; then
      printf "%-22s %-16s %-26s %-18s\n" "$t" "OFFLINE" "-" "-"
      continue
    fi

    # Tailscale check
    local ts_st="NOT INSTALLED"
    if ssh -n -o BatchMode=yes "$t" "command -v tailscale >/dev/null 2>&1"; then
      local ts_ver
      ts_ver="$(ssh -n -o BatchMode=yes "$t" "tailscale version 2>/dev/null | head -1" || echo "installed")"
      ts_st="INSTALLED ($ts_ver)"
    fi

    # T3 Code check: differentiate between CLI (server daemon) and GUI (.deb desktop)
    local t3_st="NOT INSTALLED"
    local has_cli=false
    local has_gui=false
    local has_svc=false

    if ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; command -v t3 >/dev/null 2>&1"; then
      has_cli=true
    fi
    if ssh -n -o BatchMode=yes "$t" "command -v t3code >/dev/null 2>&1 || [ -x /usr/bin/t3code ]"; then
      has_gui=true
    fi
    if ssh -n -o BatchMode=yes "$t" "systemctl is-active --quiet t3code 2>/dev/null || systemctl --user is-active --quiet t3code 2>/dev/null"; then
      has_svc=true
    fi

    if [ "$has_cli" = true ] && [ "$has_gui" = true ]; then
      t3_st="CLI + GUI"
      [ "$has_svc" = true ] && t3_st="CLI(daemon) + GUI"
    elif [ "$has_cli" = true ]; then
      t3_st="CLI (headless)"
      [ "$has_svc" = true ] && t3_st="CLI (daemon active)"
    elif [ "$has_gui" = true ]; then
      t3_st="GUI (/usr/bin/t3code)"
    fi

    # Magpie check
    local mp_st="NOT INSTALLED"
    if ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; command -v magpie >/dev/null 2>&1"; then
      local mp_ver
      mp_ver="$(ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; magpie --version 2>/dev/null | head -1" || echo "installed")"
      mp_st="INSTALLED ($mp_ver)"
    fi

    printf "%-22s %-16s %-26s %-18s\n" \
      "$t" "$ts_st" "$t3_st" "$mp_st"
  done <<< "$targets"

  echo ""
  echo "--- [2] MAGPIE CONFIGURATION & REPLICA STATE (Source of Truth vs Target) ---"
  printf "%-22s %-22s %-24s %-22s\n" \
    "TARGET" "GATEWAY PROVIDER (*)" "AGENT ROUTING (**)" "LIBRARY SYNC (***)"
  echo "------------------------------------------------------------------------------------------"

  while IFS= read -r t; do
    [ -z "$t" ] && continue
    if ! ssh -n -o BatchMode=yes -o ConnectTimeout=5 "$t" "true" 2>/dev/null; then
      printf "%-22s %-22s %-24s %-22s\n" "$t" "OFFLINE" "-" "-"
      continue
    fi

    # 1. Provider check
    local prov_st="NOT CONFIGURED"
    local prov_probe
    prov_probe="$(ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; magpie providers 2>/dev/null | grep -E 'hub[[:space:]]+' | head -1" || true)"
    if [ -n "$prov_probe" ]; then
      prov_st="MATCHED (id: hub)"
    elif ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; command -v magpie >/dev/null 2>&1"; then
      prov_st="NEEDS SETUP"
    else
      prov_st="NO MAGPIE"
    fi

    # 2. Agent Routing check
    local agents_st="NOT CONFIGURED"
    local local_agents_hash=""
    if [ -f "$DIR/agents-setup.sh" ]; then
      local_agents_hash="$(python3 -c '
import hashlib, os
with open("'"$DIR/agents-setup.sh"'", "rb") as f:
    print(hashlib.sha256(f.read()).hexdigest()[:12])
' 2>/dev/null || true)"
    fi

    local remote_agents_hash
    remote_agents_hash="$(ssh -n -o BatchMode=yes "$t" "python3 -c '
import hashlib, os
p = os.path.expanduser(\"~/.config/magpie/.last_agents_setup_hash\")
if os.path.exists(p):
    with open(p, \"r\") as f: print(f.read().strip())
else:
    print(\"none\")
' 2>/dev/null" || echo "none")"

    # Verify the agent routing profiles that were actually applied on the
    # target. `magpie ls` cannot be used for this: it omits agents whose CLI
    # binary is not installed on the target, even though magpie did write their
    # config. The verifier reads each agent's own config back and compares it
    # against agents-setup.sh.
    local route_count missing_agents=""
    if [ -f "$DIR/agents-setup.sh" ] && [ -f "$DIR/verify-agent-routing.py" ]; then
      scp -q -o BatchMode=yes "${SSH_CM[@]}" "$DIR/verify-agent-routing.py" "$t:/tmp/.verify-agent-routing.py" 2>/dev/null || true
      # Ship the hub model catalog so the verifier can also check that each
      # model a config points at is one the gateway actually serves.
      local catalog_arg=""
      if [ -f "$DIR/hub-catalog.txt" ]; then
        scp -q -o BatchMode=yes "${SSH_CM[@]}" "$DIR/hub-catalog.txt" "$t:/tmp/.hub-catalog.txt" 2>/dev/null || true
        [ -f "$DIR/hub-catalog.txt" ] && catalog_arg="/tmp/.hub-catalog.txt"
      fi
      local verify_out
      verify_out="$(ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" "export PATH=\$HOME/.local/bin:\$PATH; python3 /tmp/.verify-agent-routing.py - $catalog_arg" < "$DIR/agents-setup.sh" 2>/dev/null || true)"
      route_count="$(printf '%s\n' "$verify_out" | grep -c '^\[ok\]' || true)"
      missing_agents="$(printf '%s\n' "$verify_out" | grep '^\[missing\]' | sed 's/^\[missing\] \([a-zA-Z0-9_.-]*\):.*/\1/' | paste -sd, - || true)"
      # An unresolvable model is a routing failure too: the config is written
      # but the gateway rejects the model, so the agent cannot actually run.
      local unresolvable_agents
      unresolvable_agents="$(printf '%s\n' "$verify_out" | grep '^\[unresolvable\]' | sed 's/^\[unresolvable\] \([a-zA-Z0-9_.-]*\):.*/\1/' | paste -sd, - || true)"
      if [ -n "$unresolvable_agents" ]; then
        missing_agents="${missing_agents:+$missing_agents,}$unresolvable_agents"
      fi
      route_count="$(printf '%s' "$route_count" | grep -Eo '^[0-9]+$' | head -1 || true)"
      route_count="${route_count:-0}"
      ssh -n -o BatchMode=yes "${SSH_CM[@]}" "$t" "rm -f /tmp/.verify-agent-routing.py /tmp/.hub-catalog.txt" 2>/dev/null || true
    else
      route_count=0
    fi

    # A matching hash only proves agents-setup.sh ran here before. It does not
    # prove every profile landed: the verifier still reports [missing] and
    # [unresolvable] for settings that were written but cannot work, and it
    # prints nothing at all when the copy or the run failed. Accept an exact
    # match only when the verifier actually produced output and flagged nothing.
    if [ -n "$local_agents_hash" ] && [ "$remote_agents_hash" = "$local_agents_hash" ] && [ -n "${verify_out:-}" ] && [ -z "$missing_agents" ]; then
      agents_st="EXACT MATCH ($route_count on hub)"
    elif [ "$route_count" -gt 0 ]; then
      agents_st="MODIFIED ($route_count on hub)"
    elif ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; command -v magpie >/dev/null 2>&1"; then
      agents_st="NEEDS REPLAY"
    else
      agents_st="NO MAGPIE"
    fi

    # 3. Library sync check
    local lib_st="NOT SYNCED"
    local local_lib_hash=""
    if [ -f "$HOME/.config/magpie/library.json" ]; then
      local_lib_hash="$(python3 -c '
import json, hashlib, re
HOME_RE = re.compile(r"(^|\s)(/home/[^/\s]+|/data/home|/Users/[^/\s]+)")
def norm(o):
    if isinstance(o, str):
        return HOME_RE.sub(lambda m: m.group(1) + "~/", o)
    if isinstance(o, list):
        return [norm(x) for x in o]
    if isinstance(o, dict):
        return {k: norm(v) for k, v in o.items()}
    return o
with open("'"$HOME/.config/magpie/library.json"'", "r", encoding="utf-8") as f:
    d = json.load(f)
clean = {
    "skills": sorted(d.get("skills", []), key=lambda x: x.get("name", "")),
    "mcp": sorted(d.get("mcp", []), key=lambda x: x.get("name", "")),
    "subagents": sorted(d.get("subagents", []), key=lambda x: x.get("name", "")),
    "instructions": d.get("instructions", {})
}
clean = norm(clean)
print(hashlib.sha256(json.dumps(clean, sort_keys=True).encode()).hexdigest()[:12])
' 2>/dev/null || true)"
    fi

    local remote_lib_info
    remote_lib_info="$(ssh -n -o BatchMode=yes "$t" "python3 -c '
import json, hashlib, os, re
HOME_RE = re.compile(r\"(^|\\s)(/home/[^/\\s]+|/data/home|/Users/[^/\\s]+)\")
def norm(o):
    if isinstance(o, str):
        return HOME_RE.sub(lambda m: m.group(1) + \"~/\", o)
    if isinstance(o, list):
        return [norm(x) for x in o]
    if isinstance(o, dict):
        return {k: norm(v) for k, v in o.items()}
    return o
p = os.path.expanduser(\"~/.config/magpie/library.json\")
if os.path.exists(p):
    with open(p, \"r\", encoding=\"utf-8\") as f: d = json.load(f)
    clean = {
        \"skills\": sorted(d.get(\"skills\", []), key=lambda x: x.get(\"name\", \"\")),
        \"mcp\": sorted(d.get(\"mcp\", []), key=lambda x: x.get(\"name\", \"\")),
        \"subagents\": sorted(d.get(\"subagents\", []), key=lambda x: x.get(\"name\", \"\")),
        \"instructions\": d.get(\"instructions\", {})
    }
    clean = norm(clean)
    h = hashlib.sha256(json.dumps(clean, sort_keys=True).encode()).hexdigest()[:12]
    print(f\"{h} {len(clean['skills'])} {len(clean['mcp'])} {len(clean['subagents'])}\")
else:
    print(\"missing 0 0 0\")
' 2>/dev/null" || echo "missing 0 0 0")"

    local rem_hash rem_s rem_m rem_sa
    rem_hash="$(echo "$remote_lib_info" | awk '{print $1}')"
    rem_s="$(echo "$remote_lib_info" | awk '{print $2}')"
    rem_m="$(echo "$remote_lib_info" | awk '{print $3}')"
    rem_sa="$(echo "$remote_lib_info" | awk '{print $4}')"

    if [ "$rem_hash" = "missing" ]; then
      if ssh -n -o BatchMode=yes "$t" "export PATH=\$HOME/.local/bin:\$PATH; command -v magpie >/dev/null 2>&1"; then
        lib_st="NEEDS IMPORT"
      else
        lib_st="NO MAGPIE"
      fi
    elif [ -n "$local_lib_hash" ] && [ "$rem_hash" = "$local_lib_hash" ]; then
      lib_st="EXACT MATCH (${rem_s}sk, ${rem_m}mcp, ${rem_sa}sa)"
    else
      lib_st="DIFFERENT (${rem_s}sk, ${rem_m}mcp, ${rem_sa}sa)"
    fi

    printf "%-22s %-22s %-24s %-22s\n" \
      "$t" "$prov_st" "$agents_st" "$lib_st"

    # Agents whose routing profile was not applied. Reported as a warning:
    # the config can be absent simply because the agent's CLI is not
    # installed on the target, which does not block the deploy.
    if [ -n "$missing_agents" ]; then
      echo ""
      echo "  [!] Agent routing profiles not applied on $t: $missing_agents"
      echo "      (warning only - the deploy is not blocked. An agent's CLI may"
      echo "       not be installed on the target, or the model could not be"
      echo "       resolved from the gateway.)"
    fi
  done <<< "$targets"

  echo "=========================================================================================="
  echo "EXPLANATION OF CONFIGURATION STATES & OVERWRITE IMPACT:"
  echo ""
  echo " (*) GATEWAY PROVIDER (remote-magpie):"
  echo "     - Purpose : Connects remote machine to this machine's gateway at port 3425."
  echo "     - States  : 'MATCHED'     = Provider 'hub' is active and configured."
  echo "                 'NEEDS SETUP' = Magpie is installed, but provider 'hub' is missing."
  echo "                 'NO MAGPIE'   = Magpie binary is not yet installed."
  echo "     - Overwrite: Running deployment re-adds/updates 'hub' with the latest key & base URL."
  echo "                 Other local provider models on target remain untouched unless named 'hub'."
  echo ""
  echo " (**) AGENT ROUTING (Model, Thinking & Effort Mappings):"
  echo "     - Purpose : Sets Claude Code, Codex, Pi, OpenCode, Hermes, Grok to use hub router."
  echo "     - States  : 'EXACT MATCH' = Hash matches this host's agents-setup.sh and routes to hub."
  echo "                 'MODIFIED'    = Agents route to hub, but differ from this host's settings."
  echo "                 'NEEDS REPLAY'= Magpie is installed, but agent settings have not been applied."
  echo "                 'NO MAGPIE'   = Magpie binary is not yet installed."
  echo "     - Overwrite: Running deployment replays this host's 'coding' profile settings, forcing"
  echo "                 all agent models, thinking, and effort parameters to match this host 1:1."
  echo ""
  echo " (***) LIBRARY SYNC (Skills, MCP Servers, Subagents, Instructions & RTK Hooks):"
  echo "     - Purpose : Creates an exact 1:1 replica of instructions, MCP, skills, and subagents."
  echo "     - States  : 'EXACT MATCH' = Canonical SHA-256 fingerprint matches this host 1:1."
  echo "                 'DIFFERENT'   = Items exist on remote, but contents/versions differ from this host."
  echo "                 'NEEDS IMPORT'= Magpie is installed, but library has not yet been imported."
  echo "                 'NO MAGPIE'   = Magpie binary is not yet installed."
  echo "     - Overwrite: Deployment backs up ~/.config/magpie/library.json to library.json.bak-*, then"
  echo "                 replaces ~/.config/magpie/library.json and ~/.config/magpie/library/."
  echo "                 Target machine-local 'projects' metadata is REPLACED (the bundle is"
  echo "                 authoritative); the pre-deploy copy stays in library.json.bak-<stamp>."
  echo "                 Any unbundled/extra skills on the target not in the bundle will be removed."
  echo "                 RTK hooks for claude, codex, and pi are installed and enabled."
  echo "=========================================================================================="
}

# Action: Emit non-interactive plan script
emit_plan() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE. Cannot generate plan."
    return
  fi

  echo "[+] Generating secret-free deployment plan: $PLAN_FILE"
  cat <<'EOF' > "$PLAN_FILE"
#!/usr/bin/env bash
# ==============================================================================
# remote-agent-plan.sh — Non-interactive Deployment Plan
#
# SECURITY: This file contains NO embedded credentials or hardcoded IPs.
# Please ensure the following environment variables are set before execution:
#
#   export MAGPIE_GATEWAY_URL="http://<hub-ip>:3425"
#   export MAGPIE_GATEWAY_KEY="<gateway-api-key>"
#   export TAILSCALE_AUTH_KEY="<tskey-...>"  # Optional
# ==============================================================================
set -euo pipefail

if [ -z "${MAGPIE_GATEWAY_URL:-}" ]; then
  read -r -p "Enter Magpie Gateway Base URL (e.g. http://<hub-ip>:3425): " MAGPIE_GATEWAY_URL
fi

if [ -z "${MAGPIE_GATEWAY_KEY:-}" ]; then
  read -r -s -p "Enter Magpie Gateway API Key: " MAGPIE_GATEWAY_KEY
  echo ""
fi

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE="$HOME/magpie-library-bundle.tar.gz"

EOF

  while IFS= read -r t; do
    [ -z "$t" ] && continue
    cat <<EOF >> "$PLAN_FILE"
echo "=========================================================="
echo ">>> Target: $t"
echo "=========================================================="
echo "[1/5] Uploading bootstrap scripts and library bundle..."
# hub-catalog.txt is generated state that may be absent; include it only when
# it exists so a missing catalog does not abort the plan at the first scp.
UPLOAD=("\$BUNDLE" "$DIR/bootstrap-vm.sh" "$DIR/agents-setup.sh" "$DIR/verify-agent-routing.py" "$DIR/magpie-library-import.sh")
[ -f "$DIR/hub-catalog.txt" ] && UPLOAD+=("$DIR/hub-catalog.txt")
scp -o BatchMode=yes "\${UPLOAD[@]}" "$t:/tmp/"

# bootstrap-vm.sh --deps below looks for /tmp/deps/lib/install-deps.ts, so the
# installer has to be staged here too; otherwise every plan-based deploy skips
# pueue and dcg. Mirrors the staging in --deploy.
DEPS_SRC_DIR="\$HOME/.pi/agent/extensions/lib"
if [ -f "\$DEPS_SRC_DIR/install-deps.ts" ]; then
  ssh -o BatchMode=yes "$t" 'mkdir -p /tmp/deps/lib'
  scp -o BatchMode=yes "\$DEPS_SRC_DIR/install-deps.ts" "\$DEPS_SRC_DIR/binary-deps.ts" "\$DEPS_SRC_DIR/resolve-bin.ts" "\$DEPS_SRC_DIR/doctor.ts" "$t:/tmp/deps/lib/" \
    || echo "  [!] could not stage dependency installer; target will report deps missing"
else
  echo "  [!] \$DEPS_SRC_DIR/install-deps.ts not found; skipping dependency install"
fi

echo "[2/5] Running remote bootstrap (Tailscale, T3 Code, Magpie, Provider, Agents, Library, Pi Agent)..."
# The gateway key is staged in a 0600 file on the target rather than passed in
# the ssh command line, where it would be visible in the target's process list.
printf '%s' "\$MAGPIE_GATEWAY_KEY" | ssh -o BatchMode=yes "$t" 'umask 077; cat > /tmp/.magpie_gw_key'
printf '%s' "\$MAGPIE_GATEWAY_URL" | ssh -o BatchMode=yes "$t" 'umask 077; cat > /tmp/.magpie_gw_url'
if [ -n "\${TAILSCALE_AUTH_KEY:-}" ]; then
  printf '%s' "\$TAILSCALE_AUTH_KEY" | ssh -o BatchMode=yes "$t" 'umask 077; cat > /tmp/.magpie_ts_key'
else
  ssh -n -o BatchMode=yes "$t" 'rm -f /tmp/.magpie_ts_key' 2>/dev/null || true
fi

# Single-quoted so that \$(cat ...) is expanded by the REMOTE shell.
ssh -n -t "$t" 'export MAGPIE_GATEWAY_KEY="\$(cat /tmp/.magpie_gw_key)"; \
  export MAGPIE_GATEWAY_URL="\$(cat /tmp/.magpie_gw_url)"; \
  export TAILSCALE_AUTH_KEY="\$(cat /tmp/.magpie_ts_key 2>/dev/null || true)"; \
  bash /tmp/bootstrap-vm.sh \
    --non-interactive \
    --tailscale \
    --t3=headless \
    --magpie \
    --provider \
    --provider-id=hub \
    --provider-url="\$MAGPIE_GATEWAY_URL" \
    --provider-key-env=MAGPIE_GATEWAY_KEY \
    --agents \
    --library \
    --pi \
    --deps' || echo "[!] Completed with warnings on $t"

echo "[3/5] Syncing Pi agent extensions (tracked repository files)..."
if [ -f "$DIR/pi-extensions-sync.sh" ]; then
  "$DIR/pi-extensions-sync.sh" --host "$t" || echo "[!] Pi extensions sync reported issues on $t"
fi

if [ -f "$DIR/dotfiles-sync.sh" ]; then
  "$DIR/dotfiles-sync.sh" --host "$t" || echo "[!] Dotfiles sync reported issues on $t"
fi

echo "[4/5] Cleaning up remote temporary files..."
ssh -n -o BatchMode=yes "$t" "rm -rf /tmp/deps; rm -f /tmp/magpie-library-bundle.tar.gz /tmp/bootstrap-vm.sh /tmp/agents-setup.sh /tmp/verify-agent-routing.py /tmp/magpie-library-import.sh /tmp/.magpie_gw_key /tmp/.magpie_gw_url /tmp/.magpie_ts_key" 2>/dev/null || true

echo "[5/5] Target $t finished."
echo ""

EOF
  done <<< "$targets"

  chmod +x "$PLAN_FILE"
  echo "[+] Plan generated successfully: $PLAN_FILE"
}

# Action: Deploy to targets
deploy_targets() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE."
    return
  fi

  if [ ! -f "$HOME/magpie-library-bundle.tar.gz" ]; then
    echo "[*] Magpie library bundle missing. Running refresh-bundle.sh..."
    "$DIR/refresh-bundle.sh"
  fi

  # Refresh the hub model catalog so the target-side routing check knows which
  # models the gateway actually serves. A stale catalog would report a
  # renamed model as valid.
  if [ -x "$DIR/hub-catalog.sh" ]; then
    echo "[*] Refreshing hub model catalog..."
    if ! "$DIR/hub-catalog.sh" >/dev/null 2>&1; then
      echo "[!] Could not refresh the hub catalog; the routing check will only"
      echo "    verify that agent configs were written, not that they resolve."
    fi
  fi

  echo "=========================================================="
  echo "           Fleet Deployment Configuration                 "
  echo "=========================================================="
  local gw_url="${MAGPIE_GATEWAY_URL:-}"
  while [ -z "$gw_url" ]; do
    read -r -p "Enter Magpie Gateway Base URL (e.g. http://<hub-ip>:3425): " gw_url
  done

  local gw_key="${MAGPIE_GATEWAY_KEY:-}"
  if [ -z "$gw_key" ]; then
    read -r -s -p "Enter Magpie Gateway API Key: " gw_key
    echo ""
  fi

  local ts_key="${TAILSCALE_AUTH_KEY:-}"
  # An explicitly empty TAILSCALE_AUTH_KEY means "no key" and must not
  # re-prompt; only an UNSET variable should ask.
  if [ -z "$ts_key" ] && [ -z "${TAILSCALE_AUTH_KEY+set}" ]; then
    read -r -s -p "Enter Tailscale Auth Key (optional, press Enter to skip): " ts_key
    echo ""
  fi

  local failed=0
  while IFS= read -r t; do
    [ -z "$t" ] && continue
    echo "=========================================================="
    echo ">>> Deploying to target: $t"
    echo "=========================================================="

    # Scripts are always uploaded. The ~70MB library bundle is only transferred
    # when its checksum differs from the copy cached on the target, which saves
    # ~12s on every re-deploy of an unchanged library.
    local bundle="$HOME/magpie-library-bundle.tar.gz"
    local bundle_sha remote_sha
    bundle_sha="$(sha256sum "$bundle" | awk '{print $1}')"
    remote_sha="$(ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" 'cat "$HOME/.cache/magpie-deploy/bundle.sha256" 2>/dev/null || echo none')"

    echo "[1/5] Uploading scripts and bundle..."
    # hub-catalog.txt is generated state and may be absent when hub-catalog.sh
    # could not refresh it. Uploading it unconditionally would fail the whole
    # scp and skip the target; the verifier already copes without a catalog.
    local -a upload=("$DIR/bootstrap-vm.sh" "$DIR/agents-setup.sh" "$DIR/verify-agent-routing.py")
    if [ -f "$DIR/hub-catalog.txt" ]; then
      upload+=("$DIR/hub-catalog.txt")
    else
      echo "  [!] hub-catalog.txt missing; target verifies config only, not model resolvability"
    fi
    upload+=("$DIR/magpie-library-import.sh")
    if ! scp -o BatchMode=yes "${SSH_CM[@]}" "${upload[@]}" "$t:/tmp/"; then
      echo "[!] Failed to upload files to $t. Skipping target."
      continue
    fi

    # The extension dependency installer + doctor live in the extensions repo.
    # Ship them beside the bootstrap so a fresh target can provision the CLI
    # binaries the extensions need (pueue, dcg) without a second round trip.
    DEPS_SRC_DIR="$HOME/.pi/agent/extensions/lib"
    if [ -f "$DEPS_SRC_DIR/install-deps.ts" ]; then
      ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" 'mkdir -p /tmp/deps/lib'
      if scp -o BatchMode=yes "${SSH_CM[@]}" "$DEPS_SRC_DIR/install-deps.ts" "$DEPS_SRC_DIR/binary-deps.ts" "$DEPS_SRC_DIR/resolve-bin.ts" "$DEPS_SRC_DIR/doctor.ts" "$t:/tmp/deps/lib/"; then
        echo "  [+] dependency installer staged"
      else
        echo "  [!] could not stage dependency installer; target will report deps missing"
      fi
    else
      echo "  [!] $DEPS_SRC_DIR/install-deps.ts not found; skipping dependency install"
    fi

    local need_upload=1
    if [ "$remote_sha" = "$bundle_sha" ]; then
      echo "  [=] library bundle unchanged (${bundle_sha:0:12}); reusing cached copy"
      # /tmp is often a different filesystem than $HOME, so a hard link can fail;
      # fall back to a local copy (no network) and, failing that, a fresh transfer.
      if ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" 'C="$HOME/.cache/magpie-deploy/magpie-library-bundle.tar.gz"; ln -f "$C" /tmp/magpie-library-bundle.tar.gz 2>/dev/null || cp "$C" /tmp/magpie-library-bundle.tar.gz'; then
        need_upload=0
      else
        echo "  [!] could not reuse cached bundle; transferring instead"
      fi
    fi

    if [ "$need_upload" = 1 ]; then
      echo "  [+] transferring library bundle ($(du -h "$bundle" | cut -f1))..."
      if ! scp -o BatchMode=yes "${SSH_CM[@]}" "$bundle" "$t:/tmp/magpie-library-bundle.tar.gz"; then
        echo "  [!] could not transfer the library bundle to $t; skipping target."
        failed=$((failed + 1))
        continue
      fi
      # A cache-update failure is not fatal: the bundle is already staged in
      # /tmp for this run, it only means the next deploy re-transfers.
      if ! ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" "mkdir -p \"\$HOME/.cache/magpie-deploy\" && cp /tmp/magpie-library-bundle.tar.gz \"\$HOME/.cache/magpie-deploy/\" && printf '%s' '$bundle_sha' > \"\$HOME/.cache/magpie-deploy/bundle.sha256\""; then
        echo "  [!] bundle transferred but the target cache was not updated; the next deploy will re-transfer"
      fi
    fi

    # Write the gateway key to a 0600 file on the target instead of putting it in
    # the ssh command line, where it would be visible in the target's `ps` output.
    # These are required: without them the remote bootstrap cannot configure the
    # provider, so skip the target rather than deploy a half-configured machine.
    if ! { printf '%s' "$gw_key" | ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" 'umask 077; cat > /tmp/.magpie_gw_key' \
        && printf '%s' "$gw_url" | ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" 'umask 077; cat > /tmp/.magpie_gw_url'; }; then
      echo "  [!] could not stage the gateway credentials on $t; skipping target."
      failed=$((failed + 1))
      continue
    fi
    # Tailscale auth key, if any, likewise. Optional: a failure here only means
    # the target falls back to interactive Tailscale login.
    if [ -n "$ts_key" ]; then
      if ! printf '%s' "$ts_key" | ssh -o BatchMode=yes "${SSH_CM[@]}" "$t" 'umask 077; cat > /tmp/.magpie_ts_key'; then
        echo "  [!] could not stage the Tailscale key on $t; the target will need interactive login"
      fi
    else
      ssh -n -o BatchMode=yes "${SSH_CM[@]}" "$t" 'rm -f /tmp/.magpie_ts_key' 2>/dev/null || true
    fi

    # The remote command is single-quoted so that $(cat ...) is expanded by the
    # REMOTE shell, reading the files staged above.
    echo "[2/5] Executing remote bootstrap (Tailscale, T3 Code, Magpie, Library, Pi Agent)..."
    ssh -n -t "$t" 'export MAGPIE_GATEWAY_KEY="$(cat /tmp/.magpie_gw_key)"; \
      export MAGPIE_GATEWAY_URL="$(cat /tmp/.magpie_gw_url)"; \
      export TAILSCALE_AUTH_KEY="$(cat /tmp/.magpie_ts_key 2>/dev/null || true)"; \
      bash /tmp/bootstrap-vm.sh \
        --non-interactive \
        --tailscale \
        --t3=headless \
        --magpie \
        --provider \
        --provider-id=hub \
        --provider-url="$MAGPIE_GATEWAY_URL" \
        --provider-key-env=MAGPIE_GATEWAY_KEY \
        --agents \
        --library \
        --pi \
        --deps' || echo "[!] Deployment reported issues on $t"

    echo "[3/5] Syncing Pi agent extensions (tracked repository files)..."
    if [ -f "$DIR/pi-extensions-sync.sh" ]; then
      "$DIR/pi-extensions-sync.sh" --host "$t" || echo "[!] Pi extensions sync reported issues on $t"
    fi

    if [ -f "$DIR/dotfiles-sync.sh" ]; then
      "$DIR/dotfiles-sync.sh" --host "$t" || echo "[!] Dotfiles sync reported issues on $t"
    fi

    echo "[4/5] Cleaning up remote temporary files..."
    ssh -n -o BatchMode=yes "${SSH_CM[@]}" "$t" "rm -rf /tmp/deps; rm -f /tmp/magpie-library-bundle.tar.gz /tmp/bootstrap-vm.sh /tmp/agents-setup.sh /tmp/verify-agent-routing.py /tmp/hub-catalog.txt /tmp/magpie-library-import.sh /tmp/.magpie_gw_key /tmp/.magpie_gw_url /tmp/.magpie_ts_key" 2>/dev/null || true

    echo "[5/5] Target $t completed."
    echo ""
  done <<< "$targets"

  echo "=========================================================="
  echo "               Fleet Deployment Complete                  "
  echo "  Targets skipped/failed: $failed"
  echo "=========================================================="
}

# Uninstall from targets
uninstall_targets() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE."
    return
  fi

  echo "=========================================================="
  echo "              FLEET UNINSTALL / CLEAN REMOVAL             "
  echo "=========================================================="
  echo "Targets to clean:"
  echo "$targets" | sed 's/^/  - /'
  echo ""
  echo "This will stop and remove:"
  echo "  - T3 Code CLI, GUI, and systemd user services"
  echo "  - Magpie binary, web daemon, ~/.config/magpie, ~/.cache/magpie"
  echo "  - RTK binary ~/.local/bin/rtk"
  echo "  - Managed agent routing configs (~/.claude, ~/.codex, ~/.pi, etc.)"
  echo "  - Temporary staged files in /tmp"
  echo ""
  read -r -p "Are you sure you want to proceed with uninstallation? (yes/no): " confirm
  if [ "$confirm" != "yes" ]; then
    echo "Aborted."
    return
  fi

  while IFS= read -r t; do
    [ -z "$t" ] && continue
    echo ""
    echo ">>> Cleaning target: $t <<<"
    if ! ssh -n -o BatchMode=yes -o ConnectTimeout=5 "$t" "true" 2>/dev/null; then
      echo "[!] Target $t is unreachable. Skipping."
      continue
    fi

    cat "$DIR/uninstall-vm.sh" | ssh -o BatchMode=yes "$t" "cat > /tmp/uninstall-vm.sh && bash /tmp/uninstall-vm.sh --all" || {
      echo "[!] Warning: uninstall reported errors on $t"
    }
    ssh -n -o BatchMode=yes "$t" "rm -f /tmp/uninstall-vm.sh" 2>/dev/null || true
    echo ">>> $t cleaned. <<<"
  done <<< "$targets"

  echo ""
  echo "=========================================================="
  echo "               Fleet Uninstall Complete                   "
  echo "=========================================================="
}

sync_pi_extensions() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE."
    return
  fi

  echo "=========================================================="
  echo "            PI EXTENSION SOURCE SYNC (fleet)             "
  echo "=========================================================="
  echo "Source: ~/.pi/agent (git-tracked extensions/ only)"
  echo "Targets:"
  echo "$targets" | sed 's/^/  - /'
  echo ""
  read -r -p "Sync to all listed targets? (yes/no): " confirm
  if [ "$confirm" != "yes" ]; then
    echo "Aborted."
    return
  fi

  local failed=0
  while IFS= read -r t; do
    [ -z "$t" ] && continue
    echo ""
    echo ">>> Syncing Pi extensions to: $t <<<"
    if "$DIR/pi-extensions-sync.sh" --host "$t"; then
      echo ">>> $t: OK <<<"
    else
      echo ">>> $t: FAILED <<<"
      failed=$((failed + 1))
    fi
  done <<< "$targets"

  echo ""
  echo "=========================================================="
  echo "             Pi Extension Sync Complete                   "
  echo "  Targets with errors: $failed"
  echo "=========================================================="
}

pair_t3_environment() {
  local targets
  targets="$(get_targets)"
  if [ -z "$targets" ]; then
    echo "[!] No targets configured in $VMS_FILE."
    return
  fi

  echo "=========================================================="
  echo "            T3 ENVIRONMENT PAIRING                          "
  echo "=========================================================="
  echo "Targets:"
  echo "$targets" | sed 's/^/  - /'
  echo ""
  echo "Each target is prepared and a pairing token is minted."
  echo "The 't3 environment link' command is printed for YOU to run"
  echo "on your own machine (the toolkit cannot reach it)."
  echo ""

  local ttl
  read -r -p "Token TTL (default 15m): " ttl
  ttl="${ttl:-15m}"

  while IFS= read -r t; do
    [ -z "$t" ] && continue
    echo ""
    "$DIR/t3-pair.sh" --host "$t" --ttl "$ttl" || {
      echo "[!] Pairing preparation failed for $t"
    }
    echo ""
    read -r -p "Press Enter for next target (or Ctrl-C to stop)... " _
  done <<< "$targets"
}

# Main Execution Flow
if [ -n "$CLI_ACTION" ]; then
  case "$CLI_ACTION" in
    dry-run) run_dry_run ;;
    emit-plan) emit_plan ;;
    fleet-status) fleet_status_json ;;
    deploy) deploy_targets ;;
    uninstall) uninstall_targets ;;
  esac
  exit 0
fi

# Interactive Loop
while true; do
  echo "=========================================================="
  echo "             Remote Agent Bootstrap Manager               "
  echo "=========================================================="
  echo "Workspace: $DIR"
  echo "Targets file: $VMS_FILE ($(get_targets | wc -l | tr -d ' ') configured)"
  echo "----------------------------------------------------------"
  echo "Main Actions:"
  echo "  [1] Manage SSH targets (add/remove/probe)"
  echo "  [2] Probe connectivity to all configured targets"
  echo "  [3] Run fleet dry-run inspection"
  echo "  [4] Generate non-interactive plan script ($PLAN_FILE)"
  echo "  [5] Deploy to all configured targets"
  echo "  [6] Uninstall/clean targets"
  echo "  [7] Refresh Magpie library bundle"
  echo "  [8] Sync Pi agent extensions to targets"
  echo "  [9] Pair a T3 environment (prints link command)"
  echo "  [10] Exit"
  echo "=========================================================="
  read -r -p "Select action: " choice

  case "$choice" in
    1) manage_targets ;;
    2) probe_targets ;;
    3) run_dry_run ;;
    4) emit_plan ;;
    5) deploy_targets ;;
    6) uninstall_targets ;;
    7) "$DIR/refresh-bundle.sh" ;;
    8) sync_pi_extensions ;;
    9) pair_t3_environment ;;
    10) echo "Exiting."; exit 0 ;;
    *) echo "Invalid selection." ;;
  esac
  echo ""
done
