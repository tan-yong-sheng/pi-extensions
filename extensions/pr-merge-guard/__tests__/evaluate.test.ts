import { describe, expect, it } from "bun:test";
import {
  checkMergeTarget,
  evaluateMerge,
  findMergeSites,
} from "../index.ts";
import type {
  GhRunner,
} from "../index.ts";
import {
  cwd,
  baseSnapshot,
} from "./helpers.ts";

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
  // admin, unverifiable and unpinned-route return before any fetch, so the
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

  it("refuses an unreadable GraphQL query file", () => {
    const sites = findMergeSites("gh api graphql -F query=@payload.graphql", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("GraphQL merge requests are not supported");
  });

  it("refuses a GraphQL request with no inspectable query", async () => {
    const sites = findMergeSites("gh api graphql --input payload.json", cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("GraphQL merge requests are not supported");
    let runnerCalled = false;
    const verdict = await checkMergeTarget(sites[0], async () => {
      runnerCalled = true;
      throw new Error("the runner must not be called");
    });
    expect(verdict.allow).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("cannot be verified");
    expect(runnerCalled).toBe(false);
  });

  it("refuses another host", () => {
    for (const cmd of [
      "gh pr merge 5 -R enterprise.example.com/o/r",
      "gh pr merge https://ghe.example.com/o/r/pull/5",
    ]) {
      const sites = findMergeSites(cmd, cwd);
      expect(sites).toHaveLength(1);
      expect(sites[0].unverifiable).toContain("non-github.com host");
    }
  });

  it("refuses a GraphQL merge on another host", () => {
    const cmd = "gh api graphql --hostname ghe.example.com -f 'query=mutation{mergePullRequest}'";
    const sites = findMergeSites(cmd, cwd);
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("GraphQL merge requests are not supported");
  });

  it("refuses a REST merge on another host", () => {
    for (const cmd of [
      "gh api -X PUT --hostname ghe.example.com repos/o/r/pulls/5/merge",
      "gh api -X PATCH https://ghe.example.com/repos/o/r/pulls/5/merge",
    ]) {
      const sites = findMergeSites(cmd, cwd);
      expect(sites).toHaveLength(1);
      expect(sites[0].unverifiable).toContain("non-github.com host");
    }
  });

  it("refuses GraphQL merge requests", () => {
    const sites = findMergeSites(
      "gh api graphql -f 'query=mutation{mergePullRequest(input:{pullRequestId:\"PR_other\"})}' -F owner=o -F repo=r -F number=7",
      cwd,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].unverifiable).toContain("GraphQL merge requests are not supported");
  });

  it("does not permit a GraphQL merge through checkMergeTarget", async () => {
    const sites = findMergeSites(
      "gh api graphql -f 'query=mutation{mergePullRequest(input:{pullRequestId:\"PR_other\"})}' -F owner=o -F repo=r -F number=7",
      cwd,
    );
    expect(sites).toHaveLength(1);
    const v = await checkMergeTarget(sites[0], async () => {
      throw new Error("snapshot must not be fetched for an unsupported GraphQL merge");
    });
    expect(v.allow).toBe(false);
    expect(v.reasons.join(" ")).toContain("GraphQL merge requests are not supported");
  });
});
