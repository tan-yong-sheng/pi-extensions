import { injectMatchHeadCommit } from "./command-target.ts";
import { findMergeSites } from "./merge-sites.ts";
import type { GhRunner } from "./gh-runner.ts";
import { checkMergeTarget } from "./check-merge-target.ts";

// ---------------------------------------------------------------------------
// The one check, shared by every surface a merge command can arrive through
// ---------------------------------------------------------------------------

/** What the guard decided about one command. */
export interface GuardOutcome {
  /** The command must not run. */
  blocked: boolean;
  /** Why it was blocked, for the person or agent that asked. */
  reason?: string;
  /** The command rewritten to carry the validated head commit. */
  pinned?: string;
}

/**
 * Check one shell command for a PR merge and, when the merge is allowed, pin
 * it to the head commit that was validated.
 *
 * The bash tool, a background task, and a `!` command the user typed all
 * reach a merge command by a different route. They share this check so the
 * guard has one answer for all of them.
 */
export async function guardCommand(
  command: string,
  cwd: string,
  _ctx: unknown,
  runGh: GhRunner,
): Promise<GuardOutcome> {
  if (!command || !command.trim()) return { blocked: false };

  const sites = findMergeSites(command, cwd);
  if (sites.length === 0) return { blocked: false };

  const failures: string[] = [];
  const heads: string[] = [];
  for (const site of sites) {
    const verdict = await checkMergeTarget(site, runGh);
    if (verdict.allow) {
      if (verdict.headRefOid) heads.push(verdict.headRefOid);
      continue;
    }
    const detail = verdict.reasons.length > 0 ? verdict.reasons.join("; ") : "merge criteria not met";
    const headNote = verdict.headRefOid ? ` (validated head ${verdict.headRefOid})` : "";
    failures.push(`${site.label}${headNote}: ${detail}`);
  }
  if (failures.length > 0) {
    return {
      blocked: true,
      reason:
        `PR merge blocked by pr-merge-guard. ${failures.join(" | ")}. ` +
        "Use the pr_review_thread tool to inspect and resolve review threads; fix CI/conflicts separately, or merge via the GitHub UI if you have the authority.",
    };
  }

  // Pin the merge to the exact head we validated. GitHub then refuses the
  // merge itself if the PR moved between this check and the merge. An API
  // route cannot carry the pin, so it is refused rather than merged on a
  // stale check; so is a command that merges more than one PR.
  if (sites.some((site) => site.route !== "pr-merge")) {
    return {
      blocked: true,
      reason:
        `PR merge blocked by pr-merge-guard (validated head ${heads[0] ?? "unknown"}): this route cannot be pinned to the ` +
        "validated head, so the PR could move between the check and the merge. Use `gh pr merge <n>` or the GitHub UI.",
    };
  }
  if (heads.length !== 1 || sites.length !== 1) {
    return {
      blocked: true,
      reason:
        "PR merge blocked by pr-merge-guard. This command merges more than one pull request, so a single " +
        "validated head cannot be pinned; merge them one at a time with `gh pr merge <n>`.",
    };
  }
  // checkMergeTarget already refused a pin that disagrees with the head, so
  // a pin that survives is the one we would have written ourselves.
  if (sites[0].matchHeadCommit !== undefined) return { blocked: false };
  const pinned = injectMatchHeadCommit(command, heads[0]);
  if (pinned === null) {
    return {
      blocked: true,
      reason:
        `PR merge blocked by pr-merge-guard (validated head ${heads[0]}): this route cannot be pinned to the ` +
        "validated head, so the PR could move between the check and the merge. Use `gh pr merge <n>` or the GitHub UI.",
    };
  }
  return { blocked: false, pinned };
}

