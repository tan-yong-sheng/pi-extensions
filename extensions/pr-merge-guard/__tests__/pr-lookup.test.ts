import { describe, expect, it } from "bun:test";
import {
  fetchHeadOid,
  fetchStackInfo,
} from "../index.ts";
import type { GhRunner } from "../index.ts";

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

describe("fetchStackInfo", () => {
  const STACK = {
    number: 338,
    base: { ref: "main" },
    pull_requests: [
      { number: 7, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "aaa111" } },
      { number: 8, state: "open", base: { ref: "fix/a" }, head: { ref: "fix/b", sha: "bbb222" } },
      { number: 9, state: "closed", base: { ref: "fix/b" }, head: { ref: "fix/c", sha: "ccc333" } },
    ],
  };

  it("returns the open PRs of the stack", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([STACK]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(STACK), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.error).toBeUndefined();
    expect(r.stack?.stackNumber).toBe(338);
    expect(r.stack?.baseRef).toBe("main");
    expect(r.stack?.open).toEqual([
      { number: 7, headRefOid: "aaa111", baseRef: "main", headRefName: "fix/a" },
      { number: 8, headRefOid: "bbb222", baseRef: "fix/a", headRefName: "fix/b" },
    ]);
  });

  it("reports no stack when the repository has none", async () => {
    const run: GhRunner = async () => ({ ok: true, code: 0, stdout: "[]", stderr: "" });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.error).toBeUndefined();
    expect(r.stack).toBeNull();
  });

  it("fails closed when a non-empty list matches no stack", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      // The endpoint filters by pull_request, so a non-empty answer without
      // this PR contradicts the request. It must not read as "in no stack".
      stdout: JSON.stringify([{ number: 338, pull_requests: [{ number: 7 }] }]),
      stderr: "",
    });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("none lists PR #8");
  });

  it("fails closed when the list cannot be read", async () => {
    const run: GhRunner = async () => ({ ok: false, code: 404, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("could not be read");
  });

  it("fails closed on non-JSON output", async () => {
    const run: GhRunner = async () => ({ ok: true, code: 0, stdout: "not json", stderr: "" });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("non-JSON");
  });

  it("fails closed on a stack without a pull request list", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify([{ number: 338, base: { ref: "main" } }]),
      stderr: "",
    });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("without a pull request list");
  });

  it("fails closed on a stack without a number", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      stdout: JSON.stringify([{ base: { ref: "main" }, pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }] }]),
      stderr: "",
    });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("without a number");
  });

  it("fails closed when the stack detail cannot be read", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([{ number: 338, pull_requests: [{ number: 8 }] }]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: false, code: 500, stdout: "", stderr: "boom" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("stack #338 could not be read");
  });

  it("fails closed on a pull request without a number", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      // The list answer is valid, so the malformed member is only found when
      // the detail of the matching stack is read.
      const list = { number: 338, pull_requests: [{ number: 8 }] };
      const detail = { number: 338, base: { ref: "main" }, pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }, null] };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([list]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("stack #338 listed a pull request without a number");
  });

  it("fails closed when a stacked PR has no head branch", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      const detail = { number: 338, base: { ref: "main" }, pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }, { number: 9, state: "open", base: { ref: "main" }, head: { sha: "b" } }] };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([detail]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("could not read the head branch of stacked PR #9");
  });

  it("fails closed when a stacked PR has no head", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      const detail = { number: 338, base: { ref: "main" }, pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }, { number: 9, state: "open", base: { ref: "main" }, head: {} }] };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([detail]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("could not read the head of stacked PR #9");
  });

  it("fails closed when a listed member has no number", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      // The second member cannot be matched, so without validation the
      // requested PR would look like it is in no stack at all.
      stdout: JSON.stringify([{ number: 338, pull_requests: [{ number: 8 }, { head: {} }] }]),
      stderr: "",
    });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("listed a pull request without a number");
  });

  it("fails closed when two stacks list the requested PR", async () => {
    const run: GhRunner = async () => ({
      ok: true,
      code: 0,
      // A PR can only be in one stack, so this answer contradicts itself. The
      // guard cannot tell which stack the merge lands on.
      stdout: JSON.stringify([
        { number: 338, pull_requests: [{ number: 8 }] },
        { number: 339, pull_requests: [{ number: 8 }] },
      ]),
      stderr: "",
    });
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("listed PR #8 in 2 stacks");
  });

  it("fails closed when the list holds a malformed record after the match", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      // The list answer matches and then holds a malformed record. The detail
      // answer is valid, so skipping the trailing record would have answered
      // with the stack instead of failing.
      const detail = {
        number: 338,
        base: { ref: "main" },
        pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }],
      };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([{ number: 338, pull_requests: [{ number: 8 }] }, null]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("without a pull request list");
  });

  it("fails closed when the detail lists the requested PR twice", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      const detail = {
        number: 338,
        base: { ref: "main" },
        pull_requests: [
          { number: 8, state: "closed", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } },
          { number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } },
        ],
      };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([detail]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("listed PR #8 more than once");
  });

  it("fails closed when the requested PR is listed as not open", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      const detail = {
        number: 338,
        base: { ref: "main" },
        pull_requests: [
          // The PR being merged reads as closed, so it is never checked as an
          // open member and its head SHA is never read. The answer must not
          // hand back the rest of the stack as if it were validated.
          { number: 8, state: "closed", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } },
          { number: 9, state: "open", base: { ref: "fix/a" }, head: { ref: "fix/b", sha: "b" } },
        ],
      };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([detail]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("lists PR #8 as not open");
  });

  it("fails closed when the detail answers a different stack", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([{ number: 338, pull_requests: [{ number: 8 }] }]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify({ number: 339, base: { ref: "main" }, pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }] }), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("came back as stack #339");
  });

  it("fails closed when a member has an unknown state", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      const detail = { number: 338, base: { ref: "main" }, pull_requests: [{ number: 8, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }, { number: 9, state: "unknown", base: { ref: "fix/a" }, head: { ref: "fix/b", sha: "b" } }] };
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([detail]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify(detail), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("without a valid state");
  });

  it("fails closed when the detail no longer lists the requested PR", async () => {
    const run: GhRunner = async (args) => {
      const joined = args.join(" ");
      if (joined === "api repos/o/r/stacks?pull_request=8&per_page=100") {
        return { ok: true, code: 0, stdout: JSON.stringify([{ number: 338, pull_requests: [{ number: 8 }] }]), stderr: "" };
      }
      if (joined === "api repos/o/r/stacks/338") {
        return { ok: true, code: 0, stdout: JSON.stringify({ number: 338, base: { ref: "main" }, pull_requests: [{ number: 7, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "a" } }] }), stderr: "" };
      }
      throw new Error(`unexpected gh call: ${joined}`);
    };
    const r = await fetchStackInfo("o", "r", 8, run);
    expect(r.stack).toBeNull();
    expect(r.error).toContain("no longer lists PR #8");
  });
});
