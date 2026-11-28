// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A statically-detected PR merge attempt. */
export interface MergeTarget {
  /** Explicit repo override ("OWNER/REPO" or "HOST/OWNER/REPO") from -R/--repo or GH_REPO. */
  repoOverride?: string;
  /** PR number when statically known (numeric positional, URL, or REST/GraphQL path). */
  number?: number;
  /** owner/repo parsed from a PR URL or REST path (authoritative over repoOverride). */
  owner?: string;
  repoName?: string;
  /** PR selector positional (number/url/branch) to resolve via `gh pr view`. */
  selector?: string;
  /** `--admin` bypass flag: always block. */
  admin?: boolean;
  /** GraphQL mergePullRequest whose owner/repo/number could not all be resolved. */
  graphqlIncomplete?: boolean;
  /** Why this route cannot be validated at all (file-backed query, foreign host). */
  unverifiable?: string;
  /** Literal pullRequestId from a mergePullRequest mutation, when present. */
  pullRequestId?: string;
  /** Merge route: only `gh pr merge` can carry the head pin. */
  route?: "pr-merge" | "api";
  /** `--match-head-commit` the caller already passed, when present. */
  matchHeadCommit?: string;
  cwd: string;
  /** True when the cwd could not be resolved statically (cd through a variable, etc.). */
  unresolvedCwd?: boolean;
  /** Short human description for block messages. */
  label: string;
}

/** The PR facts the guard evaluates. */
export interface PrSnapshot {
  number: number;
  state: string;
  isDraft: boolean;
  mergeable: string | null;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  headRefOid: string | null;
  url: string;
  rollupState: string | null;
  unresolvedThreads: number;
  threadsTruncated: boolean;
}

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
  | "ci-pending";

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

