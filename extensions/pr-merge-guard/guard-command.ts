import { injectMatchHeadCommit } from "./command-target.ts";
import { findMergeSites } from "./merge-sites.ts";
import type { GhRunner } from "../lib/pr-snapshot.ts";
import { checkMergeTarget } from "./check-merge-target.ts";
import type { MergeBlockCode } from "./types.ts";
import { prWaitCommand } from "../lib/pr-wait.ts";
import { prThreadsListCommand, prThreadsResolveCommand } from "../lib/pr-threads.ts";

// ---------------------------------------------------------------------------
// The one check, shared by every surface a merge command can arrive through
// ---------------------------------------------------------------------------

/**
 * One remedy per blocking fact, naming the command that clears it.
 *
 * Evidence (session mining, 2026-11): one generic sentence told every blocked
 * merge to "fix CI/conflicts separately", so 9 of 15 CI-pending blocks retried
 * the merge and 14 of 20 thread blocks never called the thread tool at all.
 * The remedy has to be the next command, not a category.
 */
export function remediesFor(
  codes: MergeBlockCode[],
  pr?: { slug?: string; number?: number },
  _detail?: string,
): string[] {
  const n = pr?.number ?? "<PR#>";
  // A merge may name another repository (`-R other/repo`). Every remedy has to
  // target that repository too, or it silently acts on the current checkout's
  // PR of the same number — `gh pr ready 7` would touch the wrong draft.
  const repo = pr?.slug ? ` --repo ${pr.slug}` : "";
  const out: string[] = [];
  const add = (code: MergeBlockCode, text: string) => {
    if (codes.includes(code) && !out.includes(text)) out.push(text);
  };
  add(
    "unresolved-threads",
    `Review threads: \`${prThreadsListCommand(n, pr?.slug)}\` lists them; close each one with ` +
      `\`${prThreadsResolveCommand()}\` (replace <THREAD_ID> with the id, and say why it is handled) once the fix is in the branch.`,
  );
  add(
    "ci-pending",
    `CI still running: \`${prWaitCommand(n, pr?.slug)}\` returns when the checks finish, not when the PR is green (exit 0 = all passed, 8 = still pending, other nonzero = a check failed or no checks exist yet, so read its output); do not poll \`gh pr checks\`.`,
  );
  add("ci-failing", `CI failed: \`gh pr checks ${n}${repo}\` names the failing job; fix it and push again.`);
  add("conflict", "Conflicts: fetch the base branch, rebase this branch onto it, and push.");
  add("behind", "Behind: rebase onto the base branch and push (or let the PR update its branch).");
  add("draft", `Draft: \`gh pr ready ${n}${repo}\` when it is ready for review.`);
  add("changes-requested", "Changes requested: address the review, then re-request review.");
  add("unknown", "Mergeability not computed yet: retry in a moment.");
  add("blocked", "Blocked by branch protection: see the required checks and reviews.");
  add("threads-truncated", "More than 1000 review threads: resolve the rest in the GitHub UI.");
  add(
    "ui-approval",
    `UI change: this PR changes a rendered surface, so it needs a human approval. Ask a repository owner or ` +
      `member to leave an APPROVED review on PR ${n}${repo} on the current head commit, then retry the merge; ` +
      "an approval on older code does not carry over.",
  );
  add(
    "ui-approval-lookup",
    `UI change lookup failed: the changed files or the human approval on PR ${n}${repo} could not be read, so the ` +
      "UI-surface policy cannot be verified. Fix the GitHub read error and retry the merge; the guard fails closed " +
      "until it can check.",
  );
  add(
    "unverifiable-route",
    `This merge route cannot be checked at all, so no policy could be enforced on it: merge PR ${n}${repo} with ` +
      `\`gh pr merge ${n}${repo || " --repo <owner>/<repo>"}\` on github.com, where the guard can read the pull request.`,
  );
  return out;
}

/** The generic sentence, kept for refusals that are not a merge criterion. */
const FALLBACK_ADVICE =
  "Inspect and resolve the review threads on the PR with `gh api graphql`; fix CI/conflicts separately.";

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

  const blocked: {
    label: string;
    detail: string;
    headNote: string;
    codes: MergeBlockCode[];
    pr?: { slug: string; number: number };
  }[] = [];
  const heads: string[] = [];
  for (const site of sites) {
    const verdict = await checkMergeTarget(site, runGh);
    if (verdict.allow) {
      if (verdict.headRefOid) heads.push(verdict.headRefOid);
      continue;
    }
    blocked.push({
      label: site.label,
      detail: verdict.reasons.length > 0 ? verdict.reasons.join("; ") : "merge criteria not met",
      headNote: verdict.headRefOid ? ` (validated head ${verdict.headRefOid})` : "",
      codes: verdict.codes ?? [],
      pr: verdict.pr,
    });
  }
  if (blocked.length > 0) {
    const failures = blocked.map((b) => `${b.label}${b.headNote}: ${b.detail}`);
    // Per blocked PR, not one list for all of them: mixing PR #1's codes with
    // PR #2's number would tell the agent to run PR #1's fix against PR #2.
    const remedies = [
      ...new Set(blocked.flatMap((b) => remediesFor(b.codes ?? [], b.pr, b.detail))),
    ];
    // The UI-surface policy is enforced by this guard, on every merge route
    // it intercepts. Offering the GitHub UI as an alternative would be an
    // escape hatch for exactly the policy that guard exists to enforce, so
    // for a UI block the advice stops at the recorded approval.
    //
    // A route the guard could not check at all is the same escape hatch: the
    // policy was never evaluated there. So a refusal that carries no UI code
    // but sits on such a route also stops at the route, not at the UI.
    const uiBlocked = blocked.some((b) =>
      (b.codes ?? []).some((c) => c === "ui-approval" || c === "ui-approval-lookup"),
    );
    const unverifiableRoute = blocked.some((b) =>
      (b.codes ?? []).some((c) => c === "unverifiable-route"),
    );
    let escapeAdvice = " Or merge via the GitHub UI if you have the authority.";
    if (uiBlocked) {
      escapeAdvice =
        " This merge path enforces the UI-surface policy; merging in the GitHub UI bypasses this guard and is not an alternative.";
    } else if (unverifiableRoute) {
      escapeAdvice =
        " This merge path could not be checked at all, so the GitHub UI is not an alternative either.";
    }
    return {
      blocked: true,
      reason:
        `PR merge blocked by pr-merge-guard. ${failures.join(" | ")}. ` +
        `${remedies.length > 0 ? remedies.join(" ") : FALLBACK_ADVICE}` +
        escapeAdvice,
    };
  }

  // Pin the merge to the exact head we validated, so GitHub itself refuses the
  // merge if the PR moved between this check and the merge. `gh pr merge`
  // carries the pin in a flag the guard can add; the API routes carry it in
  // the request, and checkMergeTarget has already refused any that do not
  // (or whose pin disagrees with the validated head).
  if (heads.length !== 1 || sites.length !== 1) {
    return {
      blocked: true,
      reason:
        "PR merge blocked by pr-merge-guard. This command merges more than one pull request, so a single " +
        "validated head cannot be pinned; merge them one at a time with `gh pr merge <n>`.",
    };
  }
  // An API route already carries its pin in the request; there is no flag to
  // add and nothing to rewrite. Any other route falls through to the rewrite
  // below, which refuses what it cannot pin.
  if (sites[0].route === "api") {
    // GraphQL merges are detected but deliberately unsupported; the API
    // route has already been refused unless it carries a validated REST pin.
    return { blocked: false };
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

