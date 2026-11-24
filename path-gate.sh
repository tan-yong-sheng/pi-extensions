#!/usr/bin/env bash
# path-gate.sh — print the changed files a validation gate cares about.
#
# Callers treat EMPTY output as "skip the gate". On any uncertainty this
# prints __PATH_GATE_FORCE_RUN__ so the gate runs instead: a false run costs
# a minute, a false skip ships bugs.
#
# FORCE also prints `lefthook.yml`: lefthook's files: pipeline drops every
# path that does not exist on disk (internal/git/wrapper selectFiles →
# isFile), so the sentinel alone would vanish and the gate would skip —
# fail-open. lefthook.yml always exists at the repo root, so it survives
# the filter and forces the run; CI still sees the sentinel line.
#
# Gates:
#   kit        remote-agent-bootstrap/** changed, OR the archive: payloads
#              extensions/ and dotfiles/ (remote-agent-bootstrap/lib/
#              components.tsv) lost tracked files — check-components.sh
#              verifies them with `git ls-files --error-unmatch` at the repo
#              root, so renaming or deleting either top-level dir must run
#              it. Content edits inside them cannot break that check, so
#              they skip.
#   extensions extensions/**, lefthook.yml (extensions/lib/git-env.test.ts
#              pins the env-scrub line in it), or .opencodereview/** changed
#              (extensions/lib/managed-coverage.test.ts reads rule.json and
#              asserts its exclude paths exist at the repo root).
#
# path-gate.sh itself and .circleci/** are in BOTH allowlists: changing the
# gate machinery must exercise every suite, and CI runs the BASE branch's
# copy of this script so a tampered copy can never decide its own skip.
#
# Modes:
#   staged                      pre-commit: `git diff --cached --name-only`
#   push                        pre-push:   `git diff <base>...HEAD`, base =
#                               @{push} → @{upstream} → @{u} → origin/HEAD
#                               → origin/main
#   push-refs                   pre-push with stdin ref lines (lefthook
#                               use_stdin): diff each pushed <local_sha>
#                               against its own remote/upstream base — HEAD
#                               may not be the commit being pushed
#                               (`git push origin other-branch`).
#   range <base> <head>         CI:         `git diff <base>...<head>`
#
# Everything else (settings.json, README.md, .gitignore, dotfiles/**
# content edits) skips both gates.

set -uo pipefail

FORCE=__PATH_GATE_FORCE_RUN__

force_run() {
  echo "$FORCE"
  echo "lefthook.yml"
}

# Lefthook exports GIT_DIR & friends; they point at the hook's git dir and
# break plain discovery once cwd moves. Drop them, then anchor at the root.
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR GIT_PREFIX \
      GIT_IMPLICIT_WORK_TREE GIT_OBJECT_DIRECTORY \
      GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_COUNT \
      GIT_CONFIG_PARAMETERS 2>/dev/null || true

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  force_run
  exit 0
}
cd "$ROOT" || {
  force_run
  exit 0
}

# True when both archive: payloads have tracked files at $1 (empty = index).
# Defined before the dispatch: push-refs calls it per pushed ref.
payloads_at_rev() {
  local rev="$1" path entries
  for path in extensions dotfiles; do
    if [ -n "$rev" ]; then
      entries="$(git ls-tree --name-only "$rev" -- "$path" 2>/dev/null)"
    else
      entries="$(git ls-files -- "$path" 2>/dev/null)"
    fi
    [ -n "$entries" ] || return 1
  done
  return 0
}

gate="${1:-}"
mode="${2:-}"
payloads_missing=0 # push-refs sets it when any pushed tip lacks a payload

# Pre-push ref lines ("<local_ref> <local_sha> <remote_ref> <remote_sha>",
# one per pushed ref) only reach a lefthook job with use_stdin: true. Capture
# them before dispatch; with none — manual `lefthook run pre-push`, where
# stdin is a TTY until EOF, or a closed stdin — fall back to the HEAD-based
# `push` diff.
refs_input=""
if [ "$mode" = "push-refs" ]; then
  refs_input="$(cat)"
  [ -n "$refs_input" ] || mode="push"
fi

case "$mode" in
  staged)
    # --no-renames: with rename detection a move prints only the
    # destination, so `extensions/foo → elsewhere/foo` would look like an
    # unrelated change and skip the gate that used to cover it.
    changed="$(git diff --cached --no-renames --name-only 2>/dev/null)" || {
      force_run
      exit 0
    }
    tracked_rev="" # index-based check below
    ;;
  push)
    # Upstream refs first; on a branch's first push none exist yet, so fall
    # back to the remote default branch — three-dot diff finds the merge
    # base either way. FORCE only when nothing resolves.
    base=""
    for ref in '@{push}' '@{upstream}' '@{u}' 'origin/HEAD' 'origin/main'; do
      if git rev-parse -q --verify "${ref}^{commit}" >/dev/null 2>&1; then
        base="$ref"
        break
      fi
    done
    [ -n "$base" ] || {
      force_run
      exit 0
    }
    changed="$(git diff --no-renames --name-only "${base}...HEAD" 2>/dev/null)" || {
      force_run
      exit 0
    }
    tracked_rev="HEAD"
    ;;
  push-refs)
    # One diff per pushed ref, unioned. Base preference per ref: the remote's
    # advertised SHA (when we still have the object locally), then the
    # remote-tracking ref for that branch, then the merge-base with the
    # remote default branch — every failure falls through to FORCE.
    changed=""
    tracked_rev=""
    payloads_missing=0
    while read -r local_ref local_sha remote_ref remote_sha \
          || [ -n "$local_ref$local_sha$remote_ref$remote_sha" ]; do
      # stdin is the trust boundary: each line must be
      # "<local_ref> <local_sha> <remote_ref> <remote_sha>" with 40-hex SHAs.
      # remote_sha may be empty (new branch) or the zero SHA (deletion);
      # local_sha must always be a real commit id. Anything else is
      # malformed input — force the gate rather than let it fail open.
      malformed=0
      [ -n "$local_ref" ] && [ -n "$local_sha" ] && [ -n "$remote_ref" ] || malformed=1
      case "$local_sha$remote_sha" in *[!0-9a-f]*) malformed=1 ;; esac
      [ "${#local_sha}" -eq 40 ] || malformed=1
      [ -z "$remote_sha" ] || [ "${#remote_sha}" -eq 40 ] || malformed=1
      [ "$malformed" = 0 ] || { force_run; exit 0; }
      case "$local_sha" in
        0000000000000000000000000000000000000000) continue ;;
      esac
      base=""
      if [ -n "$remote_sha" ] \
         && [ "$remote_sha" != "0000000000000000000000000000000000000000" ] \
         && git cat-file -e "${remote_sha}^{commit}" 2>/dev/null; then
        base="$remote_sha"
      fi
      # remote_ref itself is NOT a candidate: for a plain branch push it is
      # refs/heads/<branch> — the LOCAL branch — which resolves to local_sha
      # and diffs empty, silently skipping the gate on a branch's first push.
      if [ -z "$base" ] && [ -n "${remote_ref#refs/heads/}" ]; then
        branch="${remote_ref#refs/heads/}"
        cand="refs/remotes/origin/${branch}"
        if git rev-parse -q --verify "${cand}^{commit}" >/dev/null 2>&1; then
          base="$cand"
        fi
      fi
      if [ -z "$base" ]; then
        for def in 'origin/HEAD' 'origin/main'; do
          git rev-parse -q --verify "${def}^{commit}" >/dev/null 2>&1 || continue
          mb="$(git merge-base "$def" "$local_sha" 2>/dev/null)" || continue
          [ -n "$mb" ] && { base="$mb"; break; }
        done
      fi
      [ -n "$base" ] || {
        force_run
        exit 0
      }
      files="$(git diff --no-renames --name-only "${base}...${local_sha}" 2>/dev/null)" || {
        force_run
        exit 0
      }
      changed="${changed}${files}"$'\n'
      tracked_rev="$local_sha"
      # payloads_tracked below only sees the LAST pushed tip's tree; a ref
      # whose tip deleted extensions/ or dotfiles/ must force the gate even
      # when a later ref in the same push still has them.
      if ! payloads_at_rev "$local_sha"; then
        payloads_missing=1
      fi
    done <<REFS
$refs_input
REFS
    ;;
  range)
    base="${3:-}"
    head="${4:-}"
    git rev-parse -q --verify "${base}^{commit}" >/dev/null 2>&1 || {
      force_run
      exit 0
    }
    git rev-parse -q --verify "${head}^{commit}" >/dev/null 2>&1 || {
      force_run
      exit 0
    }
    changed="$(git diff --no-renames --name-only "${base}...${head}" 2>/dev/null)" || {
      force_run
      exit 0
    }
    tracked_rev="$head"
    ;;
  *)
    force_run
    exit 0
    ;;
esac

# True when both archive: payloads still have tracked files. In staged mode
# the index is the source of truth; in push/range modes the compared tree is.
# payloads_at_rev itself is defined above the dispatch (push-refs calls it).
payloads_tracked() {
  [ "$payloads_missing" = "1" ] && return 1
  payloads_at_rev "$tracked_rev"
}

# Git C-quotes paths containing non-ASCII or control characters, so
# `extensions/é.ts` arrives as `"extensions/\303\251.ts"` and would slip past
# the anchored patterns. A quoted entry is uncertainty: force the gate.
if printf '%s\n' "$changed" | grep -q '^"'; then
  force_run
  exit 0
fi

# Print the changed files matching $1. grep rc 1 (no match) is a legitimate
# skip; rc > 1 is a grep error and must force the gate instead of looking
# like "nothing matched".
match_gate() {
  local pattern="$1" out rc
  out="$(printf '%s\n' "$changed" | grep -E "$pattern")"; rc=$?
  if [ "$rc" -gt 1 ]; then
    force_run
    exit 0
  fi
  printf '%s\n' "$out"
}

case "$gate" in
  extensions)
    match_gate '^(extensions/|lefthook\.yml$|\.opencodereview/|path-gate\.sh$|\.circleci/)'
    ;;
  kit)
    if payloads_tracked; then
      match_gate '^(remote-agent-bootstrap/|path-gate\.sh$|\.circleci/)'
    else
      # A payload dir lost its tracked files: check-components.sh will fail,
      # so force the gate even when nothing under remote-agent-bootstrap/
      # itself changed.
      match_gate '^(remote-agent-bootstrap/|extensions/|dotfiles/|path-gate\.sh$|\.circleci/)'
      force_run
    fi
    ;;
  *)
    force_run
    ;;
esac

exit 0
