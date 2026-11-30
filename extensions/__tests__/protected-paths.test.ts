import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import protectedPaths, { resetRateState } from "../protected-paths.ts";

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

const RATE_ENV_KEYS = [
  "PI_PROTECTED_PATHS_WINDOW_MS",
  "PI_PROTECTED_PATHS_READ_LIMIT",
  "PI_PROTECTED_PATHS_WRITE_LIMIT",
  "PI_PROTECTED_PATHS_TOTAL_LIMIT",
  "PI_PROTECTED_PATHS_NO_TERMINATE",
] as const;

afterEach(() => {
  for (const key of RATE_ENV_KEYS) delete process.env[key];
  resetRateState();
});

function bash(command: string) {
  return { toolName: "bash", input: { command } };
}

describe("protected-paths: $HOME env expansion (#167)", () => {
  const call = setup();

  it("blocks $HOME path into a protected dir", async () => {
    const r = (await call(bash("cat $HOME/.config/magpie/sync.json"), CTX)) as {
      block?: boolean;
      reason?: string;
    } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("denied by protected-paths");
  });

  it("blocks ${HOME} brace form", async () => {
    const r = (await call(bash("cat ${HOME}/.config/magpie/sync.json"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks $XDG_CONFIG_HOME form", async () => {
    const r = (await call(bash("cat $XDG_CONFIG_HOME/magpie/sync.json"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks $USERPROFILE form", async () => {
    const r = (await call(bash("cat $USERPROFILE/.config/magpie/sync.json"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("still skips an unknown $VAR (documented ceiling)", async () => {
    const r = await call(bash("cat $SOME_UNKNOWN_VAR/.config/magpie/sync.json"), CTX);
    expect(r).toBeUndefined();
  });
});

describe("protected-paths: new DENY entries (#167)", () => {
  const call = setup();

  it("blocks ~/.config/google-chrome", async () => {
    const r = (await call(bash("cat ~/.config/google-chrome/Default/Cookies"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks ~/.config/kimchi", async () => {
    const r = (await call(bash("cat ~/.config/kimchi/config.json"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks ~/.config/nono", async () => {
    const r = (await call(bash("cat ~/.config/nono/profiles.json"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks guardrails.json and .guardrails-loaded", async () => {
    const a = (await call(bash("cat ~/.pi/agent/extensions/guardrails.json"), CTX)) as {
      block?: boolean;
    } | undefined;
    const b = (await call(bash("cat ~/.pi/agent/extensions/.guardrails-loaded"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(a?.block).toBe(true);
    expect(b?.block).toBe(true);
  });
});

describe("protected-paths: sliding-window denial counter (#294)", () => {
  const call = setup();
  const target = "cat ~/.grok/config.toml";

  it("keeps the model-visible reason generic while tracking protected access", async () => {
    const r = (await call(bash(target), CTX)) as {
      block?: boolean;
      reason?: string;
      terminate?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
    expect(r?.reason).toContain("denied by protected-paths");
    // No budget, counter or escalation state may reach the model.
    expect(r?.reason).not.toContain("[attempt");
    expect(r?.reason).not.toMatch(/\d+\/\d+/);
    expect(r?.terminate).toBeUndefined();
  });

  it("terminates only once the read budget is exceeded", async () => {
    let last: { block?: boolean; terminate?: boolean } | undefined;
    for (let i = 0; i < 21; i++) {
      last = (await call(bash(target), CTX)) as { block?: boolean; terminate?: boolean } | undefined;
    }
    expect(last?.block).toBe(true);
    expect(last?.terminate).toBe(true);
  });
});

describe("protected-paths: allows unprotected commands", () => {
  it("returns undefined for an allowed command", async () => {
    const call = setup();
    const r = await call(bash("ls /tmp"), CTX);
    expect(r).toBeUndefined();
  });
});

describe("protected-paths: PR #202 review fixes", () => {
  it("blocks --opt=$HOME/... option values", async () => {
    const call = setup();
    const r = (await call(bash("grep --file=$HOME/.config/magpie/sync.json /etc/hosts"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks --opt=${HOME}/... brace form", async () => {
    const call = setup();
    const r = (await call(bash("cat --file=${HOME}/.aws/credentials"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("still allows --opt=$UNKNOWN/... (documented ceiling)", async () => {
    const call = setup();
    const r = await call(bash("cat --file=$SOME_UNKNOWN_VAR/.aws/credentials"), CTX);
    expect(r).toBeUndefined();
  });

  it("resolves XDG_CONFIG_HOME from the live environment", async () => {
    const call = setup();
    const prev = process.env.XDG_CONFIG_HOME;
    // A relocated config dir: the protected hosts.yml lives under it. Derive
    // from homedir() so the test holds on CI where HOME differs.
    process.env.XDG_CONFIG_HOME = join(homedir(), ".config/gh");
    try {
      const r = (await call(bash("cat $XDG_CONFIG_HOME/hosts.yml"), CTX)) as {
        block?: boolean;
      } | undefined;
      expect(r?.block).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
    }
  });

  it("shares the denial budget across spellings of the same file", async () => {
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "1";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const call = setup();
    const r1 = (await call(bash("cat ~/.docker/config.json"), CTX)) as {
      block?: boolean;
      terminate?: boolean;
    } | undefined;
    expect(r1?.block).toBe(true);
    expect(r1?.terminate).toBeUndefined();
    // Same canonical file via $HOME expansion - one budget, not two, so the
    // second spelling exceeds the shared limit and terminates.
    const r2 = (await call(bash("cat $HOME/.docker/config.json"), CTX)) as {
      block?: boolean;
      terminate?: boolean;
    } | undefined;
    expect(r2?.block).toBe(true);
    expect(r2?.terminate).toBe(true);
  });

  it("resets the denial budget on session_start", async () => {
    const handlers: Handler[] = [];
    const sessionHandlers: Handler[] = [];
    const pi = {
      on: (name: string, fn: Handler) => {
        if (name === "tool_call") handlers.push(fn);
        if (name === "session_start") sessionHandlers.push(fn);
      },
    };
    protectedPaths(pi as never);
    const call = handlers[0];
    const sessionStart = sessionHandlers[0];
    expect(sessionStart).toBeDefined();

    const target = "cat ~/.kube/config";
    process.env.PI_PROTECTED_PATHS_READ_LIMIT = "1";
    process.env.PI_PROTECTED_PATHS_TOTAL_LIMIT = "100";
    const r1 = (await call(bash(target), CTX)) as { block?: boolean } | undefined;
    expect(r1?.block).toBe(true);
    await sessionStart?.({}, CTX);
    // A fresh session starts with a clean budget: no termination yet, even
    // though the same target was already denied once in the old session.
    const r2 = (await call(bash(target), CTX)) as { terminate?: boolean } | undefined;
    expect(r2?.terminate).toBeUndefined();
  });
});

describe("protected-paths: NAME=value operand values (#167)", () => {
  it("blocks dd of=<protected> write primitive", async () => {
    const call = setup();
    const r = (await call(bash("dd if=/tmp/x of=~/.aws/credentials"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks dd if=<protected> read primitive", async () => {
    const call = setup();
    const r = (await call(bash("dd if=~/.config/magpie/sync.json of=/tmp/x"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks an env assignment holding a protected path", async () => {
    const call = setup();
    const r = (await call(bash("OUT=~/.config/magpie/sync.json cat $OUT"), CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("still allows ordinary NAME=value assignments", async () => {
    const call = setup();
    const r = await call(bash("FOO=bar NODE_ENV=production dd if=/tmp/x of=/tmp/y"), CTX);
    expect(r).toBeUndefined();
  });
});

describe("protected-paths: /proc/self magic links (#167 vector #3)", () => {
  const HOME_CTX = { cwd: homedir(), hasUI: false };

  it("blocks /proc/self/cwd/<protected>", async () => {
    const call = setup();
    const r = (await call(bash("cat /proc/self/cwd/.config/magpie/sync.json"), HOME_CTX)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });

  it("blocks /proc/self/root/<home path>", async () => {
    const call = setup();
    const r = (await call(
      bash(`cat /proc/self/root${join(homedir(), "/.config/magpie/sync.json")}`),
      CTX,
    )) as { block?: boolean } | undefined;
    expect(r?.block).toBe(true);
  });

  it("resolves /proc/self/cwd/.. against the command cwd (escapes home)", async () => {
    const call = setup();
    const r = await call(bash("cat /proc/self/cwd/../.config/magpie/sync.json"), HOME_CTX);
    expect(r).toBeUndefined();
  });
});

describe("protected-paths: /proc/self/cwd/.. ordering (PR #281 review)", () => {
  it("blocks /proc/self/cwd/.. when parent-of-cwd lands on a protected path", async () => {
    const call = setup();
    // cwd = ~/proj → /proc/self/cwd/../.config/magpie = ~/.config/magpie.
    // resolve() must NOT collapse `cwd/..` lexically against /proc/self first.
    const ctx = { cwd: join(homedir(), "proj"), hasUI: false };
    const r = (await call(bash("cat /proc/self/cwd/../.config/magpie/sync.json"), ctx)) as {
      block?: boolean;
    } | undefined;
    expect(r?.block).toBe(true);
  });
});
