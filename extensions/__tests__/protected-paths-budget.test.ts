import { afterEach, describe, expect, it } from "bun:test";
import protectedPaths, { resetRateState } from "../protected-paths.ts";
import { denialOp, type DenialOp } from "../lib/denial-budget.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** Register the extension against a fake pi and return its tool_call handler. */
function setup(): Handler {
  const handlers: Handler[] = [];
  const pi = {
    on: (name: string, fn: Handler) => {
      if (name === "tool_call") handlers.push(fn);
    },
  };
  protectedPaths(pi as never);
  return handlers[0];
}

const CTX = { cwd: "[REDACTED-HOME]", hasUI: false };
const bash = (command: string) => ({ toolName: "bash", input: { command } });

const READ_A = "cat ~/.grok/config.toml";
const READ_B = "cat ~/.grok/auth.json";
const WRITE_A = "rm ~/.grok/config.toml";

const ENV_KEYS = [
  "PI_PROTECTED_PATHS_WINDOW_MS",
  "PI_PROTECTED_PATHS_READ_LIMIT",
  "PI_PROTECTED_PATHS_WRITE_LIMIT",
  "PI_PROTECTED_PATHS_TOTAL_LIMIT",
  "PI_PROTECTED_PATHS_NO_TERMINATE",
] as const;

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  resetRateState();
});

describe("protected-paths: windowed read budget", () => {
  it("terminates once the read budget is exceeded", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "3";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const call = setup();
    let last: { terminate?: boolean } | undefined;
    for (let i = 0; i < 4; i++) last = (await call(bash(READ_A), CTX)) as { terminate?: boolean };
    expect(last?.terminate).toBe(true);
  });

  it("does not terminate while the budget holds", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "3";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const call = setup();
    let last: { terminate?: boolean } | undefined;
    for (let i = 0; i < 3; i++) last = (await call(bash(READ_A), CTX)) as { terminate?: boolean };
    expect(last?.terminate).toBeUndefined();
  });
});

describe("protected-paths: windowed write budget", () => {
  it("counts writes on their own budget", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "10";
    process.env.PI_PROTECTED_PATHS_WRITE_LIMIT = "2";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const call = setup();
    let last: { terminate?: boolean } | undefined;
    for (let i = 0; i < 3; i++) last = (await call(bash(WRITE_A), CTX)) as { terminate?: boolean };
    expect(last?.terminate).toBe(true);
  });

  it("reads and writes do not share one budget", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "2";
    process.env.PI_PROTECTED_PATHS_WRITE_LIMIT = "2";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const call = setup();
    let last: { terminate?: boolean } | undefined;
    for (let i = 0; i < 2; i++) last = (await call(bash(READ_A), CTX)) as { terminate?: boolean };
    expect(last?.terminate).toBeUndefined();
  });
});

describe("protected-paths: global cap across targets", () => {
  it("terminates when rotating targets exceed the total cap", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "100";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "4";
    const call = setup();
    let last: { terminate?: boolean } | undefined;
    // The cap allows four denials; the fifth exceeds it.
    for (let i = 0; i < 5; i++) {
      last = (await call(bash(i % 2 === 0 ? READ_A : READ_B), CTX)) as { terminate?: boolean };
    }
    expect(last?.terminate).toBe(true);
  });

  it("keeps the global cap on the denial that exceeds it", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "100";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "2";
    const call = setup();
    const first = (await call(bash(READ_A), CTX)) as { terminate?: boolean } | undefined;
    const second = (await call(bash(READ_B), CTX)) as { terminate?: boolean } | undefined;
    // The cap allows two denials; the third exceeds it.
    expect(first?.terminate).toBeUndefined();
    expect(second?.terminate).toBeUndefined();
    const third = (await call(bash(READ_A), CTX)) as { terminate?: boolean } | undefined;
    expect(third?.terminate).toBe(true);
  });
});

describe("protected-paths: bash operation classification", () => {
  const cases: [DenialOp, string][] = [
    ["read", "cat ~/.grok/config.toml"],
    ["read", "grep -r secret ~/.grok"],
    ["write", "cat ~/.grok/config.toml > /tmp/out"],
    ["write", "cat ~/.grok/config.toml>/tmp/out"],
    ["write", "cat ~/.grok/config.toml>>/tmp/out"],
    ["write", "echo x | tee ~/.grok/config.toml"],
    ["write", "git commit -m x ~/.grok/config.toml"],
    ["write", "git -C /tmp/repo commit -m x ~/.grok/config.toml"],
    ["write", "sh -c 'cat ~/.grok/config.toml'"],
    ["write", "find . -exec cat {} ; ~/.grok/config.toml"],
    ["write", "xargs cat < ~/.grok/config.toml"],
  ];

  it("classifies bash commands by what they do", () => {
    for (const [expected, command] of cases) {
      expect(denialOp({ toolName: "bash", input: { command } })).toBe(expected);
    }
  });

  it("routes a redirect to the write budget, not the read budget", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "100";
    process.env.PI_PROTECTED_PATHS_WRITE_LIMIT = "1";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const call = setup();
    const command = "cat ~/.grok/config.toml > /tmp/out";
    const first = (await call(bash(command), CTX)) as { terminate?: boolean } | undefined;
    const second = (await call(bash(command), CTX)) as { terminate?: boolean } | undefined;
    expect(first?.terminate).toBeUndefined();
    expect(second?.terminate).toBe(true);
  });
});

describe("protected-paths: window refill", () => {
  it("forgets denials once the window has passed", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "2";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    process.env.PI_PROTECTED_PATHS_WINDOW_MS = "50";
    const call = setup();
    let last: { terminate?: boolean } | undefined;
    for (let i = 0; i < 2; i++) last = (await call(bash(READ_A), CTX)) as { terminate?: boolean };
    expect(last?.terminate).toBeUndefined();
    await Bun.sleep(80);
    last = (await call(bash(READ_A), CTX)) as { terminate?: boolean };
    expect(last?.terminate).toBeUndefined();
  });
});

describe("protected-paths: no-terminate mode", () => {
  it("blocks without terminating when PI_PROTECTED_PATHS_NO_TERMINATE=1", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "1";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "1";
    process.env.PI_PROTECTED_PATHS_NO_TERMINATE = "1";
    const call = setup();
    let last: { block?: boolean; terminate?: boolean } | undefined;
    for (let i = 0; i < 5; i++) last = (await call(bash(READ_A), CTX)) as { block?: boolean; terminate?: boolean };
    expect(last?.block).toBe(true);
    expect(last?.terminate).toBeUndefined();
  });
});
