import { base } from "../lib/git-command.ts";
import type { MergeBlockCode, MergeVerdict, PrSnapshot } from "./types.ts";

// ---------------------------------------------------------------------------
// Pure merge-criteria evaluation
// ---------------------------------------------------------------------------

/** Decide whether a PR snapshot may be merged. */
export function evaluateMerge(pr: PrSnapshot): MergeVerdict {
  // Merged/closed PRs are gh's problem, not ours; let gh report the error.
  if (pr.state !== "OPEN") return { allow: true, reasons: [], codes: [] };
  const reasons: string[] = [];
  const codes: MergeBlockCode[] = [];
  if (pr.isDraft) {
    reasons.push("PR is a draft");
    codes.push("draft");
  }
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") {
    reasons.push("PR has merge conflicts with the base branch");
    codes.push("conflict");
  }
  if (pr.mergeStateStatus === "BEHIND") {
    reasons.push("PR is behind the base branch");
    codes.push("behind");
  }
  if (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN") {
    reasons.push("GitHub is still computing mergeability; retry in a moment");
    codes.push("unknown");
  }
  if (pr.mergeStateStatus === "BLOCKED") {
    reasons.push("GitHub reports the merge is blocked (branch protection or required checks)");
    codes.push("blocked");
  }
  if (pr.reviewDecision === "CHANGES_REQUESTED") {
    reasons.push("a reviewer requested changes");
    codes.push("changes-requested");
  }
  if (pr.threadsTruncated) {
    reasons.push("too many review threads to verify (>1000); resolve manually");
    codes.push("threads-truncated");
  } else if (pr.unresolvedThreads > 0) {
    reasons.push(`${pr.unresolvedThreads} unresolved review thread(s)`);
    codes.push("unresolved-threads");
  }
  const rollup = pr.rollupState;
  if (rollup === "FAILURE" || rollup === "ERROR") {
    reasons.push(`CI/checks failing (statusCheckRollup=${rollup})`);
    codes.push("ci-failing");
  } else if (rollup === "PENDING" || rollup === "EXPECTED") {
    reasons.push(`CI/checks still running (statusCheckRollup=${rollup})`);
    codes.push("ci-pending");
  }
  return { allow: reasons.length === 0, reasons, codes };
}

