// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A statically-detected PR merge attempt. */
export interface MergeTarget {
  /** Explicit repo override ("OWNER/REPO" or "HOST/OWNER/REPO") from -R/--repo or GH_REPO. */
  repoOverride?: string;
  /** PR number when statically known (numeric positional, URL, or REST path). */
  number?: number;
  /** owner/repo parsed from a PR URL or REST path (authoritative over repoOverride). */
  owner?: string;
  repoName?: string;
  /** PR selector positional (number/url/branch) to resolve via `gh pr view`. */
  selector?: string;
  /** `--admin` bypass flag: always block. */
  admin?: boolean;
  /** Why this route cannot be validated at all (file-backed query, foreign host). */
  unverifiable?: string;
  /** Merge route: `gh pr merge`, or one of the GitHub API routes. */
  route?: "pr-merge" | "api";
  /**
   * The head pin the REST merge route carries in its request as `sha`. GitHub
   * refuses the merge when the head has moved past it, so it is pinned like
   * `gh pr merge --match-head-commit`. An asynchronous stack merge also lands
   * the open PRs below the named one, which is why that route is separately
   * limited to the bottom of the stack.
   */
  apiPin?: string;
  /** `--match-head-commit` the caller already passed, when present. */
  matchHeadCommit?: string;
  /**
   * The merge goes through the asynchronous endpoint, which merges the named
   * PR together with every open PR below it in the stack. Its pin only covers
   * the requested PR, so the guard also validates the rest of the stack.
   */
  asyncMerge?: boolean;
  /** The request asks GitHub to skip repository rules (`bypass_rules`). */
  bypassRules?: boolean;
  cwd: string;
  /** True when the cwd could not be resolved statically (cd through a variable, etc.). */
  unresolvedCwd?: boolean;
  /** Short human description for block messages. */
  label: string;
}

/** The PR facts the guard evaluates. */
// PrSnapshot moved to ../lib/pr-snapshot.ts (issue #206); re-exported here so
// existing `./types.ts` importers keep working.
export type { PrSnapshot } from "../lib/pr-snapshot.ts";

/** One machine-readable blocking fact; the guard maps each to a remedy. */
export type MergeBlockCode =
  | "draft"
  | "conflict"
  | "behind"
  | "unknown"
  | "blocked"
  | "changes-requested"
  | "threads-truncated"
  | "unresolved-threads"
  | "ci-failing"
  | "ci-pending"
  | "ui-approval"
  | "ui-approval-lookup"
  | "unverifiable-route";

export interface MergeVerdict {
  allow: boolean;
  reasons: string[];
  /**
   * Machine-readable companions to `reasons`, for the per-reason remedy.
   * Refusals that are not a PR criterion (bad repo override, unresolvable PR,
   * admin bypass) carry prose only, so this stays optional.
   */
  codes?: MergeBlockCode[];
}

