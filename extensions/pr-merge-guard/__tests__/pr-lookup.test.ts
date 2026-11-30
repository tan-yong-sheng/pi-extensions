import { describe, expect, it } from "bun:test";
import {
  fetchHeadOid,
  fetchPullRequestById,
} from "../index.ts";
import type { GhRunner } from "../index.ts";

describe("fetchPullRequestById", () => {
  it("splits the owner and repo from the node", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({
        data: { node: { number: 7, repository: { nameWithOwner: "o/r" } } },
      }),
      stderr: "",
    });
    const r = await fetchPullRequestById("PR_kw", run);
    expect(r).toEqual({ owner: "o", repo: "r", number: 7 });
  });

  it("reports a gh failure", async () => {
    const run: GhRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "boom" });
    const r = await fetchPullRequestById("PR_kw", run);
    expect(r.error).toContain("boom");
  });

  it("reports a GraphQL error payload", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({ errors: [{ message: "not found" }] }),
      stderr: "",
    });
    const r = await fetchPullRequestById("PR_kw", run);
    expect(r.error).toContain("not found");
  });

  it("reports a node that is not a pull request", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify({ data: { node: null } }),
      stderr: "",
    });
    const r = await fetchPullRequestById("PR_kw", run);
    expect(r.error).toContain("no pull request has that id");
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
