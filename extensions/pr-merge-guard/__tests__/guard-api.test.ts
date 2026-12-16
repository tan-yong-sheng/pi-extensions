import { describe, expect, it } from "bun:test";
import prMergeGuard from "../index.ts";
import type {
  GhResult,
} from "../index.ts";
import {
  blobJson,
  changedFiles,
  fakePi,
  isPrMetadataCall,
} from "./helpers.ts";

describe("merge guard gh api routes", () => {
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

  it("blocks an unpinnable route even when the text mentions gh pr merge", async () => {
    const { event, result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge; echo 'gh pr merge'",
      (args) => ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    expect(result).toEqual({ block: true, reason: expect.stringContaining("cannot be pinned") });
    expect((event.input as { command: string }).command).toBe("gh api -X PUT repos/o/r/pulls/132/merge; echo 'gh pr merge'");
  });

  it("allows a REST merge pinned with sha to the validated head", async () => {
    const command = "gh api -X PUT repos/o/r/pulls/132/merge -f sha=aaaaaaaa -f merge_method=merge";
    const { event, result } = await runHandler(command, (args) =>
      ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    expect(result).toBeUndefined();
    expect((event.input as { command: string }).command).toBe(command);
  });

  it("blocks a REST merge whose sha disagrees with the validated head", async () => {
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge -f sha=deadbeef",
      (args) => ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("pinned to deadbeef");
  });

  it("blocks a GraphQL merge even when the request text mentions a pin", async () => {
    const command =
      'gh api graphql -f query=\'mutation{a:mergePullRequest(input:{pullRequestId:"PR_1",expectedHeadOid:"aaaaaaaabbbb"}){clientMutationId} b:mergePullRequest(input:{pullRequestId:"PR_2",expectedHeadOid:"aaaaaaaabbbb"}){clientMutationId}}\' -F owner=o -F repo=r -F number=132';
    const { event, result } = await runHandler(command, () => {
      throw new Error("snapshot must not be fetched for an unsupported GraphQL merge");
    });
    expect((event.input as { command: string }).command).toBe(command);
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("GraphQL merge requests are not supported");
  });

  it("still refuses an API merge with no pin at all", async () => {
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge -f merge_method=merge",
      (args) => ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("cannot be pinned");
  });

  it("allows an asynchronous stack merge of a PR that is not in a stack", async () => {
    const command =
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb -f merge_method=merge";
    const { event, result } = await runHandler(command, (args) => {
      const joined = args.join(" ");
      if (joined.includes("/stacks?pull_request=132")) return ghOk("[]");
      return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
    });
    expect(result).toBeUndefined();
    expect((event.input as { command: string }).command).toBe(command);
  });

  it("blocks an asynchronous stack merge when the stack has no single bottom", async () => {
    const STACK = JSON.stringify([
      {
        number: 1,
        base: { ref: "main" },
        pull_requests: [
          { number: 131, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "bbbbbbbbcccc" } },
          { number: 132, state: "open", base: { ref: "main" }, head: { ref: "fix/b", sha: "aaaaaaaabbbb" } },
        ],
      },
    ]);
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb",
      (args) => {
        const joined = args.join(" ");
        if (joined.includes("/stacks?pull_request=132")) return ghOk(STACK);
        if (joined.includes("/stacks/1")) return ghOk(JSON.stringify(JSON.parse(STACK)[0]));
        return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
      },
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("bottom of stack #1");
    expect(r?.reason).toContain("could not be identified");
  });

  it("resolves a REST merge without fetching GraphQL data", async () => {
    const command = "gh api -X PUT repos/o/r/pulls/132/merge -f sha=aaaaaaaabbbb";
    const { event, result } = await runHandler(command, (args) => {
      const joined = args.join(" ");
      if (joined.includes("node(id:")) throw new Error("GraphQL lookup must not be called");
      return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
    });
    expect(result).toBeUndefined();
    expect((event.input as { command: string }).command).toBe(command);
  });

  it("blocks an asynchronous stack merge of a PR that is not the bottom of its stack", async () => {
    const STACK = JSON.stringify([
      {
        number: 1,
        base: { ref: "main" },
        pull_requests: [
          { number: 131, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "bbbbbbbbcccc" } },
          { number: 132, state: "open", base: { ref: "fix/a" }, head: { ref: "fix/b", sha: "aaaaaaaabbbb" } },
        ],
      },
    ]);
    const stackDetail = (args: string[]) => {
      const joined = args.join(" ");
      if (joined.includes("/stacks/1")) return ghOk(JSON.stringify(JSON.parse(STACK)[0]));
      return undefined;
    };
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb",
      (args) => {
        const joined = args.join(" ");
        if (joined.includes("/stacks?pull_request=132")) return ghOk(STACK);
        const detail = stackDetail(args);
        if (detail) return detail;
        return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
      },
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("would also merge the open pull requests below it");
    expect(r?.reason).toContain("#131");
  });

  it("allows an asynchronous stack merge of the bottom of its stack", async () => {
    const STACK = JSON.stringify([
      {
        number: 1,
        base: { ref: "main" },
        pull_requests: [
          { number: 132, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "aaaaaaaabbbb" } },
          { number: 133, state: "open", base: { ref: "fix/a" }, head: { ref: "fix/b", sha: "bbbbbbbbcccc" } },
        ],
      },
    ]);
    const stackDetail = (args: string[]) => {
      const joined = args.join(" ");
      if (joined.includes("/stacks/1")) return ghOk(JSON.stringify(JSON.parse(STACK)[0]));
      return undefined;
    };
    const command =
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb -f merge_method=merge";
    const { event, result } = await runHandler(command, (args) => {
      const joined = args.join(" ");
      if (joined.includes("/stacks?pull_request=132")) return ghOk(STACK);
      if (joined.includes("/stacks/1")) return ghOk(JSON.stringify(JSON.parse(STACK)[0]));
      return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
    });
    expect(result).toBeUndefined();
    expect((event.input as { command: string }).command).toBe(command);
  });

  it("blocks an asynchronous stack merge when the stack head moved", async () => {
    const STACK = JSON.stringify([
      {
        number: 1,
        base: { ref: "main" },
        pull_requests: [
          { number: 132, state: "open", base: { ref: "main" }, head: { ref: "fix/a", sha: "ccccccccdddd" } },
        ],
      },
    ]);
    const stackDetail = (args: string[]) => {
      const joined = args.join(" ");
      if (joined.includes("/stacks/1")) return ghOk(JSON.stringify(JSON.parse(STACK)[0]));
      return undefined;
    };
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb",
      (args) => {
        const joined = args.join(" ");
        if (joined.includes("/stacks?pull_request=132")) return ghOk(STACK);
        const detail = stackDetail(args);
        if (detail) return detail;
        return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
      },
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("head moved during the check");
  });

  it("blocks an asynchronous stack merge when the stack cannot be read", async () => {
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb",
      (args) => {
        const joined = args.join(" ");
        if (joined.includes("/stacks?pull_request=132")) {
          return { ok: false, code: 500, stdout: "", stderr: "server error" };
        }
        return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
      },
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("the stack could not be read");
  });

  it("blocks an asynchronous stack merge with no head pin", async () => {
    const { result } = await runHandler("gh api -X PUT repos/o/r/pulls/132/merge-async", (args) =>
      ghOk(args.join(" ").includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT),
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("cannot be pinned");
  });

  it("blocks an async merge that asks to skip the repository rules", async () => {
    const { result } = await runHandler(
      "gh api -X PUT repos/o/r/pulls/132/merge-async -f sha=aaaaaaaabbbb -f bypass_rules=true",
      (args) => {
        const joined = args.join(" ");
        if (joined.includes("/stacks?pull_request=132")) return ghOk("[]");
        return ghOk(joined.includes("number:$number){headRefOid}") ? HEAD : SNAPSHOT);
      },
    );
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("bypass_rules");
  });

  it("blocks a passing merge route it cannot pin to the validated head", async () => {
    const { result } = await runHandler("gh api -X PUT repos/o/r/pulls/7/merge", () => ghOk(SNAPSHOT));
    const r = result as { block?: boolean; reason?: string } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("cannot be pinned");
  });

});
