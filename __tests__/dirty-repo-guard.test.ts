import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import guard from "../dirty-repo-guard.ts";
import { LOCAL_REPO_ENV_VARS } from "../lib/git-env.ts";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
const tempRepo = (dirty: boolean): string => {
  const dir = mkdtempSync(join(tmpdir(), "drg-"));
  dirs.push(dir);
  const env = { ...process.env };
  for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
  execFileSync("git", ["init", "-q"], { cwd: dir, env, stdio: "pipe" });
  if (dirty) writeFileSync(join(dir, "uncommitted"), "x");
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Capture the session hooks the guard registers. */
function wire() {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
  const pi = {
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  guard(pi);
  return handlers;
}

/** Non-interactive context: the guard blocks without prompting. */
const context = (cwd: string): ExtensionContext =>
  ({ cwd, hasUI: false, ui: { notify: () => {}, select: async () => "No, let me commit first" } }) as unknown as ExtensionContext;

const withEnv = async <T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> => {
  const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const switchAway = async (cwd: string): Promise<unknown> => {
  const handler = wire().get("session_before_switch");
  return handler!({ reason: "new" }, context(cwd));
};

const forkAway = async (cwd: string): Promise<unknown> => {
  const handler = wire().get("session_before_fork");
  return handler!({}, context(cwd));
};

describe("dirty-repo-guard reads the session's repository", () => {
  // Issue #49. The guard called `pi.exec("git", ["status", "--porcelain"])` with
  // no cwd and no env control, so it inspected the process's directory and the
  // repository an inherited GIT_DIR named — not the session's.
  it.skipIf(!hasGit)("does not block when only an inherited GIT_DIR is dirty", async () => {
    const session = tempRepo(false);
    const victim = tempRepo(true);
    const result = await withEnv({ GIT_DIR: join(victim, ".git"), GIT_WORK_TREE: victim }, () =>
      switchAway(session),
    );
    expect(result).toBeUndefined();
  });

  it.skipIf(!hasGit)("blocks when the session's own repository is dirty", async () => {
    const session = tempRepo(true);
    const victim = tempRepo(false);
    const result = await withEnv({ GIT_DIR: join(victim, ".git"), GIT_WORK_TREE: victim }, () =>
      switchAway(session),
    );
    expect(result).toEqual({ cancel: true });
  });

  it.skipIf(!hasGit)("blocks on the session's dirt even with no override in play", async () => {
    // The missing `cwd` alone was enough: the guard inspected the directory the
    // Pi process happened to have, which is not the session's.
    const session = tempRepo(true);
    expect(await withEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined }, () => switchAway(session))).toEqual({
      cancel: true,
    });
  });

  it.skipIf(!hasGit)("allows the switch outside any repository", async () => {
    const plain = mkdtempSync(join(tmpdir(), "drg-plain-"));
    dirs.push(plain);
    expect(await withEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined }, () => switchAway(plain))).toBeUndefined();
  });

  it.skipIf(!hasGit)("blocks a dirty fork and allows a clean one", async () => {
    expect(await forkAway(tempRepo(true))).toEqual({ cancel: true });
    expect(await forkAway(tempRepo(false))).toBeUndefined();
  });
});
