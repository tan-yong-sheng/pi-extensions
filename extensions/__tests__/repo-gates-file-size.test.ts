import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFileSize, DEFAULT_FILE_SIZE_CONFIG, type GitRunner } from "../lib/repo-gates.ts";

// `checkFileSize` measures staged files. It used to ask git for one file's
// size at a time (`git cat-file -s`), which cost one spawn per staged file.
// It now reads the index tree once per batch of staged paths
// (`git ls-tree -r -l -z -- <paths>`).
//
// The oracle is the real git: every case builds a repository and asserts the
// verdict against a hard-coded expectation, so a case that disagrees with git
// fails here. The interesting cases are the ones where a tree read and a
// per-file read could disagree - a path with a non-ASCII byte, a path with a
// space, a path with glob characters, a rename, a submodule, a listing that
// was cut short, and a file that was already over the limit at HEAD.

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
  it("measures a staged path that looks like a glob", async () => {
    // A pathspec is a pattern by default. Without `:(literal)` a file called
    // `a[1].txt` is read as a character class, matches nothing, and an
    // oversized file goes unchecked.
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "a[1].txt"), "x".repeat(100));
    git(dir, "add", "a[1].txt");

    const verdict = await checkFileSize(realRunner(dir), CONFIG);
    expect(verdict.blocked.map((f) => f.path)).toEqual(["a[1].txt"]);
  });

  it("falls back when the listing was cut short", async () => {
    // The runner stops reading stdout at a fixed cap and flags it. A cut
    // listing has no entry for the paths past the cap, and a missing entry
    // reads as "not a blob in the index" - so an oversized file would be
    // skipped. A truncated read has to mean "ask git again", not "not here".
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "big.txt"), "x".repeat(100));
    git(dir, "add", "big.txt");

    const real = realRunner(dir);
    let truncatedCalls = 0;
    const runner: GitRunner = async (args) => {
      const result = await real(args);
      if (args[0] !== "ls-tree") return result;
      truncatedCalls += 1;
      // The listing is cut before it reaches `big.txt`.
      return { ...result, stdout: "", stdoutTruncated: true };
    };

    const verdict = await checkFileSize(runner, CONFIG);
    expect(truncatedCalls).toBeGreaterThan(0);
    expect(verdict.blocked.map((f) => f.path)).toEqual(["big.txt"]);
  });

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

  it("falls back to a per-file HEAD read when the HEAD tree cannot be listed", async () => {
    // The other half of the same fallback: the staged tree read succeeds but
    // the HEAD tree does not. That is the rename and legacy path, which asks
    // for one blob at HEAD rather than a whole tree.
    const dir = scratch();
    git(dir, "init", "-q");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "old.txt"), "x".repeat(100));
    git(dir, "add", "old.txt");
    git(dir, "commit", "-qm", "init");
    git(dir, "mv", "old.txt", "new.txt");
    // 5 bytes of growth: inside the 512-byte tolerance for a file that was
    // already over the limit at HEAD, so this is a warn and not a block.
    writeFileSync(join(dir, "new.txt"), "x".repeat(105));
    git(dir, "add", "new.txt");

    const headTree = git(dir, "rev-parse", "HEAD^{tree}").trim();
    const indexTree = git(dir, "write-tree").trim();
    expect(indexTree).not.toBe(headTree); // else the two reads are indistinguishable

    const real = realRunner(dir);
    const perFileHeadReads: string[] = [];
    const runner: GitRunner = async (args) => {
      if (args[0] === "ls-tree" && args.includes(headTree)) {
        return { code: 128, stdout: "", stderr: "fatal: nope" };
      }
      if (args[0] === "cat-file") perFileHeadReads.push(args.join(" "));
      return real(args);
    };

    const verdict = await checkFileSize(runner, CONFIG);
    expect(verdict.blocked).toEqual([]);
    expect(verdict.warned.map((f) => f.path)).toEqual(["new.txt"]);
    expect(perFileHeadReads).toContain("cat-file -s HEAD:old.txt");
  });
});
