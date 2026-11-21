#!/usr/bin/env bash
# lib/preflight.sh — credential checks that run before a deploy spends money.
#
# A deploy that reaches the target with a dead key stops mid-flight, after
# the machine was created (ADR-013) — the money is spent and the host is
# half-configured. The preflight checks the credentials on the control
# machine first, so the failure lands in one second at the top of the run.
#
# What is checked, honestly (ADR-015):
#   - InstaBox account keys: fully, with an authenticated API call.
#   - Magpie gateway key AND URL: together, with a call to /v1/models —
#     a wrong URL with a right key is the same failure as a wrong key.
#   - The Tailscale auth key: NOT checked.
#
# The preflight is a deploy gate only. status.sh never runs it — a dead
# key must not blind the tool the operator reaches for when things are
# broken — and --uninstall skips it, because an uninstall must work when
# credentials are broken: that is when it is needed most.

PREFLIGHT_SKIP="${PREFLIGHT_SKIP:-false}"

# rb_preflight_instabox_key ACCOUNT
#
# True when ACCOUNT's key authenticates. One cheap authenticated call;
# any 2xx proves the key works, 401/403 proves it does not, and a
# network error is reported as inconclusive rather than dead — a dead
# network must not read as a dead key.
rb_preflight_instabox_key() {
  local account="$1" key status
  key="$(ib_account_key "$account")" || {
    echo "  [FAIL] account '$account' has no api_key." >&2
    echo "         Add one: ./providers/instabox.sh auth --account $account" >&2
    return 1
  }
  local saved="${INSTABOX_API_KEY:-}"
  INSTABOX_API_KEY="$key"
  status="$(ib_request GET "/v1/machines?limit=1" 2>/dev/null)"
  INSTABOX_API_KEY="$saved"
  case "$status" in
    2*)
      echo "  [OK] account '$account' key works"
      return 0
      ;;
    401|403)
      echo "  [FAIL] account '$account' key was rejected by the API (HTTP $status)." >&2
      echo "         The key in $RB_CONFIG_DEFAULT [accounts.$account] is expired or revoked." >&2
      echo "         Replace it: ./providers/instabox.sh auth --account $account" >&2
      return 1
      ;;
    *)
      echo "  [WARN] account '$account' could not be checked (HTTP ${status:-none})." >&2
      echo "         The API did not answer; the deploy continues." >&2
      return 2
      ;;
  esac
}

# rb_preflight_gateway URL KEY
#
# True when the gateway answers /v1/models with KEY. URL and key are
# checked together: the hub component fails the same way for either.
rb_preflight_gateway() {
  local url="$1" key="$2" status body probe
  if [ -z "$key" ]; then
    echo "  [FAIL] no Magpie gateway key (MAGPIE_GATEWAY_KEY)." >&2
    echo "         Set magpie_gateway_key in $RB_CONFIG_DEFAULT [control]," >&2
    echo "         or mint one: magpie gateway-key add <name>" >&2
    return 1
  fi
  # The key must not travel in curl's argv (visible to `ps` for the whole
  # request) nor in a predictable /tmp path. curl -K - reads its config
  # from stdin, so the header is piped, not passed as an argument, and the
  # body lands in a private mktemp file.
  probe="$(mktemp "${TMPDIR:-/tmp}/.rb-gw-probe.XXXXXX")" || return 1
  status="$(printf 'header = "Authorization: Bearer %s"\n' "$key" \
    | curl -sS --max-time 10 -o "$probe" -w '%{http_code}' -K - \
      "$url/v1/models" 2>/dev/null)"
  case "$status" in
    200)
      rm -f "$probe"
      echo "  [OK] gateway $url answers with the configured key"
      return 0
      ;;
    401|403)
      rm -f "$probe"
      echo "  [FAIL] the gateway key was rejected (HTTP $status) at $url." >&2
      echo "         Replace magpie_gateway_key in $RB_CONFIG_DEFAULT [control]," >&2
      echo "         or mint one: magpie gateway-key add <name>" >&2
      return 1
      ;;
    000)
      rm -f "$probe"
      echo "  [FAIL] the gateway $url is unreachable (connection failed)." >&2
      echo "         Check magpie_gateway_url in $RB_CONFIG_DEFAULT [control]" >&2
      echo "         and that the hub machine is up." >&2
      return 1
      ;;
    *)
      body="$(head -c 200 "$probe" 2>/dev/null)"
      rm -f "$probe"
      echo "  [FAIL] the gateway $url answered HTTP $status." >&2
      [ -n "$body" ] && echo "         $body" >&2
      return 1
      ;;
  esac
}

# rb_preflight_deploy [ACCOUNT...]
#
# Run every deploy credential check. Accounts are checked in the order
# given; with none given, every configured account is checked, because
# --all deploys through every one of them.
#
# Exit 0 only when nothing failed. A WARN (network inconclusive) does not
# fail the deploy: a dead network must not read as a dead key, and the
# deploy itself will surface the real failure with better context.
#
# The Tailscale auth key is not among the checks: no endpoint validates an
# auth key, and the Admin API cannot prove that a configured secret
# matches the record it would look up. Target registration is the only
# real test, so the preflight does not pretend to have one.
rb_preflight_deploy() {
  local -a accounts=()
  if [ $# -gt 0 ]; then
    accounts=("$@")
  else
    while IFS= read -r a; do
      [ -n "$a" ] && accounts+=("$a")
    done < <(rb_config_accounts)
  fi

  local rc=0 sub account st

  for account in "${accounts[@]}"; do
    if rb_preflight_instabox_key "$account"; then
      :
    else
      st=$?
      # rc=2 is a WARN: the API did not answer, so the key is neither
      # proven dead nor proven alive. The deploy continues (ADR-015);
      # only a rejected key (rc=1) fails the gate.
      [ "$st" -eq 2 ] || rc=1
    fi
  done

  rb_preflight_gateway "$GATEWAY_URL" "$MAGPIE_GATEWAY_KEY" || rc=1

  if [ -z "${TAILSCALE_AUTH_KEY:-}" ]; then
    echo "  [WARN] no TAILSCALE_AUTH_KEY; the target will not join the tailnet" >&2
  fi

  return "$rc"
}
