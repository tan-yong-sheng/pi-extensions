import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fixtureEnv } from "../lib/git-env.ts";
import { readBranchFromHead } from "../lib/git-branch-fast.ts";
import { join } from "node:path";
import protectBranchSwitching from "../git-branch-move-guard.ts";

describe("the registered handler — the branch lookup honours an injected runner", () => {
  it("uses the runner, not the branch on disk, when one is supplied", async () => {
    // The fast path reads the real `.git/HEAD`. A caller that injected a
    // runner did so precisely because it wants every read to go through that
    // runner, so the fast path must stand down - otherwise a test, or a caller
    // working against another repository, is judged against this one's HEAD.
    //
    // The repo on disk sits on a feature branch; the runner says `main`. A
    // move away from `main` is blocked, a move away from a feature branch is
    // not, so the two answers give opposite verdicts.
    const repo = mkdtempSync(join(tmpdir(), "injected-runner-"));
    // `git init` is the call that picks the ref storage format, so an
    // operator with `init.defaultRefFormat=reftable` would get a repo with no
    // loose refs and this fixture would stop reaching the fast path. The
    // commit below would fail outright under `commit.gpgSign=true`. Pin the
    // global and system config for every call this fixture makes.
    const gitIn = (...args: string[]): void => {
      execFileSync("git", args, {
        cwd: repo,
        env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
        stdio: "pipe",
      });
    };
    gitIn("init", "-q");
    gitIn("symbolic-ref", "HEAD", "refs/heads/on-disk");
    // A commit, so the loose ref exists and the fast path WOULD answer. Without
    // it the fast path declines on its own and this test proves nothing.
    writeFileSync(join(repo, "a.txt"), "a");
    gitIn("add", "a.txt");
    gitIn("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "init");
    expect(readBranchFromHead(repo)).toBe("on-disk");

    let handler:
      | ((event: unknown, ctx: { cwd: string }) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(_event: string, registered: typeof handler) {
        handler = registered;
      },
    };
    // The runner answers the FULLY QUALIFIED ref, the way `git symbolic-ref
    // HEAD` does. The short form (`--short`) answers the shortest UNAMBIGUOUS
    // name, so a tag named `main` would make it answer `heads/main` instead
    // of `main`, and `heads/main` is not in the protected set.
    const runGit = (_ctx: { cwd: string }, args: string[]) =>
      Promise.resolve(
        args[0] === "symbolic-ref"
          ? { code: 0, stdout: "refs/heads/main\n", stderr: "" }
          : { code: 1, stdout: "", stderr: "" },
      );
    protectBranchSwitching(pi as never, () => ({ status: "ok", records: [] }), runGit as never);

    const decision = await handler?.(
      { toolName: "bash", input: { command: "git switch feature-task" } },
      { cwd: repo },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("protected");
  });
});

describe("the registered handler — a same-named tag does not unprotect a branch", () => {
  it("blocks moving off a protected branch that has a tag of the same name", async () => {
    // `git symbolic-ref --short HEAD` answers the shortest UNAMBIGUOUS name.
    // With a tag named `main` in the repository it answers `heads/main`,
    // which is not in the protected set - so the branch looked like an
    // ordinary one and `git switch` was allowed from protected `main`.
    //
    // The guard asks for the fully qualified ref instead, so the short name
    // is derived from `refs/heads/main` and the protection holds.
    const repo = mkdtempSync(join(tmpdir(), "same-named-tag-"));
    const gitIn = (...args: string[]): void => {
      execFileSync("git", args, {
        cwd: repo,
        env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
        stdio: "pipe",
      });
    };
    gitIn("init", "-q", "-b", "main");
    gitIn("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    gitIn("tag", "main");

    // The premise: git really does answer ambiguously in the short form.
    const short = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: repo,
      env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
      encoding: "utf-8",
    }).trim();
    expect(short).toBe("heads/main");

    let handler:
      | ((event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(
        name: string,
        h: (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>,
      ) {
        if (name === "tool_call") handler = h;
      },
    };
    protectBranchSwitching(pi as never, () => ({ status: "ok", records: [] }));
    const decision = await handler?.(
      { toolName: "bash", input: { command: "git switch feature-task" } },
      { cwd: repo },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("main");
  });
});
