import { describe, expect, it } from "bun:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PushTarget } from "./push-command.ts";
import {
  createWarner,
  unresolvableTargetWarning,
  type SendMessage,
} from "./push-guard-warnings.ts";

const PREFIX = "test guard:";

function ctx(overrides: Record<string, unknown> = {}): ExtensionContext {
  return {
    cwd: "/repo",
    hasUI: true,
    signal: undefined,
    ui: { notify: () => {} },
    ...overrides,
  } as unknown as ExtensionContext;
}

function target(overrides: Partial<PushTarget> = {}): PushTarget {
  return { cwd: "/repo", confident: true, dependsOn: [], ...overrides };
}

describe("createWarner", () => {
  it("warns through the TUI when the mode has one", () => {
    const notifications: Array<{ message: string; level: string }> = [];
    const headless: string[] = [];
    const { warn } = createWarner(
      { writeWarning: (m) => headless.push(m), sendMessage: () => {} },
      "test",
    );
    warn(
      ctx({ ui: { notify: (m: string, level: string) => notifications.push({ message: m, level }) } }),
      "hello",
    );
    expect(notifications).toEqual([{ message: "hello", level: "warning" }]);
    expect(headless).toEqual([]);
  });

  it("warns through stderr when the mode has no UI", () => {
    const notifications: string[] = [];
    const headless: string[] = [];
    const { warn } = createWarner(
      { writeWarning: (m) => headless.push(m), sendMessage: () => {} },
      "test",
    );
    warn(ctx({ hasUI: false, ui: { notify: (m: string) => notifications.push(m) } }), "hello");
    expect(headless).toEqual(["hello"]);
    expect(notifications).toEqual([]);
  });

  // A reporting failure must never become the reason a push fails: a
  // `tool_call` handler that throws blocks the tool.
  it("swallows a throwing TUI sink", () => {
    const { warn } = createWarner(
      { writeWarning: () => {}, sendMessage: () => {} },
      "test",
    );
    expect(() =>
      warn(ctx({ ui: { notify: () => { throw new Error("EPIPE"); } } }), "hello"),
    ).not.toThrow();
  });

  it("swallows a throwing stderr sink", () => {
    const { warn } = createWarner(
      { writeWarning: () => { throw new Error("EPIPE"); }, sendMessage: () => {} },
      "test",
    );
    expect(() => warn(ctx({ hasUI: false }), "hello")).not.toThrow();
  });

  // The delivery mode decides whether the model sees the warning in the turn
  // the push happened in. `ctx.signal` is the SDK's streaming discriminator.
  it("steers into the current turn while a run is in flight", () => {
    const deliveries: Array<{ deliverAs: string; triggerTurn: boolean }> = [];
    const sendMessage: SendMessage = (_message, options) => {
      deliveries.push(options);
    };
    const { warnLLM } = createWarner({ writeWarning: () => {}, sendMessage }, "pr-size");
    warnLLM(ctx({ signal: new AbortController().signal }), "notice");
    expect(deliveries).toEqual([{ deliverAs: "steer", triggerTurn: true }]);
  });

  it("queues for the next prompt when the agent is idle", () => {
    const deliveries: Array<{ deliverAs: string; triggerTurn: boolean }> = [];
    const sendMessage: SendMessage = (_message, options) => {
      deliveries.push(options);
    };
    const { warnLLM } = createWarner({ writeWarning: () => {}, sendMessage }, "pr-size");
    warnLLM(ctx({ signal: undefined }), "notice");
    expect(deliveries).toEqual([{ deliverAs: "nextTurn", triggerTurn: false }]);
  });

  it("tags the model's copy with the guard's customType", () => {
    const messages: Array<{ customType: string; content: string; display: boolean }> = [];
    const sendMessage: SendMessage = (message) => {
      messages.push(message);
    };
    const { warnLLM } = createWarner({ writeWarning: () => {}, sendMessage }, "push-divergence");
    warnLLM(ctx(), "notice");
    expect(messages).toEqual([{ customType: "push-divergence", content: "notice", display: true }]);
  });

  it("swallows a throwing sendMessage", () => {
    const sendMessage: SendMessage = () => {
      throw new Error("sendMessage exploded");
    };
    const { warnLLM } = createWarner({ writeWarning: () => {}, sendMessage }, "pr-size");
    expect(() => warnLLM(ctx(), "notice")).not.toThrow();
  });
});

describe("unresolvableTargetWarning", () => {
  const isDirectory = (path: string) => path !== "/missing";

  it("returns null for a confident target whose directories exist", () => {
    expect(unresolvableTargetWarning(PREFIX, target({ dependsOn: ["/repo"] }), isDirectory)).toBeNull();
  });

  it("reports an unconfident target", () => {
    const message = unresolvableTargetWarning(PREFIX, target({ confident: false }), isDirectory);
    expect(message).toContain(`${PREFIX} could not determine which repository this push targets from the command`);
    expect(message).toContain("push is allowed.");
  });

  it("reports a dependency that is not a directory", () => {
    const message = unresolvableTargetWarning(PREFIX, target({ dependsOn: ["/missing"] }), isDirectory);
    expect(message).toContain("/missing is not a directory");
  });

  it("reports a target cwd that is not a directory", () => {
    const message = unresolvableTargetWarning(PREFIX, target({ cwd: "/missing" }), isDirectory);
    expect(message).toContain("/missing is not a directory");
  });

  // A dependency that is missing is reported before the cwd, so the caller
  // learns which directory the shell could not have entered.
  it("prefers the dependency over the cwd", () => {
    const message = unresolvableTargetWarning(
      PREFIX,
      target({ cwd: "/missing", dependsOn: ["/also-missing"] }),
      (path) => path !== "/missing" && path !== "/also-missing",
    );
    expect(message).toContain("/also-missing is not a directory");
    expect(message).not.toContain("/missing is not a directory");
  });
});
