/**
 * pr-merge-guard - block `gh pr merge` (and `gh api` merge mutations) unless
 * the pull request satisfies the merge criteria this guard enforces.
 *
 * Motivation: agents have merged PRs while review threads were still
 * unresolved, because nothing on the client side stopped a raw
 * `gh pr merge 176`. GitHub's "Require conversation resolution before
 * merging" ruleset covers the public repos, but the private
 * pi-extensions repo cannot use rulesets on the free plan, and rulesets
 * do not cover every bypass surface anyway. This guard is the client-side
 * layer that works for every repo and every merge spelling.
 *
 * Criteria enforced (all must hold):
 *   - not a draft
 *   - no merge conflicts (mergeable != CONFLICTING, mergeStateStatus != DIRTY)
 *   - not behind the base branch (mergeStateStatus != BEHIND)
 *   - mergeability resolved (not UNKNOWN; fail closed, retry)
 *   - not blocked by branch protection (mergeStateStatus != BLOCKED)
 *   - no reviewer requested changes (reviewDecision != CHANGES_REQUESTED)
 *   - zero unresolved review threads (isResolved == false count == 0)
 *   - CI/checks not failing or still running (statusCheckRollup.state)
 *
 * Two extra guarantees:
 *   - the guard reports the exact head commit it validated, and re-reads the
 *     head right before allowing the merge, so a PR that moved under us is
 *     blocked instead of merged;
 *   - resolving a review thread goes through the pr-review-threads skill,
 *     which requires a disposition ("addressed" or "non-actionable", the
 *     latter with a reason), so threads cannot be closed wholesale just
 *     to satisfy the guard.
 *
 * `--admin` always blocks (it bypasses every requirement). `--auto` is
 * evaluated like a merge, because arming auto-merge is a delayed bypass.
 *
 * Detection reuses the same shell-walking approach as git-trunk-commit-guard:
 * env assignments, wrappers (`env`, `command`, `nice`, `timeout`, ...), shell
 * keywords, `cd`/`pushd`/`popd` cwd tracking, subshell scoping, `$()`/backtick
 * inner commands, and `bash -c`/`eval` payloads are all unwrapped before the
 * `gh` call is recognized. Anything the walker cannot resolve statically is
 * treated conservatively (the command is still inspected; only the cwd is
 * marked unresolved, which fails closed at fetch time).
 *
 * Documented ceilings (same class as the git guards): the walker cannot see
 * through `$VAR` command names, aliases, functions, script files, base64, or
 * a `gh` binary reached through a wrapper the walker does not model. Those
 * are out of scope for a client-side guard; the GitHub ruleset remains the
 * server-side backstop where available.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { isBashToolCall } from "../lib/bash-tool-call.ts";
import { createDependencyReporter } from "../lib/dependency-notify.ts";
import { guardCommand } from "./guard-command.ts";
import { defaultRunGh } from "../lib/pr-snapshot.ts";
import type { GhRunner } from "../lib/pr-snapshot.ts";
import { PR_THREADS_SCRIPT } from "../lib/pr-threads.ts";

// ---------------------------------------------------------------------------
// Extension entrypoint
// ---------------------------------------------------------------------------

export default function prMergeGuard(pi: ExtensionAPI, runGh: GhRunner = defaultRunGh) {
  pi.on("tool_call", async (event, ctx) => {
    if (isBashToolCall(event)) {
      const outcome = await guardCommand(event.input.command, ctx.cwd, ctx, runGh);
      if (outcome.blocked) return { block: true, reason: outcome.reason };
      if (outcome.pinned !== undefined) event.input.command = outcome.pinned;
      return;
    }
    // A background task runs its command in the pueue daemon, but the call
    // still arrives as a tool call, so the same check applies. Without this
    // the guard would only cover foreground bash and `bg_task` would be a
    // way around it.
    if (isToolCallEventType<"bg_task", { action?: string; command?: string }>("bg_task", event)) {
      if (event.input.action !== "start") return;
      const command = event.input.command;
      if (typeof command !== "string" || !command.trim()) return;
      const outcome = await guardCommand(command, ctx.cwd, ctx, runGh);
      if (outcome.blocked) return { block: true, reason: outcome.reason };
      if (outcome.pinned !== undefined) event.input.command = outcome.pinned;
    }
  });

  // A `!` command the user typed runs outside the tool call path, so the
  // bash hook never sees it. Intercepting it here keeps the guard from
  // having a hole that only a human can walk through.
  pi.on("user_bash", async (event, ctx) => {
    const outcome = await guardCommand(event.command, event.cwd || ctx.cwd, ctx, runGh);
    if (!outcome.blocked || !outcome.reason) return;
    return {
      result: {
        output: outcome.reason,
        exitCode: 1,
        cancelled: false,
        truncated: false,
      },
    };
  });

  // A missing gh silently disables every check, so say so once instead of
  // blocking each merge with no explanation of why.
  const dependencyReporter = createDependencyReporter({
    consumer: "pr-merge-guard",
    deliver: (context, message) => {
      try {
        context.ui.notify(message, "warning");
      } catch {
        // Reporting must never affect the guard.
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    // The remedy for an unresolved-thread block names the pr-review-threads
    // script. If the skill is not installed, that command does not exist, so
    // say so once instead of handing out a dead command.
    if (!existsSync(PR_THREADS_SCRIPT)) {
      try {
        ctx.ui.notify(
          `pr-review-threads skill is not installed: ${PR_THREADS_SCRIPT} is missing, so the remedy for an unresolved-thread merge block cannot run. Install the skill.`,
          "warning",
        );
      } catch {
        // Reporting must never affect the guard.
      }
    }
    const probe = await runGh(["--version"], undefined);
    if (probe.ok) return;
    dependencyReporter.report(ctx, {
      name: "gh",
      impact:
        "every PR merge is blocked because the guard cannot verify it",
      hint: "Install the GitHub CLI, or point PI_PR_GUARD_GH at it.",
    });
  });
}
// Public surface kept for tests and any external importer.
export {
  DEFAULT_HOSTS,
  injectMatchHeadCommit,
  isDefaultHost,
  parsePrUrl,
  parseRestMergeEndpoint,
  sameCommit,
} from "./command-target.ts";
export { evaluateMerge } from "./evaluate-merge.ts";
export { findMergeSites } from "./merge-sites.ts";
export { defaultRunGh } from "../lib/pr-snapshot.ts";
export type { GhResult, GhRunner } from "../lib/pr-snapshot.ts";
export { fetchHeadOid, fetchPullRequestById } from "./pr-lookup.ts";
export { fetchSnapshot } from "../lib/pr-snapshot.ts";
export type { SnapshotResult } from "../lib/pr-snapshot.ts";
export { checkMergeTarget } from "./check-merge-target.ts";
export type { MergeTarget, MergeVerdict, PrSnapshot } from "./types.ts";
