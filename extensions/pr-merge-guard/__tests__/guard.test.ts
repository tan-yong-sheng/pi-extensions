import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import prMergeGuard from "../index.ts";
import { PR_THREADS_SCRIPT } from "../../lib/pr-threads.ts";
import { remediesFor } from "../guard-command.ts";
import type {
  GhResult,
} from "../index.ts";
import {
  cwd,
  fakePi,
} from "./helpers.ts";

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
    const rollup = JSON.stringify({ data: { repository: { pullRequest: { statusCheckRollup: { state: "SUCCESS" } } } } });
    const { result } = await runHandler("gh pr merge 132 -R o/r", (args) =>
      ghOk(args.join(" ").includes("reviewThreads") ? foreign : args.join(" ").includes("statusCheckRollup") ? rollup : HEAD),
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
});

describe("merge guard covers every surface a merge command can arrive through", () => {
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

  function ghOk(stdout: string): GhResult {
    return { ok: true, code: 0, stdout, stderr: "" };
  }
  function ghResponder(args: string[]): GhResult {
    return ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
  }

  // The same merge, but with an unresolved review thread: the guard must stop it.
  const BLOCKED = JSON.stringify({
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
  function blockedResponder(args: string[]): GhResult {
    return ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : BLOCKED);
  }

  it("blocks a merge submitted as a background task", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => blockedResponder(args));
    const handler = named["tool_call"][0];
    const event = { toolName: "bg_task", input: { action: "start", command: "gh pr merge https://github.com/o/r/pull/132 --squash" } };
    const result = (await handler(event, { cwd: "/sess" })) as { block?: boolean; reason?: string } | undefined;
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("pr-merge-guard");
  });

  it("ignores background task actions that do not run a command", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => ghResponder(args));
    const handler = named["tool_call"][0];
    const event = { toolName: "bg_task", input: { action: "list" } };
    expect(await handler(event, { cwd: "/sess" })).toBeUndefined();
  });

  it("pins a merge submitted as a background task", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => ghResponder(args));
    const handler = named["tool_call"][0];
    const event = { toolName: "bg_task", input: { action: "start", command: "gh pr merge https://github.com/o/r/pull/132 --squash" } };
    await handler(event, { cwd: "/sess" });
    expect((event.input as { command: string }).command).toContain("--match-head-commit aaaaaaaabbbb");
  });

  it("blocks a merge the user typed as a ! command", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => blockedResponder(args));
    const handler = named["user_bash"][0];
    const result = (await handler(
      { type: "user_bash", command: "gh pr merge https://github.com/o/r/pull/132 --squash", excludeFromContext: false, cwd: "/sess" },
      { cwd: "/sess" },
    )) as { result?: { output?: string; exitCode?: number } } | undefined;
    expect(result?.result?.exitCode).toBe(1);
    expect(result?.result?.output).toContain("pr-merge-guard");
  });

  it("lets a ! command that is not a merge through untouched", async () => {
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => ghResponder(args));
    const handler = named["user_bash"][0];
    const result = await handler(
      { type: "user_bash", command: "ls -la", excludeFromContext: false, cwd: "/sess" },
      { cwd: "/sess" },
    );
    expect(result).toBeUndefined();
  });

  it("warns once at session start when the gh CLI is missing", async () => {
    const { named, pi } = fakePi();
    const notifications: { message: string; level: string }[] = [];
    prMergeGuard(pi, async (args) => {
      if (args[0] === "--version") return { ok: false, code: 127, stdout: "", stderr: "gh: not found" };
      return ghResponder(args);
    });
    const handler = named["session_start"][0];
    const ctx = {
      cwd: "/sess",
      ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
    };
    await handler({ type: "session_start" }, ctx);
    const ghNotices = notifications.filter((n) => n.message.includes("gh"));
    expect(ghNotices).toHaveLength(1);
    expect(ghNotices[0].level).toBe("warning");
  });

  it("says nothing at session start when the gh CLI is present", async () => {
    const { named, pi } = fakePi();
    const notifications: { message: string; level: string }[] = [];
    prMergeGuard(pi, async (args) => {
      if (args[0] === "--version") return ghOk("gh version 2.0.0");
      return ghResponder(args);
    });
    const handler = named["session_start"][0];
    const ctx = {
      cwd: "/sess",
      ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
    };
    await handler({ type: "session_start" }, ctx);
    const ghNotices = notifications.filter((n) => n.message.includes("gh"));
    expect(ghNotices).toHaveLength(0);
  });

  it("warns at session start when the pr-review-threads skill is not installed", async () => {
    const { named, pi } = fakePi();
    const notifications: { message: string; level: string }[] = [];
    prMergeGuard(pi, async (args) => {
      if (args[0] === "--version") return ghOk("gh version 2.0.0");
      return ghResponder(args);
    });
    const handler = named["session_start"][0];
    const ctx = {
      cwd: "/sess",
      ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
    };
    await handler({ type: "session_start" }, ctx);
    // The skill lives outside this repo, so the warning depends on whether it
    // is installed on the machine — assert on the condition, not on a fixed
    // count.
    const skillNotices = notifications.filter((n) => n.message.includes("pr-review-threads skill"));
    if (existsSync(PR_THREADS_SCRIPT)) {
      expect(skillNotices).toHaveLength(0);
    } else {
      expect(skillNotices).toHaveLength(1);
      expect(skillNotices[0].level).toBe("warning");
      expect(skillNotices[0].message).toContain(PR_THREADS_SCRIPT);
    }
  });
});

describe("per-reason remedies", () => {
  it("names the thread command with the PR number for unresolved threads", () => {
    const [line] = remediesFor(["unresolved-threads"], { number: 232, slug: "o/r" });
    expect(line).toContain("pr-threads list 232");
    expect(line).toContain("--repo o/r");
    expect(line).toContain("pr-review-threads skill");
    // The resolve half of the remedy must carry the full syntax, including
    // the reason the skill requires for a non-actionable thread.
    expect(line).toContain("pr-threads resolve 232");
    expect(line).toContain("--disposition addressed|non-actionable");
    expect(line).toContain("--reason");
  });

  it("names the exact wait command for pending CI", () => {
    const [line] = remediesFor(["ci-pending"], { number: 232, slug: "o/r" });
    // Same env-independence as pr-ci-notice.test.ts: the binary is the
    // absolute script path when present, bare `pr-wait` otherwise.
    expect(line).toContain("pr-wait 232 --repo o/r --until ready");
    expect(line).toContain("do not poll");
  });

  it("gives one remedy per code, in guard order, without duplicates", () => {
    const lines = remediesFor(
      ["unresolved-threads", "ci-pending", "unresolved-threads"],
      { number: 7, slug: "o/r" },
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Review threads");
    expect(lines[1]).toContain("CI still running");
  });

  it("returns no remedy for prose-only refusals", () => {
    expect(remediesFor([], { number: 7 })).toEqual([]);
  });

  it("targets the repository the merge named, not the current checkout's", () => {
    // `gh pr merge 7 -R other/repo` resolves PR 7 in other/repo; `gh pr ready 7`
    // without --repo would mark this checkout's PR 7 ready instead.
    const lines = remediesFor(["unresolved-threads", "ci-failing", "draft"], {
      number: 7,
      slug: "other/repo",
    }).join(" ");
    expect(lines).toContain("pr-threads list 7 --repo other/repo");
    expect(lines).toContain("gh pr checks 7 --repo other/repo");
    expect(lines).toContain("gh pr ready 7 --repo other/repo");
    expect(lines).not.toMatch(/gh pr (checks|ready) 7(?! --repo)/);
  });
});
