# lib/packs.sh - operator-installed app packs (ADR-018).
#
# A pack is a directory with a `pack.toml` manifest and, when it installs
# something, an `install.sh`. One loader, three kinds of source:
#
#   $REPO/scripts/packs/<name>/    shipped with the kit
#   $CONFIG_DIR/deploy/<name>/     the operator's own, next to config.toml
#   [packs] custom_paths entries   further directories the operator names
#
# The repo is searched first and a name present in two sources is an error,
# not a shadow: which `install.sh` runs must never depend on search order.
#
# Everything here runs on the control machine. The target has no pack
# manifests and no checkout, so `probe.sh` receives the resolved probe
# commands as arguments (mode `packs`) instead of reading TOML itself.
#
# This file is sourced, not executed. It assumes lib/config.sh is already
# sourced (tomllib parsing, jq already a hard dependency of the kit).

# Directory holding the repo's own packs.
RB_PACKS_REPO_DIR="${RB_PACKS_REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/packs}"
# The registry, for the "disabled may not name a component" guard.
RB_PACKS_REGISTRY="${RB_PACKS_REGISTRY:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/lib/components.tsv}"

# packs_user_dir - the operator's pack directory.
packs_user_dir() {
  printf '%s\n' "${CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/remote-agent-bootstrap}/deploy"
}

# packs_custom_dirs - the directories [packs] custom_paths names.
#
# `~` is expanded because an operator writes it, and a relative path is
# resolved against the directory holding config.toml rather than against the
# caller's cwd, so a config.toml synced from dotfiles keeps working wherever
# the kit is run from.
packs_custom_dirs() {
  local json p
  json="$(packs_config_json)" || return 1
  packs_config_list "$json" custom_paths | while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      '~') p="$HOME" ;;
      '~/'*) p="$HOME/${p#'~/'}" ;;
      /*) ;;
      *) p="$(dirname "$(packs_user_dir)")/$p" ;;
    esac
    printf '%s\n' "$p"
  done
}

# packs_source_dirs - every directory a pack is discovered in, in search
# order. Cached: packs_dir_for runs once per pack per resolution, and each
# miss would otherwise re-read config.toml through jq.
RB_PACKS_SOURCES=""
RB_PACKS_SOURCES_DONE=0
packs_source_dirs() {
  if [ "$RB_PACKS_SOURCES_DONE" -eq 1 ]; then
    printf '%s\n' "$RB_PACKS_SOURCES"
    return 0
  fi
  local dirs
  if ! dirs="$({
    printf '%s\n' "$RB_PACKS_REPO_DIR"
    packs_user_dir
    packs_custom_dirs
  })"; then
    return 1
  fi
  RB_PACKS_SOURCES="$dirs"
  RB_PACKS_SOURCES_DONE=1
  printf '%s\n' "$RB_PACKS_SOURCES"
}

# packs_config_file - the config.toml the caller resolved, with the kit's
# default location as the fallback.
packs_config_file() {
  local cf="${CONFIG_FILE:-}"
  if [ -z "$cf" ]; then
    cf="$(dirname "$(packs_user_dir)")/config.toml"
  fi
  printf '%s\n' "$cf"
}

# packs_config_json - the parsed config, or `{}` when there is no file.
# A file that exists and does not parse is fatal: a config the kit cannot
# read is not a config it can decide from.
packs_config_json() {
  local file
  file="$(packs_config_file)"
  if [ ! -r "$file" ]; then
    printf '{}\n'
    return 0
  fi
  rb_config_parsed "$file"
}

# packs_config_list JSON KEY - a [packs] list value from an already-parsed
# config, one entry per line.
#
# The type check lives in packs_enabled, which is the only caller: a
# `[packs] enabled = "agent-browser"` (a string, not a list) must be an
# error the operator sees, not an empty list that installs nothing.
#
# The config is parsed ONCE by packs_enabled and passed in: rb_config_parsed
# does not cache a parse failure, so asking twice prints the same TOML
# error twice.
packs_config_list() {
  printf '%s\n' "$1" | jq -r --arg k "$2" '(.packs[$k] // []) | .[]' 2>/dev/null
}

# packs_config_lists_ok JSON - true when [packs] is a table whose enabled,
# disabled and custom_paths values are arrays of strings. Prints the first
# problem found.
packs_config_lists_ok() {
  printf '%s\n' "$1" | jq -r '
    . as $c
    | if ($c.packs | type) != "object" and ($c.packs | type) != "null" then
        "[packs] is not a table"
      else
        ["enabled", "disabled", "custom_paths"][] as $k
        | ($c.packs[$k] // []) as $v
        | if ($v | type) != "array" then "[packs] \($k) is not a list"
          elif ($v | map(select(type != "string")) | length) > 0 then "[packs] \($k) has a non-string entry"
          else empty end
      end' 2>/dev/null
}

# packs_manifest_json DIR - the parsed pack.toml. Returns 2 (with the
# parser's message) when the manifest is invalid TOML, 1 when it is absent.
packs_manifest_json() {
  local dir="$1" file="$dir/pack.toml"
  if [ ! -r "$file" ]; then
    echo "ERROR: $dir has no readable pack.toml" >&2
    return 1
  fi
  rb_config_parsed "$file"
}

# packs_field DIR FIELD - one manifest value; a list is space-joined, and
# an absent field prints nothing (mirrors rb_config_get).
packs_field() {
  packs_manifest_json "$1" 2>/dev/null | jq -r --arg f "$2" '
    .[$f] // "" | if type == "array" then join(" ") else tostring end
  ' 2>/dev/null
}

# packs_names_in DIR - the pack names under one source directory, in
# directory order. Only a directory holding a pack.toml is a pack: a
# README or a stray file is not a component.
packs_names_in() {
  local root="$1" d
  [ -d "$root" ] || return 0
  for d in "$root"/*/; do
    [ -d "$d" ] || continue
    [ -f "${d}pack.toml" ] || continue
    d="${d%/}"
    printf '%s\n' "${d##*/}"
  done
}

# packs_repo_names / packs_user_names - the two sources, separately, so a
# collision can be reported instead of resolved.
packs_repo_names() { packs_names_in "$RB_PACKS_REPO_DIR"; }
packs_user_names() { packs_names_in "$(packs_user_dir)"; }

# packs_validate DIR - check one pack against the ADR-018 contract.
# Prints every problem it finds, then returns 1; prints nothing and
# returns 0 when the manifest is usable.
#
# The checks are deliberately strict about unknown keys: a manifest is a
# contract, and a misspelled `instal = "script"` would otherwise be read as
# a pack that installs nothing - invisible, not broken.
packs_validate() {
  local dir="${1%/}" bad=0 name label purpose probe version install uninstall
  local json allowed unknown dep after

  if ! json="$(packs_manifest_json "$dir")"; then
    return 1
  fi

  allowed="name label purpose probe version after install uninstall"
  unknown="$(printf '%s\n' "$json" \
    | jq -r --arg a "$allowed" 'keys_unsorted[] as $k | select(($a|split(" "))|index($k)|not) | $k' 2>/dev/null)"
  if [ -n "$unknown" ]; then
    while IFS= read -r dep; do
      [ -n "$dep" ] || continue
      echo "ERROR: $dir/pack.toml: unknown key '$dep'" >&2
      bad=1
    done <<EOF
$unknown
EOF
  fi

  name="$(packs_field "$dir" name)"
  label="$(packs_field "$dir" label)"
  purpose="$(packs_field "$dir" purpose)"
  probe="$(packs_field "$dir" probe)"
  version="$(packs_field "$dir" version)"
  install="$(packs_field "$dir" install)"
  uninstall="$(packs_field "$dir" uninstall)"

  case "$name" in
    '') echo "ERROR: $dir/pack.toml: name is required" >&2; bad=1 ;;
    *[!a-z0-9-]*)
      echo "ERROR: $dir/pack.toml: name '$name' must match [a-z0-9-]+ (it is an argument, a directory name and a table column)" >&2
      bad=1
      ;;
  esac
  if [ -n "$name" ] && [ "$name" != "${dir##*/}" ]; then
    echo "ERROR: $dir/pack.toml: name is '$name' but the directory is '${dir##*/}'" >&2
    echo "       Discovery is by directory, so the two must agree." >&2
    bad=1
  fi

  case "$label" in
    '') echo "ERROR: $dir/pack.toml: label is required (it is the status.sh column)" >&2; bad=1 ;;
    *'|'*) echo "ERROR: $dir/pack.toml: label must not contain '|' (the table separator)" >&2; bad=1 ;;
  esac
  case "$purpose" in
    '') echo "ERROR: $dir/pack.toml: purpose is required (one line, shown in the drill-down)" >&2; bad=1 ;;
    *'|'*) echo "ERROR: $dir/pack.toml: purpose must not contain '|'" >&2; bad=1 ;;
  esac

  # The probe runs on the target through `sh -c`, one per line of the list
  # handed to probe.sh, so a newline or a tab in it would split the list.
  case "$probe" in
    '') echo "ERROR: $dir/pack.toml: probe is required - a pack nothing can report on is refused" >&2; bad=1 ;;
    *$'\n'* | *$'\t'*)
      echo "ERROR: $dir/pack.toml: probe must be one line with no tabs" >&2
      bad=1
      ;;
  esac

  case "$version" in
    *[!0-9A-Za-z._-]*)
      echo "ERROR: $dir/pack.toml: version '$version' must match [0-9A-Za-z._-]*" >&2
      bad=1
      ;;
  esac

  case "$install" in
    script)
      if [ ! -f "$dir/install.sh" ]; then
        echo "ERROR: $dir/pack.toml: install = \"script\" but $dir/install.sh is missing" >&2
        bad=1
      fi
      ;;
    none) ;;
    *)
      echo "ERROR: $dir/pack.toml: install must be \"script\" or \"none\" (got '${install:-<absent>}')" >&2
      echo "       A pack that installs nothing is report-only: install = \"none\"." >&2
      bad=1
      ;;
  esac

  case "$uninstall" in
    script)
      if [ ! -f "$dir/uninstall.sh" ]; then
        echo "ERROR: $dir/pack.toml: uninstall = \"script\" but $dir/uninstall.sh is missing" >&2
        bad=1
      fi
      ;;
    none) ;;
    *)
      echo "ERROR: $dir/pack.toml: uninstall must be \"script\" or \"none\" (got '${uninstall:-<absent>}')" >&2
      echo "       scripts/teardown.sh cannot know a user pack, so a pack that cannot be" >&2
      echo "       removed must say so: uninstall = \"none\"." >&2
      bad=1
      ;;
  esac

  # `after` names a pack or a registry component. A typo would silently
  # order nothing, so an unknown name is an error.
  after="$(packs_field "$dir" after)"
  for dep in $after; do
    if [ -n "$(packs_dir_for "$dep" 2>/dev/null)" ]; then
      continue
    fi
    if [ -r "$RB_PACKS_REGISTRY" ] && grep -q "^$dep|" "$RB_PACKS_REGISTRY"; then
      continue
    fi
    echo "ERROR: $dir/pack.toml: after names '$dep', which is neither a pack nor a registry component" >&2
    bad=1
  done

  return "$bad"
}

# packs_dir_for NAME - print the directory that provides NAME. A name in
# two source directories is an error: the kit refuses to guess which
# install.sh the operator meant.
packs_dir_for() {
  local name="$1" dir found=""
  local dirs
  dirs="$(packs_source_dirs)" || return 1
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    [ -f "$dir/$name/pack.toml" ] || continue
    if [ -n "$found" ]; then
      echo "ERROR: pack '$name' exists in both $found and $dir/$name" >&2
      echo "       One pack has one install.sh: rename one, or remove one." >&2
      return 1
    fi
    found="$dir/$name"
  done <<EOF
$dirs
EOF
  [ -n "$found" ] || return 1
  printf '%s\n' "$found"
}

# packs_all_names - every pack the kit can see, in source order, duplicates
# collapsed (a real duplicate is refused by packs_dir_for when it matters).
packs_all_names() {
  local dir
  local dirs
  dirs="$(packs_source_dirs)" || return 1
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    packs_names_in "$dir"
  done <<EOF
$dirs
EOF
}

# packs_is_component NAME - true when the registry lists NAME as a deploy
# component. `after` may name one: components are installed before any pack,
# so such a dependency is satisfied by construction.
packs_is_component() {
  [ -r "$RB_PACKS_REGISTRY" ] || return 1
  awk -F'|' -v k="$1" '$1 == k && $5 == "deploy" { found = 1 } END { exit !found }' "$RB_PACKS_REGISTRY"
}

# packs_available - true when at least one pack exists in any source.
packs_available() {
  [ -n "$(packs_all_names)" ]
}

# packs_enabled - read [packs] from config.toml, validate it, resolve the
# install order, and print one "name<TAB>dir" line per enabled pack.
#
# Validation rules, each with the failure it prevents:
#   - a name in both `enabled` and `disabled` is an error: the operator's
#     intent is ambiguous and picking one side silently is worse than asking.
#   - `disabled` may only name a pack. The registry has no opt-out (ADR-003),
#     and letting [packs] disable Tailscale by typo would break that.
#   - an enabled name that resolves to no directory is an error, not a skip:
#     a typo must not read as "nothing to install".
#   - every manifest is validated before anything is installed, so a broken
#     pack fails the deploy at the start rather than halfway through a host.
packs_enabled() {
  local json enabled disabled name dir bad=0 bad_list
  json="$(packs_config_json)" || return 1
  bad_list="$(packs_config_lists_ok "$json")"
  if [ -n "$bad_list" ]; then
    echo "ERROR: $bad_list" >&2
    return 1
  fi
  enabled="$(packs_config_list "$json" enabled)"
  disabled="$(packs_config_list "$json" disabled)"

  for name in $disabled; do
    if [ -r "$RB_PACKS_REGISTRY" ] && grep -q "^$name|" "$RB_PACKS_REGISTRY"; then
      echo "ERROR: [packs] disabled names '$name', a registry component." >&2
      echo "       Components are not optional (ADR-003); only packs can be disabled." >&2
      return 1
    fi
    if ! dir="$(packs_dir_for "$name")"; then
      echo "ERROR: [packs] disabled names '$name', which is not a pack." >&2
      return 1
    fi
  done

  for name in $enabled; do
    if printf '%s\n' "$disabled" | grep -qx "$name"; then
      echo "ERROR: [packs] '$name' is both enabled and disabled." >&2
      return 1
    fi
    if ! dir="$(packs_dir_for "$name")"; then
      echo "ERROR: [packs] enabled names '$name', but no $name/pack.toml exists." >&2
      echo "       Looked in: $(packs_source_dirs | tr '\n' ' ')" >&2
      return 1
    fi
    packs_validate "$dir" || bad=1
  done
  [ "$bad" -eq 0 ] || return 1

  # Enabled twice would install twice and then uninstall twice. Naming a
  # pack twice is always a mistake, never an ordering instruction.
  local dupes
  dupes="$(for name in $enabled; do printf '%s\n' "$name"; done | sort | uniq -d)"
  if [ -n "$dupes" ]; then
    echo "ERROR: [packs] enabled lists the same pack more than once: $(printf '%s' "$dupes" | tr '\n' ' ')" >&2
    return 1
  fi

  packs_order $enabled
}

# packs_order NAME... - topological order over each pack's `after`, with
# `after` naming a registry component treated as already satisfied
# (packs install after every component, see deploy.sh).
#
# A cycle is reported with the packs involved: a DFS that gave up without
# naming them would leave the operator reading two manifests by hand.
packs_order() {
  local remaining="$*" emitted="" progress name dir after dep ready known
  local -a pending=()
  for name in $remaining; do pending+=("$name"); done
  known="$(packs_all_names)" || return 1

  while [ ${#pending[@]} -gt 0 ]; do
    progress=0
    local -a next=()
    for name in "${pending[@]}"; do
      dir="$(packs_dir_for "$name")" || return 1
      after="$(packs_field "$dir" after)"
      ready=1
      for dep in $after; do
        if printf '%s\n' "$known" | grep -qx "$dep"; then
          # A dependency on a pack is only satisfiable when that pack is
          # enabled: a pack that exists but is not enabled is not installed,
          # so "after" it can never be honoured.
          case " $remaining " in
            *" $dep "*) ;;
            *)
              echo "ERROR: [packs] '$name' is enabled but its after names pack '$dep', which is not enabled." >&2
              echo "       Enable '$dep' too, or drop it from after." >&2
              return 1
              ;;
          esac
          case " $emitted " in
            *" $dep "*) ;;
            *) ready=0 ;;
          esac
        elif ! packs_is_component "$dep"; then
          echo "ERROR: [packs] '$name' has after = '$dep', which is neither a pack nor a deploy component." >&2
          return 1
        fi
      done
      if [ "$ready" -eq 1 ]; then
        printf '%s\t%s\n' "$name" "$dir"
        emitted="$emitted $name"
        progress=1
      else
        next+=("$name")
      fi
    done
    pending=("${next[@]}")
    if [ "$progress" -eq 0 ]; then
      echo "ERROR: [packs] after forms a cycle among: ${pending[*]}" >&2
      return 1
    fi
  done
}

# packs_enabled_list — memoized packs_enabled output.
#
# status.sh asks "is a pack enabled" for the overview header, --list, the
# drill-down dispatch and the row loop, and each answer would otherwise
# re-parse config.toml and every enabled manifest.
RB_PACKS_ENABLED=""
RB_PACKS_ENABLED_DONE=0
RB_PACKS_ENABLED_FAILED=0

packs_enabled_list() {
  if [ "$RB_PACKS_ENABLED_DONE" -eq 1 ]; then
    printf '%s\n' "$RB_PACKS_ENABLED"
    return 0
  fi
  [ "$RB_PACKS_ENABLED_FAILED" -eq 0 ] || return 1
  if ! RB_PACKS_ENABLED="$(packs_enabled)"; then
    RB_PACKS_ENABLED_FAILED=1
    RB_PACKS_ENABLED=""
    return 1
  fi
  RB_PACKS_ENABLED_DONE=1
  printf '%s\n' "$RB_PACKS_ENABLED"
}

# packs_enabled_names — just the names, in install order.
#
# The rows are captured before they are transformed: `packs_enabled_list |
# cut -f1` would return cut's exit status, so a config the loader refused
# would read as "no packs" instead of as an error.
packs_enabled_names() {
  local rows
  rows="$(packs_enabled_list)" || return 1
  [ -n "$rows" ] || return 0
  printf '%s\n' "$rows" | cut -f1
}

# packs_probe_rows ROWS — turn packs_enabled_list output into the
# "name<TAB>probe" list handed to probe.sh mode `packs`. Takes the rows
# instead of resolving them, so a caller that already resolved once (every
# status.sh helper runs in a subshell) does not resolve again.
packs_probe_rows() {
  local name dir
  [ -n "$1" ] || return 0
  while IFS=$'\t' read -r name dir; do
    [ -n "$name" ] || continue
    printf '%s\t%s\n' "$name" "$(packs_field "$dir" probe)"
  done <<EOF
$1
EOF
}

# packs_probe_list — the same list, resolving the packs first. One line per
# enabled pack: the target runs the commands, the control machine decides
# which ones.
packs_probe_list() {
  local rows
  rows="$(packs_enabled_list)" || return 1
  packs_probe_rows "$rows"
}

# packs_active — true when this kit has at least one enabled pack. status.sh
# uses it to decide whether the `packs` group exists at all, so a kit with
# no packs shows no empty column.
packs_active() {
  # stderr stays attached: packs_enabled_names prints the manifest/config
  # ERROR, and a broken pack config must not look like "no packs".
  [ -n "$(packs_enabled_names)" ]
}