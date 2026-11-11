import { describe, expect, it } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import guard, {
  type GuardDeps,
} from "../push-divergence-guard.ts";
import { pushArguments } from "../lib/push-command.ts";

// A fixture that exercises the extension's decision logic without spawning git.
// `runGit` answers from a table keyed by `cwd|argv`, `sendMessage` captures what
// the guard would deliver to the LLM, `writeWarning` captures headless output.

type GitResult = { stdout: string; stderr: string; code: number; killed?: boolean };
type GitKey = string; // `${cwd}|${args.join(" ")}`

interface Captured {
  messages: Array<{ customType: string; content: string; display: boolean }>;
  /** The delivery options the guard chose for each message, in order. */
  deliveries: Array<{ deliverAs: string; triggerTurn: boolean }>;
  headless: string[];
  /** Every git invocation the guard made, as `cwd|argv`, in order. */
  calls: string[];
}

function makeDeps(
  table: Record<GitKey, GitResult>,
  opts: {
    isDirectory?: (path: string) => boolean;
    gitAvailable?: () => boolean;
  } = {},
): { deps: GuardDeps; captured: Captured } {
  const captured: Captured = { messages: [], deliveries: [], headless: [], calls: [] };
  const deps: GuardDeps = {
    runGit: async (cwd, args) => {
      const key = `${cwd}|${args.join(" ")}`;
      captured.calls.push(key);
      return table[key] ?? { stdout: "", stderr: "", code: 1 };
    },
    isDirectory: opts.isDirectory ?? (() => true),
    gitAvailable: opts.gitAvailable ?? (() => true),
    writeWarning: (m) => captured.headless.push(m),
    sendMessage: (message, options) => {
      captured.messages.push(message);
      captured.deliveries.push(options);
    },
  };
  return { deps, captured };
}

/** Wire the guard to a fake pi and hand back its handlers plus the capture. */
function setupGuard(
  table: Record<GitKey, GitResult>,
  opts: Parameters<typeof makeDeps>[1] = {},
): {
  handlers: Map<string, (e: unknown, c: unknown) => Promise<unknown>>;
  captured: Captured;
} {
  const { deps, captured } = makeDeps(table, opts);
  const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
  const pi = {
    on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
      handlers.set(event, handler);
      return () => {};
    },
    sendMessage: () => {},
  } as unknown as ExtensionAPI;
  guard(pi, deps);
  return { handlers, captured };
}

// evaluateBranch is the heavy hitter — it spawns several git calls. It cannot
// be mocked (a module import), so the fixture answers each of those calls from
// a table keyed by `cwd|argv`; the test then observes the extension's
// plumbing: does it call evaluateBranch, format the warning, and deliver it.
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

  // The delivery mode is the difference between a warning the model can still
  // act on and one it only learns about later. While a run is in flight,
  // `steer` with `triggerTurn: true` puts the message in the next provider
  // request of the CURRENT turn, so the model can rebase and push again before
  // it moves on. `followUp` would wait until the agent had nothing left to do,
  // and `triggerTurn: false` would defer the message past the turn boundary.
  it("steers the warning into the current turn while a run is in flight", async () => {
    const cwd = "/repo";
    const { deps, captured } = makeDeps(verdictTable(cwd));
    const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown>>();
    const pi = {
      on(event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) {
        handlers.set(event, handler);
        return () => {};
      },
      sendMessage: () => {},
    } as unknown as ExtensionAPI;
    guard(pi, deps);

    // The SDK documents `signal` as "the current abort signal, or undefined
    // when the agent is not streaming" — this is the streaming case.
    const ctx = {
      cwd,
      hasUI: true,
      signal: new AbortController().signal,
      ui: { notify: () => {} },
    } as unknown as ExtensionContext;

    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );

    expect(captured.deliveries).toEqual([{ deliverAs: "steer", triggerTurn: true }]);
  });

  // An idle `steer` would open a fresh turn to deliver a notice about a push
  // the user ran themselves: tokens spent on a turn nobody asked for. So an
  // idle warning waits for the next user prompt. `nextTurn` is the only
  // `deliverAs` the SDK honours together with `triggerTurn: false` — it is
  // checked first, because a `triggerTurn: false` message is otherwise
  // appended at the end of the turn whatever the mode named.
  it("queues the warning for the next prompt when the agent is idle", async () => {
    const cwd = "/repo";
    const { deps, captured } = makeDeps(verdictTable(cwd));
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
      hasUI: true,
      signal: undefined,
      ui: { notify: () => {} },
    } as unknown as ExtensionContext;

    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );

    expect(captured.deliveries).toEqual([{ deliverAs: "nextTurn", triggerTurn: false }]);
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
    // In headless mode `hasUI` is false, so `ctx.ui.notify` is a no-op and the
    // warning must reach stderr instead — the only surface a CI or `-p` run
    // can see. The LLM still gets its copy through `sendMessage`.
    expect(captured.messages).toHaveLength(1);
    expect(captured.headless).toHaveLength(1);
    expect(captured.headless[0]).toContain("push divergence:");
    expect(captured.headless[0]).toContain("behind origin/main");
  });

  it("dry-runs the push with the command's own arguments, not the default push", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    const noArgsKey = `${cwd}|push --dry-run --porcelain`;
    const argsKey = `${cwd}|push --dry-run --porcelain origin feature`;
    // Only the args-carrying dry run answers. If the guard dropped the
    // command's arguments it would ask the no-args key, get the default
    // failure, and stay silent — so a warning here proves the arguments
    // reached git.
    table[argsKey] = table[noArgsKey]!;
    delete table[noArgsKey];
    const { handlers, captured } = setupGuard(table);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push origin feature" } },
      ctx,
    );

    expect(captured.calls).toContain(argsKey);
    expect(captured.calls).not.toContain(noArgsKey);
    expect(captured.messages).toHaveLength(1);
  });

  it("stays silent when the merge-tree call is killed — a timeout is not a conflict", async () => {
    const cwd = "/repo";
    const table = verdictTable(cwd);
    // A killed `merge-tree` reports code 1 (it died on a signal), the same code
    // a real conflict produces. Without the `killed` check this warns about a
    // conflict that never happened.
    table[`${cwd}|merge-tree --write-tree ${TIP} ${PUSHED}`] = {
      stdout: "",
      stderr: "",
      code: 1,
      killed: true,
    };
    const { handlers, captured } = setupGuard(table);

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push" } },
      ctx,
    );
    expect(captured.messages).toHaveLength(0);
  });

  it("stays silent when the push carries a redirection the guard cannot reproduce", async () => {
    const cwd = "/repo";
    const { handlers, captured } = setupGuard(verdictTable(cwd));

    const ctx = { cwd, hasUI: true, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await handlers.get("tool_call")!(
      { toolName: "bash", input: { command: "git push origin feature > /tmp/push.log" } },
      ctx,
    );
    // `pushArguments` declines a push with a redirection, so no dry run runs
    // and nothing is measured against the wrong push.
    expect(captured.calls.filter((c) => c.includes("push --dry-run"))).toHaveLength(0);
    expect(captured.messages).toHaveLength(0);
  });

  it("warns once at session_start when git is missing, and stays quiet when it is present", async () => {
    const missing = setupGuard({}, { gitAvailable: () => false });
    const present = setupGuard({}, { gitAvailable: () => true });

    const headless = { hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext;
    await missing.handlers.get("session_start")!({}, headless);
    await present.handlers.get("session_start")!({}, headless);

    expect(missing.captured.headless).toHaveLength(1);
    expect(missing.captured.headless[0]).toContain("git");
    expect(present.captured.headless).toHaveLength(0);
  });
});

describe("pushArguments", () => {
  it("returns no arguments for a bare push", () => {
    expect(pushArguments("git push")).toEqual([[]]);
  });

  it("returns the remote and refspec for an explicit push", () => {
    expect(pushArguments("git push origin feature")).toEqual([["origin", "feature"]]);
  });

  it("keeps a quoted argument with a space as one token", () => {
    expect(pushArguments("git push origin 'feature x'")).toEqual([["origin", "feature x"]]);
  });

  it("splits one argument list per push, in order", () => {
    expect(pushArguments("git push origin main; git push upstream dev")).toEqual([
      ["origin", "main"],
      ["upstream", "dev"],
    ]);
  });

  it("does not end the argument list at a quoted separator", () => {
    expect(pushArguments('git push origin "a;b"')).toEqual([["origin", "a;b"]]);
  });

  it("declines a push that carries a redirection", () => {
    expect(pushArguments("git push origin feature > /tmp/push.log")).toEqual([null]);
    expect(pushArguments("git push origin feature 2>&1")).toEqual([null]);
  });

  it("declines a push whose arguments contain a variable expansion", () => {
    expect(pushArguments("git push origin $branch")).toEqual([null]);
    expect(pushArguments("git push origin ${branch}")).toEqual([null]);
    expect(pushArguments('git push origin "$branch"')).toEqual([null]);
  });

  it("declines a push whose arguments contain a glob", () => {
    expect(pushArguments("git push origin feature*")).toEqual([null]);
    expect(pushArguments("git push origin 'feature*'")).toEqual([["origin", "feature*"]]);
  });

  it("declines a push whose arguments contain a command substitution", () => {
    expect(pushArguments("git push origin $(git branch --show-current)")).toEqual([null]);
    expect(pushArguments("git push origin `git branch --show-current`")).toEqual([null]);
  });

  it("does not end the argument list at a separator inside a substitution", () => {
    // The `;` inside `$(printf 'a;b')` is inside the substitution, not a
    // command separator. The whole substitution is one argument span, which
    // contains `$(` and is declined.
    expect(pushArguments("git push origin $(printf 'a;b')")).toEqual([null]);
  });

  it("declines a push with a behavior-changing git global option", () => {
    expect(pushArguments("git -c remote.pushDefault=upstream push")).toEqual([null]);
    expect(pushArguments("git --exec-path=/tmp push")).toEqual([null]);
    expect(pushArguments("git --config-env=remote.pushDefault=FOO push")).toEqual([null]);
  });

  it("does not decline a push with a single-quoted literal substitution", () => {
    // `'$(literal)'` is a literal refspec, not a command substitution. The
    // guard must not decline it.
    expect(pushArguments("git push origin '$(literal)'")).toEqual([["origin", "$(literal)"]]);
  });

  it("does not decline a push with a harmless global option", () => {
    expect(pushArguments("git --no-pager push origin feature")).toEqual([["origin", "feature"]]);
  });
});
