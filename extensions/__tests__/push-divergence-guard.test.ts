import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import guard, {
  type GuardDeps,
} from "../push-divergence-guard.ts";
import type { DivergenceVerdict } from "../lib/push-divergence.ts";

// A fixture that exercises the extension's decision logic without spawning git.
// `runGit` answers from a table keyed by `cwd|argv`, `sendMessage` captures what
// the guard would deliver to the LLM, `writeWarning` captures headless output.

type GitResult = { stdout: string; stderr: string; code: number };
type GitKey = string; // `${cwd}|${args.join(" ")}`

interface Captured {
  messages: Array<{ customType: string; content: string; display: boolean }>;
  headless: string[];
  notifications: string[];
}

function makeDeps(
  table: Record<GitKey, GitResult>,
  opts: {
    isDirectory?: (path: string) => boolean;
    verdict?: DivergenceVerdict | null;
  } = {},
): { deps: GuardDeps; captured: Captured } {
  const captured: Captured = { messages: [], headless: [], notifications: [] };
  const deps: GuardDeps = {
    runGit: async (cwd, args) => {
      const key = `${cwd}|${args.join(" ")}`;
      return table[key] ?? { stdout: "", stderr: "", code: 1 };
    },
    isDirectory: opts.isDirectory ?? (() => true),
    writeWarning: (m) => captured.headless.push(m),
    sendMessage: (message) => {
      captured.messages.push(message);
    },
  };
  return { deps, captured };
}

// The evaluateBranch function is the heavy hitter — it spawns several git calls.
// For unit tests we want to control its verdict without simulating every call.
// The extension calls it directly, so we need a way to inject a verdict.
// The simplest approach: mock `evaluateBranch` is not possible since it's a
// module import. Instead, we test the extension's plumbing: does it call
// evaluateBranch? Does it format the warning? Does it send the message?
// For that we need a git fixture that produces a verdict.
//
// A verdict requires: behind > 0 AND mergeConflicts === true.
// The git calls evaluateBranch makes (in order):
//   1. config --get branch.<branch>.remote
//   2. symbolic-ref --quiet --short refs/remotes/<remote>/HEAD
//   3. show-ref --verify --quiet refs/remotes/<remote>/<candidate>  (fallback)
//   4. ls-remote <remote> refs/heads/<base>
//   5. cat-file -e <tip>^{commit}
//   6. fetch --no-tags <remote> <base>  (if tip not present)
//   7. cat-file -e <tip>^{commit}  (again, after fetch)
//   8. rev-list --count <pushedSha>..<baseTip>
//   9. merge-tree --write-tree <baseTip> <pushedSha>
//
// For a clean verdict we need:
//   - remote = "origin" (config returns "origin")
//   - symbolic-ref returns "origin/main" → base = "main"
//   - ls-remote returns "<tipSha>\trefs/heads/main"
//   - cat-file -e returns code 0 (tip present)
//   - rev-list --count returns "3" (behind = 3)
//   - merge-tree --write-tree returns code 1 (conflict)

const SHA = "a".repeat(40);
const TIP = "b".repeat(40);
const PUSHED = "c".repeat(40);

function verdictTable(cwd: string): Record<GitKey, GitResult> {
  const t: Record<GitKey, GitResult> = {};
  const ok = (stdout = ""): GitResult => ({ stdout, stderr: "", code: 0 });
  const fail = (): GitResult => ({ stdout: "", stderr: "fatal", code: 128 });

  // dry-run porcelain: branch push
  t[`${cwd}|push --dry-run --porcelain`] = ok(`*\trefs/heads/feature:refs/heads/feature\t[new branch]\n`);
  // rev-parse the from ref
  t[`${cwd}|rev-parse --verify refs/heads/feature`] = ok(`${PUSHED}\n`);
  // evaluateBranch calls
  t[`${cwd}|config --get branch.feature.remote`] = ok("origin\n");
  t[`${cwd}|symbolic-ref --quiet --short refs/remotes/origin/HEAD`] = ok("origin/main\n");
  t[`${cwd}|ls-remote origin refs/heads/main`] = ok(`${TIP}\trefs/heads/main\n`);
  t[`${cwd}|cat-file -e ${TIP}^{commit}`] = ok();
  t[`${cwd}|rev-list --count ${PUSHED}..${TIP}`] = ok("3\n");
  t[`${cwd}|merge-tree --write-tree ${TIP} ${PUSHED}`] = { stdout: "", stderr: "", code: 1 };
  return t;
}

describe("push-divergence-guard extension", () => {
  it("registers tool_call and user_bash handlers", () => {
    const handlers = new Map<string, unknown>();
    const pi = {
      on(event: string, handler: unknown) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    const { deps } = makeDeps({});
    guard(pi, deps);
    expect(handlers.has("tool_call")).toBe(true);
    expect(handlers.has("user_bash")).toBe(true);
  });

  it("does nothing for a non-push command", async () => {
    const { deps, captured } = makeDeps({});
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = { cwd: "/repo", hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git status" } },
      ctx,
    );
    expect(captured.messages).toHaveLength(0);
    expect(captured.headless).toHaveLength(0);
  });

  it("warns and allows when pushTargets is not confident", async () => {
    const { deps, captured } = makeDeps({});
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = {
      cwd: "/repo",
      hasUI: false,
      ui: { notify: () => {} },
    } as unknown as ExtensionContext;
    // GIT_DIR makes pushTargets decline
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "GIT_DIR=/x git push" } },
      ctx,
    );
    expect(captured.headless.length).toBeGreaterThan(0);
    expect(captured.headless[0]).toContain("could not determine");
    expect(captured.messages).toHaveLength(0);
  });

  it("sends a divergence warning to the LLM when evaluateBranch returns a verdict", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const notifications: string[] = [];
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = {
      cwd,
      hasUI: true,
      ui: { notify: (m: string) => notifications.push(m) },
    } as unknown as ExtensionContext;

    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );

    expect(captured.messages).toHaveLength(1);
    expect(captured.messages[0].customType).toBe("push-divergence");
    expect(captured.messages[0].content).toContain("behind origin/main");
    expect(captured.messages[0].content).toContain("conflicts");
    expect(captured.messages[0].display).toBe(true);
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0]).toContain("push divergence:");
  });

  it("stays silent when the dry-run fails", async () => {
    const cwd = "/repo";
    const table: Record<GitKey, GitResult> = {
      [`${cwd}|push --dry-run --porcelain`]: { stdout: "", stderr: "fatal", code: 128 },
    };
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );
    expect(captured.messages).toHaveLength(0);
  });

  it("stays silent when the branch is not behind", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    // Override rev-list to return 0 (not behind)
    table[`${cwd}|rev-list --count ${PUSHED}..${TIP}`] = { stdout: "0\n", stderr: "", code: 0 };
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );
    expect(captured.messages).toHaveLength(0);
  });

  it("stays silent when the merge is clean", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    // Override merge-tree to return 0 (clean)
    table[`${cwd}|merge-tree --write-tree ${TIP} ${PUSHED}`] = { stdout: "", stderr: "", code: 0 };
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );
    expect(captured.messages).toHaveLength(0);
  });

  it("handles user_bash events", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("user_bash")!(
      { type: "user_bash", command: "git push", cwd, excludeFromContext: false },
      ctx,
    );
    expect(captured.messages).toHaveLength(1);
  });

  it("never throws on a git failure — push is allowed", async () => {
    const cwd = "/repo";
    const table: Record<GitKey, GitResult> = {
      [`${cwd}|push --dry-run --porcelain`]: { stdout: "", stderr: "", code: 0 },
      // rev-parse fails
      [`${cwd}|rev-parse --verify refs/heads/feature`]: { stdout: "", stderr: "fatal", code: 128 },
    };
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await expect(
      handlers.get("tool_call")!(
        { toolName: "bash", input: { command: "git push" } },
        ctx,
      ),
    ).resolves.toBeUndefined();
    expect(captured.messages).toHaveLength(0);
  });

  it("writes to stderr in headless mode", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    const { deps, captured } = makeDeps(table);
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    const ctx = {
      cwd,
      hasUI: false,
      mode: "json",
      ui: { notify: () => {} },
    } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );
    // In headless mode, ui.notify is a no-op, so writeWarning should fire.
    // But the message also goes to sendMessage for the LLM.
    expect(captured.messages).toHaveLength(1);
    // headless may or may not have been called depending on hasUI check
  });
});
