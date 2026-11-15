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
#   - Tailscale auth key: format only. No public endpoint validates an
#     auth key (probed 2026-11-15: api.tailscale.com answers 401
#     "API token invalid" for auth keys and API tokens alike). The real
#     test happens on the target, at registration. The message says so.
#
# The preflight is a deploy gate only. status.sh never runs it — a dead
# key must not blind the tool the operator reaches for when things are
# broken — and --uninstall skips it, because an uninstall must work when
# credentials are broken: that is when it is needed most.

PREFLIGHT_SKIP="${PREFLIGHT_SKIP:-false}"

# rb_preflight_tskey_format KEY
#
# True when KEY looks like a Tailscale auth key. A format check is the
# most the control machine can do: auth keys are not API tokens, and no
# endpoint validates them without registering a machine.
rb_preflight_tskey_format() {
  local key="$1"
  [ -n "$key" ] || return 1
  case "$key" in
    tskey-auth-*) return 0 ;;
    *)            return 1 ;;
  esac
}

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
  local url="$1" key="$2" status body
  if [ -z "$key" ]; then
    echo "  [FAIL] no Magpie gateway key (MAGPIE_GATEWAY_KEY)." >&2
    echo "         Set magpie_gateway_key in $RB_CONFIG_DEFAULT [control]," >&2
    echo "         or mint one: magpie gateway-key add <name>" >&2
    return 1
  fi
  status="$(curl -sS --max-time 10 -o /tmp/.rb-gw-probe -w '%{http_code}' \
    -H "Authorization: Bearer $key" "$url/v1/models" 2>/dev/null)"
  case "$status" in
    200)
      echo "  [OK] gateway $url answers with the configured key"
      return 0
      ;;
    401|403)
      echo "  [FAIL] the gateway key was rejected (HTTP $status) at $url." >&2
      echo "         Replace magpie_gateway_key in $RB_CONFIG_DEFAULT [control]," >&2
      echo "         or mint one: magpie gateway-key add <name>" >&2
      return 1
      ;;
    000)
      echo "  [FAIL] the gateway $url is unreachable (connection failed)." >&2
      echo "         Check magpie_gateway_url in $RB_CONFIG_DEFAULT [control]" >&2
      echo "         and that the hub machine is up." >&2
      return 1
      ;;
    *)
      body="$(head -c 200 /tmp/.rb-gw-probe 2>/dev/null)"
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
rb_preflight_deploy() {
  local -a accounts=()
  if [ $# -gt 0 ]; then
    accounts=("$@")
  else
    while IFS= read -r a; do
      [ -n "$a" ] && accounts+=("$a")
    done < <(rb_config_accounts)
  fi

  local rc=0 sub account

  for account in "${accounts[@]}"; do
    rb_preflight_instabox_key "$account" || rc=1
  done

  rb_preflight_gateway "$GATEWAY_URL" "$MAGPIE_GATEWAY_KEY" || rc=1

  if [ -n "${TAILSCALE_AUTH_KEY:-}" ]; then
    if rb_preflight_tskey_format "$TAILSCALE_AUTH_KEY"; then
      echo "  [OK] tailscale key format looks right"
    else
      echo "  [FAIL] TAILSCALE_AUTH_KEY does not look like a Tailscale auth key" >&2
      echo "         (expected to start with 'tskey-auth-')." >&2
      echo "         Generate one: https://login.tailscale.com/admin/settings/keys" >&2
      rc=1
    fi
  else
    echo "  [WARN] no TAILSCALE_AUTH_KEY; the target will not join the tailnet" >&2
  fi

  return "$rc"
}
