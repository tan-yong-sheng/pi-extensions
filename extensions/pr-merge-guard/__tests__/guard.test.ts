import { describe, expect, it } from "bun:test";
import prMergeGuard from "../index.ts";
import { remediesFor } from "../guard-command.ts";
import type {
  GhResult,
} from "../index.ts";
import {
  blobJson,
  changedFiles,
  cwd,
  fakePi,
  isPrMetadataCall,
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
  const NO_UI_FILES = JSON.stringify([[{ filename: "extensions/task-orchestrator/peer/service.ts" }]]);

  async function runHandler(command: string, responder: (args: string[]) => GhResult) {
    const { handlers, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      const joined = args.join(" ");
      if (joined.includes("/files")) return ghOk(NO_UI_FILES);
      if (joined.includes("object(expression:")) return ghOk(blobJson("export const x = 1;\n"));
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      return responder(args);
    });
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
  const BLOCKED_FILES = JSON.stringify([[{ filename: "extensions/task-orchestrator/peer/service.ts" }]]);
  function ghResponder(args: string[]): GhResult {
    const joined = args.join(" ");
    if (joined.includes("/files")) return ghOk(BLOCKED_FILES);
    if (joined.includes("object(expression:")) return ghOk(blobJson("export const x = 1;\n"));
    if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
    return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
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
    const joined = args.join(" ");
    if (joined.includes("/files")) return ghOk(BLOCKED_FILES);
    if (joined.includes("object(expression:")) return ghOk(blobJson("export const x = 1;\n"));
    if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
    return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : BLOCKED);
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

  it("blocks a UI-surface merge submitted as a background task", async () => {
    const UI_FILES = JSON.stringify([[{ filename: "extensions/task-orchestrator/ui/message-section.ts" }]]);
    const CLEAN = JSON.stringify({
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
    const { named, pi } = fakePi();
    prMergeGuard(pi, async (args) => {
      const joined = args.join(" ");
      if (isPrMetadataCall(args)) return ghOk(changedFiles(1));
      if (joined.includes("/files")) return ghOk(UI_FILES);
      if (joined.includes("latestOpinionatedReviews"))
        return ghOk(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  author: { login: "author" },
                  latestOpinionatedReviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                },
              },
            },
          }),
        );
      return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : CLEAN);
    });
    const handler = named["tool_call"][0];
    const event = { toolName: "bg_task", input: { action: "start", command: "gh pr merge https://github.com/o/r/pull/132 --squash" } };
    const result = (await handler(event, { cwd: "/sess" })) as { block?: boolean; reason?: string } | undefined;
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("needs an explicit human approval");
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

  it("says nothing about skills at session start", async () => {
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
    // The guard depends on gh only; a missing agent skill is never a notice.
    const skillNotices = notifications.filter((n) => n.message.includes("skill"));
    expect(skillNotices).toHaveLength(0);
  });
});

describe("per-reason remedies", () => {
  it("names the thread command with the PR number for unresolved threads", () => {
    const [line] = remediesFor(["unresolved-threads"], { number: 232, slug: "o/r" });
    expect(line).toContain("gh api graphql");
    expect(line).toContain("owner=o");
    expect(line).toContain("number=232");
    // The resolve half of the remedy must carry the mutation and a slot for
    // the thread id the listing printed.
    expect(line).toContain("resolveReviewThread");
    expect(line).toContain("<THREAD_ID>");
    // No skill dependency in a remedy.
    expect(line).not.toContain("/skills/");
  });

  it("names the exact wait command for pending CI", () => {
    const [line] = remediesFor(["ci-pending"], { number: 232, slug: "o/r" });
    expect(line).toContain("gh pr checks 232 --repo o/r --watch");
    expect(line).toContain("--repo o/r");
    expect(line).toContain("do not poll");
  });

  it("asks an owner or member to approve a UI change on the PR", () => {
    const [line] = remediesFor(["ui-approval"], { number: 132, slug: "o/r" });
    expect(line).toContain("owner or member");
    expect(line).toContain("APPROVED review");
    expect(line).toContain("132");
    expect(line).toContain("--repo o/r");
  });

  it("tells the agent to fix the read error for a failed UI lookup", () => {
    const [line] = remediesFor(["ui-approval-lookup"], { number: 132, slug: "o/r" });
    expect(line).toContain("Fix the GitHub read error");
    expect(line).toContain("--repo o/r");
  });

  it("keeps the retry command on the named repository when the route is unverifiable", () => {
    const [withSlug] = remediesFor(["unverifiable-route"], { number: 132, slug: "o/r" });
    expect(withSlug).toContain("gh pr merge 132 --repo o/r");
    // An unverifiable route returns before resolving the PR, so no slug is
    // known: the remedy must still name a repo placeholder rather than let
    // `gh pr merge` pick the current checkout's PR of the same number.
    const [withoutSlug] = remediesFor(["unverifiable-route"], { number: 132 });
    expect(withoutSlug).toContain("gh pr merge 132 --repo <owner>/<repo>");
  });

  it("gives the generic lookup remedy regardless of the failure detail", () => {
    const [line] = remediesFor(
      ["ui-approval-lookup"],
      { number: 132, slug: "o/r" },
      "could not read the human approval for this UI change: gh api graphql returned a non-advancing review cursor",
    );
    expect(line).toContain("Fix the GitHub read error");
    expect(line).not.toContain("prune");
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
    expect(lines).toContain("gh pr checks 7");
    expect(lines).toContain("--repo other/repo");
    expect(lines).toContain("gh pr ready 7 --repo other/repo");
    expect(lines).not.toMatch(/gh pr (checks|ready) 7(?! --repo)/);
  });
});
