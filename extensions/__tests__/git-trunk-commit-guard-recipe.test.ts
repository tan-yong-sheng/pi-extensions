import { describe, expect, it } from "bun:test";
import protectGitBranches from "../git-trunk-commit-guard.ts";

describe("trunk commit guard — refusal recipe", () => {
  type Handler = (
    event: unknown,
    ctx: { cwd: string },
  ) => Promise<{ block?: boolean; reason?: string } | undefined>;

  /** Registers the real handler against a fake pi, and returns a runner. */
  function harness(branch: string | null) {
    let handler: Handler | undefined;
    const pi = {
      on(_event: string, registered: Handler) {
        handler = registered;
      },
    };
    // The git seam moved out of the Pi context (issue #49): `execGit` spawns
    // git itself, so `pi.exec` is no longer in the path. Pass the runner as
    // the handler's second argument instead.
    const runGit = (_ctx: { cwd: string }, args: string[]) => {
      if (args[0] !== "symbolic-ref") return Promise.resolve({ code: 1, stdout: "", stderr: "" });
      // The guard asks for the fully qualified ref, so that is what git
      // answers. A same-named tag would make the `--short` form ambiguous.
      return Promise.resolve(
        branch === null
          ? { code: 1, stdout: "", stderr: "" }
          : { code: 0, stdout: `refs/heads/${branch}\n`, stderr: "" },
      );
    };
    protectGitBranches(pi as never, runGit as never);
    return async (
      command: string,
      cwd: string,
    ): Promise<{ block?: boolean; reason?: string } | undefined> =>
      await handler?.({ toolName: "bash", input: { command } }, { cwd });
  }

  it("names both worktree forms so the model can pick the one that fits", async () => {
    // The two git forms are not interchangeable: `-b` creates the branch
    // and fails when it exists, the checkout form does the reverse. With
    // no branch name to substitute, the refusal has to name both.
    const run = harness("main");
    const decision = await run("git commit -m hi", "/repo");
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain(
      "git worktree add -b '<branch name>' .worktrees/'<encoded branch name>'",
    );
    expect(decision?.reason).toContain(
      "git worktree add .worktrees/'<encoded branch name>' '<branch name>'",
    );
  });

  it("names the protected branch the checkout is on", async () => {
    // OCR medium: the protected set is main, master, release and
    // production — telling a model on `master` to stay on `main` names a
    // branch it is not on.
    for (const branch of ["main", "master", "release", "production"]) {
      const run = harness(branch);
      const decision = await run("git commit -m hi", "/repo");
      expect(decision?.block, branch).toBe(true);
      expect(decision?.reason, branch).toContain(`Keep this checkout on ${branch}`);
    }
  });

  it("leaves a commit off trunk alone", async () => {
    const run = harness("feature-x");
    expect(await run("git commit -m hi", "/repo")).toBeUndefined();
  });

  it("does not point at a repository root it cannot identify", async () => {
    // OCR medium: with an unresolvable target the guard does not know
    // which repository the relative `.worktrees/<branch>` path belongs
    // to, so the refusal must not present it as directly runnable from
    // "the repository root".
    const run = harness("main");
    const decision = await run('GIT_DIR="$GIT" git commit -m hi', "/repo");
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("unresolvable repo");
    expect(decision?.reason).not.toContain("run from the repository root");
    expect(decision?.reason).toContain("does not identify");
  });
});
