import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { GhRunner } from "../lib/pr-snapshot.ts";
import { resolveViaPrView } from "../lib/pr-snapshot.ts";
import type { ResolvedPr } from "../lib/pr-snapshot.ts";
import type { ReviewThread } from "./review-threads.ts";

// ---------------------------------------------------------------------------
// pr_review_thread tool
// ---------------------------------------------------------------------------

export const PR_REVIEW_THREAD_TOOL = "pr_review_thread";
export const LISTED_THREAD_CAP = 25;
const COMMENT_SNIPPET_CAP = 240;

export const PrReviewThreadParams = Type.Object({
  action: StringEnum(["list", "resolve", "reply"] as const),
  pr: Type.Optional(
    Type.Union([Type.Number(), Type.String()], {
      description: "PR number, URL, or branch name. Required unless owner+repo+number are all given.",
    }),
  ),
  owner: Type.Optional(Type.String({ description: "Repository owner. Use together with repo and number." })),
  repo: Type.Optional(Type.String({ description: "Repository name. Use together with owner and number." })),
  number: Type.Optional(Type.Number({ description: "PR number. Use together with owner and repo." })),
  repoOverride: Type.Optional(
    Type.String({
      description: "OWNER/REPO or HOST/OWNER/REPO used to resolve `pr`; defaults to the current directory's repository",
    }),
  ),
  threadId: Type.Optional(Type.String({ description: "Review-thread node id from action=list (for resolve/reply)" })),
  threadIds: Type.Optional(
    Type.Array(Type.String(), { description: "Review-thread node ids to resolve (for resolve)" }),
  ),
  filter: Type.Optional(
    StringEnum(["outdated", "all"] as const, {
      description:
        "Bulk resolve when threadIds is omitted: \"outdated\" resolves every unresolved thread GitHub already " +
        "marked outdated (its diff hunk moved); \"all\" resolves every unresolved thread and is only correct when " +
        "each fix is in the branch. Still requires a disposition.",
    }),
  ),
  body: Type.Optional(Type.String({ description: "Reply text (for reply)" })),
  disposition: Type.Optional(
    StringEnum(["addressed", "non-actionable"] as const, {
      description:
        "Why the thread may be resolved (required for resolve): \"addressed\" = the requested fix is in the branch, " +
        "\"non-actionable\" = the comment needs no change (a reason is then required)",
    }),
  ),
  reason: Type.Optional(
    Type.String({ description: "Why the thread is being resolved (required when disposition is non-actionable)" }),
  ),
});

/** Render unresolved threads for the model, with the ids resolve/reply need. */
export function formatUnresolvedThreads(threads: ReviewThread[], truncated: boolean): string {
  const unresolved = threads.filter((t) => !t.isResolved);
  if (unresolved.length === 0) {
    return truncated
      ? "No unresolved review threads (thread listing was truncated; some threads may be missing)."
      : "No unresolved review threads.";
  }
  const lines = [
    `${unresolved.length} unresolved review thread(s)${truncated ? " (listing truncated)" : ""}:`,
  ];
  for (const t of unresolved.slice(0, LISTED_THREAD_CAP)) {
    const where = t.path === null ? "(no path)" : `${t.path}${t.line === null ? "" : `:${t.line}`}`;
    const first = t.comments[0];
    const who = first?.author ? `@${first.author}` : "unknown author";
    const snippet = first ? first.body.replace(/\s+/g, " ").trim().slice(0, COMMENT_SNIPPET_CAP) : "(no comment)";
    lines.push(`- ${t.id} | ${where}${t.isOutdated ? " | outdated" : ""} | ${who}: ${snippet}`);
  }
  if (unresolved.length > LISTED_THREAD_CAP) {
    lines.push(`... and ${unresolved.length - LISTED_THREAD_CAP} more (not listed)`);
  }
  return lines.join("\n");
}

/** Resolve a tool call's PR selector to owner/repo/number. */
export async function resolveToolPr(
  params: { pr?: number | string; owner?: string; repo?: string; number?: number; repoOverride?: string },
  cwd: string,
  runGh: GhRunner,
): Promise<ResolvedPr | { error: string }> {
  if (params.owner && params.repo && typeof params.number === "number") {
    return { owner: params.owner, repo: params.repo, number: params.number };
  }
  const selector = params.pr !== undefined ? String(params.pr) : typeof params.number === "number" ? String(params.number) : undefined;
  if (selector === undefined) {
    return { error: "provide `pr` (number, URL, or branch) or owner+repo+number" };
  }
  return resolveViaPrView(
    { selector, repoOverride: params.repoOverride, cwd, label: PR_REVIEW_THREAD_TOOL },
    runGh,
  );
}

export function textResult(text: string, details: unknown, isError = false) {
  return { content: [{ type: "text" as const, text }], details, isError };
}

/**
 * Resolve a target to owner/repo/number, then fetch and evaluate. */
