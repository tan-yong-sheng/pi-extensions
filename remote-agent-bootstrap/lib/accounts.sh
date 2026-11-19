# shellcheck shell=bash
# lib/accounts.sh — resolve a machine to the account that owns it.
#
# ADR-011 decision 2: a machine's account is DISCOVERED, not declared. The
# API is the authority: `GET /v1/machines` with an account's key lists that
# account's machines, and the account whose list contains the name owns it.
# The kit never persists "machine X belongs to work" and never guesses.
#
# Three rules make this safe:
#
#   1. A machine two accounts both claim is an ERROR, not a coin flip. The
#      kit stops and names both accounts (machine names are unique
#      fleet-wide — ADR-006 decision 2).
#   2. A declared `[[accounts.<name>.machines]]` entry PINS the account:
#      discovery stops there. Useful when a machine is stopped, or when
#      discovery would be ambiguous.
#   3. No account resolved means no key, and the command fails saying which
#      accounts it tried. There is no default account (ADR-011 decision 1).
#
# The lookup is a cache for the duration of one command: one list call per
# account, not one per machine.

# The directory holding the machines each account lists. Created at source
# time and removed when the command ends.
IB_ACCOUNT_CACHE_DIR=""

# rb_trap_add — add a command to the EXIT trap without discarding the
# caller's own cleanup. See lib/cleanup.sh.
if ! declare -F rb_trap_add >/dev/null 2>&1; then
  # shellcheck source=lib/cleanup.sh
  source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/cleanup.sh"
fi

# The cache directory is created here, at source time, so that the path is
# stable across subshells. A lookup made inside a command substitution
# writes into the same directory as a lookup made in the parent shell.
#
# The directory is removed when the command ends. Without that, every
# command that lists accounts leaves a directory behind in TMPDIR: a fleet
# deploy over many hosts accumulated thousands of them.
IB_ACCOUNT_CACHE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rb-accounts.XXXXXX")" || IB_ACCOUNT_CACHE_DIR=""
if [ -n "$IB_ACCOUNT_CACHE_DIR" ]; then
  rb_trap_add "rm -rf $(printf '%q' "$IB_ACCOUNT_CACHE_DIR")"
fi

# ib_account_cache_reset — forget what was looked up. A new command starts
# with an empty cache; a test resets it between cases.
#
# The cached lists are cleared; the directory itself stays, because it is
# removed once, when the command ends.
ib_account_cache_reset() {
  if [ -n "$IB_ACCOUNT_CACHE_DIR" ]; then
    rm -f "$IB_ACCOUNT_CACHE_DIR"/*.machines 2>/dev/null || true
  fi
}

# ib_account_list_machines ACCOUNT
#
# Print the machine names ACCOUNT can see, one per line. The result is
# cached: the second call for the same account costs no API call.
ib_account_list_machines() {
  local account="$1"
  if [ -z "$IB_ACCOUNT_CACHE_DIR" ]; then
    echo "ERROR: the account cache directory could not be created." >&2
    return 1
  fi
  # The account name comes from config.toml and is free-form: reduce it
  # to a safe filename before it becomes a path component, so a name
  # containing '/' or '..' cannot leave the cache directory.
  local safe_account="${account//[^A-Za-z0-9._-]/_}"
  local cached="$IB_ACCOUNT_CACHE_DIR/$safe_account.machines"
  if [ -f "$cached" ]; then
    cat "$cached"
    return 0
  fi

  local key
  if ! key="$(ib_account_key "$account")"; then
    return 1
  fi

  # The key goes into the environment only for this call, and it is unset
  # again immediately: a provider key in the environment is how the wrong
  # workspace gets chosen silently.
  # The list route is paginated: one call returns a single page, and
  # machines past it would be invisible to discovery. Walk the cursor
  # like ib_list_machines does. Names accumulate in a temp file and the
  # cache is written only after the last page, so a partial list is
  # never cached.
  local saved="${INSTABOX_API_KEY:-}"
  INSTABOX_API_KEY="$key"
  local status cursor="" page tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/rb-acct-machines.XXXXXX")" || tmp=""
  if [ -z "$tmp" ] || [ ! -f "$tmp" ]; then
    INSTABOX_API_KEY="$saved"
    return 1
  fi
  : > "$tmp"
  while :; do
    if [ -n "$cursor" ]; then
      status="$(ib_request GET /v1/machines --query "limit=100" --query "cursor=$cursor")"
    else
      status="$(ib_request GET /v1/machines --query "limit=100")"
    fi
    if ! ib_ok "$status"; then
      # One unusable key must not hide another account's fleet. The
      # failure is reported, and the account contributes no machines.
      ib_error >&2
      rm -f "$tmp"
      INSTABOX_API_KEY="$saved"
      return 1
    fi
    page="$(ib_body_file)"
    if ! jq -r '.machines[]?.name' "$page" >> "$tmp" 2>/dev/null; then
      echo "ERROR: account '$account' returned an unreadable machine list." >&2
      rm -f "$tmp"
      INSTABOX_API_KEY="$saved"
      return 1
    fi
    cursor="$(jq -r '.nextCursor // empty' "$page" 2>/dev/null)"
    [ -n "$cursor" ] || break
  done
  INSTABOX_API_KEY="$saved"

  grep -v '^$' "$tmp" > "$cached" || true
  rm -f "$tmp"
  cat "$cached"
}

# ib_account_key ACCOUNT
#
# Print the API key for ACCOUNT. Fails when the account has no key.
# (rb_config_account_key prints an empty value for a missing key rather
# than failing, so emptiness is the signal here.)
ib_account_key() {
  local account="$1" key
  key="$(rb_config_account_key "$account")"
  [ -n "$key" ] || return 1
  printf '%s' "$key"
}

# ib_account_provider ACCOUNT
#
# Print the provider of ACCOUNT. An account that names no provider is an
# InstaBox account: that was the only provider when the layout was
# introduced (ADR-012 decision 1), so a config written before the
# provider field existed must keep working.
#
# An account that names a provider the kit does not have is an ERROR, and
# it is reported before any API call: a key for an unknown provider is a
# key for a system the kit cannot drive, and silently skipping it would
# deploy to the wrong place.
ib_account_provider() {
  local account="$1" provider
  provider="$(rb_config_account_provider "$account")"
  [ -n "$provider" ] || provider="instabox"
  case "$provider" in
    instabox) ;;
    *)
      echo "ERROR: account '$account' names the provider '$provider', which this kit does not support." >&2
      echo "       Supported providers: instabox." >&2
      return 1
      ;;
  esac
  printf '%s' "$provider"
}

# ib_account_pinned_machine MACHINE
#
# Print the account that DECLARES MACHINE, when one does. A declaration is
# optional; the empty answer means "no pin", not "no owner".
#
# Two accounts declaring the same machine is an ERROR (return 2): machine
# names are unique fleet-wide, so a double declaration is a config bug,
# and answering with the first match would be a coin flip.
ib_account_pinned_machine() {
  local machine="$1" account
  local -a declarers=()
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    if rb_config_account_machines "$account" | grep -Fxq -- "$machine"; then
      declarers+=("$account")
    fi
  done < <(rb_config_accounts)
  case "${#declarers[@]}" in
    0)
      return 1
      ;;
    1)
      printf '%s' "${declarers[0]}"
      return 0
      ;;
    *)
      echo "ERROR: '$machine' is declared by both the '${declarers[0]}' and the '${declarers[1]}' account." >&2
      echo "       A machine belongs to one account; remove the duplicate declaration." >&2
      return 2
      ;;
  esac
}

# ib_account_for_machine MACHINE
#
# Print the account that owns MACHINE. Order of resolution:
#
#   1. A declaration pins it (decision 3) — the search stops there. Two
#      accounts declaring it is an error, and both are named.
#   2. Otherwise each configured account's machine list is searched. The
#      account that lists it owns it.
#   3. Two accounts listing it is an error, and both are named.
#   4. No account listing it is an error, and every searched account is
#      named, along with any skipped for an unsupported provider.
#
# Returns 2 when an account's machine list could not be read or a
# declaration is duplicated: that is an outage or a config bug, not an
# absence, and the caller must not read it as "create it".
#
# Returns 1 with an explanation on stderr when the machine is not resolved.
ib_account_for_machine() {
  local machine="$1"
  local pinned pin_rc
  pinned="$(ib_account_pinned_machine "$machine")"
  pin_rc=$?
  if [ "$pin_rc" -eq 2 ]; then
    return 2
  fi
  if [ "$pin_rc" -eq 0 ]; then
    ib_account_provider "$pinned" >/dev/null || return 2
    printf '%s' "$pinned"
    return 0
  fi

  local -a owners=()
  local -a searched=()
  local -a skipped=()
  local account listed
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    # An account for an unsupported provider is not searched: the kit
    # cannot drive it, and listing its machines would only produce a
    # key the transport cannot use. The provider's own error stays on
    # stderr, and the account is named in the summary below.
    if ! ib_account_provider "$account" >/dev/null; then
      skipped+=("$account")
      continue
    fi
    searched+=("$account")
    # The list is read on its own line so its status is the one tested: a
    # pipeline that ended in grep reported a failed API call as "machine
    # not listed", and the caller reads that as "it does not exist yet, go
    # ahead and create it" — a duplicate machine from a transient outage.
    if ! listed="$(ib_account_list_machines "$account" 2>/dev/null)"; then
      echo "ERROR: the machine list for the '$account' account could not be read," >&2
      echo "       so '$machine' cannot be resolved. No machine was created." >&2
      return 2
    fi
    if printf '%s\n' "$listed" | grep -Fxq -- "$machine"; then
      owners+=("$account")
    fi
  done < <(rb_config_accounts)

  if [ ${#owners[@]} -eq 0 ]; then
    echo "ERROR: '$machine' was not found in any configured account." >&2
    if [ ${#searched[@]} -gt 0 ]; then
      echo "       Searched: ${searched[*]}" >&2
    fi
    if [ ${#skipped[@]} -gt 0 ]; then
      echo "       Skipped (unsupported provider): ${skipped[*]}" >&2
    fi
    echo "       Add it to the account that owns it, or check the machine name." >&2
    return 1
  fi

  if [ ${#owners[@]} -gt 1 ]; then
    echo "ERROR: '$machine' is listed by both the '${owners[0]}' and the '${owners[1]}' account." >&2
    echo "       Machine names must be unique fleet-wide. Rename one of them, or" >&2
    echo "       remove the stale entry." >&2
    return 2
  fi

  printf '%s' "${owners[0]}"
  return 0
}

# ib_key_for_machine MACHINE
#
# Print the API key that reaches MACHINE, resolving the account first.
# This is what a transport call needs: the key for the account that owns
# the target, whatever the operator named.
#
# The exit code carries the difference the caller needs:
#
#   0  the key
#   1  no account lists the machine. It may not exist yet, and the
#      caller may be about to create it (ADR-013 decision 1).
#   2  the machine is ambiguous — two accounts list it — or the owning
#      account is unusable. Creating a second machine with the same name
#      would be wrong, so this is never a "create it" case.
ib_key_for_machine() {
  local machine="$1" account key rc
  account="$(ib_account_for_machine "$machine")"
  rc=$?
  if [ "$rc" -eq 1 ]; then
    return 1
  fi
  if [ "$rc" -eq 2 ]; then
    return 2
  fi
  key="$(ib_account_key "$account")" || {
    echo "ERROR: account '$account' has no api_key in the config." >&2
    echo "       Add one: providers/instabox.sh auth --account $account" >&2
    return 2
  }
  printf '%s' "$key"
}

# ib_key_for_account ACCOUNT
#
# Print the API key for ACCOUNT, resolved by name. Used when the operator
# named the account explicitly (--account), where there is no machine to
# discover from.
ib_key_for_account() {
  local account="$1" key
  key="$(ib_account_key "$account")" || {
    echo "ERROR: account '$account' has no api_key in the config." >&2
    echo "       Add one: providers/instabox.sh auth --account $account" >&2
    return 1
  }
  printf '%s' "$key"
}

# rb_api_target_list
#
# Print the name of every machine the configured accounts can see, one per
# line, deduplicated.
#
# This is the API-side target discovery (ADR-013 decision 6): when the
# ssh_config names no hosts, the accounts' fleets are the targets.
#
# An account whose key does not work is reported on stderr and skipped.
# One unusable key must not hide another account's fleet.
rb_api_target_list() {
  local account key names
  local -a seen=()
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    ib_account_provider "$account" >/dev/null || continue
    key="$(ib_account_key "$account")" || {
      echo "WARNING: account '$account' has no key; skipping it." >&2
      continue
    }
    names="$(ib_account_list_machines "$account" 2>/dev/null)" || {
      echo "WARNING: account '$account' could not be reached; skipping it." >&2
      continue
    }
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      seen+=("$name")
    done <<< "$names"
  done < <(rb_config_accounts)

  [ ${#seen[@]} -eq 0 ] && return 0
  printf '%s\n' "${seen[@]}" | awk '!seen[$0]++'
}

# rb_discover_targets — print the target names for a fleet-wide command.
#
# ADR-014 decision 2: discovery reads three sources, in order.
#
#   1. The `[[accounts.<name>.machines]]` declarations in config.toml.
#      These are the operator's stated intent (ADR-010 decision 3), so
#      they come first.
#   2. The InstaBox API: the machines the configured accounts can see.
#   3. The `Host` blocks in ssh_config: the operator's own SSH hosts.
#
# The order matters. The declarations and the API both name InstaBox
# machines, and ssh_config is the only source that carries route
# information the others cannot (ProxyJump, Match, IdentityFile), so it
# is consulted last and only when the others found nothing.
#
# A name that came from an InstaBox source carries the `instabox:` prefix.
# Without it the target would default to the ssh transport, and the kit
# would try to resolve the machine's hostname over DNS — which is exactly
# the dependency ADR-014 removes. A name from ssh_config stays bare: that
# file is the operator's own SSH configuration.
#
# The result is deduplicated by name: a machine that appears in more than
# one source must not be deployed to twice.
rb_discover_targets() {
  local -a found=()

  local declared api hosts
  declared="$(rb_declared_target_list)" || true
  if [ -n "$declared" ]; then
    # A declared machine belongs to an account, and every account the kit
    # supports is an InstaBox account, so it uses the InstaBox transport.
    while IFS= read -r name; do
      [ -n "$name" ] && found+=("instabox:$name")
    done <<< "$declared"
  fi

  api="$(rb_api_target_list 2>/dev/null)" || true
  if [ -n "$api" ]; then
    while IFS= read -r name; do
      [ -n "$name" ] && found+=("instabox:$name")
    done <<< "$api"
  fi

  if [ ${#found[@]} -eq 0 ]; then
    # Nothing from the InstaBox side. The operator's own SSH hosts are the
    # remaining source, and their names stay bare: that file is the
    # operator's SSH configuration.
    hosts="$(rb_targets_from_ssh_config "${SSH_CONFIG_FILE:-}" 2>/dev/null)" || true
    [ -n "$hosts" ] && found+=("$hosts")
  fi

  [ ${#found[@]} -eq 0 ] && return 0
  # Deduplicate by the machine name, so the same machine reached through
  # two sources is deployed to once. The first occurrence wins, and the
  # declarations come first, so a declared machine keeps the InstaBox
  # transport even when ssh_config also names it.
  printf '%s\n' "${found[@]}" | awk '
    {
      name = $0
      sub(/^instabox:/, "", name)
      if (!(name in seen)) { seen[name] = 1; order[++n] = name; pre[n] = ($0 ~ /^instabox:/) ? "instabox:" : "" }
    }
    END { for (i = 1; i <= n; i++) print pre[i] order[i] }
  '
}

# rb_declared_target_list — print the machine names declared under
# `[[accounts.<name>.machines]]`, one per line.
#
# The declarations are the operator's stated fleet (ADR-010 decision 3).
# A declaration is intent, not proof of existence: the API decides
# whether a machine is really there.
rb_declared_target_list() {
  local account
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    # A machine declared under an account for a provider this kit cannot
    # drive is not an InstaBox target: emitting it as `instabox:<name>`
    # would send the declaration to the InstaBox API and, worse, could
    # match an unrelated InstaBox machine of the same name. Skip the
    # account; ib_account_provider's own error names the bad provider.
    ib_account_provider "$account" >/dev/null || continue
    rb_config_account_machines "$account" 2>/dev/null
  done < <(rb_config_accounts) | awk 'NF && !seen[$0]++'
}

# rb_account_diagnostics — print why no target could be found.
#
# The three ways "no targets" happens are different problems with
# different fixes, and the operator needs to be told which one they hit
# (ADR-014 decision 5):
#
#   1. No account is configured at all. Nothing to talk to.
#   2. An account is configured but not set up right: no key, or a
#      provider the kit does not support. The config needs a fix.
#   3. The accounts are fine, but the fleet is empty. A machine needs to
#      be created.
#
# The output names the case and the remedy. It returns 1 when the cause
# is a configuration problem, so the caller can exit non-zero; a fleet
# that is simply empty is not a configuration problem.
rb_account_diagnostics() {
  local accounts=() account key provider
  while IFS= read -r account; do
    [ -n "$account" ] && accounts+=("$account")
  done < <(rb_config_accounts)

  # Case 1: no account at all.
  if [ ${#accounts[@]} -eq 0 ]; then
    echo "No account is configured." >&2
    echo "  Add one to $RB_CONFIG_DEFAULT:" >&2
    echo "    ./providers/instabox.sh auth --account <name>" >&2
    return 1
  fi

  # Case 2: an account that cannot be used. Each is named, because
  # fixing one specific table is the fix.
  local broken=0 usable=()
  for account in "${accounts[@]}"; do
    provider="$(rb_config_account_provider "$account" 2>/dev/null)"
    [ -n "$provider" ] || provider="instabox"
    case "$provider" in
      instabox) ;;
      *)
        echo "Account '$account' is not set up correctly." >&2
        echo "  It names the provider '$provider', which this kit does not support." >&2
        echo "  Supported providers: instabox." >&2
        broken=1
        continue
        ;;
    esac
    key="$(ib_account_key "$account")"
    if [ -z "$key" ]; then
      echo "Account '$account' is not set up correctly." >&2
      echo "  It has no api_key. Add one:" >&2
      echo "    ./providers/instabox.sh auth --account $account" >&2
      broken=1
      continue
    fi
    usable+=("$account")
  done

  # Case 3: the accounts are usable, so the fleet is simply empty.
  if [ ${#usable[@]} -gt 0 ]; then
    local list
    list="$(printf '%s ' "${usable[@]}")"
    list="${list% }"
    echo "No targets. Account(s) $list have no machines." >&2
    echo "  Create one:" >&2
    echo "    ./deploy.sh instabox:<new-name> --account <name>" >&2
    return 0
  fi

  return 1
}

# rb_account_declaring_machine NAME
#
# Print the account that declares NAME under [[accounts.<name>.machines]],
# or nothing when the machine is not declared.
#
# Two accounts declaring the same machine is an ERROR (return 2), as in
# ib_account_pinned_machine: a double declaration is a config bug, and
# answering with the first match would be a coin flip.
rb_account_declaring_machine() {
  local name="$1" account m
  local -a declarers=()
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    local machines
    machines="$(rb_config_account_machines "$account")" || continue
    [ -n "$machines" ] || continue
    while IFS= read -r m; do
      [ "$m" = "$name" ] && { declarers+=("$account"); break; }
    done <<< "$machines"
  done < <(rb_config_accounts)
  case "${#declarers[@]}" in
    0)
      return 1
      ;;
    1)
      printf '%s' "${declarers[0]}"
      return 0
      ;;
    *)
      echo "ERROR: '$name' is declared by both the '${declarers[0]}' and the '${declarers[1]}' account." >&2
      echo "       A machine belongs to one account; remove the duplicate declaration." >&2
      return 2
      ;;
  esac
}

# rb_account_owns_machine NAME
#
# True when NAME is a machine one of the configured accounts owns, or a
# machine the config declares.
#
# This answers "is this bare name one of our machines?" without creating
# anything, and without a network round trip for the negative case: a
# name no account declares or lists is not one of ours.
#
# The transport uses it to decide whether a bare name is an InstaBox
# machine or an SSH host. The default is SSH, and that default is wrong
# for a machine that exists only in InstaBox: the kit would ask the DNS
# for a host that has no DNS name, and the target would come back
# offline with no explanation.
#
# Exit codes: 0 the name is ours, 1 it is not (or cannot be told without
# a declaration), 2 at least one account's machine list could not be
# read, so ownership is UNKNOWN — not absent. Callers that treat every
# nonzero as "not ours" lose the distinction; check for 2 explicitly.
rb_account_owns_machine() {
  local name="$1"

  # A declaration in the config is the operator's own statement that the
  # machine exists and belongs to an account. It needs no API call.
  if [ -n "$(rb_account_declaring_machine "$name" 2>/dev/null)" ]; then
    return 0
  fi

  # Otherwise the accounts' machine lists are the answer. A machine that
  # does not exist yet is in no list, so a name that is not declared
  # stays an SSH host — which is right: a bare name for a machine the
  # deploy has yet to create is a typo, not an intention.
  local account listed list_failed=0
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    ib_account_provider "$account" >/dev/null || continue
    if ! listed="$(ib_account_list_machines "$account" 2>/dev/null)"; then
      echo "WARNING: the machine list for the '$account' account could not be read;" >&2
      echo "         whether '$name' is an InstaBox machine is unknown." >&2
      list_failed=1
      continue
    fi
    if printf '%s\n' "$listed" | grep -Fxq -- "$name"; then
      return 0
    fi
  done < <(rb_config_accounts)

  [ "$list_failed" -eq 1 ] && return 2
  return 1
}

# ib_account_for_new_machine NAME
#
# Print the account that should OWN a machine that does not exist yet.
# The account that owns a machine is discovered from the API (ADR-011
# decision 2), but a machine that is not there cannot be discovered. The
# account is then the operator's explicit choice:
#
#   1. RB_ACCOUNT, when the operator pinned one.
#   2. The account that declares the machine in [[accounts.<name>.machines]].
#   3. The single configured account, when there is exactly one.
#
# Two or more accounts and no declaration and no pin is an error: the kit
# does not guess which account should be billed for a new machine.
ib_account_for_new_machine() {
  local name="$1" accounts=() account
  if [ -n "${RB_ACCOUNT:-}" ]; then
    # The pin must name a configured account: ib_account_provider
    # defaults an unknown name to "instabox", so without this check
    # `--account typo` would be accepted as the owner of a new machine.
    if ! rb_config_accounts | grep -Fxq -- "$RB_ACCOUNT"; then
      echo "ERROR: --account '$RB_ACCOUNT' is not a configured account." >&2
      echo "       Configured: $(rb_config_accounts | paste -sd' ' -)" >&2
      return 1
    fi
    if ! ib_account_provider "$RB_ACCOUNT" >/dev/null; then
      return 1
    fi
    printf '%s' "$RB_ACCOUNT"
    return 0
  fi

  # ADR-014 decision 3: a declared machine belongs to the account that
  # declares it.
  local declared_account
  declared_account="$(rb_account_declaring_machine "$name")" || true
  if [ -n "$declared_account" ]; then
    printf '%s' "$declared_account"
    return 0
  fi

  while IFS= read -r account; do
    [ -n "$account" ] || continue
    ib_account_provider "$account" >/dev/null || continue
    accounts+=("$account")
  done < <(rb_config_accounts)

  case "${#accounts[@]}" in
    0)
      echo "ERROR: no configured account can own the new machine '$name'." >&2
      echo "       Add an account: providers/instabox.sh auth --account <name>" >&2
      return 1
      ;;
    1)
      printf '%s' "${accounts[0]}"
      return 0
      ;;
    *)
      echo "ERROR: '$name' does not exist yet, and more than one account is configured." >&2
      echo "       Name the account that should own it: --account <name>" >&2
      echo "       Or declare it under an account in config.toml:" >&2
      echo "       [[accounts.<name>.machines]]" >&2
      echo "       name = \"$name\"" >&2
      echo "       Configured accounts: ${accounts[*]}" >&2
      return 1
      ;;
  esac
}
