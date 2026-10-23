import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { execGit } from "./bash-tool-call.ts";
import { gitChildEnv, LOCAL_REPO_ENV_VARS, runGitIn } from "./git-env.ts";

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
  const env = { ...process.env };
  for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
  execFileSync("git", ["init", "-q"], { cwd: root, env, stdio: "pipe" });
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
    // The list is a snapshot of `git rev-parse --local-env-vars`. A test that only
    // compares the constant to itself cannot notice a git upgrade adding a variable
    // that every git child would then inherit — so this asks the installed git.
    // A failure here means: extend the list, do not delete this test.
    const env = { ...process.env };
    for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
    const reported = execFileSync("git", ["rev-parse", "--local-env-vars"], { stdio: "pipe", env })
      .toString()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .sort();
    const declared: readonly string[] = [...LOCAL_REPO_ENV_VARS].sort();
    // Report the sets, not just a boolean: the fix is "add the missing name".
    expect({ missing: reported.filter((key) => !declared.includes(key)) }).toEqual({ missing: [] });
    expect({ stale: declared.filter((key) => !reported.includes(key)) }).toEqual({ stale: [] });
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
