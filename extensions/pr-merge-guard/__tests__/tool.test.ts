import { describe, expect, it } from "bun:test";
import prMergeGuard, {
  fetchHeadOid,
  resolveReviewThread,
} from "../index.ts";
import type {
  GhResult,
  GhRunner,
} from "../index.ts";
import {
  cwd,
  THREAD_PR_JSON,
  isThreadLookup,
  fakePi,
} from "./helpers.ts";

describe("pr_review_thread tool", () => {
  const VIEW_JSON = JSON.stringify({ number: 7, url: "https://github.com/o/r/pull/7" });
  const threadNode = {
    id: "PRRT_1",
    isResolved: false,
    isOutdated: false,
    path: "a.ts",
    line: 1,
    comments: { nodes: [{ author: { login: "bot" }, body: "please fix", createdAt: "t" }] },
  };
  const THREADS_JSON = JSON.stringify({
    data: { repository: { pullRequest: { reviewThreads: { nodes: [threadNode], pageInfo: { hasNextPage: false, endCursor: null } } } } },
  });

  function ghOk(stdout: string): GhResult {
    return { ok: true, code: 0, stdout, stderr: "" };
  }
  function ghErr(stderr: string, code = 1): GhResult {
    return { ok: false, code, stdout: "", stderr };
  }

  it("registers the tool and lists unresolved threads by owner/repo/number", async () => {
    const { tools, pi } = fakePi();
    const calls: string[][] = [];
    prMergeGuard(pi, async (args) => {
      calls.push(args);
      return ghOk(args[0] === "pr" ? VIEW_JSON : THREADS_JSON);
    });
    expect(tools.map((t) => t.name)).toEqual(["pr_review_thread"]);
    const res = await tools[0].execute("tc1", { action: "list", owner: "o", repo: "r", number: 7 }, undefined, undefined, { cwd: "/x" });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain("PRRT_1");
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe("api");
  });

  it("resolves a PR selector through gh pr view first", async () => {
    const { tools, pi } = fakePi();
    const calls: string[][] = [];
    prMergeGuard(pi, async (args) => {
      calls.push(args);
      return ghOk(args[0] === "pr" ? VIEW_JSON : THREADS_JSON);
    });
    const res = await tools[0].execute("tc1", { action: "list", pr: 7 }, undefined, undefined, { cwd: "/x" });
    expect(res.isError).toBeFalsy();
    expect(calls[0].slice(0, 2)).toEqual(["pr", "view"]);
    expect(calls[0]).toContain("7");
  });

  it("resolves the given thread ids", async () => {
    const { tools, pi } = fakePi();
    const calls: string[][] = [];
    prMergeGuard(pi, async (args) => {
      calls.push(args);
      if (isThreadLookup(args)) return ghOk(THREAD_PR_JSON);
      return ghOk(JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      {
        action: "resolve",
        owner: "o",
        repo: "r",
        number: 7,
        threadIds: ["PRRT_1", "PRRT_2"],
        disposition: "addressed",
      },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain("Resolved 2");
    const mutations = calls.filter((c) => !isThreadLookup(c));
    expect(mutations).toHaveLength(2);
    expect(mutations[0]).toContain("threadId=PRRT_1");
    expect(mutations[1]).toContain("threadId=PRRT_2");
  });

  it("bulk-resolves the outdated threads in one call with filter", async () => {
    const { tools, pi } = fakePi();
    const calls: string[][] = [];
    const listed = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                { ...threadNode, id: "PRRT_OLD", isOutdated: true },
                { ...threadNode, id: "PRRT_NEW", isOutdated: false },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    });
    prMergeGuard(pi, async (args) => {
      calls.push(args);
      if (isThreadLookup(args)) return ghOk(THREAD_PR_JSON);
      if (args.join(" ").includes("reviewThreads")) return ghOk(listed);
      return ghOk(JSON.stringify({ data: { resolveReviewThread: { thread: { id: "x", isResolved: true } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "resolve", owner: "o", repo: "r", number: 7, filter: "outdated", disposition: "addressed" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain("Resolved 1");
    const mutations = calls.filter((c) => !isThreadLookup(c) && !c.join(" ").includes("reviewThreads"));
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toContain("threadId=PRRT_OLD");
  });

  it("reports partial resolve failures", async () => {
    const { tools, pi } = fakePi();
    let n = 0;
    prMergeGuard(pi, async (args) => {
      if (isThreadLookup(args)) return ghOk(THREAD_PR_JSON);
      n += 1;
      const id = args.find((a) => a.startsWith("threadId="))?.slice(9);
      const resolved = id === "PRRT_1";
      return ghOk(JSON.stringify({ data: { resolveReviewThread: { thread: { id, isResolved: resolved } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      {
        action: "resolve",
        owner: "o",
        repo: "r",
        number: 7,
        threadIds: ["PRRT_1", "PRRT_2"],
        disposition: "addressed",
      },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Resolved 1/2");
    expect(n).toBe(2);
  });

  it("posts a reply", async () => {
    const { tools, pi } = fakePi();
    const calls: string[][] = [];
    prMergeGuard(pi, async (args) => {
      calls.push(args);
      if (isThreadLookup(args)) return ghOk(THREAD_PR_JSON);
      return ghOk(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C1" } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "reply", owner: "o", repo: "r", number: 7, threadId: "PRRT_1", body: "fixed in abc" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain("Replied");
    expect(calls.find((c) => c.some((a) => a.startsWith("body=")))).toContain("body=fixed in abc");
  });

  it("refuses to reply on a thread from another pull request", async () => {
    const { tools, pi } = fakePi();
    const calls: string[][] = [];
    prMergeGuard(pi, async (args) => {
      calls.push(args);
      if (isThreadLookup(args)) {
        return ghOk(
          JSON.stringify({ data: { node: { pullRequest: { number: 9, repository: { nameWithOwner: "o/other" } } } } }),
        );
      }
      return ghOk(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C1" } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "reply", owner: "o", repo: "r", number: 7, threadId: "PRRT_9", body: "fixed" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("belongs to o/other#9");
    expect(calls.find((c) => c.some((a) => a.startsWith("body=")))).toBeUndefined();
  });

  it("refuses to reply when the thread lookup fails", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      if (isThreadLookup(args)) return { ok: false, code: 1, stdout: "", stderr: "boom" };
      return ghOk(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C1" } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "reply", owner: "o", repo: "r", number: 7, threadId: "PRRT_1", body: "fixed" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("could not verify");
  });

  it("refuses to reply when the thread lookup returns no node", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      if (isThreadLookup(args)) return ghOk(JSON.stringify({ data: { node: null } }));
      return ghOk(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "C1" } } } }));
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "reply", owner: "o", repo: "r", number: 7, threadId: "PRRT_1", body: "fixed" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("could not verify");
  });

  it("requires a PR selector", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async () => ghOk("{}"));
    const res = await tools[0].execute("tc1", { action: "list" }, undefined, undefined, { cwd: "/x" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("provide `pr`");
  });

  it("requires threadId for reply and resolve", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async () => ghOk("{}"));
    const noId = await tools[0].execute(
      "tc1",
      { action: "reply", owner: "o", repo: "r", number: 7, body: "hi" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(noId.isError).toBe(true);
    expect(noId.content[0].text).toContain("threadId");
    const noIds = await tools[0].execute(
      "tc1",
      { action: "resolve", owner: "o", repo: "r", number: 7 },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(noIds.isError).toBe(true);
    expect(noIds.content[0].text).toContain("filter");
  });

  it("refuses to resolve without a disposition", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async () => ghOk("{}"));
    const res = await tools[0].execute(
      "tc1",
      { action: "resolve", owner: "o", repo: "r", number: 7, threadIds: ["PRRT_1"] },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("disposition");
  });

  it("refuses a non-actionable disposition without a reason", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async () => ghOk("{}"));
    const res = await tools[0].execute(
      "tc1",
      {
        action: "resolve",
        owner: "o",
        repo: "r",
        number: 7,
        threadIds: ["PRRT_1"],
        disposition: "non-actionable",
      },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("reason");
  });

  it("surfaces a gh pr view failure", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async (args) => (args[0] === "pr" ? ghErr("no pull requests found") : ghOk("{}")));
    const res = await tools[0].execute("tc1", { action: "list", pr: 7 }, undefined, undefined, { cwd: "/x" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("no pull requests found");
  });
});

describe("fetchHeadOid", () => {
  it("returns the head oid", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "abc123def456" } } } }),
      stderr: "",
    });
    const r = await fetchHeadOid("o", "r", 7, run);
    expect(r.headRefOid).toBe("abc123def456");
    expect(r.error).toBeUndefined();
  });

  it("reports a gh failure", async () => {
    const run: GhRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "boom" });
    const r = await fetchHeadOid("o", "r", 7, run);
    expect(r.headRefOid).toBeUndefined();
    expect(r.error).toContain("boom");
  });

  it("reports a GraphQL error payload", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({ errors: [{ message: "not found" }] }),
      stderr: "",
    });
    const r = await fetchHeadOid("o", "r", 7, run);
    expect(r.headRefOid).toBeUndefined();
    expect(r.error).toContain("not found");
  });
});
