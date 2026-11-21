#!/usr/bin/env bash
# test-ssh.sh — behavioural tests for lib/ssh.sh.
#
# What is under test: the option vectors that lib/ssh.sh builds for ssh and
# scp. The two programs spell the port option differently — ssh takes -p,
# scp takes -P — so one shared option list silently sends the wrong flag to
# one of them. For scp, a lowercase -p means "preserve attributes", so a
# host:port transfer used the default port instead of the requested one.
#
# The tests replace ssh and scp with fakes that record their argument
# vector, so the assertions are about the real commands the kit would run.
#
# Usage: scripts/test-ssh.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/ssh.sh
source "$DIR/lib/ssh.sh"

pass=0
fail=0

check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    pass=$((pass + 1))
    echo "  ok   $label"
  else
    fail=$((fail + 1))
    echo "  FAIL $label"
    echo "       want: $(printf '%s' "$want" | tr '\n' '|')"
    echo "       got:  $(printf '%s' "$got" | tr '\n' '|')"
  fi
}

work="$(mktemp -d)" || exit 1
[ -n "$work" ] && [ -d "$work" ] || exit 1
trap 'rm -rf "${work:-/nonexistent}"' EXIT

# Fakes that record their argument vector, one line per invocation.
mkdir -p "$work/bin"
cat > "$work/bin/ssh" << 'EOF'
#!/usr/bin/env bash
# %q keeps argument boundaries: two args "-p" "2222" log as `-p 2222`
# while one arg "-p 2222" logs as `'-p 2222'`.
{ printf 'ssh'; printf ' %q' "$@"; printf '\n'; } >> "$SSH_CALL_LOG"
exit 0
EOF
cat > "$work/bin/scp" << 'EOF'
#!/usr/bin/env bash
{ printf 'scp'; printf ' %q' "$@"; printf '\n'; } >> "$SSH_CALL_LOG"
exit 0
EOF
chmod +x "$work/bin/ssh" "$work/bin/scp"
export SSH_CALL_LOG="$work/calls.log"
PATH="$work/bin:$PATH"

# A config file the kit owns, so -F is part of the vector.
export SSH_CONFIG_FILE="$work/ssh_config"
printf 'Host demo\n  User u\n' > "$SSH_CONFIG_FILE"

log_for() {
  grep -E "^$1 " "$SSH_CALL_LOG" | tail -1 | tr '\n' ' '
}

# --- a custom port reaches ssh as -p --------------------------------------
: > "$SSH_CALL_LOG"
ssh_run "host-a:2222" "true" >/dev/null
got="$(log_for ssh)"
case "$got" in
  *" -p 2222 "*) check "ssh receives -p for a custom port" "ok" "ok" ;;
  *) check "ssh receives -p for a custom port" "ok" "$got" ;;
esac

# --- a custom port reaches scp as -P --------------------------------------
: > "$SSH_CALL_LOG"
ssh_put "host-a:2222" "$work/local" "$work/remote" >/dev/null 2>&1
got="$(log_for scp)"
case "$got" in
  *" -P 2222 "*) check "scp receives -P for a custom port" "ok" "ok" ;;
  *" -p 2222 "*) check "scp receives -P for a custom port" "ok" "wrong-flag:$got" ;;
  *) check "scp receives -P for a custom port" "ok" "$got" ;;
esac

# --- scp never receives the preserve-attributes flag ---------------------
: > "$SSH_CALL_LOG"
ssh_put "host-a:2222" "$work/local" "$work/remote" >/dev/null 2>&1
got="$(log_for scp)"
case "$got" in
  *" -p "*) check "scp does not receive -p" "ok" "preserve-attributes:$got" ;;
  *) check "scp does not receive -p" "ok" "ok" ;;
esac

# --- staging a script uses -P as well -------------------------------------
: > "$SSH_CALL_LOG"
printf '#!/usr/bin/env bash\n' > "$work/script.sh"
ssh_run_script "host-a:2222" "$work/script.sh" >/dev/null 2>&1
got="$(log_for scp)"
case "$got" in
  *" -P 2222 "*) check "staging a script uses -P" "ok" "ok" ;;
  *) check "staging a script uses -P" "ok" "$got" ;;
esac

# --- a target without a port carries no port option -----------------------
: > "$SSH_CALL_LOG"
ssh_run "host-b" "true" >/dev/null
got="$(log_for ssh)"
case "$got" in
  *"-p "*) check "a target without a port carries no port option" "ok" "$got" ;;
  *) check "a target without a port carries no port option" "ok" "ok" ;;
esac

: > "$SSH_CALL_LOG"
ssh_put "host-b" "$work/local" "$work/remote" >/dev/null 2>&1
got="$(log_for scp)"
case "$got" in
  *"-P "*) check "scp without a port carries no port option" "ok" "$got" ;;
  *) check "scp without a port carries no port option" "ok" "ok" ;;
esac

# --- the config file is passed to both -------------------------------------
: > "$SSH_CALL_LOG"
ssh_run "host-b" "true" >/dev/null
got="$(log_for ssh)"
case "$got" in
  *" -F $SSH_CONFIG_FILE "*) check "ssh receives the config file" "ok" "ok" ;;
  *) check "ssh receives the config file" "ok" "$got" ;;
esac

: > "$SSH_CALL_LOG"
ssh_put "host-b" "$work/local" "$work/remote" >/dev/null 2>&1
got="$(log_for scp)"
case "$got" in
  *" -F $SSH_CONFIG_FILE "*) check "scp receives the config file" "ok" "ok" ;;
  *) check "scp receives the config file" "ok" "$got" ;;
esac

# --- the host keeps its user@ prefix and loses its :port ------------------
: > "$SSH_CALL_LOG"
ssh_run "user@host-a:2222" "true" >/dev/null
got="$(log_for ssh)"
case "$got" in
  *" user@host-a "*) check "the host keeps its user@ prefix" "ok" "ok" ;;
  *) check "the host keeps its user@ prefix" "ok" "$got" ;;
esac
case "$got" in
  *"user@host-a:2222 "*) check "the :port suffix is stripped from the host" "ok" "kept:$got" ;;
  *) check "the :port suffix is stripped from the host" "ok" "ok" ;;
esac

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
