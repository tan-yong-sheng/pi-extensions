import { describe, expect, it } from "bun:test";
import prCiNotice, {
  ciNotice,
  isPrCreate,
  isPush,
  prFromCreateOutput,
  pushedCheckout,
  pushedPr,
} from "../pr-ci-notice.ts";

const OPEN_PR = JSON.stringify({
  number: 232,
  state: "OPEN",
  url: "https://github.com/tan-yong-sheng/pi-extensions/pull/232",
});

function bashResult(command: string, output: string, exitCode = 0) {
  return {
    toolCallId: "tc1",
    toolName: "bash",
    input: { command },
    content: [{ type: "text", text: output }],
    structuredContent: { exit_code: exitCode },
    isError: exitCode !== 0,
    details: undefined,
  };
}

function fakePi() {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const pi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
      handlers[name] = fn;
      return () => {};
    },
  };
  return { pi, handlers };
}

describe("push/create detection", () => {
  it("treats a real push as a CI trigger", () => {
    expect(isPush("git push -u origin feat/x")).toBe(true);
    expect(isPush("git push")).toBe(true);
    expect(isPush("git -C /repo push origin main")).toBe(true);
  });

  it("ignores dry runs, deletes, and non-push commands", () => {
    expect(isPush("git push --dry-run")).toBe(false);
    expect(isPush("git push -n origin main")).toBe(false);
    expect(isPush("git push --delete origin feat/x")).toBe(false);
    expect(isPush("git push -d origin feat/x")).toBe(false);
    expect(isPush("git log --oneline")).toBe(false);
  });

  it("finds gh pr create", () => {
    expect(isPrCreate("gh pr create --fill --base main")).toBe(true);
    expect(isPrCreate("gh pr view 3")).toBe(false);
  });
});

describe("prFromCreateOutput", () => {
  it("reads number and slug from the printed URL", () => {
    expect(
      prFromCreateOutput("https://github.com/tan-yong-sheng/pi-extensions/pull/232\n"),
    ).toEqual({ number: 232, slug: "tan-yong-sheng/pi-extensions" });
  });

  it("returns nothing when the output has no PR URL", () => {
    expect(prFromCreateOutput("Creating pull request...")).toBeUndefined();
  });

  it("keeps a non-github.com host for the wait command", () => {
    expect(prFromCreateOutput("https://ghe.example.com/acme/widgets/pull/7\n")).toEqual({
      number: 7,
      slug: "acme/widgets",
      host: "ghe.example.com",
    });
  });
});

describe("ciNotice", () => {
  it("names the exact wait command, with repo and PR number", () => {
    const note = ciNotice({ number: 232, slug: "o/r" }, "push");
    expect(note).toContain("PR #232 (o/r)");
    // Env-independent: the command is plain `gh pr checks --watch`.
    expect(note).toContain("gh pr checks 232 --repo github.com/o/r --watch");
    expect(note).toContain("--repo github.com/o/r");
    expect(note).toContain("do not poll");
  });

  it("prefixes the repo with a non-github.com host", () => {
    const note = ciNotice({ number: 7, slug: "acme/widgets", host: "ghe.example.com" }, "create");
    expect(note).toContain("PR #7 (acme/widgets)");
    expect(note).toContain("gh pr checks 7 --repo ghe.example.com/acme/widgets --watch");
  });
});

describe("pushedCheckout", () => {
  it("returns the -C directory a push targets", () => {
    expect(pushedCheckout("git -C /repo push origin main")).toBe("/repo");
    expect(pushedCheckout("git -C /repo -C /other push")).toBe("/other");
    expect(pushedCheckout("git push origin main")).toBeUndefined();
  });
});

describe("pushedPr", () => {
  it("returns the open PR for the branch", async () => {
    const pr = await pushedPr("/repo", async () => ({ ok: true, stdout: OPEN_PR, stderr: "" }));
    expect(pr).toEqual({ number: 232, slug: "tan-yong-sheng/pi-extensions" });
  });

  it("is silent when gh fails or no PR is open", async () => {
    expect(await pushedPr("/repo", async () => ({ ok: false, stdout: "", stderr: "no PR" }))).toBeUndefined();
    const merged = OPEN_PR.replace('"OPEN"', '"MERGED"');
    expect(await pushedPr("/repo", async () => ({ ok: true, stdout: merged, stderr: "" }))).toBeUndefined();
  });

  it("keeps a non-github.com host from the PR url", async () => {
    const ghe = JSON.stringify({
      number: 7,
      state: "OPEN",
      url: "https://ghe.example.com/acme/widgets/pull/7",
    });
    const pr = await pushedPr("/repo", async () => ({ ok: true, stdout: ghe, stderr: "" }));
    expect(pr).toEqual({ number: 7, slug: "acme/widgets", host: "ghe.example.com" });
  });
});

describe("pr-ci-notice tool_result hook", () => {
  it("appends the wait command after a successful push with an open PR", async () => {
    const { pi, handlers } = fakePi();
    prCiNotice(pi as never, async () => ({ ok: true, stdout: OPEN_PR, stderr: "" }));
    const event = bashResult("git push origin feat/x", "To github.com:o/r.git\n   abc..def  feat/x -> feat/x");
    const out = (await handlers.tool_result(event, { cwd: "/repo" })) as {
      content: { type: string; text: string }[];
      structuredContent?: unknown;
    };
    expect(out.content).toHaveLength(2);
    expect(out.content[1].text).toContain("PR #232");
    expect(out.content[1].text).toContain("gh pr checks 232 --repo github.com/tan-yong-sheng/pi-extensions --watch");
    expect(out.structuredContent).toEqual({ exit_code: 0 });
  });

  it("looks the pushed PR up in the -C checkout, not the session cwd", async () => {
    // `git -C /worktree push` must ask gh in /worktree: asking in the session's
    // cwd names that checkout's PR for the same branch name.
    const { pi, handlers } = fakePi();
    const cwds: string[] = [];
    prCiNotice(pi as never, async (_args, cwd) => {
      cwds.push(cwd);
      return { ok: true, stdout: OPEN_PR, stderr: "" };
    });
    await handlers.tool_result(bashResult("git -C /worktree push origin feat/x", "pushed"), { cwd: "/repo" });

    expect(cwds).toEqual(["/worktree"]);
  });

  it("stays silent on a failed push, a dry run, and a push without a PR", async () => {
    const { pi, handlers } = fakePi();
    let ghCalls = 0;
    prCiNotice(pi as never, async () => {
      ghCalls += 1;
      return { ok: false, stdout: "", stderr: "no pull requests found" };
    });
    expect(await handlers.tool_result(bashResult("git push", "", 1), { cwd: "/repo" })).toBeUndefined();
    expect(await handlers.tool_result(bashResult("git push --dry-run", ""), { cwd: "/repo" })).toBeUndefined();
    expect(await handlers.tool_result(bashResult("git push", "ok"), { cwd: "/repo" })).toBeUndefined();
    expect(ghCalls).toBe(1);
  });

  it("names the PR from `gh pr create` output without calling gh", async () => {
    const { pi, handlers } = fakePi();
    let ghCalls = 0;
    prCiNotice(pi as never, async () => {
      ghCalls += 1;
      return { ok: true, stdout: OPEN_PR, stderr: "" };
    });
    const event = bashResult(
      "gh pr create --fill",
      "https://github.com/tan-yong-sheng/pi-extensions/pull/232",
    );
    const out = (await handlers.tool_result(event, { cwd: "/repo" })) as { content: { text: string }[] };
    expect(out.content[1].text).toContain("PR #232");
    expect(ghCalls).toBe(0);
  });

  it("does not double up when the command already waits for the checks", async () => {
    const { pi, handlers } = fakePi();
    prCiNotice(pi as never, async () => ({ ok: true, stdout: OPEN_PR, stderr: "" }));
    const event = bashResult("git push && gh pr checks 232 --watch", "ok");
    expect(await handlers.tool_result(event, { cwd: "/repo" })).toBeUndefined();
  });

  it("ignores non-bash results", async () => {
    const { pi, handlers } = fakePi();
    prCiNotice(pi as never, async () => ({ ok: true, stdout: OPEN_PR, stderr: "" }));
    const event = { ...bashResult("git push", "ok"), toolName: "read" };
    expect(await handlers.tool_result(event, { cwd: "/repo" })).toBeUndefined();
  });
});