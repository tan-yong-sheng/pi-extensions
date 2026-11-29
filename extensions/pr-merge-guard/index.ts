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
 *   - resolving a review thread requires a disposition ("addressed" or
 *     "non-actionable", the latter with a reason), so threads cannot be
 *     closed wholesale just to satisfy the guard.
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
import { isBashToolCall } from "../lib/bash-tool-call.ts";
import { createDependencyReporter } from "../lib/dependency-notify.ts";
import { guardCommand } from "./guard-command.ts";
import { PR_REVIEW_THREAD_TOOL, PrReviewThreadParams, formatUnresolvedThreads, resolveToolPr, textResult } from "./pr-review-thread-tool.ts";
import { defaultRunGh } from "../lib/pr-snapshot.ts";
import type { GhRunner } from "../lib/pr-snapshot.ts";
import { checkThreadOwnership, fetchReviewThreads, replyToReviewThread, resolveReviewThread } from "./review-threads.ts";

// ---------------------------------------------------------------------------
// Extension entrypoint
// ---------------------------------------------------------------------------

export default function prMergeGuard(pi: ExtensionAPI, runGh: GhRunner = defaultRunGh) {
  pi.registerTool({
    name: PR_REVIEW_THREAD_TOOL,
    label: "PR review threads",
    // Deferred: the schema costs ~535 tokens every turn, but the tool is only
    // needed while a PR has open review threads. `tool_search` finds and
    // activates it on demand. Observed use over 12h (74 calls) shows the model
    // writes the same GraphQL by hand from the shell, so this is a
    // measured-cost deferral, not a capability removal.
    exposure: "deferred",
    description:
      "Inspect and close review threads on a pull request. The merge guard refuses `gh pr merge` while any " +
      "review thread is unresolved, so use this to see those threads and to close the ones whose concern is " +
      "already fixed. action=list returns unresolved threads with the node id, path:line, outdated flag, and " +
      "opening comment - read the code first and only resolve a thread when the fix is actually in the branch. " +
      "action=resolve marks thread ids resolved, or with filter=\"outdated\"|\"all\" resolves the matching " +
      "unresolved threads in one call; action=reply posts a reply without resolving. Identify the PR " +
      "with `pr` (number, URL, or branch) or with owner+repo+number.",
    parameters: PrReviewThreadParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const resolved = await resolveToolPr(params, ctx.cwd, runGh);
      if ("error" in resolved) return textResult(resolved.error, { ok: false }, true);
      const { owner, repo, number } = resolved;

      if (params.action === "list") {
        const listed = await fetchReviewThreads(owner, repo, number, runGh);
        if (listed.error) return textResult(listed.error, { ok: false }, true);
        const unresolved = (listed.threads ?? []).filter((t) => !t.isResolved);
        return textResult(formatUnresolvedThreads(listed.threads ?? [], listed.truncated === true), {
          ok: true,
          owner,
          repo,
          number,
          unresolved: unresolved.length,
          truncated: listed.truncated === true,
        });
      }

      if (params.action === "resolve") {
        let ids = [...(params.threadIds ?? []), ...(params.threadId ? [params.threadId] : [])];
        // One-call bulk resolve: fetch the threads here instead of making the
        // caller run action=list first. Observed failure mode: 5 of 20
        // thread-blocked sessions listed and then stopped, never resolving.
        if (ids.length === 0 && params.filter) {
          const listed = await fetchReviewThreads(owner, repo, number, runGh);
          if (listed.error) return textResult(listed.error, { ok: false }, true);
          if (listed.truncated) {
            return textResult(
              "too many review threads to bulk-resolve safely; pass explicit threadIds from action=list",
              { ok: false },
              true,
            );
          }
          const selected = (listed.threads ?? []).filter(
            (t) => !t.isResolved && (params.filter === "all" || t.isOutdated),
          );
          // No cap: `filter` promises to resolve every matching thread, and the
          // fetch above already refused a partial list (listed.trimmed).
          ids = selected.map((t) => t.id);
          if (ids.length === 0) {
            return textResult(`No unresolved ${params.filter === "outdated" ? "outdated " : ""}review threads to resolve.`, {
              ok: true,
              results: [],
              disposition: params.disposition,
            });
          }
        }
        if (ids.length === 0) {
          return textResult(
            "action=resolve needs threadId/threadIds (node ids from action=list), or filter=\"outdated\"|\"all\" to resolve in one call",
            { ok: false },
            true,
          );
        }
        if (!params.disposition) {
          return textResult(
            "action=resolve needs a disposition: \"addressed\" when the requested fix is in the branch, " +
              "\"non-actionable\" when the comment does not need a change (and then a reason explaining why)",
            { ok: false },
            true,
          );
        }
        if (params.disposition === "non-actionable" && !params.reason?.trim()) {
          return textResult(
            "disposition \"non-actionable\" needs a reason: state why the comment does not require a change",
            { ok: false },
            true,
          );
        }
        const results: { id: string; ok: boolean; error?: string }[] = [];
        for (const id of ids) {
          const foreign = await checkThreadOwnership(id, owner, repo, number, runGh);
          if (foreign) {
            results.push({ id, ok: false, error: foreign });
            continue;
          }
          const r = await resolveReviewThread(id, runGh);
          results.push({ id, ok: r.ok, error: r.error });
        }
        const failed = results.filter((r) => !r.ok);
        const disposition = params.disposition;
        if (failed.length > 0) {
          return textResult(
            `Resolved ${results.length - failed.length}/${results.length} thread(s) as ${disposition}; ${failed.length} failed: ` +
              failed.map((f) => `${f.id}: ${f.error}`).join("; "),
            { ok: false, results, disposition },
            true,
          );
        }
        const note = params.reason?.trim() ? ` (${params.reason.trim()})` : "";
        return textResult(`Resolved ${results.length} review thread(s) as ${disposition}${note}.`, {
          ok: true,
          results,
          disposition,
        });
      }

      // reply
      if (!params.threadId) return textResult("action=reply needs threadId (node id from action=list)", { ok: false }, true);
      if (!params.body || !params.body.trim()) return textResult("action=reply needs a non-empty body", { ok: false }, true);
      const foreign = await checkThreadOwnership(params.threadId, owner, repo, number, runGh);
      if (foreign) return textResult(foreign, { ok: false }, true);
      const replied = await replyToReviewThread(params.threadId, params.body, runGh);
      if (!replied.ok) return textResult(`Reply failed: ${replied.error ?? "unknown"}`, { ok: false }, true);
      return textResult(`Replied on review thread ${params.threadId}.`, { ok: true, threadId: params.threadId });
    },
  });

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
export {
  fetchHeadOid,
  fetchPullRequestById,
  fetchReviewThreads,
  replyToReviewThread,
  resolveReviewThread,
} from "./review-threads.ts";
export type { ReviewThread, ThreadListResult } from "./review-threads.ts";
export { fetchSnapshot } from "../lib/pr-snapshot.ts";
export type { SnapshotResult } from "../lib/pr-snapshot.ts";
export { formatUnresolvedThreads } from "./pr-review-thread-tool.ts";
export { checkMergeTarget } from "./check-merge-target.ts";
export type { MergeTarget, MergeVerdict, PrSnapshot } from "./types.ts";
