import { describe, expect, it } from "bun:test";
import prMergeGuard from "../index.ts";
import type { GhResult } from "../index.ts";
import { changedFiles, fakePi, isPrMetadataCall } from "./helpers.ts";

// The guard now reads the changed files of the PR and, for a UI change, the
// reviews on it. These tests drive the whole tool_call path so the two new
// reads cannot silently stop being consulted.

function ghOk(stdout: string): GhResult {
  return { ok: true, code: 0, stdout, stderr: "" };
}

const SNAPSHOT = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        number: 132,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        headRefOid: "aaaaaaaabbbb",
        url: "https://github.com/o/r/pull/132",
        statusCheckRollup: { state: "SUCCESS" },
        reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
  },
});

const HEAD = JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "aaaaaaaabbbb" } } } });

/** The same PR, but still a draft: an ordinary merge blocker on top. */
const DRAFT_SNAPSHOT = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        number: 132,
        state: "OPEN",
        isDraft: true,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        headRefOid: "aaaaaaaabbbb",
        url: "https://github.com/o/r/pull/132",
        statusCheckRollup: { state: "SUCCESS" },
        reviewThreads: { nodes: [{ isResolved: true }], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
  },
});

const NO_UI_FILES = JSON.stringify([[{ filename: "extensions/task-orchestrator/peer/service.ts" }]]);
const UI_FILES = JSON.stringify([[{ filename: "extensions/task-orchestrator/ui/message-section.ts" }]]);

function reviewsJson(nodes: unknown[]): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          author: { login: "author" },
          latestOpinionatedReviews: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    },
  });
}

/** Plain source text for the executable-source content read. */
function blobJson(text: string): string {
  const repository: Record<string, { text: string } | null> = {};
  for (let i = 0; i < 20; i += 1) repository[`f${i}`] = { text };
  return JSON.stringify({ data: { repository } });
}

const APPROVAL = {
  state: "APPROVED",
  submittedAt: "2026-01-01T00:00:00Z",
  commit: { oid: "aaaaaaaabbbb" },
  author: { login: "owner", __typename: "User" },
  authorAssociation: "OWNER",
};

async function runHandler(
  command: string,
  responder: (args: string[]) => GhResult,
): Promise<{ event: { toolName: string; input: { command: string } }; result: unknown }> {
  const { handlers, pi } = fakePi();
  prMergeGuard(pi, async (args) => {
    // The guard reads the PR metadata for the changed-file count; a test
    // responder only has to answer the routes it cares about.
    if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
    return responder(args);
  });
  const event = { toolName: "bash", input: { command } };
  const result = await handlers[0](event, { cwd: "/sess" });
  return { event, result };
}

describe("merge guard UI-surface approval (tool_call path)", () => {
  it("allows a merge that touches no UI surface", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(NO_UI_FILES);
      if (joined.includes("object(expression:")) return ghOk(blobJson("export const x = 1;\n"));
      return ghOk(SNAPSHOT);
    });
    expect(result).toBeUndefined();
  });

  it("blocks a UI-surface merge that has no human approval", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([]));
      return ghOk(SNAPSHOT);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("needs an explicit human approval");
    // The refusal must name the missing approval, not a failed read: the
    // remedy differs, and "human approval" also appears in the read-error
    // wording.
    expect(r?.reason).not.toContain("could not read");
  });

  it("blocks a UI-surface merge driven with --auto", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --auto", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([]));
      return ghOk(SNAPSHOT);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("needs an explicit human approval");
  });

  it("blocks a UI-surface merge driven through the REST merge route", async () => {
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge -f sha=aaaaaaaabbbb",
      (args) => {
        const joined = args.join(" ");
        if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
        if (joined.includes("/files")) return ghOk(UI_FILES);
        if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([]));
        return ghOk(SNAPSHOT);
      },
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("needs an explicit human approval");
  });

  it("allows a UI-surface merge with a collaborator approval on the head", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([APPROVAL]));
      return ghOk(SNAPSHOT);
    });
    expect(result).toBeUndefined();
  });

  it("blocks a UI-surface merge whose approval is on an older head", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews"))
        return ghOk(reviewsJson([{ ...APPROVAL, commit: { oid: "older" } }]));
      return ghOk(SNAPSHOT);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("needs an explicit human approval");
    expect(r?.reason).not.toContain("could not read");
  });

  it("blocks when the changed files cannot be read", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return { ok: false, code: 1, stdout: "", stderr: "denied" };
      return ghOk(SNAPSHOT);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("changed files");
  });

  it("still blocks a UI PR that is also a draft, without offering the GitHub UI", async () => {
    // A UI PR with an ordinary blocker used to return before the UI lookup,
    // so the refusal carried no UI code and the guard offered the GitHub UI
    // as an escape route for the very policy it enforces.
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([]));
      return ghOk(DRAFT_SNAPSHOT);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("draft");
    expect(r?.reason).toContain("human approval");
    expect(r?.reason).toContain("bypasses this guard and is not an alternative");
    expect(r?.reason).not.toContain("Or merge via the GitHub UI");
  });

  it("refuses a UI PR on another host without offering the GitHub UI", async () => {
    // The host refusal used to come back before the UI lookup and told the
    // caller to merge through the GitHub UI, which is an escape route for
    // the very policy the guard enforces.
    const foreignSnapshot = SNAPSHOT.replace(
      "https://github.com/o/r/pull/132",
      "https://ghe.example.com/o/r/pull/132",
    );
    // Use a resolvable target: a foreign URL positional is rejected before
    // the snapshot, so it would never exercise the host branch or the UI
    // lookup that runs just before it.
    const { result } = await runHandler("gh pr merge -R o/r 132 --squash", (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([]));
      return ghOk(foreignSnapshot);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("human approval");
    expect(r?.reason).toContain("non-github.com host");
    expect(r?.reason).toContain("bypasses this guard and is not an alternative");
    expect(r?.reason).not.toContain("Or merge via the GitHub UI");
  });
});

describe("merge guard UI-surface approval (user_bash path)", () => {
  it("blocks a typed merge of a UI PR without an approval", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([]));
      return ghOk(SNAPSHOT);
    });
    const handler = named.user_bash[0];
    expect(handler).toBeDefined();
    const result = (await handler(
      { command: "gh pr merge https://github.com/o/r/pull/132 --squash", cwd: "/sess", excludeFromContext: false },
      { cwd: "/sess" },
    )) as { result?: { output?: string; exitCode?: number } } | undefined;
    expect(result?.result?.exitCode).toBe(1);
    expect(result?.result?.output).toContain("human approval");
  });

  it("allows a typed merge of a UI PR with an approval", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("number:$number){headRefOid}")) return ghOk(HEAD);
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews")) return ghOk(reviewsJson([APPROVAL]));
      return ghOk(SNAPSHOT);
    });
    const handler = named.user_bash[0];
    const result = await handler(
      { command: "gh pr merge https://github.com/o/r/pull/132 --squash", cwd: "/sess", excludeFromContext: false },
      { cwd: "/sess" },
    );
    expect(result).toBeUndefined();
  });
});
