#!/usr/bin/env bash
# Decision matrix for the dcg guard policy in dotfiles/.config/dcg.
#
# `dcg pack validate` only proves the YAML parses and the regexes stay linear.
# It says nothing about what a command actually resolves to, so the two bugs
# this check exists for both passed validation: a pattern that matched every
# GraphQL mutation (re-blocking resolveReviewThread under `deny`), and two
# patterns that required the payload flag after `graphql` (`gh api` also
# accepts it before, so a merge matched nothing and produced no output).
#
# Every line below is a command plus the decision the policy must reach. The
# GitHub PR rules are configured as `warn`, which allows the command and
# prints a warning, so a merge route must resolve to WARN (the guard fired),
# not ALLOWED (the guard missed it) and not BLOCKED (the severity changed).
# A developer machine without dcg skips quietly. CI must not: a gate that
# skips is a gate that cannot fail, so there the missing tool is an error.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(cd -- "$script_dir/../.." && pwd)
dcg_dir="$repo_root/dotfiles/.config/dcg"

if ! command -v dcg >/dev/null 2>&1; then
  if [ -n "${CI:-}" ]; then
    echo "    [FAIL] dcg not installed; CI must install the pinned release" >&2
    echo "    [FAIL] (see .circleci/config.yml and extensions/lib/binary-deps.ts)" >&2
    exit 1
  fi
  echo "    [skip] dcg not installed"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The tracked config points custom_paths at ~/.config/dcg/packs (the live copy).
# Rewrite it at this repository's packs so the check exercises this tree.
sed "s|~/.config/dcg/packs|$dcg_dir/packs|g" "$dcg_dir/config.toml" > "$tmp/config.toml"

checks=0
failures=0

# expect <allow|warn|block> <command>
# dcg test's exit code cannot tell warn from allow (both exit 0), so read the
# Result line instead: ALLOWED / WARN / BLOCKED / REVIEW REQUIRED.
expect() {
  local want="$1" cmd="$2" rc=0 got result
  checks=$((checks + 1))
  dcg test --config "$tmp/config.toml" "$cmd" >"$tmp/out" 2>&1 || rc=$?
  result=$(grep -m1 '^Result:' "$tmp/out" | sed 's/^Result:[[:space:]]*//' | awk '{print $1}')
  case "$result" in
    ALLOWED) got=allow ;;
    WARN*) got=warn ;;
    BLOCKED|REVIEW*) got=block ;;
    *) got="unknown($result)" ;;
  esac
  if [ "$got" != "$want" ]; then
    printf '    [FAIL] want %s, got %s: %s\n' "$want" "$got" "$cmd"
    failures=$((failures + 1))
  fi
}

# --- every route to a merge is flagged for human review ---
expect warn 'gh pr merge 153'
expect warn 'gh stack merge 3'
expect warn 'gh api -X PUT repos/o/r/pulls/153/merge'
expect warn 'gh api graphql -f query=mutation{mergePullRequest(input:$i){clientMutationId}}'
expect warn 'gh api -f query=mutation{mergePullRequest(input:$i)} graphql'
expect warn 'gh api graphql -f query=mutation{enablePullRequestAutoMerge(input:$i){clientMutationId}}'
expect warn 'gh api -f query=enablePullRequestAutoMerge graphql'
expect warn 'gh api graphql --input /tmp/body.json'
expect warn 'gh api --input /tmp/body.json graphql'
expect warn 'gh api --input=/tmp/body.json graphql'
expect warn 'gh api graphql -f query=@/tmp/query.graphql'
expect warn 'gh api -f query=@/tmp/query.graphql graphql'

# --- reads and non-merge mutations stay usable ---
expect allow 'gh api graphql -f query={viewer{login}}'
expect allow 'gh api graphql -f query=mutation{resolveReviewThread(input:$i){thread{id}}}'
expect allow 'gh api -f query=mutation{resolveReviewThread(input:$i)} graphql'
expect allow 'gh pr view 153'
expect allow 'gh pr checks 153'
# --input to a non-GraphQL endpoint is out of this pack's scope.
expect allow 'gh api --input /tmp/x.json repos/o/r/issues'

if [ "$failures" -ne 0 ]; then
  echo "    [FAIL] $failures of $checks dcg policy decisions wrong"
  exit 1
fi
echo "    [ok] $checks dcg policy decisions"
