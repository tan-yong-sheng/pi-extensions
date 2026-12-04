import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFileSize, DEFAULT_FILE_SIZE_CONFIG, type GitRunner } from "../lib/repo-gates.ts";

// `checkFileSize` measures staged files. It used to ask git for one file's
// size at a time (`git cat-file -s`), which cost one spawn per staged file.
// It now reads the whole index tree in one call (`git ls-tree -r -l -z`).
//
// These tests are differential: the oracle is the real git, and the two
// implementations must produce the same verdict for the same repository. The
// interesting cases are the ones where the two could disagree: a path with a
// non-ASCII byte, a path with a space, a rename, a submodule, and a file
// that was already over the limit at HEAD.

const dirs: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "filesize-"));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
}

/** A runner bound to one repository, running real git. */
function realRunner(cwd: string): GitRunner {
  return async (args) => {
    try {
      const stdout = execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
      });
      return { code: 0, stdout, stderr: "" };
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; status?: number };
      return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };
}

const CONFIG = { ...DEFAULT_FILE_SIZE_CONFIG, maxTokens: 10, warnTokens: 5, bytesPerToken: 1 };

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("checkFileSize - the tree lookup agrees with per-file git", () => {
  it("blocks a staged file over the limit", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));
    git(dir, "add", "big.txt");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    expect(verdict.blocked.map((f) => f.path)).toEqual(["big.txt"]);
    expect(verdict.blocked[0]?.size).toBe(100);
  });

  it("measures a path with a non-ASCII byte", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "café.txt"), "x".repeat(100));
    git(dir, "add", "café.txt");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    // The path must be found, not skipped: git quotes non-ASCII names unless
    // `ls-tree` is given `-z`.
    expect(verdict.blocked.map((f) => f.path)).toEqual(["café.txt"]);
  });

  it("measures a path with a space", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "with space.txt"), "x".repeat(100));
    git(dir, "add", "with space.txt");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    expect(verdict.blocked.map((f) => f.path)).toEqual(["with space.txt"]);
  });

  it("judges a rename against the blob it came from", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "old.txt"), "x".repeat(100));
    git(dir, "add", "old.txt");
    git(dir, "commit", "-qm", "init");
    git(dir, "mv", "old.txt", "new.txt");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    // The blob is over the limit but it is NOT new and did not grow, so the
    // ratchet allows it.
    expect(verdict.blocked).toEqual([]);
  });

  it("blocks a new file and allows a small one", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "small.txt"), "ok");
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));
    git(dir, "add", "small.txt");
    git(dir, "add", "big.txt");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    expect(verdict.blocked.map((f) => f.path)).toEqual(["big.txt"]);
  });

  it("skips a submodule link, which has no blob", async () => {
    const dir = scratch();
    const inner = scratch();
    git(inner, "init", "-q");
    git(inner, "config", "user.email", "t@example.com");
    git(inner, "config", "user.name", "T");
    writeFileSync(join(inner, "f.txt"), "x");
    git(inner, "add", "f.txt");
    git(inner, "commit", "-qm", "init");

    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "a.txt"), "x");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-qm", "init");
    git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub");
    git(dir, "add", "sub");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    // The gitlink itself is not a blob, so it is never measured and never
    // blocked. `.gitmodules` IS a real staged file, so it may well be
    // measured - what matters is that the submodule path is not.
    expect(verdict.blocked.map((f) => f.path)).not.toContain("sub");
  });

  it("falls back to the per-file lookup when the tree cannot be read", async () => {
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));
    git(dir, "add", "big.txt");

    // A runner where `write-tree` and `ls-tree` fail but `cat-file` works.
    const runner: GitRunner = async (args) => {
      const key = args.join(" ");
      if (key.startsWith("write-tree") || key.startsWith("ls-tree")) {
        return { code: 128, stdout: "", stderr: "fatal: nope" };
      }
      return realRunner(dir)(args);
    };

    const verdict = await checkFileSize(runner, CONFIG);
    expect(verdict.blocked.map((f) => f.path)).toEqual(["big.txt"]);
  });
});
