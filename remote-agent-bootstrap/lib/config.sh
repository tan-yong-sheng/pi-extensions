#!/usr/bin/env bash
# lib/config.sh — read config.toml by parsing it, never by sourcing it.
#
# Why this file exists: the old config.env was shell-sourced with
# `set -a; . "$CONFIG_FILE"`. Sourcing means every variable in the file is
# exported into every child process, including the target-plane values a
# deploy stages to remote hosts — deploy.sh:77 exported a GitHub token into
# every curl, ssh, and jq the deploy ran. ADR-009 decision 6 replaces
# sourcing with parsing: a value is selected when it is needed, by name,
# and a target-plane value never becomes an environment variable at all.
#
# config.toml has three kinds of table:
#
#   [accounts.<name>]          provider keys, selected by --account
#   [[accounts.<name>.machines]]  optional machine declarations (pin/intent)
#   [control]                  the kit's own settings (Magpie gateway…)
#   [target]                   per-target secrets, delivered, never exported
#
# Only [control] values may be exported, and only the ones a caller asks
# for by name. The parser is python3's tomllib (3.11+); its presence is
# checked with rb_config_require_python.

RB_CONFIG_DEFAULT="${CONFIG_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap/config.toml}"

# The parsed config, as JSON, for the file it was parsed from.
#
# Parsing runs python3 and reads the file, so every call costs a process.
# Discovery reads the config once per account and once per machine, and a
# fleet deploy does that for every host: without a cache the same file is
# parsed dozens of times. The cache holds the most recently parsed file —
# one entry, not one per file — and RB_CONFIG_CACHE_SIG fingerprints that
# file's bytes (cksum) so an edited config is reparsed instead of serving
# stale credentials. When cksum is unavailable the cache is bypassed
# rather than trusted. rb_config_cache_reset clears it.
RB_CONFIG_CACHE=""
RB_CONFIG_CACHE_FILE=""
RB_CONFIG_CACHE_SIG=""

# rb_config_cache_reset — forget the parsed config.
rb_config_cache_reset() {
  RB_CONFIG_CACHE=""
  RB_CONFIG_CACHE_FILE=""
  RB_CONFIG_CACHE_SIG=""
}

# rb_config_parsed FILE
#
# Print the parsed config as JSON, from the cache when the same file is
# unchanged since it was parsed. The cache is a single entry: a different
# file, or the same file after an edit, is parsed afresh.
rb_config_parsed() {
  local file="${1:-$RB_CONFIG_DEFAULT}"
  local sig
  sig="$(cksum "$file" 2>/dev/null || true)"
  if [ -n "$sig" ] && [ "$RB_CONFIG_CACHE_FILE" = "$file" ] \
     && [ "$RB_CONFIG_CACHE_SIG" = "$sig" ] && [ -n "$RB_CONFIG_CACHE" ]; then
    printf '%s\n' "$RB_CONFIG_CACHE"
    return 0
  fi
  local out
  out="$(rb_config_parse "$file")" || return $?
  RB_CONFIG_CACHE="$out"
  RB_CONFIG_CACHE_FILE="$file"
  RB_CONFIG_CACHE_SIG="$sig"
  printf '%s\n' "$out"
}

# rb_config_require_python
#
# Fail with a message naming the fix when python3 is missing or older than
# 3.11 (no tomllib). One check, run once per command at startup.
rb_config_require_python() {
  command -v python3 >/dev/null 2>&1 || {
    echo "ERROR: python3 is required to read $RB_CONFIG_DEFAULT." >&2
    echo "       Install python3 >= 3.11 (Debian/Ubuntu: apt install python3)." >&2
    return 1
  }
  python3 -c 'import tomllib' 2>/dev/null || {
    local v
    v="$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || echo unknown)"
    echo "ERROR: python3 $v has no tomllib (needs >= 3.11)." >&2
    echo "       Upgrade python3 to 3.11 or newer." >&2
    return 1
  }
}

# rb_config_parse [FILE]
#
# Print the parsed config as JSON. The caller selects values from this
# output with jq. Returns 1 when the file is missing; returns 2 and names
# the file when it does not parse — a file that does not parse is never
# silently ignored, because a config the kit cannot read is not a config
# the kit can deploy with.
rb_config_parse() {
  local file="${1:-$RB_CONFIG_DEFAULT}"
  if [ ! -r "$file" ]; then
    return 1
  fi
  local out
  # stderr stays attached: tomllib's own diagnostics (line numbers, the
  # offending line) are more useful than anything captured here, and
  # merging them into $out would corrupt the JSON on stdout.
  if ! out="$(python3 -c '
import json, sys, tomllib
with open(sys.argv[1], "rb") as f:
    print(json.dumps(tomllib.load(f)))
' "$file")"; then
    echo "ERROR: $file is not valid TOML. Fix or remove it; the kit will not overwrite it." >&2
    return 2
  fi
  printf '%s\n' "$out"
}

# rb_config_accounts [FILE]
#
# Print the configured account names, one per line, in file order.
rb_config_accounts() {
  local file="${1:-$RB_CONFIG_DEFAULT}"
  rb_config_parsed "$file" 2>/dev/null | jq -r '.accounts // {} | keys_unsorted[]' 2>/dev/null
}

# rb_config_get SECTION KEY [FILE]
#
# Print one value from one table: `rb_config_get control magpie_gateway_key`.
# For [accounts.<name>], SECTION is `accounts.<name>`. Prints nothing when
# the table or the key is absent; the return status is always 0, so
# callers test the output, not $?. The value is printed and captured by
# the caller; it is never exported here.
#
# A key is found under the name asked for, and under its other case when
# the exact name is absent — in both directions: a lowercase request finds
# an UPPERCASE file key and vice versa. The kit's callers name a value by
# the environment variable they need (`MAGPIE_GATEWAY_KEY`), while ADR-009
# writes the file's keys in lowercase (`magpie_gateway_key`); without this
# the lookup missed and the deploy ran with no gateway key. When a file
# spells the key both ways, the exact match wins. A JSON false is a real
# value and is printed as "false", not treated as absent.
rb_config_get() {
  local section="$1" key="$2" file="${3:-$RB_CONFIG_DEFAULT}"
  local value
  value="$(rb_config_parsed "$file" 2>/dev/null | jq -r --arg s "$section" --arg k "$key" '
    getpath($s | split(".")) as $t
    | if ($t | type) != "object" then empty
      elif $t | has($k) then $t[$k]
      else
        ($t | keys_unsorted
         | map(select(ascii_downcase == ($k | ascii_downcase)))
         | .[0]) as $m
        | if $m == null then empty else $t[$m] end
      end' 2>/dev/null)"
  printf '%s' "$value"
}

# rb_config_account_provider NAME [FILE]
#
# Print the provider of account NAME ("instabox", "hetzner", ...). Empty
# when the account declares none.
#
# The provider is OPTIONAL. An account without one is an InstaBox account:
# that was the only provider the kit had when the layout was introduced
# (ADR-012 decision 1), and a config written before the provider field
# existed must keep working. An account that names an unknown provider is
# an error the caller reports, not a silently ignored field.
rb_config_account_provider() {
  local name="$1" file="${2:-$RB_CONFIG_DEFAULT}"
  rb_config_account_field "$name" provider "$file"
}

# rb_config_account_key NAME [FILE]
#
# Print the API key of account NAME. Returns 1 when the account does not
# exist or has no key. No fallback chain: a missing key is an error
# the caller reports (ADR-011 decision 1).
#
# Two key names are accepted (ADR-012 decision 2):
#
#   api_key            the current name. The provider does not appear in
#                      the key name, so a second provider needs no new
#                      field.
#   instabox_api_key   the legacy name. Still read, so a config written
#                      before the generalization keeps working, but new
#                      writes use api_key.
#
# When both are present, api_key wins: it is the current name, and the
# legacy one is on its way out.
rb_config_account_key() {
  local name="$1" file="${2:-$RB_CONFIG_DEFAULT}"
  local key
  key="$(rb_config_account_field "$name" api_key "$file")"
  if [ -z "$key" ]; then
    key="$(rb_config_account_field "$name" instabox_api_key "$file")"
  fi
  printf '%s' "$key"
}

# rb_config_account_field NAME KEY [FILE]
#
# Print one field of account NAME's table. The account name is a LITERAL
# key under .accounts — the same lookup rb_config_account_machines and
# rb_config_accounts use — never a dotted path: an account named "a.b"
# written as [accounts."a.b"] is one table, and splitting the name on "."
# would look for accounts.a.b instead (and the reverse for the unquoted
# form). The key keeps rb_config_get's case tolerance: an exact match
# wins, else the first key differing only by case.
rb_config_account_field() {
  local name="$1" key="$2" file="${3:-$RB_CONFIG_DEFAULT}"
  rb_config_parsed "$file" 2>/dev/null | jq -r --arg n "$name" --arg k "$key" '
    (.accounts // {}) as $a
    | ($a[$n] // empty) as $t
    | if ($t | type) != "object" then empty
      elif $t | has($k) then $t[$k]
      else
        ($t | keys_unsorted
         | map(select(ascii_downcase == ($k | ascii_downcase)))
         | .[0]) as $m
        | if $m == null then empty else $t[$m] end
      end' 2>/dev/null
}

# rb_config_account_machines NAME [FILE]
#
# Print the names of the machines declared under account NAME, one per
# line. Empty when the account declares none — declarations are optional.
rb_config_account_machines() {
  local name="$1" file="${2:-$RB_CONFIG_DEFAULT}"
  rb_config_parsed "$file" 2>/dev/null | jq -r --arg n "$name" \
    '.accounts[$n].machines // [] | .[] | .name' 2>/dev/null
}

# rb_config_export_control VAR... [FILE]
#
# Print `export VAR="value"` lines for the named [control] keys, for eval
# by the caller. Only [control] — never [target], never [accounts]:
# exporting a provider key into the environment is how the wrong workspace
# gets chosen silently, and exporting a target-plane secret leaks it into
# every child process, which is the bug this module exists to close.
#
# Each argument is the ENVIRONMENT VARIABLE NAME the caller wants; the
# file's key is found under that name or its other case (see rb_config_get).
rb_config_export_control() {
  local file="${@: -1}"
  local -a vars=()
  if [ "${1:-}" = "$file" ]; then
    vars=()
  else
    vars=("${@:1:$#-1}")
  fi
  [ "${1:-}" != "$file" ] || file="$RB_CONFIG_DEFAULT"
  local v
  for v in "${vars[@]}"; do
    local value
    value="$(rb_config_get control "$v" "$file")" || return 1
    [ -n "$value" ] || continue
    # printf %q makes the value safe to eval: quotes, spaces, newlines.
    printf 'export %s=%q\n' "$v" "$value"
  done
}

# rb_control_export [FILE]
#
# Print `export VAR="value"` lines for every declared [control] key that
# the environment does not already set, for eval by the caller. The
# environment wins (ADR-009 decision 5); only [control] is ever exported.
#
# The names come from RB_CONTROL_KEYS, so a key declared there is exported
# without touching this function.
rb_control_export() {
  local file="${1:-$RB_CONFIG_DEFAULT}"
  local v value
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    [ -n "${!v:-}" ] && continue
    value="$(rb_config_get control "$v" "$file")" || return 1
    [ -n "$value" ] && printf 'export %s=%q\n' "$v" "$value"
  done <<< "$(rb_control_keys)"
}

# RB_CONTROL_KEYS — the [control] keys the kit consumes, one per line:
#
#   NAME:REQUIRED:KIND
#
#   NAME     the environment variable name the scripts use. The file's
#            key is matched case-insensitively (ADR-009 writes control
#            keys in lowercase), so MAGPIE_GATEWAY_KEY reads
#            magpie_gateway_key.
#   REQUIRED `required` or `optional`.
#   KIND     `secret` (a credential the operator guards) or `setting`
#            (configuration that is not itself a credential).
#
# This list is the single source for the [control] surface: the deploy
# exports exactly these names, and README.md and GUIDE.md mirror it with
# the manifest as the owner. Adding a [control] key to the export is a
# one-line change here, but the deploy's interactive prompt and
# lib/preflight.sh still name the keys they need, so a new key is exported
# and not yet prompted for or preflighted.
RB_CONTROL_KEYS="\
MAGPIE_GATEWAY_KEY:required:secret
MAGPIE_GATEWAY_URL:optional:setting
TAILSCALE_AUTH_KEY:optional:secret
"

# rb_control_keys
#
# Print the declared [control] key names, one per line.
rb_control_keys() {
  local line
  while IFS= read -r line; do
    if [ -n "$line" ]; then
      printf '%s\n' "${line%%:*}"
    fi
  done <<< "$RB_CONTROL_KEYS"
}

# rb_control_key_attr NAME FIELD
#
# Print one field of a declared [control] key: `required` (required or
# optional) or `kind` (secret or setting). Returns 2 for an unknown
# field and 1 for a name the manifest does not declare, so a caller
# cannot read a key the list does not know.
rb_control_key_attr() {
  local name="$1" field="$2" line n required kind
  case "$field" in
    required|kind) ;;
    *) return 2 ;;
  esac
  while IFS= read -r line; do
    if [ -z "$line" ]; then
      continue
    fi
    n="${line%%:*}"
    [ "$n" = "$name" ] || continue
    required="${line#*:}"; required="${required%%:*}"
    kind="${line##*:}"
    case "$field" in
      required) printf '%s\n' "$required"; return 0 ;;
      kind)     printf '%s\n' "$kind";     return 0 ;;
    esac
  done <<< "$RB_CONTROL_KEYS"
  return 1
}

# rb_config_assert_env_absent VAR...
#
# A test helper with production value: fail when VAR is present in this
# shell's exported environment. The kit's guarantee is that [target]
# values are never exported; this is how that guarantee is checked.
rb_config_assert_env_absent() {
  local v
  for v in "$@"; do
    if [ -n "${!v:-}" ]; then
      echo "ASSERTION FAILED: \$$v is set in the environment." >&2
      return 1
    fi
  done
}
