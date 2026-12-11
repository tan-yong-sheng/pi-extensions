import { describe, expect, it } from "bun:test";
import { decideBranchGuard, findBranchMoves } from "../git-branch-move-guard.ts";

/** Repo lookup over the `{ cwd, gitDir }` shape the guard reports. */
type Repo = { cwd: string; gitDir?: string };

describe("refusal recipes — the worktree command to run instead", () => {
  const branchAt = (repo: Repo): string | null =>
    repo.cwd.startsWith("/proj") ? "main" : repo.cwd.startsWith("/task") ? "feature-task" : null;

  it("names the create form when the move would create the branch", async () => {
    // `git worktree add -b feat` is the only form that creates the branch;
    // the checkout form fails with "invalid reference" on a missing ref.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch -c feat", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add -b feat .worktrees/feat");
    }
  });

  it("names the checkout form when the branch already exists", async () => {
    // `git worktree add -b feat` fails with "a branch named 'feat' already
    // exists" here, so the recipe has to follow the move's intent.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add .worktrees/feat feat");
      expect(decision.reason).not.toContain("add -b feat");
    }
  });

  it("quotes a branch name a shell would act on", async () => {
    // A refname cannot contain spaces, so the hostile name has to be one
    // git would actually accept: `feat;rm` is a valid branch name.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch 'feat;rm'", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain(
        "git worktree add '.worktrees/feat%3Brm' 'feat;rm'",
      );
    }
  });

  it("carries the start point of a refused creation into the recipe", async () => {
    // A recipe without the start point creates the branch at HEAD — a
    // different history than the refused move intended.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch -c feat main", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add -b feat .worktrees/feat main");
    }
  });

  it("uses the orphan form for a refused orphan creation", async () => {
    // An orphan branch starts with no history, which the plain create
    // form cannot express. The two-step form works on every git version:
    // `worktree add --orphan` changed its argument order after 2.43.
    const decision = await decideBranchGuard(
      findBranchMoves("git checkout --orphan feat", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain(
        "git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch --orphan feat",
      );
      expect(decision.reason).not.toContain("add -b feat");
    }
  });

  it("uses the two-step form for a refused force-create", async () => {
    // `switch -C`/`checkout -B` reset the branch when it already exists,
    // where the plain create form fails — so the recipe must not be the
    // plain create form.
    for (const cmd of ["git switch -C feat", "git checkout -B feat"]) {
      const decision = await decideBranchGuard(
        findBranchMoves(cmd, "/proj"),
        branchAt,
        "/proj",
      );
      expect(decision.blocked, cmd).toBe(true);
      if (decision.blocked) {
        expect(decision.reason, cmd).toContain(
          "git worktree add --detach .worktrees/feat && git -C .worktrees/feat switch -C feat",
        );
        expect(decision.reason, cmd).not.toContain("add -b feat");
      }
    }
  });

  it("gives distinct directories to branches that differ only in a trailing dot", async () => {
    // Windows strips trailing dots, so `feat` and `feat.` would name one
    // directory there and one branch's recipe would land on the other's. The
    // encoder escapes every trailing dot, so the two recipes name different
    // paths. Removing that escape leaves the suites green while the collision
    // returns, so the paths are asserted, not just the branch names.
    const plain = await decideBranchGuard(
      findBranchMoves("git switch -c feat", "/proj"),
      branchAt,
      "/proj",
    );
    const dotted = await decideBranchGuard(
      findBranchMoves("git switch -c feat.", "/proj"),
      branchAt,
      "/proj",
    );
    expect(plain.blocked).toBe(true);
    expect(dotted.blocked).toBe(true);
    if (!plain.blocked || !dotted.blocked) throw new Error("expected both blocked");
    expect(plain.reason).toContain("git worktree add -b feat .worktrees/feat");
    // The path is quoted: `%` is not shell-safe.
    expect(dotted.reason).toContain("git worktree add -b feat. '.worktrees/feat%2E'");
    expect(dotted.reason).not.toContain("add -b feat. .worktrees/feat ");
  });

  it("gives distinct directories to branches that differ only in a slash", async () => {
    // `feat/x` and `feat+x` are distinct branches; a shared directory
    // would send one of them to a path the other already holds.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch -c feat/x", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      // The path is quoted: `%` is not shell-safe.
      expect(decision.reason).toContain("git worktree add -b feat/x '.worktrees/feat%2Fx'");
    }
  });

  it("keeps a quote inside a created branch name intact", async () => {
    // The display label cannot carry the name back: `foo'bar` is a valid
    // refname, so `new branch 'foo'bar'` is ambiguous. The scanner keeps
    // the name in its own field and the recipe quotes it.
    const decision = await decideBranchGuard(
      findBranchMoves('git switch -c "foo\'bar"', "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add -b 'foo'\\''bar' '.worktrees/foo%27bar'");
    }
  });

  it("falls back to both forms when the target carries no name", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch $BR", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain(
        "git worktree add -b '<branch name>' .worktrees/'<encoded branch name>'",
      );
      expect(decision.reason).toContain(
        "git worktree add .worktrees/'<encoded branch name>' '<branch name>'",
      );
    }
  });

  it("anchors the path at the main checkout when the tree is pinned", async () => {
    // A relative path run from inside the pinned worktree would nest the
    // new worktree there and leave the task tree dirty, which blocks
    // `git worktree remove` (dcg denies --force). The refusal says where
    // to run it from.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat2", "/task"),
      branchAt,
      "/task",
      () => ({ kind: "branch", name: "feature-task" }),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add .worktrees/feat2 feat2");
      expect(decision.reason).toContain("main checkout");
    }
  });

  it("quotes the pinned branch in the way back", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch --detach", "/task"),
      (): string | null => null,
      "/task",
      () => ({ kind: "branch", name: "feat'ure" }),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git switch 'feat'\\''ure'");
    }
  });
});
