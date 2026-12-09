import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { execGit } from "./bash-tool-call.ts";
import {
  fixtureEnv,
  gitChildEnv,
  LOCAL_REPO_ENV_VARS,
  MAX_OUTPUT_BYTES,
  missingLocalRepoEnvVars,
  runGitIn,
  runIn,
} from "./git-env.ts";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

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

/** A repository `git init` will accept regardless of the environment this test
 * process inherited — the same guard the #43 fixture uses. */
const initRepo = (root: string): void => {
  execFileSync("git", ["init", "-q"], { cwd: root, env: fixtureEnv(), stdio: "pipe" });
};

const dirs: string[] = [];
const tempRepo = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  initRepo(dir);
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const realGitDir = (root: string): string => realpathSync(join(root, ".git"));

describe("runGitIn", () => {
  it.skipIf(!hasGit)("is not retargeted by an inherited GIT_DIR", async () => {
    // The issue-#49 mechanism, on the shared runner both call sites use. With
    // GIT_DIR set, git resolves the OTHER repository even when told `-C <own>`
    // or given a cwd, so without the scrub this reports victim/.git.
    const own = tempRepo("ge-own-");
    const victim = tempRepo("ge-victim-");
    const res = await withEnv({ GIT_DIR: join(victim, ".git"), GIT_WORK_TREE: victim }, () =>
      runGitIn(own, ["rev-parse", "--absolute-git-dir"]),
    );
    expect(res.code).toBe(0);
    expect(realpathSync(res.stdout.trim())).toBe(realGitDir(own));
    expect(realpathSync(res.stdout.trim())).not.toBe(realGitDir(victim));
  });

  it.skipIf(!hasGit)("is not retargeted by an inherited GIT_WORK_TREE", async () => {
    const own = tempRepo("ge-own-");
    const victim = tempRepo("ge-victim-");
    const res = await withEnv({ GIT_WORK_TREE: victim }, () =>
      runGitIn(own, ["rev-parse", "--show-toplevel"]),
    );
    expect(res.code).toBe(0);
    expect(realpathSync(res.stdout.trim())).toBe(realpathSync(own));
  });

  it.skipIf(!hasGit)("reports a working directory that is not there as a failure", async () => {
    // A spawn failure must arrive as an exit code, not as a rejection: every
    // caller treats a non-zero code as "no answer" and none of them catch.
    const res = await runGitIn(join(tmpdir(), "ge-does-not-exist-"), ["status"]);
    expect(res.code).not.toBe(0);
    expect(res.stdout).toBe("");
  });

  it.skipIf(!hasGit)("reports a cwd that names a file as a failure, not a rejection", async () => {
    // `spawn` throws *synchronously* for ENOTDIR (a path that exists but is not
    // a directory) where it emits an event for ENOENT. Unhandled, the throw
    // escapes as a rejection and the `tool_call` handler that awaited it blocks
    // the operator's command — which is exactly what this guard must never do.
    // `applyCd` resolves `cd <file>` to that file, so `cd <file> && git commit`
    // reaches here with a non-directory cwd.
    const file = join(tmpdir(), "ge-a-file-not-a-dir");
    writeFileSync(file, "x");
    dirs.push(file);
    const res = await runGitIn(file, ["status"]);
    expect(res.code).not.toBe(0);
    expect(res.stdout).toBe("");
  });

  it.skipIf(!hasGit)("reports a put-down child as a failure, not a success", async () => {
    // `close` hands back a null code when the child died on a signal. Reading
    // that as 0 would make a killed `git diff` look like a complete answer.
    // The child ignores SIGTERM, so the SIGKILL escalation is what reaps it;
    // killGraceMs shortens that grace so the test proves the escalation
    // without waiting the production 5 s.
    const bin = mkdtempSync(join(tmpdir(), "ge-kill-"));
    dirs.push(bin);
    writeFileSync(join(bin, "git"), '#!/bin/sh\ntrap "" TERM\nexec sleep 30\n', { mode: 0o755 });
    const res = await withEnv({ GIT_BIN: join(bin, "git") }, () =>
      runGitIn(tmpdir(), ["status"], { timeout: 100, killGraceMs: 150 }),
    );
    expect(res.killed).toBe(true);
    expect(res.code).not.toBe(0);
  }, 20_000);

  it.skipIf(!hasGit)("settles when a descendant outlives the child holding the pipes", async () => {
    // `close` waits for stdio, so a child that exits while a detached descendant
    // keeps the inherited pipes open would hold this promise -- and the
    // `tool_call` handler awaiting it -- for that descendant's whole lifetime,
    // past any timeout. Measured without the idle grace: a 300 ms timeout took
    // 30 s. The idle timer armed after `exit` is what bounds it.
    const bin = mkdtempSync(join(tmpdir(), "ge-idle-"));
    dirs.push(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\n(sleep 30 &)\nexit 0\n", { mode: 0o755 });
    const start = Date.now();
    const res = await withEnv({ GIT_BIN: join(bin, "git") }, () =>
      runGitIn(tmpdir(), ["status"], { timeout: 10_000 }),
    );
    expect(Date.now() - start).toBeLessThan(3_000);
    expect(res.code).toBe(0);
  }, 20_000);

  it.skipIf(!hasGit)(
    "settles despite output that keeps extending the idle grace",
    async () => {
      // Each chunk re-arms the idle timer, so output alone used to postpone
      // the result forever. The absolute post-exit bound must win over it.
      const bin = mkdtempSync(join(tmpdir(), "ge-noisy-"));
      dirs.push(bin);
      writeFileSync(
        join(bin, "git"),
        "#!/bin/sh\n" +
          "(\n" +
          "  i=0\n" +
          "  while [ \"$i\" -lt 200 ]; do\n" +
          "    printf x\n" +
          "    sleep 0.02\n" +
          "    i=$((i + 1))\n" +
          "  done\n" +
          ") &\n" +
          "exit 0\n",
        { mode: 0o755 },
      );
      const start = Date.now();
      const res = await withEnv({ GIT_BIN: join(bin, "git") }, () =>
        runGitIn(tmpdir(), ["status"], { timeout: 10_000 }),
      );
      expect(Date.now() - start).toBeLessThan(2_500);
      expect(res.code).toBe(0);
    },
    10_000,
  );

  it("uses the git binary named by GIT_BIN", async () => {
    const bin = mkdtempSync(join(tmpdir(), "ge-override-"));
    dirs.push(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nprintf fake-git-marker\n", {
      mode: 0o755,
    });
    const res = await withEnv({ GIT_BIN: join(bin, "git") }, () =>
      runGitIn(tmpdir(), ["status"]),
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("fake-git-marker");
  });

  it("reports a missing git binary as a failure, not a rejection", async () => {
    const repo = tempRepo("ge-missing-");
    const res = await runGitIn(repo, ["status"], { resolveGit: () => null });
    expect(res.code).not.toBe(0);
    expect(res.stdout).toBe("");
  });

  it.skipIf(!hasGit)("leaves the parent environment untouched", async () => {
    // Only the child is narrowed. This process inherited those variables for a
    // reason, and another consumer may rely on them.
    const own = tempRepo("ge-own-");
    const victim = tempRepo("ge-victim-");
    await withEnv({ GIT_DIR: join(victim, ".git") }, async () => {
      await runGitIn(own, ["status"]);
      expect(process.env.GIT_DIR).toBe(join(victim, ".git"));
    });
  });
});

describe("runIn output bounds", () => {
  it("bounds stdout and reports that it was truncated", async () => {
    const size = 5 * 1024 * 1024;
    const result = await runIn(process.execPath, tmpdir(), [
      "-e",
      `process.stdout.write(Buffer.alloc(${size}, 120))`,
    ]);
    expect(result.code).toBe(0);
    expect(result.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBe(MAX_OUTPUT_BYTES);
  });

  it("bounds stderr and reports that it was truncated", async () => {
    const size = 5 * 1024 * 1024;
    const result = await runIn(process.execPath, tmpdir(), [
      "-e",
      `process.stderr.write(Buffer.alloc(${size}, 120))`,
    ]);
    expect(result.code).toBe(0);
    expect(result.stderrTruncated).toBe(true);
    expect(Buffer.byteLength(result.stderr)).toBe(MAX_OUTPUT_BYTES);
  });
});

describe("execGit", () => {
  it.skipIf(!hasGit)("stays in the repository it was given, under an inherited GIT_DIR", async () => {
    // The `lib/bash-tool-call.ts` site from issue #49: it used `pi.exec`, whose
    // options carry no `env`, so the child inherited GIT_DIR and the branch
    // lookup answered for the hook's repository instead of the session's.
    const own = tempRepo("ge-own-");
    const victim = tempRepo("ge-victim-");
    writeFileSync(join(own, "marker"), "own");
    const res = await withEnv({ GIT_DIR: join(victim, ".git"), GIT_WORK_TREE: victim }, () =>
      execGit({ cwd: own }, ["rev-parse", "--absolute-git-dir"]),
    );
    expect(res.code).toBe(0);
    expect(realpathSync(res.stdout.trim())).toBe(realGitDir(own));
  });
});

describe("LOCAL_REPO_ENV_VARS", () => {
  it.skipIf(!hasGit)("covers what the installed git calls local", () => {
    // The list is a snapshot of `git rev-parse --local-env-vars`. A test that
    // only compares the constant to itself cannot notice a git upgrade adding
    // a variable that every git child would then inherit — so this asks the
    // installed git.
    // The list may be ahead of an older installed git; it may not be behind it.
    // A failure here means: add the missing name, do not delete this test.
    const reported = execFileSync("git", ["rev-parse", "--local-env-vars"], {
      stdio: "pipe",
      env: fixtureEnv(),
    })
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    // Report the sets, not just a boolean: the fix is "add the missing name".
    expect({
      missing: missingLocalRepoEnvVars(reported),
    }).toEqual({ missing: [] });
  });

  it("allows the declared list to be ahead of an older installed git", () => {
    const olderGit = LOCAL_REPO_ENV_VARS.slice(0, -1);
    expect({
      missing: missingLocalRepoEnvVars(olderGit),
    }).toEqual({ missing: [] });
  });

  it("is unset by the pre-push hook for every name in the list", () => {
    // The hook is the second layer: a fixture added later that forgets to scrub
    // must still be unable to write into the repository being pushed. Keeping the
    // hook's list equal to this one is what makes that true, and the only way to
    // notice the two drifting apart is to read the file. GIT_OBJECT_DIRECTORY is
    // the sharp one: alone it redirects a write without naming another repo.
    //
    // The hook file lives at the REPOSITORY ROOT, not in `extensions/`: lefthook
    // looks for `lefthook.yml` at the git root and nowhere else, so a copy under
    // `extensions/` is never loaded and the scrub below would never run. This
    // path is the thing that pins that location, so it fails loudly if the file
    // moves back.
    const hook = readFileSync(join(import.meta.dir, "..", "..", "lefthook.yml"), "utf8");
    // Scope to the pre-push `validate` job's own block: a future comment or
    // command ANYWHERE else in the file that happens to contain both
    // "env -u" and "bun run validate" must not satisfy this pin while the
    // real command loses its scrubbing. The block runs from the `validate:`
    // job key to the next key at job indentation (or dedent).
    const rows = hook.split("\n");
    const pushAt = rows.findIndex((row) => /^pre-push:\s*$/.test(row));
    const jobAt = rows.findIndex(
      (row, i) => i > pushAt && /^ {4}validate:\s*$/.test(row),
    );
    expect(pushAt).toBeGreaterThanOrEqual(0);
    expect(jobAt).toBeGreaterThan(pushAt);
    const after = rows.slice(jobAt + 1);
    const end = after.findIndex(
      (row) => row.trim() !== "" && /^ {0,4}\S/.test(row),
    );
    const job = end === -1 ? after : after.slice(0, end);
    const matches = job.filter(
      (row) => row.includes("env -u") && row.includes("bun run validate"),
    );
    expect(matches).toHaveLength(1);
    const line = matches[0];
    for (const key of LOCAL_REPO_ENV_VARS) {
      expect({ [key]: line!.includes(`-u ${key}`) }).toEqual({ [key]: true });
    }
  });
});

describe("fixtureEnv", () => {
  it("drops every local-repository variable and still honours the extras", () => {
    // Pins what the helper does: every name in the constant is removed, and
    // the extras are applied first so passing one cannot defeat the scrub. It
    // cannot pin membership of the constant — dropping a name from
    // `LOCAL_REPO_ENV_VARS` leaves this green, and the "covers what the
    // installed git calls local" test in the block above is what catches that.
    const vars = Object.fromEntries(LOCAL_REPO_ENV_VARS.map((key) => [key, "/nonexistent"]));
    const saved = Object.entries(vars).map(([key, value]) => [key, process.env[key]] as const);
    for (const [key, value] of Object.entries(vars)) process.env[key] = value;
    try {
      const env = fixtureEnv();
      for (const key of LOCAL_REPO_ENV_VARS) {
        expect({ [key]: env[key] }).toEqual({ [key]: undefined });
      }
      // The extras are applied before the scrub, so passing a local-repository
      // variable cannot defeat it.
      expect(fixtureEnv({ GIT_DIR: "/nonexistent" }).GIT_DIR).toBeUndefined();
      expect(fixtureEnv({ FIXTURE_PROBE: "kept" }).FIXTURE_PROBE).toBe("kept");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("gitChildEnv", () => {
  it("keeps the no-prompt hardening and drops every local-repository variable", () => {
    const vars = Object.fromEntries(LOCAL_REPO_ENV_VARS.map((key) => [key, "/nonexistent"]));
    const saved = Object.entries(vars).map(([key, value]) => [key, process.env[key]] as const);
    Object.assign(process.env, vars);
    try {
      const env = gitChildEnv();
      for (const key of LOCAL_REPO_ENV_VARS) expect(env[key]).toBeUndefined();
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.GIT_ASKPASS).toBe("");
      // The list must be the whole of what git calls local, not a subset that
      // happens to cover the names a test exercises.
      expect(LOCAL_REPO_ENV_VARS).toContain("GIT_INDEX_FILE");
      expect(LOCAL_REPO_ENV_VARS).toContain("GIT_COMMON_DIR");
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
