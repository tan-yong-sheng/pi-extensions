#!/usr/bin/env bash
# test-exec-output.sh — the remote's output must arrive as the remote wrote it.
#
# What is under test: `ib_exec` prints the API's stdout and stderr. A
# command substitution strips trailing newlines, so a captured stdout lost
# its last newline and the next output ran into it. Observed live on
# 2026-11-16: a remote script printing "SERVE_STATE: DEGRADED" on stdout
# and "PAIR_FAIL: ..." on stderr arrived as "DEGRADEDPAIR_FAIL" on one
# line, and deploy.sh read "DEGRADEDPAIR_FAIL" as the serve state. The
# cause was `out="$(jq -r '.stdout' ...)"` followed by `printf '%s' "$out"`.
#
# The properties under test:
#
#   1. stdout keeps its trailing newline.
#   2. stderr keeps its trailing newline.
#   3. stdout and stderr stay separate.
#   4. A line-based parse of the remote output finds the line it expects.
#   5. Output without a trailing newline is passed through unchanged.
#
# The output is captured into FILES, not into command substitutions: a
# command substitution strips the trailing newline, which is the very thing
# under test, so a $(...) capture cannot observe it.
#
# The API is faked with a stub `ib_request`, so no test touches a network.
#
# Usage: scripts/test-exec-output.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# shellcheck source=lib/api.sh
source "$DIR/lib/api.sh"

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
# rb_trap_add, not `trap`: lib/api.sh registered its own scratch cleanup
# when it was sourced, and a plain `trap` here would replace it.
rb_trap_add "rm -rf $(printf '%q' "$work")"

# The fake API. It answers the exec route with a fixed body.
IB_FAKE_STDOUT=""
IB_FAKE_STDERR=""
IB_FAKE_EXIT="0"

ib_request() {
  local method="$1" path="$2"
  shift 2
  case "$method $path" in
    "POST /v1/machines/m-1/exec")
      jq -n --arg out "$IB_FAKE_STDOUT" --arg err "$IB_FAKE_STDERR" \
        --argjson code "$IB_FAKE_EXIT" \
        '{stdout: $out, stderr: $err, exitCode: $code}' > "$(ib_body_file)"
      printf '200'
      ;;
    *)
      printf '{"error":"not_found"}' > "$(ib_body_file)"
      printf '404'
      ;;
  esac
}

# exec_to FILES... — run ib_exec, writing stdout and stderr to their own file.
#
# stdout and stderr are captured separately, so a test can assert that
# neither stream leaked into the other.
exec_to() {
  local out_file="$1" err_file="$2"
  ib_exec "m-1" "true" "" 30 > "$out_file" 2> "$err_file"
}

# bytes FILE / last_byte FILE — the exact byte count and the final byte.
# `sed -n l` and `$(cat ...)` cannot show a missing final newline: both
# report the same text either way, so a regression that drops the byte
# passes every text comparison.
bytes() { wc -c < "$1" | tr -d ' '; }
last_byte() { tail -c 1 "$1" | od -An -c | tr -d ' \n'; }

# --- stdout keeps its trailing newline --------------------------------------
IB_FAKE_STDOUT=$'SERVE_STATE: DEGRADED\n'
IB_FAKE_STDERR=""
exec_to "$work/out" "$work/err"
check "stdout is exactly 22 bytes" "22" "$(bytes "$work/out")"
check "stdout ends with a newline byte" '\n' "$(last_byte "$work/out")"

# --- stderr keeps its trailing newline --------------------------------------
IB_FAKE_STDOUT=""
IB_FAKE_STDERR=$'PAIR_FAIL: boom\n'
exec_to "$work/out" "$work/err"
check "stderr is exactly 16 bytes" "16" "$(bytes "$work/err")"
check "stderr ends with a newline byte" '\n' "$(last_byte "$work/err")"

# --- stdout and stderr stay separate ---------------------------------------
IB_FAKE_STDOUT=$'SERVE_STATE: ACTIVE\n'
IB_FAKE_STDERR=$'PAIR_FAIL: boom\n'
exec_to "$work/out" "$work/err"
check "stdout carries only its own line" "SERVE_STATE: ACTIVE" "$(cat "$work/out")"
check "stdout is not polluted by stderr" "20" "$(bytes "$work/out")"
check "stderr carries only its own line" "PAIR_FAIL: boom" "$(cat "$work/err")"
check "stderr is not polluted by stdout" "16" "$(bytes "$work/err")"

# --- a line-based parse finds the line it expects ---------------------------
#
# This is the property that actually broke: the deploy reads the serve
# state with awk -F': ' and compares it against "DEGRADED". When stdout
# and stderr merged, the state read back as "DEGRADEDPAIR_FAIL" and the
# comparison failed, so the deploy reported the wrong cause.
IB_FAKE_STDOUT=$'SERVE_STATE: DEGRADED\n'
IB_FAKE_STDERR=$'PAIR_FAIL: tailscale control connection is unhealthy\n'
ib_exec "m-1" "true" "" 30 > "$work/out" 2> "$work/err"
merged="$(cat "$work/out" "$work/err")"
state="$(printf '%s\n' "$merged" | awk -F': ' '/^SERVE_STATE:/ {print $2}' | tail -1)"
check "the serve state parses out of merged output" "DEGRADED" "$state"

# --- the tab-separated URL row survives intact ------------------------------
#
# The pairing code parses "URL<TAB>token<TAB>expiry" out of the remote's
# output. A lost trailing newline here is harmless, but a lost tab is
# not, so the row is asserted whole.
IB_FAKE_STDOUT=$'URL\thttps://box.tail.ts.net\tTOKEN123\t2026-12-16T19:00:00Z\n'
IB_FAKE_STDERR=""
exec_to "$work/out" "$work/err"
row="$(cat "$work/out")"
check "the tab-separated row survives intact" \
  "URL	https://box.tail.ts.net	TOKEN123	2026-12-16T19:00:00Z" "$row"

# --- output without a trailing newline is unchanged -------------------------
IB_FAKE_STDOUT="no trailing newline"
IB_FAKE_STDERR=""
exec_to "$work/out" "$work/err"
check "output without a trailing newline is unchanged" "no trailing newline" "$(cat "$work/out")"

# --- an empty stream stays empty --------------------------------------------
IB_FAKE_STDOUT=""
IB_FAKE_STDERR=""
exec_to "$work/out" "$work/err"
check "empty stdout prints nothing" "" "$(cat "$work/out")"
check "empty stderr prints nothing" "" "$(cat "$work/err")"

# --- the exit code is still reported ----------------------------------------
IB_FAKE_STDOUT="out"
IB_FAKE_STDERR="err"
IB_FAKE_EXIT="42"
ib_exec "m-1" "true" "" 30 >/dev/null 2>&1
check "the exit code is reported" "42" "$IB_EXIT_CODE"

echo ""
if [ "$fail" -eq 0 ]; then
  echo "=== result: $pass passed, 0 failed ==="
  exit 0
fi
echo "=== result: $pass passed, $fail failed ==="
exit 1
