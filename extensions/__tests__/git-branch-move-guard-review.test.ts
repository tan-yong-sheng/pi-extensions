import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fixtureEnv } from "../lib/git-env.ts";
import { readBranchFromHead } from "../lib/git-branch-fast.ts";
import { join, relative, resolve } from "node:path";
import {
  decideBranchGuard,
  findBranchMoves,
  pinnedBranchIn,
  readWorktreeRecords,
  worktreePathForGitDir,
  type PinnedWorktree,
} from "../git-branch-move-guard.ts";
import protectBranchSwitching from "../git-branch-move-guard.ts";

const branchAt = async () => "main";
const pinnedAt = async () => null;
const targetOf = (cmd: string): string | null =>
  findBranchMoves(cmd, "/sess")[0]?.target ?? null;

describe("update-ref --stdin (a transaction the scanner cannot see)", () => {
  it("fails closed", () => {
    // `option no-deref` plus `update HEAD <sha>` detaches HEAD from a
    // transaction on stdin; `symref-update` rewrites it on newer git. The
    // scanner sees neither, so the move cannot be judged.
    for (const cmd of [
      "git update-ref --stdin",
      "git update-ref --stdin HEAD refs/heads/feat",
      "git update-ref --no-deref --stdin",
    ]) {
      const moves = findBranchMoves(cmd, "/sess");
      expect(moves.length, cmd).toBe(1);
      expect(moves[0].target, cmd).toBe("opaque target (indirection)");
    }
  });
  it("does not mistake --no-stdin for the transaction form", () => {
    // `--no-stdin` is the default: the refs are on the command line, and
    // without `--no-deref` the write updates the branch HEAD points at.
    expect(targetOf("git update-ref --no-stdin HEAD refs/heads/feat")).toBe(null);
    expect(targetOf("git update-ref --no-stdin --no-deref HEAD refs/heads/feat")).toBe(
      "detached HEAD",
    );
  });
});

describe("an opaque start point", () => {
  it("is shown as a placeholder, not as a literal ref", async () => {
    // The refused command named a start point the scanner cannot resolve.
    // The placeholder is quoted, so copying it fails with "invalid
    // reference" instead of reading from a file named `start-point`.
    const decision = await decideBranchGuard(
      findBranchMoves('git switch -c feat "$BASE"', "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add -b feat .worktrees/feat '<start-point>'");
      expect(decision.reason).not.toContain("$BASE");
    }
  });
});

describe("update-ref --no-deref (the write replaces HEAD itself)", () => {
  it("flags a detach as a move", () => {
    // `git update-ref --no-deref HEAD <sha>` replaces HEAD, so the
    // checkout leaves its branch: a pinned tree loses its pin that way.
    // Without `--no-deref` the write updates the branch HEAD points at
    // and HEAD stays attached, which is not a move.
    expect(targetOf("git update-ref --no-deref HEAD abc123")).toBe("detached HEAD");
    expect(targetOf("git update-ref --no-deref HEAD refs/tags/v1.0")).toBe("detached HEAD");
    expect(targetOf("git update-ref HEAD abc123")).toBe(null);
  });
  it("refuses the detach on a protected branch", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git update-ref --no-deref HEAD abc123", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
  });
});

describe("worktreePathForGitDir", () => {
  it("resolves a main checkout's git dir", () => {
    expect(worktreePathForGitDir("/repo/.git")).toBe("/repo");
  });
  it("resolves a linked worktree's git dir through its gitdir file", () => {
    const root = mkdtempSync(join(tmpdir(), "gitdir-probe-"));
    const gitDir = join(root, ".git", "worktrees", "wt1");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "gitdir"), `${join(root, "wt1")}/.git\n`);
    expect(worktreePathForGitDir(gitDir)).toBe(join(root, "wt1"));
  });
  it("returns null for a path it cannot resolve", () => {
    expect(worktreePathForGitDir("/nowhere")).toBe(null);
    expect(worktreePathForGitDir("/nowhere/.git/worktrees/x")).toBe(null);
  });
});

describe("a command that targets another repository by git dir", () => {
  it("uses the pin of the worktree the git dir names", async () => {
    // `git --git-dir <task>/.git symbolic-ref HEAD ...` moves the task
    // worktree's HEAD even though the command runs elsewhere. The pin
    // belongs to the worktree the git dir names.
    const root = mkdtempSync(join(tmpdir(), "gitdir-pin-"));
    const task = join(root, "task");
    mkdirSync(join(task, ".git", "worktrees", "wt1"), { recursive: true });
    writeFileSync(join(task, ".git", "worktrees", "wt1", "gitdir"), `${join(task, ".git")}\n`);
    const records: PinnedWorktree[] = [{ path: task, branch: "feature-task" }];
    const gitDir = join(task, ".git", "worktrees", "wt1");
    expect(worktreePathForGitDir(gitDir)).toBe(task);
    // The registry lookup uses the resolved worktree path.
    expect(pinnedBranchIn(records, worktreePathForGitDir(gitDir) ?? "")).toBe("feature-task");
  });

  it("resolves a relative git dir against the command's directory", () => {
    // `git --git-dir ../task/.git ...` names the git dir relative to the
    // directory the command runs in.
    const root = mkdtempSync(join(tmpdir(), "gitdir-rel-"));
    const task = join(root, "task");
    mkdirSync(join(task, ".git", "worktrees", "wt1"), { recursive: true });
    writeFileSync(join(task, ".git", "worktrees", "wt1", "gitdir"), `${join(task, ".git")}\n`);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    const gitDir = join(task, ".git", "worktrees", "wt1");
    const rel = relative(elsewhere, gitDir);
    expect(rel.startsWith("..")).toBe(true);
    expect(worktreePathForGitDir(resolve(elsewhere, rel))).toBe(task);
  });

  it("fails closed when the git dir cannot be resolved", () => {
    // An opaque `--git-dir`/`GIT_DIR` names an unknown repository, so the
    // branch it would move is unknown too.
    const moves = findBranchMoves("git --git-dir=$GIT symbolic-ref HEAD refs/heads/other", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].unresolvedCwd).toBeDefined();
  });
});

describe("the registered handler — the pin follows the git dir", () => {
  it("blocks a rewrite of a registered worktree's HEAD from elsewhere", async () => {
    // The wiring, not just the helpers: the handler must resolve the git
    // dir to the worktree it names and read that worktree's pin, even
    // though the command runs in another directory.
    const root = mkdtempSync(join(tmpdir(), "gitdir-wiring-"));
    const task = join(root, "task");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(join(task, ".git", "worktrees", "wt1"), { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(task, ".git", "worktrees", "wt1", "gitdir"), `${join(task, ".git")}\n`);
    const registryDir = join(root, "registry");
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      join(registryDir, "worktrees-registry.json"),
      JSON.stringify([{ path: task, branch: "feature-task" }]),
    );

    let handler:
      | ((event: unknown, ctx: { cwd: string }) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(_event: string, registered: typeof handler) {
        handler = registered;
      },
      exec(_command: string, args: string[], opts: { cwd: string }) {
        // The branch lookup runs with the call's own `--git-dir`, so the
        // fake answers from the git dir, not from the cwd.
        if (args[0] !== "symbolic-ref") {
          return Promise.resolve({ code: 1, stdout: "", stderr: "" });
        }
        const gitDir = args.find((a) => a.startsWith("--git-dir="));
        if (gitDir !== undefined && gitDir.includes("worktrees/wt1")) {
          return Promise.resolve({ code: 0, stdout: "feature-task\n", stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: "main\n", stderr: "" });
      },
    };
    protectBranchSwitching(pi as never, () => readWorktreeRecords(registryDir));

    const gitDir = join(task, ".git", "worktrees", "wt1");
    const decision = await handler?.(
      { toolName: "bash", input: { command: `git --git-dir=${gitDir} symbolic-ref HEAD refs/heads/other` } },
      { cwd: elsewhere },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("feature-task");
  });

  it("fails closed when the git dir names no worktree", async () => {
    // A git dir the guard cannot place names a repository whose pin it
    // cannot read. Borrowing the caller's cwd would judge that repository
    // by another one's pin, so the move is refused.
    const root = mkdtempSync(join(tmpdir(), "gitdir-unresolved-"));
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    let handler:
      | ((event: unknown, ctx: { cwd: string }) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(_event: string, registered: typeof handler) {
        handler = registered;
      },
      exec(_command: string, args: string[]) {
        if (args[0] !== "symbolic-ref") {
          return Promise.resolve({ code: 1, stdout: "", stderr: "" });
        }
        return Promise.resolve({ code: 0, stdout: "feature-task\n", stderr: "" });
      },
    };
    protectBranchSwitching(pi as never, () => []);

    const decision = await handler?.(
      {
        toolName: "bash",
        input: { command: `git --git-dir=${join(root, "nowhere", "git")} symbolic-ref HEAD refs/heads/other` },
      },
      { cwd: elsewhere },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("cannot be identified");
  });
});

describe("the registered handler — a path restore asks git", () => {
  const handlerFor = (
    answers: {
      revParse?: { code: number; stdout: string };
      lsFiles: { code: number; stdout: string };
    },
  ): {
    handler?: (event: unknown, ctx: { cwd: string }) => Promise<{ block?: boolean; reason?: string } | undefined>;
    calls: string[][];
  } => {
    const calls: string[][] = [];
    let handler:
      | ((event: unknown, ctx: { cwd: string }) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(_event: string, registered: typeof handler) {
        handler = registered;
      },
    };
    // The git seam moved out of the Pi context: `execGit` spawns git itself
    // with the repository-local environment scrubbed (issue #49), so a test
    // can no longer intercept it through `pi.exec`. The handler takes the
    // runner as its third argument instead, the way `currentGitBranch` does.
    const runGit = (_ctx: { cwd: string }, args: string[]) => {
      calls.push(args);
      if (args[0] === "rev-parse") {
        const answer = answers.revParse ?? { code: 1, stdout: "" };
        return Promise.resolve({ ...answer, stderr: "" });
      }
      if (args[0] === "ls-files") {
        return Promise.resolve({ ...answers.lsFiles, stderr: "" });
      }
      if (args[0] === "symbolic-ref") {
        return Promise.resolve({ code: 0, stdout: "main\n", stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "main\n", stderr: "" });
    };
    protectBranchSwitching(pi as never, () => [], runGit as never);
    return { handler, calls };
  };

  it("allows the restore when no ref resolves and the index has the path", async () => {
    // The wiring, not just the decision step: the handler must ask git
    // whether the argument names a ref, and let the restore through when
    // it does not and the index has the path. A path restore does not move
    // HEAD.
    const { handler, calls } = handlerFor({ lsFiles: { code: 0, stdout: "README.md\n" } });
    const decision = await handler?.(
      { toolName: "bash", input: { command: "git checkout README.md" } },
      { cwd: "/repo" },
    );
    expect(decision?.block).toBeUndefined();
    expect(calls.some((args) => args[0] === "rev-parse")).toBe(true);
    expect(calls.some((args) => args[0] === "ls-files" && args[2] === "README.md")).toBe(true);
  });

  it("refuses it when git cannot be asked", async () => {
    // A lookup that fails leaves the argument unclassified, so it is
    // treated as a branch and the move is refused.
    const { handler } = handlerFor({
      revParse: { code: 128, stdout: "" },
      lsFiles: { code: 1, stdout: "" },
    });
    const decision = await handler?.(
      { toolName: "bash", input: { command: "git checkout README.md" } },
      { cwd: "/repo" },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("not allowed");
  });

  it("counts a file whose name is only whitespace", async () => {
    // `git ls-files` prints the name and a newline, so trimming the
    // output would throw away a name that is only whitespace.
    const { handler } = handlerFor({ lsFiles: { code: 0, stdout: " \n" } });
    const decision = await handler?.(
      { toolName: "bash", input: { command: "git checkout ' '" } },
      { cwd: "/repo" },
    );
    expect(decision?.block).toBeUndefined();
  });

  it("treats the argument as a branch when a ref of that name resolves", async () => {
    // Git resolves the argument of a one-positional checkout to a ref
    // first: a branch of that name wins over a tracked path of the same
    // name, and the checkout moves HEAD to it. Asking only about the
    // index would let that switch through as a file restore.
    const { handler } = handlerFor({
      revParse: { code: 0, stdout: "9f1a2b3\n" },
      lsFiles: { code: 0, stdout: "same\n" },
    });
    const decision = await handler?.(
      { toolName: "bash", input: { command: "git checkout same" } },
      { cwd: "/repo" },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("not allowed");
  });
});

describe("a force-create onto the branch HEAD is already on", () => {
  it("is not a move: the branch identity does not change", async () => {
    // `git switch -C main` on `main` resets the tip and stays on `main`.
    // The guard protects branch identity, not history.
    const moves = findBranchMoves("git switch -C main", "/sess");
    expect(moves).toHaveLength(1);
    const onMain = await decideBranchGuard(moves, async () => "main", "/sess", async () => null);
    expect(onMain.blocked).toBe(false);
    const pinned = await decideBranchGuard(moves, async () => "main", "/sess", async () => "main");
    expect(pinned.blocked).toBe(false);
  });
  it("is still a move when it names another branch", async () => {
    const moves = findBranchMoves("git switch -C other", "/sess");
    const decision = await decideBranchGuard(moves, async () => "main", "/sess", async () => null);
    expect(decision.blocked).toBe(true);
  });
});

describe("a forced rename", () => {
  it("gets the recipe that can replace the destination branch", async () => {
    // `git branch -M main feature` replaces `feature` when it exists, so
    // the create recipe (which refuses an existing branch) would not run.
    const moves = findBranchMoves("git branch -M main feature", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].createsForced).toBe(true);
    const decision = await decideBranchGuard(moves, async () => "main", "/sess", async () => null);
    expect(decision.blocked).toBe(true);
    expect(decision.blocked && decision.reason).toContain("switch -C feature");
  });
});

describe("a one-positional checkout", () => {
  it("is a path restore when git says the argument is a path", async () => {
    // `git checkout README.md` restores the file from the index and leaves
    // HEAD where it is — but only when no ref of that name resolves. Git
    // resolves the argument to a ref first, so a branch of the same name
    // wins over a tracked path of the same name; the handler asks git
    // about the ref before the path.
    const moves = findBranchMoves("git checkout README.md", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].pathTarget).toBe("README.md");
    const asPath = await decideBranchGuard(
      moves,
      async () => "main",
      "/sess",
      async () => null,
      () => true,
    );
    expect(asPath.blocked).toBe(false);
    const asBranch = await decideBranchGuard(
      moves,
      async () => "main",
      "/sess",
      async () => null,
      () => false,
    );
    expect(asBranch.blocked).toBe(true);
  });
  it("fails closed when git cannot be asked", async () => {
    // Without the lookup the argument may be a branch, so it is treated as
    // one and the move is refused.
    const moves = findBranchMoves("git checkout feat", "/sess");
    const decision = await decideBranchGuard(moves, async () => "main", "/sess");
    expect(decision.blocked).toBe(true);
  });
  it("is still a move for the forms that cannot name a path", async () => {
    // `checkout -- <path>` and `checkout <ref> -- <path>` are file
    // restores git already spells out; they are not moves at all.
    expect(findBranchMoves("git checkout -- README.md", "/sess")).toHaveLength(0);
    expect(findBranchMoves("git checkout main -- README.md", "/sess")).toHaveLength(0);
  });
});

describe("an orphan creation", () => {
  it("keeps the start point of `git checkout --orphan`", async () => {
    // `git checkout --orphan <new> [<start-point>]` starts the unborn
    // branch at that point, so the recipe has to start the detached
    // worktree there.
    const moves = findBranchMoves("git checkout --orphan feat main", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].createsOrphan).toBe(true);
    expect(moves[0].createsFrom).toBe("main");
    const decision = await decideBranchGuard(moves, async () => "main", "/sess");
    expect(decision.blocked).toBe(true);
    expect(decision.blocked && decision.reason).toContain(
      "git worktree add --detach .worktrees/feat main && git -C .worktrees/feat switch --orphan feat",
    );
  });
});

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
    // loose refs and this fixture would stop reaching the fast path. Pin the
    // config for init itself.
    execFileSync("git", ["init", "-q"], {
      cwd: repo,
      env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
      stdio: "pipe",
    });
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/on-disk"], {
      cwd: repo,
      env: fixtureEnv(),
      stdio: "pipe",
    });
    // A commit, so the loose ref exists and the fast path WOULD answer. Without
    // it the fast path declines on its own and this test proves nothing.
    writeFileSync(join(repo, "a.txt"), "a");
    execFileSync("git", ["add", "a.txt"], { cwd: repo, env: fixtureEnv(), stdio: "pipe" });
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "init"], {
      cwd: repo,
      env: fixtureEnv(),
      stdio: "pipe",
    });
    expect(readBranchFromHead(repo)).toBe("on-disk");

    let handler:
      | ((event: unknown, ctx: { cwd: string }) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(_event: string, registered: typeof handler) {
        handler = registered;
      },
    };
    const runGit = (_ctx: { cwd: string }, args: string[]) =>
      Promise.resolve(
        args[0] === "symbolic-ref"
          ? { code: 0, stdout: "main\n", stderr: "" }
          : { code: 1, stdout: "", stderr: "" },
      );
    protectBranchSwitching(pi as never, () => [], runGit as never);

    const decision = await handler?.(
      { toolName: "bash", input: { command: "git switch feature-task" } },
      { cwd: repo },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("protected");
  });
});
