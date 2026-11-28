import { describe, expect, it } from "bun:test";
import {
  fetchReviewThreads,
  formatUnresolvedThreads,
  replyToReviewThread,
  resolveReviewThread,
} from "../index.ts";
import type {
  GhResult,
  GhRunner,
  ReviewThread,
} from "../index.ts";

describe("formatUnresolvedThreads", () => {
  const t = (id: string, over: Partial<ReviewThread> = {}): ReviewThread => ({
    id,
    isResolved: false,
    isOutdated: false,
    path: "src/a.ts",
    line: 10,
    comments: [{ author: "greptile-apps", body: "fix this please", createdAt: "2026-01-01T00:00:00Z" }],
    ...over,
  });

  it("reports none when every thread is resolved", () => {
    expect(formatUnresolvedThreads([t("A", { isResolved: true })], false)).toBe("No unresolved review threads.");
    expect(formatUnresolvedThreads([], false)).toBe("No unresolved review threads.");
  });

  it("mentions truncation even when nothing is unresolved", () => {
    expect(formatUnresolvedThreads([], true)).toContain("truncated");
  });

  it("lists id, location, author and snippet, excluding resolved", () => {
    const out = formatUnresolvedThreads(
      [t("PRRT_1"), t("PRRT_2", { isResolved: true, path: "src/b.ts", line: 4 })],
      false,
    );
    expect(out).toContain("1 unresolved review thread(s)");
    expect(out).toContain("PRRT_1 | src/a.ts:10 | @greptile-apps: fix this please");
    expect(out).not.toContain("PRRT_2");
  });

  it("marks outdated threads and handles a missing path", () => {
    const out = formatUnresolvedThreads(
      [t("PRRT_1", { isOutdated: true, path: null, line: null, comments: [] })],
      false,
    );
    expect(out).toContain("outdated");
    expect(out).toContain("(no path)");
    expect(out).toContain("(no comment)");
  });

  it("caps the listing and reports the remainder", () => {
    const many = Array.from({ length: 30 }, (_, i) => t(`PRRT_${i}`));
    const out = formatUnresolvedThreads(many, true);
    expect(out).toContain("30 unresolved review thread(s) (listing truncated)");
    expect(out).toContain("PRRT_24");
    expect(out).not.toContain("PRRT_25 |");
    expect(out).toContain("and 5 more");
  });
});

describe("fetchReviewThreads", () => {
  const node = (id: string, resolved = false) => ({
    id,
    isResolved: resolved,
    isOutdated: true,
    path: "a.ts",
    line: 3,
    comments: { nodes: [{ author: { login: "bot" }, body: "hi", createdAt: "t" }] },
  });
  const page = (nodes: unknown[], hasNextPage: boolean, endCursor: string | null) =>
    JSON.stringify({
      data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage, endCursor } } } } },
    });

  function ghOk(stdout: string): GhResult {
    return { ok: true, code: 0, stdout, stderr: "" };
  }
  function ghErr(stderr: string, code = 1): GhResult {
    return { ok: false, code, stdout: "", stderr };
  }
  function recording(responder: (args: string[]) => GhResult) {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
      calls.push(args);
      return responder(args);
    };
    return { run, calls };
  }

  it("paginates with the end cursor and merges pages", async () => {
    const { run, calls } = recording((args) => {
      const hasCursor = args.includes("cursor=c1");
      return ghOk(hasCursor ? page([node("B")], false, null) : page([node("A")], true, "c1"));
    });
    const r = await fetchReviewThreads("o", "r", 7, run);
    expect(r.error).toBeUndefined();
    expect(r.truncated).toBe(false);
    expect(r.threads?.map((t) => t.id)).toEqual(["A", "B"]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("cursor=c1");
    expect(calls[0]).toContain("owner=o");
    expect(calls[0]).toContain("repo=r");
    expect(calls[0]).toContain("number=7");
  });

  it("maps thread fields including comments", async () => {
    const { run } = recording(() => ghOk(page([node("A")], false, null)));
    const r = await fetchReviewThreads("o", "r", 7, run);
    const t = r.threads?.[0];
    expect(t?.id).toBe("A");
    expect(t?.isResolved).toBe(false);
    expect(t?.isOutdated).toBe(true);
    expect(t?.path).toBe("a.ts");
    expect(t?.line).toBe(3);
    expect(t?.comments[0]).toEqual({ author: "bot", body: "hi", createdAt: "t" });
  });

  it("surfaces a gh failure", async () => {
    const { run } = recording(() => ghErr("HTTP 401: bad credentials"));
    const r = await fetchReviewThreads("o", "r", 7, run);
    expect(r.threads).toBeUndefined();
    expect(r.error).toContain("401");
  });

  it("surfaces a GraphQL errors array", async () => {
    const { run } = recording(() => ghOk(JSON.stringify({ errors: [{ message: "Could not resolve to a PullRequest" }] })));
    const r = await fetchReviewThreads("o", "r", 7, run);
    expect(r.error).toContain("Could not resolve");
  });

  it("surfaces non-JSON output", async () => {
    const { run } = recording(() => ghOk("not json"));
    const r = await fetchReviewThreads("o", "r", 7, run);
    expect(r.error).toContain("non-JSON");
  });
});

describe("resolveReviewThread / replyToReviewThread", () => {
  function ghOk(stdout: string): GhResult {
    return { ok: true, code: 0, stdout, stderr: "" };
  }
  function ghErr(stderr: string, code = 1): GhResult {
    return { ok: false, code, stdout: "", stderr };
  }
  function recording(responder: (args: string[]) => GhResult) {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
      calls.push(args);
      return responder(args);
    };
    return { run, calls };
  }

  it("resolves with the thread id variable and confirms isResolved", async () => {
    const { run, calls } = recording(() =>
      ghOk(JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } })),
    );
    const r = await resolveReviewThread("PRRT_1", run);
    expect(r.ok).toBe(true);
    expect(calls[0][1]).toBe("graphql");
    expect(calls[0]).toContain("query=mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}");
    expect(calls[0]).toContain("threadId=PRRT_1");
  });

  it("fails when GitHub does not report isResolved=true", async () => {
    const { run } = recording(() =>
      ghOk(JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: false } } } })),
    );
    const r = await resolveReviewThread("PRRT_1", run);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("isResolved");
  });

  it("surfaces a gh failure", async () => {
    const { run } = recording(() => ghErr("no such thread"));
    const r = await resolveReviewThread("PRRT_1", run);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no such thread");
  });

  it("replies with threadId and body variables", async () => {
    const { run, calls } = recording(() =>
      ghOk(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C1" } } } })),
    );
    const r = await replyToReviewThread("PRRT_1", "fixed in abc123", run);
    expect(r.ok).toBe(true);
    expect(calls[0]).toContain("threadId=PRRT_1");
    expect(calls[0]).toContain("body=fixed in abc123");
  });
});
