import { describe, expect, it } from "bun:test";
import prMergeGuard, {
  checkMergeTarget,
  evaluateMerge,
  fetchHeadOid,
  fetchPullRequestById,
  fetchReviewThreads,
  findMergeSites,
  formatUnresolvedThreads,
  injectMatchHeadCommit,
  parsePrUrl,
  parseRestMergeEndpoint,
  replyToReviewThread,
  resolveReviewThread,
  type GhResult,
  type GhRunner,
  type MergeTarget,
  type PrSnapshot,
  type ReviewThread,
} from "../pr-merge-guard.ts";

const cwd = "/sess";

// The resolve/reply paths ask which PR a thread belongs to before touching it.
const THREAD_PR_JSON = JSON.stringify({
  data: { node: { pullRequest: { number: 7, repository: { nameWithOwner: "o/r" } } } },
});

function isThreadLookup(args: string[]): boolean {
  return args.some((a) => a.includes("PullRequestReviewThread"));
}

function baseSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    number: 132,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    headRefOid: "abc123",
    url: "https://github.com/tan-yong-sheng/pi-extensions/pull/132",
    rollupState: "SUCCESS",
    unresolvedThreads: 0,
    threadsTruncated: false,
    ...overrides,
  };
}

describe("parsePrUrl", () => {
  it("parses a standard PR URL", () => {
    expect(parsePrUrl("https://github.com/tan-yong-sheng/pi-extensions/pull/132")).toEqual({
      owner: "tan-yong-sheng",
      repo: "pi-extensions",
      number: 132,
      host: "github.com",
    });
  });
  it("parses an enterprise-host URL", () => {
    expect(parsePrUrl("https://github.company.com/acme/widgets/pull/7")).toEqual({
      owner: "acme",
      repo: "widgets",
      number: 7,
      host: "github.company.com",
    });
  });
  it("rejects non-PR URLs", () => {
    expect(parsePrUrl("https://github.com/o/r/issues/1")).toBeNull();
    expect(parsePrUrl("not a url")).toBeNull();
  });
});

describe("parseRestMergeEndpoint", () => {
  it("parses the REST merge path", () => {
    expect(parseRestMergeEndpoint("repos/o/r/pulls/5/merge")).toEqual({ owner: "o", repo: "r", number: 5 });
    expect(parseRestMergeEndpoint("/repos/o/r/pulls/5/merge/")).toEqual({ owner: "o", repo: "r", number: 5 });
  });
  it("rejects non-merge paths", () => {
    expect(parseRestMergeEndpoint("repos/o/r/pulls/5")).toBeNull();
    expect(parseRestMergeEndpoint("repos/o/r/issues/5")).toBeNull();
  });
});

describe("findMergeSites", () => {
  it("detects the bare form", () => {
    const sites = findMergeSites("gh pr merge 132", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].number).toBe(132);
    expect(sites[0].selector).toBe("132");
    expect(sites[0].cwd).toBe(cwd);
  });

  it("detects with no positional (current branch)", () => {
    const sites = findMergeSites("gh pr merge", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].selector).toBeUndefined();
  });

  it("detects merge strategy flags and ignores their values", () => {
    for (const cmd of [
      "gh pr merge 5 --merge",
      "gh pr merge 5 -m",
      "gh pr merge 5 --squash -d",
      "gh pr merge 5 --rebase --delete-branch",
      "gh pr merge 5 --auto",
    ]) {
      const sites = findMergeSites(cmd, cwd);
      expect(sites, cmd).toHaveLength(1);
      expect(sites[0].number, cmd).toBe(5);
    }
  });

  it("does not mistake value-flag contents for the PR number", () => {
    const sites = findMergeSites('gh pr merge --subject "fix" --body "body" 42', cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].number).toBe(42);
  });

  it("captures --admin", () => {
    const sites = findMergeSites("gh pr merge 5 --admin", cwd);
    expect(sites[0].admin).toBe(true);
  });

  it("captures -R/--repo override", () => {
    expect(findMergeSites("gh pr merge 5 -R owner/repo", cwd)[0].repoOverride).toBe("owner/repo");
    expect(findMergeSites("gh pr merge 5 --repo owner/repo", cwd)[0].repoOverride).toBe("owner/repo");
    expect(findMergeSites("gh pr merge 5 --repo=owner/repo", cwd)[0].repoOverride).toBe("owner/repo");
  });

  it("captures GH_REPO env override", () => {
    const sites = findMergeSites("GH_REPO=owner/repo gh pr merge 5", cwd);
    expect(sites[0].repoOverride).toBe("owner/repo");
  });

  it("parses a PR URL positional", () => {
    const sites = findMergeSites("gh pr merge https://github.com/o/r/pull/9", cwd);
    expect(sites[0].number).toBe(9);
    expect(sites[0].owner).toBe("o");
    expect(sites[0].repoName).toBe("r");
  });

  it("treats a branch positional as a selector without a number", () => {
    const sites = findMergeSites("gh pr merge feature-x", cwd);
    expect(sites[0].selector).toBe("feature-x");
    expect(sites[0].number).toBeUndefined();
  });

  it("detects absolute-path and wrapper prefixes", () => {
    for (const cmd of [
      "/usr/bin/gh pr merge 5",
      "sudo gh pr merge 5",
      "env gh pr merge 5",
      "nice gh pr merge 5",
    ]) {
      expect(findMergeSites(cmd, cwd), cmd).toHaveLength(1);
    }
  });

  it("tracks cd before the merge", () => {
    const sites = findMergeSites("cd /repo && gh pr merge 5", cwd);
    expect(sites[0].cwd).toBe("/repo");
  });

  it("does not leak subshell cd to the parent", () => {
    const sites = findMergeSites("(cd /sub && gh pr merge 1); gh pr merge 2", cwd);
    expect(sites[0].cwd).toBe("/sub");
    expect(sites[1].cwd).toBe(cwd);
  });

  it("detects merges inside $() and bash -c", () => {
    expect(findMergeSites('echo $(gh pr merge 5)', cwd)).toHaveLength(1);
    expect(findMergeSites('bash -c "gh pr merge 5"', cwd)).toHaveLength(1);
  });

  it("does not flag non-merge gh commands", () => {
    for (const cmd of [
      "gh pr view 5",
      "gh pr checks 5",
      "gh pr status",
      "gh api repos/o/r/pulls/5",
      "gh api repos/o/r/pulls/5/merge", // GET, no -X PUT
      "gh api graphql -f query=query{repository{pullRequest(number:5){id}}}",
    ]) {
      expect(findMergeSites(cmd, cwd), cmd).toHaveLength(0);
    }
  });

  it("detects REST merge with PUT", () => {
    const sites = findMergeSites("gh api repos/o/r/pulls/5/merge -X PUT", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].owner).toBe("o");
    expect(sites[0].repoName).toBe("r");
    expect(sites[0].number).toBe(5);
  });

  it("detects GraphQL mergePullRequest with complete vars", () => {
    const sites = findMergeSites(
      `gh api graphql -f 'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}' -F owner=o -F repo=r -F number=5`,
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].owner).toBe("o");
    expect(sites[0].number).toBe(5);
    expect(sites[0].graphqlIncomplete).toBe(false);
  });

  it("detects GraphQL mergePullRequest with missing vars as incomplete", () => {
    const sites = findMergeSites(
      `gh api graphql -f 'query=mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}'`,
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].graphqlIncomplete).toBe(true);
  });
});

describe("evaluateMerge", () => {
  it("allows a clean, approved, green PR", () => {
    expect(evaluateMerge(baseSnapshot({ reviewDecision: "APPROVED" })).allow).toBe(true);
    expect(evaluateMerge(baseSnapshot()).allow).toBe(true);
  });

  it("allows non-OPEN PRs (gh reports the error)", () => {
    expect(evaluateMerge(baseSnapshot({ state: "MERGED" })).allow).toBe(true);
    expect(evaluateMerge(baseSnapshot({ state: "CLOSED" })).allow).toBe(true);
  });

  it("blocks a draft", () => {
    const v = evaluateMerge(baseSnapshot({ isDraft: true }));
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("draft");
  });

  it("blocks conflicts and behind", () => {
    expect(evaluateMerge(baseSnapshot({ mergeable: "CONFLICTING" })).allow).toBe(false);
    expect(evaluateMerge(baseSnapshot({ mergeStateStatus: "DIRTY" })).allow).toBe(false);
    expect(evaluateMerge(baseSnapshot({ mergeStateStatus: "BEHIND" })).allow).toBe(false);
  });

  it("blocks unknown mergeability (fail closed)", () => {
    expect(evaluateMerge(baseSnapshot({ mergeable: "UNKNOWN" })).allow).toBe(false);
    expect(evaluateMerge(baseSnapshot({ mergeStateStatus: "UNKNOWN" })).allow).toBe(false);
  });

  it("blocks BLOCKED merge state", () => {
    expect(evaluateMerge(baseSnapshot({ mergeStateStatus: "BLOCKED" })).allow).toBe(false);
  });

  it("blocks changes requested", () => {
    const v = evaluateMerge(baseSnapshot({ reviewDecision: "CHANGES_REQUESTED" }));
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("requested changes");
  });

  it("blocks unresolved review threads", () => {
    const v = evaluateMerge(baseSnapshot({ unresolvedThreads: 3 }));
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("3 unresolved");
  });

  it("blocks truncated thread count", () => {
    expect(evaluateMerge(baseSnapshot({ threadsTruncated: true })).allow).toBe(false);
  });

  it("blocks failing and pending CI", () => {
    expect(evaluateMerge(baseSnapshot({ rollupState: "FAILURE" })).allow).toBe(false);
    expect(evaluateMerge(baseSnapshot({ rollupState: "ERROR" })).allow).toBe(false);
    expect(evaluateMerge(baseSnapshot({ rollupState: "PENDING" })).allow).toBe(false);
    expect(evaluateMerge(baseSnapshot({ rollupState: "EXPECTED" })).allow).toBe(false);
  });

  it("allows null rollup (no checks)", () => {
    expect(evaluateMerge(baseSnapshot({ rollupState: null })).allow).toBe(true);
  });

  it("collects multiple reasons", () => {
    const v = evaluateMerge(
      baseSnapshot({ isDraft: true, unresolvedThreads: 2, rollupState: "FAILURE" }),
    );
    expect(v.allow).toBe(false);
    expect(v.reasons.length).toBe(3);
  });
});

describe("checkMergeTarget short-circuits", () => {
  // admin, unverifiable and graphql-incomplete return before any fetch, so the
  // runner must never be called: a verdict that needed gh would prove nothing.
  const never: GhRunner = async () => {
    throw new Error("the runner must not be called");
  };

  it("refuses --admin through checkMergeTarget", async () => {
    const v = await checkMergeTarget({ admin: true, cwd, label: "gh pr merge" }, never);
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("--admin");
  });

  it("refuses a route it cannot verify", async () => {
    const v = await checkMergeTarget(
      { cwd, label: "gh api graphql mergePullRequest", unverifiable: "the query came from a file" },
      never,
    );
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("cannot be verified");
  });
});

describe("merge routes that hide the merge", () => {
  it("does not treat --disable-auto as a merge", () => {
    expect(findMergeSites("gh pr merge 5 --disable-auto", cwd)).toHaveLength(0);
  });

  it("merges when --disable-auto is false, last flag winning", () => {
    expect(findMergeSites("gh pr merge 5 --disable-auto=false", cwd)).toHaveLength(1);
    expect(findMergeSites("gh pr merge 5 --disable-auto --disable-auto=false", cwd)).toHaveLength(1);
    expect(findMergeSites("gh pr merge 5 --disable-auto=false --disable-auto", cwd)).toHaveLength(0);
  });

  it("does not treat --admin=false as a bypass", () => {
    const sites = findMergeSites("gh pr merge 5 --admin=false", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].admin).toBeUndefined();
  });

  it("checks the host after GH_REPO is applied", () => {
    const foreign = findMergeSites("GH_REPO=ghe.example.com/o/r gh pr merge 5", cwd);
    expect(foreign).toHaveLength(1);
    expect(foreign[0].unverifiable).toContain("non-github.com host");
    const local = findMergeSites("GH_REPO=o/r gh pr merge 5", cwd);
    expect(local).toHaveLength(1);
    expect(local[0].unverifiable).toBeUndefined();
  });

  it("passes a read-only GraphQL query on another host", () => {
    expect(findMergeSites("gh api graphql --hostname ghe.example.com -f 'query=query{viewer{login}}'", cwd)).toHaveLength(0);
  });

  it("refuses a GraphQL query read from a file or stdin", () => {
    const fromFile = findMergeSites("gh api graphql -F query=@payload.graphql", cwd);
    expect(fromFile).toHaveLength(1);
    expect(fromFile[0].unverifiable).toContain("file or stdin");
    const viaInput = findMergeSites("gh api graphql --input payload.json", cwd);
    expect(viaInput).toHaveLength(1);
    expect(viaInput[0].unverifiable).toContain("file or stdin");
  });

  it("refuses another host", () => {
    for (const cmd of [
      "gh pr merge 5 -R enterprise.example.com/o/r",
      "gh pr merge https://ghe.example.com/o/r/pull/5",
      "gh api graphql --hostname ghe.example.com -f 'query=mutation{mergePullRequest}'",
    ]) {
      const sites = findMergeSites(cmd, cwd);
      expect(sites).toHaveLength(1);
      expect(sites[0].unverifiable).toContain("non-github.com host");
    }
  });

  it("refuses a pullRequestId that names a different pull request", async () => {
    const sites = findMergeSites(
      "gh api graphql -f 'query=mutation{mergePullRequest(input:{pullRequestId:\"PR_other\"})}' -F owner=o -F repo=r -F number=7",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].pullRequestId).toBe("PR_other");
    const snapshot = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 7,
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            reviewDecision: null,
            headRefOid: "abc1234",
            url: "https://github.com/o/r/pull/7",
            statusCheckRollup: { state: "SUCCESS" },
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    });
    const v = await checkMergeTarget(sites[0], async (args) => {
      const out = args.some((a) => a.startsWith("query=query($id:ID!)"))
        ? JSON.stringify({ data: { node: { number: 9, repository: { nameWithOwner: "o/r" } } } })
        : snapshot;
      return { ok: true, code: 0, stdout: out, stderr: "" };
    });
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("via pullRequestId");
  });
});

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

function fakePi() {
  const tools: {
    name: string;
    execute: (...a: unknown[]) => Promise<{ content: { text: string }[]; details?: unknown; isError?: boolean }>;
  }[] = [];
  const handlers: ((event: unknown, ctx: unknown) => Promise<unknown>)[] = [];
  const pi = {
    registerTool: (t: (typeof tools)[number]) => tools.push(t),
    on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => {
      if (name === "tool_call") handlers.push(fn);
    },
  };
  return { tools, handlers, pi: pi as never };
}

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
    expect(noIds.content[0].text).toContain("threadId or threadIds");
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

describe("injectMatchHeadCommit", () => {
  it("pins the head oid after the gh pr merge keyword", () => {
    expect(injectMatchHeadCommit("gh pr merge 12 --squash", "abc1234")).toBe(
      "gh pr merge --match-head-commit abc1234 12 --squash",
    );
  });

  it("refuses to touch a command that is not a gh pr merge", () => {
    expect(injectMatchHeadCommit("gh pr view 12", "abc1234")).toBeNull();
    expect(injectMatchHeadCommit("git push origin main", "abc1234")).toBeNull();
  });

  it("refuses a second injection or a malformed oid", () => {
    expect(injectMatchHeadCommit("gh pr merge --match-head-commit old 12", "abc1234")).toBeNull();
    expect(injectMatchHeadCommit("gh pr merge 12", "not-an-oid")).toBeNull();
    expect(injectMatchHeadCommit("gh pr merge 12 && gh pr merge 12", "abc1234")).toBeNull();
  });

  it("ignores a mention inside a quoted argument", () => {
    expect(injectMatchHeadCommit('gh pr merge 12 --body "see gh pr merge docs"', "abc1234")).toBe(
      'gh pr merge --match-head-commit abc1234 12 --body "see gh pr merge docs"',
    );
  });

  it("refuses when the only mention is an echo argument", () => {
    expect(injectMatchHeadCommit("echo 'gh pr merge 12'", "abc1234")).toBeNull();
    expect(injectMatchHeadCommit("printf gh pr merge 12", "abc1234")).toBeNull();
  });
});

describe("merge guard tool_call handler", () => {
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

  async function runHandler(command: string, responder: (args: string[]) => GhResult) {
    const { handlers, pi } = fakePi();
    prMergeGuard(pi, async (args) => responder(args));
    const event = { toolName: "bash", input: { command } };
    const result = await handlers[0](event, { cwd: "/sess" });
    return { event, result };
  }

  it("pins --match-head-commit on an allowed merge", async () => {
    const { event, result } = await runHandler("gh pr merge https://github.com/o/r/pull/132 --squash", (args) =>
      ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    expect(result).toBeUndefined();
    expect((event.input as { command: string }).command).toBe(
      "gh pr merge --match-head-commit aaaaaaaabbbb https://github.com/o/r/pull/132 --squash",
    );
  });

  it("blocks an unpinnable route even when the text mentions gh pr merge", async () => {
    const { event, result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge; echo 'gh pr merge'",
      (args) => ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    expect(result).toEqual({ block: true, reason: expect.stringContaining("cannot be pinned") });
    expect((event.input as { command: string }).command).toBe("gh api -X PUT repos/o/r/pulls/132/merge; echo 'gh pr merge'");
  });

  it("leaves an already-correct pin alone", async () => {
    const command = "gh pr merge https://github.com/o/r/pull/132 --match-head-commit aaaaaaaa";
    const { event, result } = await runHandler(command, (args) =>
      ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    expect(result).toBeUndefined();
    expect((event.input as { command: string }).command).toBe(command);
  });

  it("blocks a pin that disagrees with the validated head", async () => {
    const { result } = await runHandler(
      "gh pr merge https://github.com/o/r/pull/132 --match-head-commit deadbeef",
      (args) => ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("pinned to deadbeef");
  });

  it("blocks a pull request that lives on another host", async () => {
    const foreign = JSON.stringify({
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
            url: "https://ghe.example.com/o/r/pull/132",
            statusCheckRollup: { state: "SUCCESS" },
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    });
    const { result } = await runHandler("gh pr merge 132 -R o/r", (args) =>
      ghOk(args.join(" ").includes("statusCheckRollup") ? foreign : HEAD),
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("non-github.com host");
  });

  it("blocks and reports the validated head when a thread is unresolved", async () => {
    const snapshot = JSON.stringify({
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
            reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    });
    const { event, result } = await runHandler("gh pr merge https://github.com/o/r/pull/132", (args) =>
      ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : snapshot),
    );
    expect((event.input as { command: string }).command).toBe("gh pr merge https://github.com/o/r/pull/132");
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("unresolved review thread");
  });

  it("blocks when the head moved between the snapshot and the merge", async () => {
    const { result } = await runHandler("gh pr merge https://github.com/o/r/pull/132", (args) => {
      const joined = args.join(" ");
      if (joined.includes("number:$number){headRefOid}")) {
        return ghOk(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: "ccccccc" } } } }));
      }
      return ghOk(SNAPSHOT);
    });
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("head moved");
  });

  it("blocks a passing merge route it cannot pin to the validated head", async () => {
    const { result } = await runHandler("gh api -X PUT repos/o/r/pulls/7/merge", () => ghOk(SNAPSHOT));
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("cannot be pinned");
  });

  it("accepts an owner whose case differs from the API", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      const out = isThreadLookup(args)
        ? JSON.stringify({ data: { node: { pullRequest: { number: 7, repository: { nameWithOwner: "OctoCat/Repo" } } } } })
        : JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } });
      return ghOk(out);
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "resolve", owner: "octocat", repo: "repo", number: 7, threadIds: ["PRRT_1"], disposition: "addressed" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(false);
    expect(res.content[0].text).toContain("Resolved 1 review thread(s)");
  });

  it("refuses a thread from another pull request", async () => {
    const { tools, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      const out = isThreadLookup(args)
        ? JSON.stringify({ data: { node: { pullRequest: { number: 9, repository: { nameWithOwner: "o/other" } } } } })
        : JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } });
      return ghOk(out);
    });
    const res = await tools[0].execute(
      "tc1",
      { action: "resolve", owner: "o", repo: "r", number: 7, threadIds: ["PRRT_1"], disposition: "addressed" },
      undefined,
      undefined,
      { cwd: "/x" },
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("belongs to o/other#9");
  });
});
