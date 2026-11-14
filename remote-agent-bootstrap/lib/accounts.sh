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

# The accounts this command has looked at, and the machines each one lists.
# Keyed by account name. Empty until the first lookup.
IB_ACCOUNT_CACHE=""

# ib_account_cache_reset — forget what was looked up. A new command starts
# with an empty cache; a test resets it between cases.
ib_account_cache_reset() {
  IB_ACCOUNT_CACHE=""
}

# ib_account_list_machines ACCOUNT
#
# Print the machine names ACCOUNT can see, one per line. The result is
# cached: the second call for the same account costs no API call.
ib_account_list_machines() {
  local account="$1"
  if [ -z "$IB_ACCOUNT_CACHE" ]; then
    IB_ACCOUNT_CACHE="$(mktemp -d "${TMPDIR:-/tmp}/rb-accounts.XXXXXX")"
  fi
  local cached="$IB_ACCOUNT_CACHE/$account.machines"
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
  local saved="${INSTABOX_API_KEY:-}"
  INSTABOX_API_KEY="$key"
  local status
  status="$(ib_request GET "/v1/machines?limit=200")"
  local machines
  machines="$(jq -r '.machines[]?.name' "$(ib_body_file)" 2>/dev/null)"
  INSTABOX_API_KEY="$saved"

  if ! ib_ok "$status"; then
    # One unusable key must not hide another account's fleet. The failure
    # is reported, and the account contributes no machines.
    ib_error >&2
    return 1
  fi

  printf '%s\n' "$machines" | grep -v '^$' > "$cached" || true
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
ib_account_pinned_machine() {
  local machine="$1" account
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    if rb_config_account_machines "$account" | grep -Fxq "$machine"; then
      printf '%s' "$account"
      return 0
    fi
  done < <(rb_config_accounts)
  return 1
}

# ib_account_for_machine MACHINE
#
# Print the account that owns MACHINE. Order of resolution:
#
#   1. A declaration pins it (decision 3) — the search stops there.
#   2. Otherwise each configured account's machine list is searched. The
#      account that lists it owns it.
#   3. Two accounts listing it is an error, and both are named.
#   4. No account listing it is an error, and every searched account is
#      named.
#
# Returns 1 with an explanation on stderr when the machine is not resolved.
ib_account_for_machine() {
  local machine="$1"
  local pinned
  if pinned="$(ib_account_pinned_machine "$machine")"; then
    ib_account_provider "$pinned" >/dev/null || return 2
    printf '%s' "$pinned"
    return 0
  fi

  local -a owners=()
  local -a searched=()
  local account
  while IFS= read -r account; do
    [ -n "$account" ] || continue
    # An account for an unsupported provider is not searched: the kit
    # cannot drive it, and listing its machines would only produce a
    # key the transport cannot use.
    ib_account_provider "$account" >/dev/null 2>&1 || continue
    searched+=("$account")
    if ib_account_list_machines "$account" 2>/dev/null | grep -Fxq "$machine"; then
      owners+=("$account")
    fi
  done < <(rb_config_accounts)

  if [ ${#owners[@]} -eq 0 ]; then
    echo "ERROR: '$machine' was not found in any configured account." >&2
    if [ ${#searched[@]} -gt 0 ]; then
      echo "       Searched: ${searched[*]}" >&2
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
    echo "       Add one: providers/instabox.sh auth --account $account <key>" >&2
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
    echo "       Add one: providers/instabox.sh auth --account $account <key>" >&2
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
    ib_account_provider "$account" >/dev/null 2>&1 || continue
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

# ib_account_for_new_machine NAME
#
# Print the account that should OWN a machine that does not exist yet.
# The account that owns a machine is discovered from the API (ADR-011
# decision 2), but a machine that is not there cannot be discovered. The
# account is then the operator's explicit choice:
#
#   1. RB_ACCOUNT, when the operator pinned one.
#   2. The single configured account, when there is exactly one.
#
# Two or more accounts and no pin is an error: the kit does not guess
# which account should be billed for a new machine. One account and no
# pin is not a guess either — there is nothing to choose between.
ib_account_for_new_machine() {
  local name="$1" accounts=() account
  if [ -n "${RB_ACCOUNT:-}" ]; then
    if ! ib_account_provider "$RB_ACCOUNT" >/dev/null; then
      return 1
    fi
    printf '%s' "$RB_ACCOUNT"
    return 0
  fi

  while IFS= read -r account; do
    [ -n "$account" ] || continue
    ib_account_provider "$account" >/dev/null 2>&1 || continue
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
      echo "       Configured accounts: ${accounts[*]}" >&2
      return 1
      ;;
  esac
}
