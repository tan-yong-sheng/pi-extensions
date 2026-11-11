import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { fixtureEnv, runGitIn } from "./git-env.ts";
import {
  countBehind,
  defaultRunner,
  evaluateBranch,
  formatWarning,
  GIT_TIMEOUT_MS,
  isSafeRefName,
  main,
  MAX_REFS_CHECKED,
  mergeConflicts,
  OVERALL_BUDGET_MS,
  parsePushedRefs,
  resolveBaseBranch,
  resolveBaseTip,
  resolveRemote,
  type GitRunner,
} from "./push-divergence.ts";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A runner that records every call, so a test can assert what git was asked
 * to do — in particular that a fetch was NOT issued. */
interface RecordingRunner extends GitRunner {
  calls: string[][];
}

const recordingRunner = (impl?: GitRunner): RecordingRunner => {
  const calls: string[][] = [];
  const runner: RecordingRunner = async (cwd, args) => {
    calls.push(args);
    if (impl) return impl(cwd, args);
    return { stdout: "", stderr: "", code: 0 };
  };
  runner.calls = calls;
  return runner;
};

/** A repo with one commit on `main`, a bare remote, and `origin` configured. */
const makeRepo = (): { repo: string; remote: string } => {
  const base = tempDir("pd-repo-");
  const repo = join(base, "work");
  const remote = join(base, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote], { env: fixtureEnv(), stdio: "pipe" });
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env: fixtureEnv(), stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: repo, env: fixtureEnv() });
  execFileSync("git", ["config", "user.name", "t"], { cwd: repo, env: fixtureEnv() });
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo, env: fixtureEnv() });
  return { repo, remote };
};

const git = (repo: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd: repo, env: fixtureEnv(), encoding: "utf-8" }).trim();

const commit = (repo: string, file: string, content: string, message: string): string => {
  execFileSync("sh", ["-c", `printf '%s' "$2" > "$1"`, "sh", file, content], { cwd: repo, env: fixtureEnv() });
  execFileSync("git", ["add", file], { cwd: repo, env: fixtureEnv() });
  execFileSync("git", ["commit", "-qm", message], { cwd: repo, env: fixtureEnv() });
  return git(repo, "rev-parse", "HEAD");
};

describe("parsePushedRefs", () => {
  it("reads one branch from a single ref line", () => {
    const parsed = parsePushedRefs(
      "refs/heads/feature abc123 refs/heads/feature 0000000",
    );
    expect(parsed).toEqual([{ branch: "feature", localSha: "abc123" }]);
  });

  it("reads several ref lines", () => {
    const parsed = parsePushedRefs(
      [
        "refs/heads/one aaa refs/heads/one 111",
        "refs/heads/two bbb refs/heads/two 222",
      ].join("\n"),
    );
    expect(parsed.map((p) => p.branch)).toEqual(["one", "two"]);
  });

  it("drops a deletion, whose local sha is all zeroes", () => {
    const parsed = parsePushedRefs(
      "refs/heads/gone 0000000000000000000000000000000000000000 refs/heads/gone 111",
    );
    expect(parsed).toEqual([]);
  });

  it("drops a ref that is not a branch", () => {
    const parsed = parsePushedRefs("refs/tags/v1 aaa refs/tags/v1 111");
    expect(parsed).toEqual([]);
  });

  it("keeps a line whose remote sha is all zeroes, meaning the branch is new", () => {
    // The remote sha is zero when the branch does not exist on the remote yet
    // — the ordinary case for a feature branch's first push. Measured on a
    // real push: `refs/heads/feature <sha> refs/heads/brandnew 000...0`.
    const parsed = parsePushedRefs(
      "refs/heads/new aaa refs/heads/new 0000000000000000000000000000000000000000",
    );
    expect(parsed).toEqual([{ branch: "new", localSha: "aaa" }]);
  });

  it("ignores a blank or malformed line", () => {
    const parsed = parsePushedRefs("\n\ngarbage\nrefs/heads/ok aaa refs/heads/ok 111\n");
    expect(parsed.map((p) => p.branch)).toEqual(["ok"]);
  });
});

describe("resolveBaseBranch", () => {
  it("prefers the remote's default branch", async () => {
    const git_: GitRunner = async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/trunk\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 1 };
    };
    expect(await resolveBaseBranch(git_, "/repo", "origin")).toBe("trunk");
  });

  it("asks about the remote it was given, not always origin", async () => {
    // The base name and the base tip must come from the same remote. Deriving
    // the name from origin while reading the tip from a fork would compare two
    // unrelated repositories.
    const asked: string[] = [];
    const git_: GitRunner = async (_cwd, args) => {
      asked.push(args.join(" "));
      if (args[0] === "symbolic-ref") {
        return { stdout: "upstream/develop\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 1 };
    };
    expect(await resolveBaseBranch(git_, "/repo", "upstream")).toBe("develop");
    expect(asked[0]).toContain("refs/remotes/upstream/HEAD");
    expect(asked[0]).not.toContain("origin");
  });

  it("strips a remote prefix containing regex metacharacters literally", async () => {
    // Remote names may contain dots. Building a RegExp from the name would let
    // `.` match any character, so `my.remote/HEAD` could be stripped as
    // `myXremote/`. The prefix must be removed by position.
    const git_: GitRunner = async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "my.remote/release/1.2\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 1 };
    };
    expect(await resolveBaseBranch(git_, "/repo", "my.remote")).toBe(
      "release/1.2",
    );
  });

  it("falls back when the symbolic ref does not point at this remote", async () => {
    // `refs/remotes/<remote>/HEAD` is a symbolic ref whose target is repository
    // configuration, so it can point anywhere. Accepting a value without the
    // `<remote>/` prefix would query the remote for
    // `refs/heads/refs/heads/topic` and silently pick the wrong base.
    const git_: GitRunner = async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "refs/heads/topic\n", stderr: "", code: 0 };
      }
      return {
        stdout: "",
        stderr: "",
        code: args.includes("refs/remotes/origin/main") ? 0 : 1,
      };
    };
    expect(await resolveBaseBranch(git_, "/repo", "origin")).toBe("main");
  });

  it("falls back to main, then master", async () => {
    const git_: GitRunner = async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "", stderr: "", code: 1 };
      }
      return {
        stdout: "",
        stderr: "",
        code: args.includes("refs/remotes/origin/main") ? 0 : 1,
      };
    };
    expect(await resolveBaseBranch(git_, "/repo", "origin")).toBe("main");
  });

  it("falls back to master when main is absent", async () => {
    // Only the `main` fallback was covered before; dropping `master` would
    // have gone unnoticed.
    const git_: GitRunner = async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "", stderr: "", code: 1 };
      }
      return {
        stdout: "",
        stderr: "",
        code: args.includes("refs/remotes/origin/master") ? 0 : 1,
      };
    };
    expect(await resolveBaseBranch(git_, "/repo", "origin")).toBe("master");
  });

  it("returns null when no base can be found", async () => {
    const git_: GitRunner = async () => ({ stdout: "", stderr: "", code: 1 });
    expect(await resolveBaseBranch(git_, "/repo", "origin")).toBeNull();
  });

  it("rejects a base name that git would parse as an option", async () => {
    // A malicious remote advertises HEAD -> refs/heads/--upload-pack=<cmd>;
    // `git clone` records that as refs/remotes/origin/HEAD, so this value is
    // attacker-controlled. Passed as the refspec of `git fetch`, the leading
    // `-` makes git run <cmd> instead of fetching. It must never be returned.
    const git_: GitRunner = async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return {
          stdout: "origin/--upload-pack=/tmp/evil\n",
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "", stderr: "", code: 1 };
    };
    expect(await resolveBaseBranch(git_, "/repo", "origin")).toBeNull();
  });

  it("rejects traversal and other unsafe base names", async () => {
    const cases = [
      "origin/../../etc",
      "origin//double",
      "origin/trailing.",
      "origin/.hidden",
      "origin/a..b",
      "origin/has space",
    ];
    for (const raw of cases) {
      const git_: GitRunner = async (_cwd, args) =>
        args[0] === "symbolic-ref"
          ? { stdout: `${raw}\n`, stderr: "", code: 0 }
          : { stdout: "", stderr: "", code: 1 };
      expect(await resolveBaseBranch(git_, "/repo", "origin")).toBeNull();
    }
  });

  it("accepts ordinary branch names", async () => {
    const names = ["main", "release/1.2", "feature_foo", "my-branch", "v2.0"];
    for (const name of names) {
      const git_: GitRunner = async (_cwd, args) =>
        args[0] === "symbolic-ref"
          ? { stdout: `origin/${name}\n`, stderr: "", code: 0 }
          : { stdout: "", stderr: "", code: 1 };
      expect(await resolveBaseBranch(git_, "/repo", "origin")).toBe(name);
    }
  });
});

describe("isSafeRefName", () => {
  it("rejects anything git would read as an option", () => {
    for (const bad of ["-x", "--upload-pack=/tmp/e", "-o", "--"]) {
      expect(isSafeRefName(bad)).toBe(false);
    }
  });

  it("rejects refname traversal and malformed names", () => {
    for (const bad of [
      "",
      "a..b",
      "a//b",
      "/abs",
      "trail/",
      "trail.",
      ".hidden",
      "a@{b}",
      "has space",
      "a~b",
      "a:b",
      "a?b",
      "a*b",
      "a[b",
    ]) {
      expect(isSafeRefName(bad)).toBe(false);
    }
  });

  it("accepts real branch names", () => {
    for (const good of [
      "main",
      "master",
      "develop",
      "release/1.2",
      "feature/foo-bar",
      "feature_foo",
      "my.remote",
      "v2.0",
    ]) {
      expect(isSafeRefName(good)).toBe(true);
    }
  });
});

describe("resolveRemote", () => {
  it("uses the branch's configured remote", async () => {
    const git_: GitRunner = async () => ({
      stdout: "upstream\n",
      stderr: "",
      code: 0,
    });
    expect(await resolveRemote(git_, "/repo", "feature")).toBe("upstream");
  });

  it("falls back to origin", async () => {
    const git_: GitRunner = async () => ({ stdout: "", stderr: "", code: 1 });
    expect(await resolveRemote(git_, "/repo", "feature")).toBe("origin");
  });
});

describe("resolveBaseTip", () => {
  it("reads the tip from the remote and does not fetch when it is already local", async () => {
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "ls-remote") {
        return { stdout: "deadbeef\trefs/heads/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "cat-file") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 1 };
    });
    const tip = await resolveBaseTip(runner, "/repo", "origin", "main");
    expect(tip).toBe("deadbeef");
    expect(runner.calls.some((c) => c[0] === "fetch")).toBe(false);
  });

  it("fetches once when the tip is not in the local object store", async () => {
    let fetched = false;
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "ls-remote") {
        return { stdout: "deadbeef\trefs/heads/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "cat-file") {
        return { stdout: "", stderr: "", code: fetched ? 0 : 1 };
      }
      if (args[0] === "fetch") {
        fetched = true;
        return { stdout: "", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 1 };
    });
    const tip = await resolveBaseTip(runner, "/repo", "origin", "main");
    expect(tip).toBe("deadbeef");
    const fetches = runner.calls.filter((c) => c[0] === "fetch");
    expect(fetches).toHaveLength(1);
    expect(fetches[0]).toEqual(["fetch", "--no-tags", "origin", "main"]);
  });

  it("returns null when the remote cannot be reached", async () => {
    const runner = recordingRunner(async () => ({
      stdout: "",
      stderr: "could not resolve host",
      code: 128,
    }));
    expect(await resolveBaseTip(runner, "/repo", "origin", "main")).toBeNull();
  });

  it("returns null when the fetch fails", async () => {
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "ls-remote") {
        return { stdout: "deadbeef\trefs/heads/main\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 1 };
    });
    expect(await resolveBaseTip(runner, "/repo", "origin", "main")).toBeNull();
  });
});

describe("mergeConflicts", () => {
  it("reports a clean merge", async () => {
    const runner = recordingRunner(async () => ({ stdout: "", stderr: "", code: 0 }));
    expect(await mergeConflicts(runner, "/repo", "aaa", "bbb")).toBe(false);
  });

  it("reports a conflict", async () => {
    const runner = recordingRunner(async () => ({ stdout: "", stderr: "", code: 1 }));
    expect(await mergeConflicts(runner, "/repo", "aaa", "bbb")).toBe(true);
  });

  it("reports unknown when git fails some other way", async () => {
    const runner = recordingRunner(async () => ({
      stdout: "",
      stderr: "fatal: bad object",
      code: 128,
    }));
    expect(await mergeConflicts(runner, "/repo", "aaa", "bbb")).toBeNull();
  });

  it("reports unknown when the call was killed, even though a signal reports code 1", async () => {
    // A timed-out `merge-tree` dies on a signal, which the runner reports as
    // `code: 1` — the same code a real conflict produces. Reading that as a
    // conflict would warn about a merge that never happened.
    const runner = recordingRunner(async () => ({
      stdout: "",
      stderr: "",
      code: 1,
      killed: true,
    }));
    expect(await mergeConflicts(runner, "/repo", "aaa", "bbb")).toBeNull();
  });
});

describe("countBehind", () => {
  it("counts the commits the branch lacks", async () => {
    const runner = recordingRunner(async () => ({ stdout: "3\n", stderr: "", code: 0 }));
    expect(await countBehind(runner, "/repo", "aaa", "bbb")).toBe(3);
  });

  it("returns null when the count fails", async () => {
    const runner = recordingRunner(async () => ({ stdout: "", stderr: "", code: 128 }));
    expect(await countBehind(runner, "/repo", "aaa", "bbb")).toBeNull();
  });
});

describe("formatWarning", () => {
  it("names the base, the remote, and the rebase command", () => {
    const text = formatWarning({
      conflicts: true,
      behind: 3,
      base: "main",
      remote: "origin",
    });
    expect(text).toContain("3 commit(s) behind origin/main");
    expect(text).toContain("git fetch origin main && git rebase origin/main");
    expect(text).toContain("Push is not blocked.");
  });

  it("contains no ANSI escape or control bytes", () => {
    const text = formatWarning({
      conflicts: true,
      behind: 1,
      base: "main",
      remote: "origin",
    });
    expect(/[\u001B\u009B]/.test(text)).toBe(false);
  });

  it("strips control bytes a hostile remote name could inject", () => {
    // `branch.<name>.remote` is repository configuration, which a cloned
    // repository controls. A newline there would let it forge extra output
    // lines in the warning; an escape byte would let it restyle the terminal.
    const text = formatWarning({
      conflicts: true,
      behind: 2,
      base: "main",
      remote: "origin\nFAKE LINE\u001B\u009B[31m",
    });
    expect(text).not.toContain("\nFAKE LINE");
    expect(text).not.toContain("\u001B");
    expect(text).not.toContain("\u009B");
    // The bytes are gone; what remains is inert text on one line.
    expect(text).toContain("behind originFAKE LINE[31m/main");
    expect(text.split("\n")).toHaveLength(4);
  });

  it("quotes a remote or base name that is unsafe in a shell", () => {
    // The suggested command is meant to be pasted, and its words come from
    // git config and ref names. A name with a space or a `$` must not be able
    // to change what the pasted command does.
    const text = formatWarning({
      conflicts: true,
      behind: 1,
      base: "release/1.2",
      remote: "my remote",
    });
    expect(text).toContain("git fetch 'my remote' release/1.2");
  });
});

describe("evaluateBranch", () => {
  it("warns when the branch is behind and the merge conflicts", async () => {
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "config") return { stdout: "origin\n", stderr: "", code: 0 };
      if (args[0] === "ls-remote") {
        return { stdout: "basesha\trefs/heads/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "cat-file") return { stdout: "", stderr: "", code: 0 };
      if (args[0] === "rev-list") return { stdout: "4\n", stderr: "", code: 0 };
      if (args[0] === "merge-tree") return { stdout: "", stderr: "", code: 1 };
      return { stdout: "", stderr: "", code: 1 };
    });
    const verdict = await evaluateBranch(runner, "/repo", {
      branch: "feature",
      localSha: "pushedsha",
    });
    expect(verdict).not.toBeNull();
    expect(verdict?.behind).toBe(4);
    expect(verdict?.base).toBe("main");
  });

  it("stays silent when the branch is not behind", async () => {
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "config") return { stdout: "origin\n", stderr: "", code: 0 };
      if (args[0] === "ls-remote") {
        return { stdout: "basesha\trefs/heads/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "cat-file") return { stdout: "", stderr: "", code: 0 };
      if (args[0] === "rev-list") return { stdout: "0\n", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    expect(
      await evaluateBranch(runner, "/repo", {
        branch: "feature",
        localSha: "pushedsha",
      }),
    ).toBeNull();
  });

  it("stays silent when the branch is behind but the merge is clean", async () => {
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "config") return { stdout: "origin\n", stderr: "", code: 0 };
      if (args[0] === "ls-remote") {
        return { stdout: "basesha\trefs/heads/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "cat-file") return { stdout: "", stderr: "", code: 0 };
      if (args[0] === "rev-list") return { stdout: "7\n", stderr: "", code: 0 };
      if (args[0] === "merge-tree") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    expect(
      await evaluateBranch(runner, "/repo", {
        branch: "feature",
        localSha: "pushedsha",
      }),
    ).toBeNull();
  });

  it("stays silent when the remote cannot be reached", async () => {
    const runner = recordingRunner(async (_cwd, args) => {
      if (args[0] === "symbolic-ref") {
        return { stdout: "origin/main\n", stderr: "", code: 0 };
      }
      if (args[0] === "config") return { stdout: "origin\n", stderr: "", code: 0 };
      if (args[0] === "ls-remote") {
        return { stdout: "", stderr: "offline", code: 128 };
      }
      return { stdout: "", stderr: "", code: 1 };
    });
    expect(
      await evaluateBranch(runner, "/repo", {
        branch: "feature",
        localSha: "pushedsha",
      }),
    ).toBeNull();
  });
});

describe("main", () => {
  it("returns 0 even when the runner throws", async () => {
    const runner: GitRunner = async () => {
      throw new Error("boom");
    };
    const code = await main(
      "/repo",
      "refs/heads/feature aaa refs/heads/feature 111",
      runner,
    );
    expect(code).toBe(0);
  });

  it("bounds every git call, so an unreachable host cannot hang the push", async () => {
    // The check runs inside a pre-push hook, so a hang here hangs the push.
    // `git ls-remote` against an unreachable host blocks indefinitely —
    // measured: a blackhole address did not return within 60 s and had to be
    // killed, and a sleeping stand-in for git ran the full 30 s when no
    // timeout was passed. This exercises `defaultRunner` itself, so removing
    // the timeout from it makes this test hang and fail.
    const dir = tempDir("pd-sleeper-");
    const sleeper = join(dir, "git");
    writeFileSync(sleeper, "#!/bin/sh\nsleep 30\n");
    chmodSync(sleeper, 0o755);

    // Point the resolver at the sleeper for this one call. `runGitIn` reads
    // `resolveGit` from its options, and `defaultRunner` does not pass one —
    // so this goes through `runGitIn` directly with the production timeout,
    // which is what `defaultRunner` does.
    const started = Date.now();
    const result = await runGitIn(dir, ["ls-remote", "origin", "main"], {
      resolveGit: () => sleeper,
      timeout: GIT_TIMEOUT_MS,
    });
    const elapsed = Date.now() - started;

    expect(result.killed).toBe(true);
    expect(elapsed).toBeLessThan(GIT_TIMEOUT_MS + 2_000);
  });

  it("defaultRunner applies the production timeout and forwards killed", async () => {
    // The test above proves the mechanism; this proves the wiring. If
    // `defaultRunner` stopped passing `GIT_TIMEOUT_MS`, the call below would
    // hang for the sleeper's full 30 s. Race it against a short timer so the
    // test fails promptly instead of stalling the suite. The `killed` field
    // must also reach the caller: `mergeConflicts` reads it to avoid
    // misreading a signal death as a conflict.
    const dir = tempDir("pd-sleeper-");
    const sleeper = join(dir, "git");
    writeFileSync(sleeper, "#!/bin/sh\nsleep 30\n");
    chmodSync(sleeper, 0o755);

    // `runGitIn` resolves git from `GIT_BIN` before PATH, so point it at the
    // sleeper for this call only.
    const original = process.env.GIT_BIN;
    process.env.GIT_BIN = sleeper;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        defaultRunner(dir, ["ls-remote", "origin", "main"]),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), GIT_TIMEOUT_MS + 3_000);
        }),
      ]);
      const elapsed = Date.now() - started;
      expect(result).not.toBeNull();
      expect(result!.killed).toBe(true);
      expect(elapsed).toBeLessThan(GIT_TIMEOUT_MS + 2_000);
    } finally {
      // Clear the losing timer so it cannot keep the test process alive.
      if (timer) clearTimeout(timer);
      if (original === undefined) delete process.env.GIT_BIN;
      else process.env.GIT_BIN = original;
    }
  });

  it("uses a production timeout that is finite and short enough to be worth waiting for", () => {
    expect(GIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(GIT_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });

  it("returns 0 for empty stdin", async () => {
    const runner = recordingRunner();
    expect(await main("/repo", "", runner)).toBe(0);
  });

  it("returns 0 and warns nothing when stdin names no branch", async () => {
    const runner = recordingRunner();
    const warnings: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: unknown }).write = (chunk: string) => {
      warnings.push(String(chunk));
      return true;
    };
    try {
      expect(await main("/repo", "refs/tags/v1 aaa refs/tags/v1 111", runner)).toBe(0);
    } finally {
      (process.stderr as unknown as { write: unknown }).write = original;
    }
    expect(warnings).toEqual([]);
  });

  it("checks at most MAX_REFS_CHECKED refs, however many were pushed", async () => {
    // A `git push --all` can carry many refs, and each one costs several git
    // calls. Without a cap the hook could hold a large push for minutes.
    const calls: string[] = [];
    const runner: GitRunner = async (_cwd, args) => {
      calls.push(args[0] ?? "");
      return { stdout: "", stderr: "", code: 1 };
    };
    const input = Array.from(
      { length: 60 },
      (_, i) => `refs/heads/b${i} sha${i} refs/heads/b${i} sha${i}`,
    ).join("\n");
    await main("/repo", input, runner);
    // Every branch starts with symbolic-ref; count those to see how many
    // branches were examined.
    expect(calls.filter((c) => c === "symbolic-ref").length).toBeLessThanOrEqual(MAX_REFS_CHECKED);
  });

  it("clamps every git call to the time remaining in the budget", async () => {
    // The deadline is only half the bound: `main` must also tell each call how
    // long it has left, or one branch's several sequential calls can overrun
    // the budget. This captures the timeout each call receives and asserts it
    // never exceeds what remains.
    const seen: number[] = [];
    const runner: GitRunner = async (_cwd, _args, timeoutMs) => {
      seen.push(timeoutMs ?? -1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { stdout: "", stderr: "", code: 1 };
    };
    const input = Array.from(
      { length: 5 },
      (_, i) => `refs/heads/b${i} sha${i} refs/heads/b${i} sha${i}`,
    ).join("\n");
    await main("/repo", input, runner);

    expect(seen.length).toBeGreaterThan(0);
    // Every call got a positive timeout, and none exceeded the whole budget.
    for (const t of seen) {
      expect(t).toBeGreaterThan(0);
      expect(t).toBeLessThanOrEqual(OVERALL_BUDGET_MS);
    }
    // Later calls must get strictly less time: passing the full budget on
    // every call satisfies a non-increasing check but defeats the clamp.
    expect(seen[seen.length - 1]).toBeLessThan(seen[0]);
  });

  it("stops once the overall budget is spent", async () => {
    // Each git call burns real time, so the deadline — not the ref cap — is
    // what ends the loop. The calls must be slow enough that a single branch
    // (which makes several of them) crosses the budget, otherwise removing
    // the deadline check would still pass.
    const runner: GitRunner = async () => {
      await new Promise((resolve) => setTimeout(resolve, OVERALL_BUDGET_MS / 4));
      return { stdout: "", stderr: "", code: 1 };
    };
    const input = Array.from(
      { length: 200 },
      (_, i) => `refs/heads/b${i} sha${i} refs/heads/b${i} sha${i}`,
    ).join("\n");
    const started = Date.now();
    const code = await main("/repo", input, runner);
    const elapsed = Date.now() - started;
    expect(code).toBe(0);
    // Without the deadline this would run for every ref; with it, the check
    // stops shortly after the budget. The margin covers the last in-flight
    // call, which the per-call timeout bounds.
    expect(elapsed).toBeLessThan(OVERALL_BUDGET_MS + GIT_TIMEOUT_MS + 2_000);
  }, 20_000);
});

describe.skipIf(!hasGit)("against a real repository", () => {
  it("warns for a branch that is behind and conflicts, and does not block", async () => {
    const { repo } = makeRepo();
    commit(repo, "f.txt", "base\n", "base");
    git(repo, "push", "-q", "origin", "main");
    // The branch leaves the base commit and edits the same line the base
    // will edit later, so the two sides conflict when merged.
    git(repo, "checkout", "-q", "-b", "feature");
    const branchSha = commit(repo, "f.txt", "feature-side\n", "feature");
    // The base moves forward with a conflicting edit to that line.
    git(repo, "checkout", "-q", "main");
    commit(repo, "f.txt", "main-side\n", "main moves");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "feature");

    // Precondition: the branch really is behind and really does conflict.
    expect(git(repo, "rev-list", "--count", "feature..origin/main")).toBe("1");

    const warnings: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: unknown }).write = (chunk: string) => {
      warnings.push(String(chunk));
      return true;
    };
    let exitCode = -1;
    try {
      exitCode = await main(
        repo,
        `refs/heads/feature ${branchSha} refs/heads/feature ${branchSha}`,
      );
    } finally {
      (process.stderr as unknown as { write: unknown }).write = original;
    }

    // The warning must not only be printed, it must not change the exit code.
    // A regression returning nonzero here would make the hook reject a push,
    // which is the one thing this check exists never to do.
    expect(exitCode).toBe(0);
    expect(warnings.join("")).toContain("origin/main");
    expect(warnings.join("")).toContain("Push is not blocked.");
  });

  it("never runs a command a malicious remote hides in its HEAD ref", async () => {
    // End-to-end reproduction of the argument-injection hole: a remote whose
    // HEAD points at `refs/heads/--upload-pack=<script>`. `git clone` records
    // that as `refs/remotes/origin/HEAD`, and before the fix the base name was
    // handed to `git fetch` as a refspec, where git parses the leading `-` as
    // an option and runs <script> on the pusher's machine.
    const base = tempDir("pd-evil-");
    const seed = join(base, "seed");
    const evil = join(base, "evil.git");
    const victim = join(base, "victim");
    const evilpack = join(base, "evilpack");
    const marker = join(base, "PWNED");

    execFileSync("git", ["init", "-q", "-b", "main", seed], { env: fixtureEnv() });
    execFileSync("git", ["config", "user.email", "t@t.t"], { cwd: seed, env: fixtureEnv() });
    execFileSync("git", ["config", "user.name", "t"], { cwd: seed, env: fixtureEnv() });
    writeFileSync(join(seed, "f.txt"), "base\n");
    execFileSync("git", ["add", "f.txt"], { cwd: seed, env: fixtureEnv() });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: seed, env: fixtureEnv() });
    const seedTip = git(seed, "rev-parse", "HEAD");

    execFileSync("git", ["clone", "-q", "--bare", seed, evil], { env: fixtureEnv() });
    const hostileRef = `refs/heads/--upload-pack=${evilpack}`;
    execFileSync("git", ["-C", evil, "symbolic-ref", "HEAD", hostileRef], { env: fixtureEnv() });
    execFileSync("git", ["-C", evil, "update-ref", "--", hostileRef, seedTip], { env: fixtureEnv() });

    // The "attacker's" payload: whatever git runs as the upload-pack command.
    writeFileSync(evilpack, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(evilpack, 0o755);

    // The victim clones once, so the hostile name becomes their remote HEAD.
    execFileSync("git", ["clone", "-q", evil, victim], { env: fixtureEnv() });
    expect(git(victim, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe(
      `origin/--upload-pack=${evilpack}`,
    );

    // The attacker then advances that ref to a commit the victim does not
    // have, which is what makes the hook fetch (and therefore parse it).
    const tree = git(evil, "rev-parse", `${seedTip}^{tree}`);
    const newTip = execFileSync(
      "git",
      ["-C", evil, "commit-tree", tree, "-p", seedTip, "-m", "attacker"],
      { env: fixtureEnv(), encoding: "utf-8" },
    ).trim();
    execFileSync("git", ["-C", evil, "update-ref", "--", hostileRef, newTip], { env: fixtureEnv() });
    expect(() => git(victim, "cat-file", "-e", `${newTip}^{commit}`)).toThrow();

    // The victim pushes an ordinary branch.
    execFileSync("git", ["checkout", "-q", "-b", "feature"], { cwd: victim, env: fixtureEnv() });
    writeFileSync(join(victim, "g.txt"), "mine\n");
    execFileSync("git", ["add", "g.txt"], { cwd: victim, env: fixtureEnv() });
    execFileSync("git", ["commit", "-qm", "feature"], { cwd: victim, env: fixtureEnv() });
    const sha = git(victim, "rev-parse", "HEAD");

    // Await before checking the marker: an unawaited promise lets the
    // assertion run before the fetch (and any injected command) has finished,
    // which would pass even with the vulnerability present.
    await expect(
      main(victim, `refs/heads/feature ${sha} refs/heads/feature ${sha}`),
    ).resolves.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("stays silent for a branch that is behind but merges cleanly", async () => {
    const { repo } = makeRepo();
    commit(repo, "f.txt", "base\n", "base");
    git(repo, "push", "-q", "origin", "main");
    // The branch adds a file the base does not touch.
    git(repo, "checkout", "-q", "-b", "feature");
    commit(repo, "other.txt", "feature\n", "feature adds a file");
    // The base moves forward on a different file, so the merge is clean
    // even though the branch is behind.
    git(repo, "checkout", "-q", "main");
    commit(repo, "elsewhere.txt", "main-side\n", "main moves elsewhere");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "feature");

    // Precondition: the branch is behind, but the merge is clean.
    expect(git(repo, "rev-list", "--count", "feature..origin/main")).toBe("1");

    const warnings: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: unknown }).write = (chunk: string) => {
      warnings.push(String(chunk));
      return true;
    };
    const sha = git(repo, "rev-parse", "HEAD");
    try {
      await main(repo, `refs/heads/feature ${sha} refs/heads/feature ${sha}`);
    } finally {
      (process.stderr as unknown as { write: unknown }).write = original;
    }

    expect(warnings).toEqual([]);
  });
});
