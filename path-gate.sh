#!/usr/bin/env bash
# path-gate.sh — print the changed files a validation gate cares about.
#
# Callers treat EMPTY output as "skip the gate". On any uncertainty this
# prints __PATH_GATE_FORCE_RUN__ so the gate runs instead: a false run costs
# a minute, a false skip ships bugs.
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
# Modes:
#   staged                      pre-commit: `git diff --cached --name-only`
#   push                        pre-push:   `git diff <base>...HEAD`, base =
#                               @{push} → @{upstream} → @{u} → origin/HEAD
#                               → origin/main
#   range <base> <head>         CI:         `git diff <base>...<head>`
#
# Everything else (settings.json, README.md, .gitignore, .circleci/**,
# dotfiles/** content edits) skips both gates.

set -uo pipefail

FORCE=__PATH_GATE_FORCE_RUN__

# Lefthook exports GIT_DIR & friends; they point at the hook's git dir and
# break plain discovery once cwd moves. Drop them, then anchor at the root.
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR GIT_PREFIX \
      GIT_IMPLICIT_WORK_TREE GIT_OBJECT_DIRECTORY \
      GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_COUNT \
      GIT_CONFIG_PARAMETERS 2>/dev/null || true

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "$FORCE"
  exit 0
}
cd "$ROOT" || {
  echo "$FORCE"
  exit 0
}

gate="${1:-}"
mode="${2:-}"

case "$mode" in
  staged)
    changed="$(git diff --cached --name-only 2>/dev/null)" || {
      echo "$FORCE"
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
      echo "$FORCE"
      exit 0
    }
    changed="$(git diff --name-only "${base}...HEAD" 2>/dev/null)" || {
      echo "$FORCE"
      exit 0
    }
    tracked_rev="HEAD"
    ;;
  range)
    base="${3:-}"
    head="${4:-}"
    git rev-parse -q --verify "${base}^{commit}" >/dev/null 2>&1 || {
      echo "$FORCE"
      exit 0
    }
    git rev-parse -q --verify "${head}^{commit}" >/dev/null 2>&1 || {
      echo "$FORCE"
      exit 0
    }
    changed="$(git diff --name-only "${base}...${head}" 2>/dev/null)" || {
      echo "$FORCE"
      exit 0
    }
    tracked_rev="$head"
    ;;
  *)
    echo "$FORCE"
    exit 0
    ;;
esac

# True when both archive: payloads still have tracked files. In staged mode
# the index is the source of truth; in push/range modes the compared tree is.
payloads_tracked() {
  local path entries
  for path in extensions dotfiles; do
    if [ -n "$tracked_rev" ]; then
      entries="$(git ls-tree --name-only "$tracked_rev" -- "$path" 2>/dev/null)"
    else
      entries="$(git ls-files -- "$path" 2>/dev/null)"
    fi
    [ -n "$entries" ] || return 1
  done
  return 0
}

case "$gate" in
  extensions)
    printf '%s\n' "$changed" \
      | grep -E '^(extensions/|lefthook\.yml$|\.opencodereview/)' \
      || true
    ;;
  kit)
    if payloads_tracked; then
      printf '%s\n' "$changed" \
        | grep -E '^remote-agent-bootstrap/' \
        || true
    else
      # A payload dir lost its tracked files: check-components.sh will fail,
      # so force the gate even when nothing under remote-agent-bootstrap/
      # itself changed.
      printf '%s\n' "$changed" \
        | grep -E '^(remote-agent-bootstrap/|extensions/|dotfiles/)' \
        || true
      echo "$FORCE"
    fi
    ;;
  *)
    echo "$FORCE"
    ;;
esac

exit 0
