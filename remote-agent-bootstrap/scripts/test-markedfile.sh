#!/usr/bin/env bash
# test-markedfile.sh — behavioural tests for lib/markedfile.sh.
#
# The rules under test, from ADR-009 decision 7: a region replace touches
# only the text between the markers; the write is atomic; a byte-identical
# write is skipped; a .bak is kept; a new region is appended to a file that
# has none; the composed result can be validated before anything is written.
#
# Usage: scripts/test-markedfile.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/markedfile.sh
source "$DIR/lib/markedfile.sh"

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
trap 'rm -rf "$work"' EXIT

# --- a region is extracted whole -------------------------------------------
cat > "$work/config.toml" << 'EOF'
# operator comment

# remote-agent-bootstrap: managed — do not edit
[accounts.work]
instabox_api_key = "k1"
# remote-agent-bootstrap: end

[target]
GH_TOKEN = "t"
EOF

got="$(rb_region_extract "$work/config.toml")"
check "region content is extracted between the markers" \
  '[accounts.work]
instabox_api_key = "k1"' "$got"

# --- bounds are reported ----------------------------------------------------
# Line 1 is the comment, line 2 is blank, so the marker is line 3.
bounds="$(rb_region_bounds "$work/config.toml")"
check "bounds name the marker lines" "3 6" "$bounds"

# --- an EMPTY region is a region, not a missing one -------------------------
# A config written with the markers but nothing between them is a valid,
# empty region. Treating it as "no region" made the composer append a
# SECOND region at the end of the file, so whatever was written landed
# outside the managed region the operator had set up.
cat > "$work/empty-region.toml" << 'EOF'
# remote-agent-bootstrap: managed — do not edit
# remote-agent-bootstrap: end

[control]
magpie_gateway_key = "sk-abc"
EOF
bounds="$(rb_region_bounds "$work/empty-region.toml")"
check "an empty region reports its bounds" "1 2" "$bounds"

got="$(rb_region_extract "$work/empty-region.toml")"
check "an empty region extracts as empty" "" "$got"

printf '[accounts.work]\napi_key = "k1"\n' > "$work/content.txt"
rb_region_compose "$work/empty-region.toml" "$work/content.txt" > "$work/composed-empty.toml"
got="$(cat "$work/composed-empty.toml")"
case "$got" in
  *"[accounts.work]"*"api_key = \"k1\""*"# remote-agent-bootstrap: end"*)
    check "content is composed INTO the empty region" "yes" "yes" ;;
  *) check "content is composed INTO the empty region" "yes" "no" ;;
esac
# Exactly one region: the file must not have gained a second pair of markers.
markers="$(grep -c '^# remote-agent-bootstrap: managed' "$work/composed-empty.toml")"
check "the file still has one region" "1" "$markers"
end_markers="$(grep -c '^# remote-agent-bootstrap: end' "$work/composed-empty.toml")"
check "the file still has one end marker" "1" "$end_markers"

# --- a file with no region fails to extract ---------------------------------
printf 'just = "text"\n' > "$work/plain.toml"
if rb_region_extract "$work/plain.toml" >/dev/null 2>&1; then
  check "extract on a file without a region fails" "fail" "ok"
else
  check "extract on a file without a region fails" "ok" "ok"
fi

# --- compose: replacement touches only the region ---------------------------
cat > "$work/new.toml" << 'EOF'
[accounts.work]
instabox_api_key = "k2"

[accounts.personal]
instabox_api_key = "k3"
EOF
rb_region_compose "$work/config.toml" "$work/new.toml" > "$work/composed.toml"

# The operator's parts must be byte-identical before and after.
sed -n '1,4p' "$work/config.toml" > "$work/before-head"
sed -n '1,4p' "$work/composed.toml" > "$work/after-head"
if cmp -s "$work/before-head" "$work/after-head"; then
  check "content before the region is untouched" "ok" "ok"
else
  check "content before the region is untouched" "ok" "diff"
fi
tail -n 3 "$work/config.toml" > "$work/before-tail"
tail -n 3 "$work/composed.toml" > "$work/after-tail"
if cmp -s "$work/before-tail" "$work/after-tail"; then
  check "content after the region is untouched" "ok" "ok"
else
  check "content after the region is untouched" "ok" "diff"
fi
if grep -q 'k2' "$work/composed.toml" && grep -q 'personal' "$work/composed.toml"; then
  check "composed file carries the new content" "ok" "ok"
else
  check "composed file carries the new content" "ok" "missing"
fi
if python3 -c "import tomllib,sys; tomllib.load(open(sys.argv[1],'rb'))" "$work/composed.toml" 2>/dev/null; then
  check "composed result parses as TOML" "ok" "ok"
else
  check "composed result parses as TOML" "ok" "unparseable"
fi

# --- replace: the file is rewritten, markers stay ---------------------------
rb_region_replace "$work/config.toml" "$work/new.toml" 600
check "markers survive the replace" \
  "$RB_MANAGED_MARKER" "$(sed -n '3p' "$work/config.toml")"
check "region now holds the new account" "k2" \
  "$(python3 -c "import tomllib,sys; d=tomllib.load(open(sys.argv[1],'rb')); print(d['accounts']['work']['instabox_api_key'])" "$work/config.toml")"
check "operator's [target] table survives" "t" \
  "$(python3 -c "import tomllib,sys; d=tomllib.load(open(sys.argv[1],'rb')); print(d['target']['GH_TOKEN'])" "$work/config.toml")"
check "operator's comment survives" "# operator comment" "$(sed -n '1p' "$work/config.toml")"

# --- mode is preserved -------------------------------------------------------
# The write must actually happen for the mode check to mean anything:
# rb_atomic_write skips a byte-identical file, so the region content has
# to change. 0640 is deliberate — it differs from both the file's
# previous mode and the usual 0600, so a write that reset the mode would
# be caught.
cat > "$work/newer.toml" << 'EOF'
[accounts.work]
instabox_api_key = "k4"
EOF
chmod 640 "$work/config.toml"
rb_region_replace "$work/config.toml" "$work/newer.toml"
check "mode preserved across the write" "640" "$(stat -c '%a' "$work/config.toml")"

# --- a .bak was kept ---------------------------------------------------------
if [ -f "$work/config.toml.bak" ] && grep -q 'k1' "$work/config.toml.bak"; then
  check "a .bak holds the pre-write content" "ok" "ok"
else
  check "a .bak holds the pre-write content" "ok" "missing"
fi

# --- a byte-identical write is skipped --------------------------------------
# The mtime check alone can false-pass: stat reports seconds, and a real
# write landing in the same second looks identical. Pin the mtime to
# 2020 and record the inode too — the writer is atomic (temp file +
# rename), so a real write changes the inode as well as the mtime.
touch -t 202001010000 "$work/config.toml"
inode_before="$(ls -i "$work/config.toml" | awk '{print $1}')"
mtime_before="$(stat -c '%Y' "$work/config.toml")"
rb_region_replace "$work/config.toml" "$work/newer.toml" 600
mtime_after="$(stat -c '%Y' "$work/config.toml")"
inode_after="$(ls -i "$work/config.toml" | awk '{print $1}')"
check "byte-identical write is skipped" "$mtime_before" "$mtime_after"
check "byte-identical write keeps the inode" "$inode_before" "$inode_after"

# --- a new region is appended to a file that has none ------------------------
cat > "$work/fresh.toml" << 'EOF'
[target]
GH_TOKEN = "t"
EOF
cat > "$work/acct.toml" << 'EOF'
[accounts.work]
instabox_api_key = "k9"
EOF
rb_region_replace "$work/fresh.toml" "$work/acct.toml" 600
if python3 -c "import tomllib,sys; tomllib.load(open(sys.argv[1],'rb'))" "$work/fresh.toml" 2>/dev/null; then
  check "appended region keeps the file parseable" "ok" "ok"
else
  check "appended region keeps the file parseable" "ok" "unparseable"
fi
check "appended region is readable" "k9" \
  "$(rb_region_extract "$work/fresh.toml" | python3 -c "import tomllib,sys; print(tomllib.loads(sys.stdin.read())['accounts']['work']['instabox_api_key'])")"
check "original content survives the append" "t" \
  "$(python3 -c "import tomllib,sys; d=tomllib.load(open(sys.argv[1],'rb')); print(d['target']['GH_TOKEN'])" "$work/fresh.toml")"

# --- a new file gets the requested mode -------------------------------------
rm -f "$work/mode-test.toml"
rb_region_replace "$work/mode-test.toml" "$work/acct.toml" 600
check "a new file gets the requested mode" "600" "$(stat -c '%a' "$work/mode-test.toml")"

# --- a region on an empty file ----------------------------------------------
# The empty file is created by the shell, so its mode comes from the session
# umask: 644 under umask 0022, 664 under 0002. The property under test is
# that a write PRESERVES the file's own mode, so compare the mode before
# the write with the mode after it. Hardcoding either value asserts the
# umask of whoever runs the suite, not the behaviour of the writer.
: > "$work/empty.toml"
empty_mode_before="$(stat -c '%a' "$work/empty.toml")"
rb_region_replace "$work/empty.toml" "$work/acct.toml"
check "empty file gains a region" "k9" "$(rb_region_extract "$work/empty.toml" | head -2 | tail -1 | sed 's/.*= //;s/"//g')"
check "empty file keeps its own mode" "$empty_mode_before" "$(stat -c '%a' "$work/empty.toml")"

# --- tighten-only: a lax existing mode is corrected by a stricter request --
# A secret-bearing file must end up at most as readable as the mode the
# caller asked for, whatever mode the pre-existing file had (ADR-002).
# Each write below uses different region content: rb_atomic_write skips a
# byte-identical file, which would leave the mode untouched and test
# nothing.
cat > "$work/tight.toml" << 'EOF'
[target]
GH_TOKEN = "t"
EOF
chmod 644 "$work/tight.toml"
rb_region_replace "$work/tight.toml" "$work/acct.toml" 600
check "lax mode is tightened to the request" "600" "$(stat -c '%a' "$work/tight.toml")"

# ...and a stricter existing mode is never loosened by a laxer request.
rb_region_replace "$work/tight.toml" "$work/newer.toml" 644
check "strict mode is not loosened by a lax request" "600" "$(stat -c '%a' "$work/tight.toml")"

# --- an unparseable file is quarantined, not overwritten ---------------------
cat > "$work/broken.toml" << 'EOF'
this is [ not toml
EOF
if rb_region_quarantine "$work/broken.toml" 2>/dev/null; then
  n="$(ls "$work"/broken.toml.bad-* 2>/dev/null | wc -l)"
  check "quarantine preserves the bad file" "1" "$n"
else
  check "quarantine preserves the bad file" "1" "0"
fi

# --- content file is consumed by a successful write --------------------------
# (rb_atomic_write removes the temp content file on success)

# --- compose-validate-write sequence: an unparseable result never lands ------
cat > "$work/orig.toml" << 'EOF'
# operator comment

# remote-agent-bootstrap: managed — do not edit
[accounts.work]
instabox_api_key = "k1"
# remote-agent-bootstrap: end
EOF
cat > "$work/bad-content.toml" << 'EOF'
[accounts.work]
instabox_api_key = [ unterminated
EOF
# The caller contract, end to end: compose, validate the composed
# image, and only then hand those exact bytes to rb_region_replace as
# VALIDATED_FILE. A result that does not parse stops before the write.
write_if_valid() {
  local orig="$1" content="$2" mode="$3" composed="$4"
  rb_region_compose "$orig" "$content" > "$composed" || return 1
  python3 -c 'import tomllib,sys; tomllib.load(open(sys.argv[1],"rb"))' "$composed" 2>/dev/null || return 1
  rb_region_replace "$orig" "$content" "$mode" "$composed"
}

if write_if_valid "$work/orig.toml" "$work/bad-content.toml" 600 "$work/try.toml"; then
  check "compose-validate catches bad content" "unparseable" "wrote"
else
  check "compose-validate catches bad content" "unparseable" "unparseable"
fi
if grep -q 'k1' "$work/orig.toml"; then
  check "failed validation leaves the original alone" "ok" "ok"
else
  check "failed validation leaves the original alone" "ok" "modified"
fi

# The same sequence on parseable content lands the checked bytes.
cat > "$work/good-content.toml" << 'EOF'
[accounts.work]
instabox_api_key = "k2"
EOF
if write_if_valid "$work/orig.toml" "$work/good-content.toml" 600 "$work/try-good.toml"; then
  check "validated write lands the checked bytes" "k2" \
    "$(rb_region_extract "$work/orig.toml" | sed -n 's/.*instabox_api_key = "//p' | tr -d '"')"
else
  check "validated write lands the checked bytes" "k2" "write failed"
fi

echo
echo "=== result: $pass passed, $fail failed ==="
[ "$fail" -eq 0 ]
