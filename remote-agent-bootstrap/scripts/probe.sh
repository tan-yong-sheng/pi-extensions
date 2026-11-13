set -euo pipefail
# probe.sh — report the state of one fleet component (or all of them).
#
# Runs on the target. The mode argument selects the component; see
# lib/components.tsv for the component list and its probe modes.
#
# Modes return pipe-separated fields. The overview mode returns
# "key:value|key:value|..." so that the caller can read a column by key
# without depending on the order of this script's output.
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
prov="MISSING"; daemon="MISSING"; agents="0"; magpie_ver=""; sync_sig=""
if [ "$magpie_present" -eq 1 ]; then
  magpie_ver="$(safe "$(magpie --version 2>/dev/null | head -1)")"
  if magpie provider test hub >/dev/null 2>&1; then prov="OK"; else prov="FAIL"; fi
  # `magpie daemon status` exits 0 even when the service is not installed,
  # so its output decides, not its exit code. The output is captured before
  # it is truncated: piping a multi-line command straight into `head` gives
  # it a SIGPIPE, and under `pipefail` that fails the whole probe.
  daemon_out="$(magpie daemon status 2>&1 || true)"
  daemon_out="$(printf '%s' "$daemon_out" | head -1)"
  case "$daemon_out" in
    *"isn't installed"*|*"not installed"*|"") daemon="DOWN" ;;
    *) daemon="OK" ;;
  esac
  agents="$(magpie ls 2>/dev/null | grep -c 'hub/' || echo 0)"
  agents="$(printf '%s' "$agents" | tr -d '[:space:]')"
  # `magpie library status` does not exist; `magpie library` lists what the
  # library holds and is the only summary the CLI offers.
  sync_sig="$(magpie library 2>&1 | head -1 || true)"
  if [ -z "$sync_sig" ]; then sync_sig="$(magpie daemon status 2>&1 | head -1 || true)"; fi
  sync_sig="$(safe "$sync_sig")"
fi

# --- t3 -------------------------------------------------------------------
t3_ver=""; t3_svc=""; t3_mode=""
if [ "$t3_present" -eq 1 ]; then
  t3_ver="$(safe "$(t3 --version 2>/dev/null | head -1)")"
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
ts_state=""; ts_ip=""; ts_ver=""
if [ "$ts_present" -eq 1 ]; then
  ts_ver="$(safe "$(tailscale version 2>/dev/null | head -1)")"
  ts_ip="$(safe "$(tailscale ip -4 2>/dev/null | head -1)")"
  if command -v python3 >/dev/null 2>&1; then
    ts_state="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print(d.get("BackendState",""))
except Exception:
  pass' 2>/dev/null || true)"
  fi
  if [ -z "$ts_state" ]; then
    ts_state="$(tailscale status --peers=false 2>&1 | head -1 || true)"
  fi
  ts_state="$(safe "$ts_state")"
fi

# --- pi coding agent ------------------------------------------------------
pi_ver=""; pi_ext_count="0"; pi_runtime=""
if [ "$pi_present" -eq 1 ]; then
  pi_ver="$(safe "$(pi --version 2>/dev/null | head -1)")"
  if [ -d "$HOME/.pi/agent/extensions" ]; then
    pi_ext_count="$(find "$HOME/.pi/agent/extensions" -maxdepth 1 -mindepth 1 \( -type d -o -name '*.ts' -o -name '*.js' \) 2>/dev/null | wc -l | tr -d ' ' || echo 0)"
  fi
  if command -v bun >/dev/null 2>&1; then
    pi_runtime="bun $(bun --version 2>/dev/null | head -1)"
  elif command -v node >/dev/null 2>&1; then
    pi_runtime="node $(node --version 2>/dev/null | head -1)"
  fi
  pi_runtime="$(safe "$pi_runtime")"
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
# The second argument is a manifest file staged on the target: one
# "<sha256>  <relative-path>" line per tracked dotfile, where the relative
# path is under $HOME. The probe reports how many of those files match the
# local copy, so drift is visible without changing anything.
dot_present=0
[ -d "$HOME/.config" ] && dot_present=1
dot_matched="0"; dot_total="0"; dot_drift=""
dot_manifest="${2:-}"
if [ -n "$dot_manifest" ] && [ -f "$dot_manifest" ]; then
  dot_total="$(wc -l < "$dot_manifest" | tr -d ' ')"
  matched=0
  drift=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    want="${line%% *}"
    rel="${line#* }"
    rel="${rel# }"
    if [ -f "$HOME/$rel" ]; then
      got="$(sha256sum "$HOME/$rel" 2>/dev/null | cut -d' ' -f1)"
      if [ "$got" = "$want" ]; then
        matched=$((matched + 1))
      else
        drift="$drift $rel"
      fi
    else
      drift="$drift $rel"
    fi
  done < "$dot_manifest"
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
routing_count="0"
if command -v magpie >/dev/null 2>&1; then
  for a in pi claude codex opencode dsh hermes; do
    if magpie ls 2>/dev/null | grep -q "hub/.*$a"; then
      routing_count=$((routing_count + 1))
    fi
  done
fi

# --- dotfiles repo tree ----------------------------------------------------
# The tracked dotfiles tree as synced into ~/.pi/agent/dotfiles. This is the
# payload; whether it has been mirrored into $HOME is the dotfiles mode
# below.
dotrepo_present=0
[ -d "$HOME/.pi/agent/dotfiles" ] && dotrepo_present=1
dotrepo_count="0"
if [ "$dotrepo_present" -eq 1 ]; then
  dotrepo_count="$(find "$HOME/.pi/agent/dotfiles" -type f 2>/dev/null | wc -l | tr -d ' ' || echo 0)"
fi

# --- overview -------------------------------------------------------------
# One "key:value" per component, keyed by the registry's key column.
ts_col="MISSING"
if [ "$ts_present" -eq 1 ]; then
  case "$ts_state" in
    Running|Connected|active|"" ) ts_col="OK" ;;
    *NeedsLogin*|*Stopped*|*Logged* ) ts_col="AUTH" ;;
    * ) ts_col="OK" ;;
  esac
fi

magpie_col="MISSING"
if [ "$magpie_present" -eq 1 ]; then
  if [ "$prov" = "OK" ] && [ "$daemon" = "OK" ]; then magpie_col="OK"; else magpie_col="FAIL"; fi
fi

daemon_col="MISSING"
if [ "$magpie_present" -eq 1 ]; then
  if [ "$daemon" = "OK" ]; then daemon_col="OK"; else daemon_col="DOWN"; fi
fi

provider_col="MISSING"
if [ "$magpie_present" -eq 1 ]; then
  if [ "$prov" = "OK" ]; then provider_col="OK"; else provider_col="FAIL"; fi
fi

t3_col="MISSING"; [ "$t3_present" -eq 1 ] && t3_col="OK"
pi_col="MISSING"; [ "$pi_present" -eq 1 ] && pi_col="OK"
ext_col="MISSING"; [ "$ext_present" -eq 1 ] && ext_col="OK"

dot_col="MISSING"
if [ "$dot_present" -eq 1 ]; then
  if [ "$dot_total" -gt 0 ] 2>/dev/null; then
    if [ "$dot_matched" = "$dot_total" ]; then dot_col="OK"; else dot_col="DRIFT"; fi
  else
    dot_col="OK"
  fi
fi

dotrepo_col="MISSING"; [ "$dotrepo_present" -eq 1 ] && dotrepo_col="OK"

routing_col="MISSING"
if [ "$routing_count" -gt 0 ] 2>/dev/null; then routing_col="OK"; fi

deps_col="MISSING"
if [ "$deps_present" -gt 0 ]; then
  if [ "$deps_present" = "$deps_total" ]; then deps_col="OK"; else deps_col="PARTIAL"; fi
fi

case "$mode" in
  overview)
    echo "tailscale:$ts_col|magpie:$magpie_col|magpie-daemon:$daemon_col|provider:$provider_col|agent-routing:$routing_col|t3:$t3_col|pi:$pi_col|extensions:$ext_col|ext-deps:$deps_col|dotfiles-repo:$dotrepo_col|dotfiles:$dot_col"
    ;;
  tailscale)
    echo "$ts_present|$ts_state|$ts_ip|$ts_ver"
    ;;
  magpie)
    echo "$magpie_present|$prov|$daemon|${agents:-0}|$magpie_ver|$sync_sig"
    ;;
  magpie-daemon)
    echo "$magpie_present|$daemon|$magpie_ver"
    ;;
  provider)
    echo "$magpie_present|$prov|$sync_sig"
    ;;
  t3)
    echo "$t3_present|$t3_ver|$t3_svc|$t3_mode"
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
