import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_REPO_ENV_VARS, fixtureEnv } from "../lib/git-env.ts";
import { hasRepoLocalEnv, readBranchFromHead } from "../lib/git-branch-fast.ts";

// `readBranchFromHead` refuses to answer while a repository-local variable is
// set in THIS process, and every positive case below asserts that it answers.
// A run started from a git hook inherits `GIT_DIR`, which would turn all of
// them into declines for a reason that has nothing to do with the fixtures.
const inheritedRepoEnv = new Map<string, string>();
beforeAll(() => {
  for (const key of LOCAL_REPO_ENV_VARS) {
    const value = process.env[key];
    if (value === undefined) continue;
    inheritedRepoEnv.set(key, value);
    delete process.env[key];
  }
});
afterAll(() => {
  for (const [key, value] of inheritedRepoEnv) process.env[key] = value;
});

// The fast path reads `.git/HEAD` instead of spawning `git symbolic-ref`.
// It is only ever allowed to answer when the file and git must agree, and
// to answer null (meaning "ask git") otherwise.
//
// These tests are differential: the oracle is git itself. Every fixture is
// built with real git, and the fast path must either return exactly what git
// returns, or return null so the caller falls back to git. It must never
// return a different branch than git does.

const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "branchfast-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    // `fixtureEnv` drops every repository-local variable, so a run started
    // from a git hook or a configured shell cannot retarget these fixtures
    // through `GIT_DIR` and friends.
    env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
  });
}

/** What `git symbolic-ref --quiet --short HEAD` says, or null. */
function gitBranch(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: fixtureEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }),
    });
    const name = out.trim();
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/** A repo with one commit on `main`. */
function repoWithCommit(branch = "main"): string {
  const dir = scratch();
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "T");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  git(dir, "add", "a.txt");
  git(dir, "commit", "-qm", "init");
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("readBranchFromHead - matches git exactly, or declines", () => {
  it("answers the branch git reports on a normal repo", () => {
    const dir = repoWithCommit("main");
    expect(readBranchFromHead(dir)).toBe("main");
    expect(readBranchFromHead(dir)).toBe(gitBranch(dir));
  });

  it("answers a nested branch name", () => {
    const dir = repoWithCommit("main");
    git(dir, "checkout", "-q", "-b", "feature/deep/name");
    expect(readBranchFromHead(dir)).toBe("feature/deep/name");
    expect(readBranchFromHead(dir)).toBe(gitBranch(dir));
  });

  it("declines on a detached HEAD", () => {
    const dir = repoWithCommit("main");
    git(dir, "checkout", "-q", "--detach", "HEAD");
    expect(gitBranch(dir)).toBeNull();
    // Either null (fall back to git) or the same answer git gives.
    const fast = readBranchFromHead(dir);
    expect(fast).toBeNull();
  });

  it("declines when the branch is packed, not loose", () => {
    const dir = repoWithCommit("main");
    git(dir, "pack-refs", "--all");
    // git still knows the branch, but only through packed-refs.
    expect(gitBranch(dir)).toBe("main");
    const fast = readBranchFromHead(dir);
    // The fast path must not answer from packed-refs; it must decline.
    expect(fast).toBeNull();
  });

  it("declines in a linked worktree", () => {
    const dir = repoWithCommit("main");
    const wt = scratch();
    git(dir, "worktree", "add", "-q", wt, "-b", "wtbranch");
    // The worktree's `.git` is a FILE, not a directory.
    expect(readBranchFromHead(wt)).toBeNull();
    // git agrees there is a branch there; the fast path just declines.
    expect(gitBranch(wt)).toBe("wtbranch");
  });

  it("declines outside a repository", () => {
    const dir = scratch();
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBeNull();
  });

  it("declines in a fresh repo with an unborn branch", () => {
    const dir = scratch();
    git(dir, "init", "-q", "-b", "main");
    // git reports the branch even with no commit; the fast path declines
    // because there is no loose ref yet.
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBe("main");
  });

  it("declines when HEAD points at a non-branch ref", () => {
    const dir = repoWithCommit("main");
    const tag = git(dir, "rev-parse", "HEAD").trim();
    writeFileSync(join(dir, ".git", "HEAD"), `ref: refs/tags/v1\n`);
    git(dir, "tag", "-f", "v1", tag);
    const fast = readBranchFromHead(dir);
    expect(fast).toBeNull();
  });

  it("declines when the loose ref is missing but HEAD names one", () => {
    const dir = repoWithCommit("main");
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/ghost\n");
    expect(readBranchFromHead(dir)).toBeNull();
  });

  it("declines when a repository-local env var is set", () => {
    const dir = repoWithCommit("main");
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = join(dir, ".git");
    try {
      expect(hasRepoLocalEnv()).toBe(true);
      expect(readBranchFromHead(dir)).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
    // With the variable gone, the same directory answers normally.
    expect(readBranchFromHead(dir)).toBe("main");
  });

  it("declines when HEAD is not a ref at all", () => {
    const dir = repoWithCommit("main");
    writeFileSync(join(dir, ".git", "HEAD"), "not a ref\n");
    expect(readBranchFromHead(dir)).toBeNull();
  });

  it("never claims a branch git refuses to name", () => {
    // Each of these is a HEAD git will not read as a branch: leading
    // whitespace, a component that starts with `.`, a component that ends in
    // `.lock`. Answering one of them would put the guard on a branch git says
    // does not exist, so the only safe answer is null.
    const cases = [
      { name: "leading space", head: " ref: refs/heads/main\n", ref: "main" },
      { name: "leading tab", head: "\tref: refs/heads/main\n", ref: "main" },
      { name: "dot-prefixed component", head: "ref: refs/heads/.hidden\n", ref: ".hidden" },
      { name: "lock-suffixed component", head: "ref: refs/heads/main.lock\n", ref: "main.lock" },
      { name: "nested dot component", head: "ref: refs/heads/feat/.x\n", ref: "feat/.x" },
    ];
    for (const c of cases) {
      const dir = repoWithCommit("main");
      const sha = git(dir, "rev-parse", "HEAD").trim();
      writeFileSync(join(dir, ".git", "HEAD"), c.head);
      // The loose ref exists, so only the name itself can make this decline.
      mkdirSync(join(dir, ".git", "refs", "heads", ...c.ref.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(dir, ".git", "refs", "heads", ...c.ref.split("/")), `${sha}\n`);

      const fast = readBranchFromHead(dir);
      expect({ case: c.name, fast }).toEqual({ case: c.name, fast: null });
      expect(gitBranch(dir)).toBeNull();
    }
  });

  it("answers a HEAD that git writes, including its trailing whitespace", () => {
    // The mirror of the case above: a normal line, and one with the trailing
    // whitespace git tolerates, must still be answered.
    for (const head of ["ref: refs/heads/main\n", "ref: refs/heads/main", "ref: refs/heads/main   \n", "ref: refs/heads/main\r\n"]) {
      const dir = repoWithCommit("main");
      writeFileSync(join(dir, ".git", "HEAD"), head);
      expect({ head, fast: readBranchFromHead(dir) }).toEqual({ head, fast: "main" });
      expect(gitBranch(dir)).toBe("main");
    }
  });

  it("declines a loose ref that is itself a symbolic ref", () => {
    // git resolves a symbolic loose ref transitively: with HEAD naming `a` and
    // `refs/heads/a` containing `ref: refs/heads/b`, git reports `b`. Answering
    // `a` would put the guard on a branch that is not checked out.
    const dir = repoWithCommit("main");
    git(dir, "branch", "a");
    git(dir, "branch", "b");
    git(dir, "symbolic-ref", "refs/heads/a", "refs/heads/b");
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/a\n");
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBe("b");
  });

  it("declines a .git directory that is not a repository", () => {
    // HEAD and a loose ref alone do not make a repository: git exits non-zero
    // without the object store, so a branch answered from this directory would
    // name something git says does not exist. The ref is written out so the
    // loose-ref check cannot be what declines here.
    const dir = scratch();
    mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(dir, ".git", "refs", "heads", "main"), `${"0".repeat(40)}\n`);
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBeNull();
  });

  it("declines when a tag shares the branch name", () => {
    // `symbolic-ref --short` shortens to the bare name only while it is
    // unambiguous. With a tag of the same name git prints `heads/topic`, so
    // answering `topic` would disagree with the command this replaces.
    const dir = repoWithCommit("main");
    git(dir, "checkout", "-q", "-b", "topic");
    git(dir, "tag", "topic");
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBe("heads/topic");
  });

  it("declines when the same-named tag is packed, not loose", () => {
    // The branch ref stays loose here and only the tag is packed, so the
    // loose read succeeds and the packed-refs scan is the only thing that can
    // decline. `git pack-refs` would pack both, which would make this pass for
    // the wrong reason.
    const dir = repoWithCommit("main");
    git(dir, "checkout", "-q", "-b", "topic");
    git(dir, "tag", "topic");
    const sha = git(dir, "rev-parse", "topic").trim();
    rmSync(join(dir, ".git", "refs", "tags", "topic"));
    writeFileSync(join(dir, ".git", "packed-refs"), `${sha} refs/tags/topic\n`);
    expect(lstatSync(join(dir, ".git", "refs", "heads", "topic")).isFile()).toBe(true);
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBe("heads/topic");
  });

  it("declines malformed packed-refs instead of claiming no tag", () => {
    const dir = repoWithCommit("topic");
    writeFileSync(join(dir, ".git", "packed-refs"), "garbage\n");
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBeNull();
  });

  it("declines a symlinked loose ref", () => {
    // git reads through the link and still names the branch from HEAD, so it
    // answers `side`. This module only answers a regular loose ref, so it
    // declines and lets git answer - a conservative decline, not a
    // disagreement.
    const dir = repoWithCommit("main");
    git(dir, "checkout", "-q", "-b", "side");
    rmSync(join(dir, ".git", "refs", "heads", "side"));
    symlinkSync("main", join(dir, ".git", "refs", "heads", "side"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/side\n");
    expect(readBranchFromHead(dir)).toBeNull();
    expect(gitBranch(dir)).toBe("side");
  });

  it("declines an oversized loose ref", () => {
    // A FIFO here would block the read forever and a huge file would allocate
    // for it, so the size is checked before the read.
    const dir = repoWithCommit("main");
    writeFileSync(join(dir, ".git", "refs", "heads", "big"), "x".repeat(4096));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/big\n");
    expect(readBranchFromHead(dir)).toBeNull();
  });

  it("agrees with git across a batch of branch names", () => {
    const dir = repoWithCommit("main");
    const names = ["feature/x", "release-1.2", "bugfix_42", "a", "wip/scratch/branch"];
    for (const name of names) {
      git(dir, "checkout", "-q", "-b", name);
      const fast = readBranchFromHead(dir);
      const slow = gitBranch(dir);
      // The fast path answers only where git would answer the same, and
      // declines (null) everywhere else.
      if (fast !== null) expect(fast).toBe(slow as string);
    }
  });
});
