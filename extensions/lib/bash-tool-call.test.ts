import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type {
  ExecResult,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { currentGitBranch, execGit, isBashToolCall } from "./bash-tool-call.ts";
import { readBranchFromHead } from "./git-branch-fast.ts";
import { fixtureEnv } from "./git-env.ts";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
const tempDir = (init: boolean): string => {
  const dir = mkdtempSync(join(tmpdir(), "btc-"));
  dirs.push(dir);
  // `git init` picks the ref storage format, so an operator with
  // `init.defaultRefFormat=reftable` would produce a repo with no loose refs
  // and every fast-path fixture below would silently stop reaching it.
  if (init)
    execFileSync("git", ["init", "-q"], {
      cwd: dir,
      env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
      stdio: "pipe",
    });
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isBashToolCall", () => {
  it("narrows a bash tool call", () => {
    const event = { toolName: "bash", input: { command: "ls" } } as unknown as ToolCallEvent;
    expect(isBashToolCall(event)).toBe(true);
  });

  it("rejects a non-bash tool call", () => {
    const event = { toolName: "read", input: { path: "x" } } as unknown as ToolCallEvent;
    expect(isBashToolCall(event)).toBe(false);
  });
});

describe("execGit", () => {
  // This seam exists because `git-trunk-commit-guard` once called a `pi.exec`
  // signature that no longer existed, and jiti does not typecheck extensions, so
  // the guard was a permanent no-op. The result fields are asserted on real git
  // output for the same reason: reading `exitCode` instead of `code` made every
  // call look like a failure.
  it.skipIf(!hasGit)("runs in the working directory it is given", async () => {
    const repo = tempDir(true);
    const result = await execGit({ cwd: repo }, ["rev-parse", "--show-toplevel"]);
    expect(result.code).toBe(0);
    expect(realpathSync(result.stdout.trim())).toBe(realpathSync(repo));
  });

  it.skipIf(!hasGit)("reports a failure as a non-zero code, never as undefined", async () => {
    const notARepo = tempDir(false);
    const result = await execGit({ cwd: notARepo }, ["rev-parse", "--show-toplevel"]);
    expect(typeof result.code).toBe("number");
    expect(result.code).not.toBe(0);
    expect(result.stderr).not.toBe("");
  });

  it.skipIf(!hasGit)("passes argv through untouched, never a shell string", async () => {
    // A command string with a space would be split by a shell. As argv it is one
    // argument, and git rejects it — which is the proof that no shell ran.
    const repo = tempDir(true);
    const result = await execGit({ cwd: repo }, ["rev-parse --show-toplevel"]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("currentGitBranch", () => {
  it.skipIf(!hasGit)("returns the short branch name", async () => {
    const repo = tempDir(true);
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/feature/x"], {
      cwd: repo,
      env: fixtureEnv(),
      stdio: "pipe",
    });
    expect(await currentGitBranch({ cwd: repo })).toBe("feature/x");
  });

  it.skipIf(!hasGit)("uses the injected runner instead of reading .git/HEAD", async () => {
    // The fast path reads the real filesystem, so it may only answer when the
    // caller asked about the real filesystem. A caller that injected a runner
    // expects every read to go through it - otherwise a test, or a caller
    // working against a different repository, silently gets the branch on
    // disk.
    //
    // The repo needs a real commit: the fast path only answers a LOOSE ref, so
    // without one it declines on its own and this test would pass even with
    // the injected-runner gate removed.
    const repo = tempDir(true);
    // `fixtureEnv` pins the global and system config for every fixture git
    // call: an operator with `commit.gpgsign = true` would otherwise have this
    // commit fail, and `init.defaultRefFormat = reftable` would produce a repo
    // with no loose refs.
    const gitIn = (...args: string[]): void => {
      execFileSync("git", args, {
        cwd: repo,
        env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
        stdio: "pipe",
      });
    };
    writeFileSync(join(repo, "a.txt"), "a");
    gitIn("add", "a.txt");
    gitIn("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "init");
    gitIn("update-ref", "refs/heads/on-disk", "HEAD");
    gitIn("symbolic-ref", "HEAD", "refs/heads/on-disk");
    // Prove the fixture reaches the fast path before asserting it stands down.
    expect(readBranchFromHead(repo)).toBe("on-disk");
    const runner = async (): Promise<ExecResult> => ({
      stdout: "injected\n",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
    expect(await currentGitBranch({ cwd: repo }, runner)).toBe("injected");
  });

  it("returns null when git succeeds with whitespace-only output", async () => {
    const runner = async (): Promise<ExecResult> => ({
      stdout: "  \n\t",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
    expect(await currentGitBranch({ cwd: "/repo" }, runner)).toBeNull();
  });

  it("returns null when the git lookup fails", async () => {
    const runner = async (): Promise<ExecResult> => ({
      stdout: "",
      stderr: "fatal",
      code: 128,
      killed: false,
      truncated: false,
    });
    expect(await currentGitBranch({ cwd: "/repo" }, runner)).toBeNull();
  });

  it("returns the trimmed branch name from a successful lookup", async () => {
    const runner = async (): Promise<ExecResult> => ({
      stdout: "  feature/x\n",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
    expect(await currentGitBranch({ cwd: "/repo" }, runner)).toBe("feature/x");
  });

  it.skipIf(!hasGit)("returns null outside a repository", async () => {
    expect(await currentGitBranch({ cwd: tempDir(false) })).toBeNull();
  });

  it.skipIf(!hasGit)("returns null on a detached HEAD", async () => {
    // The case the old test covered with a fake non-zero code: git answers with a
    // failure and empty stdout, and the guard must read that as "no branch".
    const repo = tempDir(true);
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "x"], {
      cwd: repo,
      stdio: "pipe",
      env: fixtureEnv({
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      }),
    });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env: fixtureEnv(), stdio: "pipe" })
      .toString()
      .trim();
    execFileSync("git", ["checkout", "-q", "--detach", head], {
      cwd: repo,
      env: fixtureEnv(),
      stdio: "pipe",
    });
    expect(await currentGitBranch({ cwd: repo })).toBeNull();
  });
});
