import { describe, expect, it } from "bun:test";
import { decideBranchGuard, findBranchMoves } from "../git-branch-move-guard.ts";

// A repo whose current branch is `main` and which records no pin.
const branchAt = async () => "main";
const pinnedAt = async () => null;

describe("findBranchMoves — git branch (rename)", () => {
  it("flags a rename of the current branch", () => {
    const moves = findBranchMoves("git branch -m main feature", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("renamed branch 'feature'");
    expect(moves[0].kind).toBe("rename");
    if (moves[0].kind === "rename") {
      expect(moves[0].from).toBe("main");
      expect(moves[0].to).toBe("feature");
    }
  });
  it("flags a rename of the current branch with one name", () => {
    // `git branch -m <new>` renames whatever branch HEAD is on.
    const moves = findBranchMoves("git branch -m feature", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].kind).toBe("rename");
    if (moves[0].kind === "rename") {
      expect(moves[0].current).toBe(true);
      expect(moves[0].to).toBe("feature");
    }
  });
  it("ignores the commands that move no branch", () => {
    for (const cmd of [
      "git branch",
      "git branch feature",
      "git branch -c feature copy",
      "git branch --list",
      "git branch --set-upstream-to origin/main feature",
    ]) {
      expect(findBranchMoves(cmd, "/sess").length, cmd).toBe(0);
    }
  });
  it("detects a branch delete that may target the current or pinned branch", () => {
    // A delete can succeed when HEAD is detached or on another branch,
    // and it may destroy the pinned branch.
    for (const cmd of ["git branch -d feature", "git branch -D feature"]) {
      const moves = findBranchMoves(cmd, "/sess");
      expect(moves.length, cmd).toBe(1);
      expect(moves[0].kind).toBe("delete");
      if (moves[0].kind === "delete") expect(moves[0].refs).toEqual(["feature"]);
    }
  });
  it("fails closed on an opaque name", () => {
    const moves = findBranchMoves("git branch -m $TARGET", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("opaque target (indirection)");
  });
  it("fails closed when an option it does not know may have eaten a name", () => {
    // An option that takes a value shifts the names a rename reads, so
    // the rename cannot be judged by them.
    const moves = findBranchMoves("git branch -m --unknown-option main feature", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("opaque target (indirection)");
  });
  it("still reads a rename past a known option that takes a value", () => {
    // The value of a known option is not a branch name, so the names the
    // rename reads stay where they are.
    const moves = findBranchMoves("git branch -m --contains=main main feature", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("renamed branch 'feature'");
    expect(moves[0].kind).toBe("rename");
    if (moves[0].kind === "rename") expect(moves[0].from).toBe("main");
  });
});

describe("decideBranchGuard — git branch (rename)", () => {
  it("blocks a rename of the protected branch", async () => {
    // A rename removes the source ref, so `main` would be gone. That is not
    // a protected landing the way `switch release` is — git recreates only
    // the destination.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m main feature", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("Renaming the protected branch \"main\" would remove it");
      // The recipe opens a worktree with the same history.
      expect(decision.reason).toContain("git worktree add -b feature .worktrees/feature main");
    }
  });
  it("blocks a rename of the current branch under a pin", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m feature-task other", "/proj"),
      async () => "feature-task",
      "/proj",
      async () => ({ kind: "branch", name: "feature-task" }),
    );
    expect(decision.blocked).toBe(true);
  });
  it("blocks a rename of a protected branch from another checkout", async () => {
    // The checkout stays where it is, but `main` is removed by the rename.
    // A rename of another branch is normally not a move here; a protected
    // source is refused wherever the checkout stands.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m main backup", "/proj"),
      async () => "feature",
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("Renaming the protected branch \"main\" would remove it");
    }
  });
  it("allows a rename of another branch", async () => {
    // The checkout stays where it is: this is not a move of this checkout.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m other renamed", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(false);
  });
  it("blocks a rename that lands on another protected branch", async () => {
    // The checkout follows the renamed branch, and `release` is protected,
    // so the landing looks like `git switch release` from `main`. But a
    // rename removes the source ref: git leaves no `main`, which `switch
    // release` would have preserved. The protected set loses a branch, so
    // it is refused.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m main release", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("Renaming the protected branch \"main\" would remove it");
    }
  });
  it("blocks a rename whose new name is fully qualified", async () => {
    // Git creates the branch under refs/heads/ whatever the new name looks
    // like: `git branch -m main refs/heads/release` creates the branch
    // refs/heads/refs/heads/release, whose short name is "refs/heads/release"
    // (probed against git 2.43). That is not a protected branch, so the
    // rename moves the checkout off "main" and has to be refused — calling
    // the landing "release" would let it through. The source is also a
    // protected branch, which is refused first.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m main refs/heads/release", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("Renaming the protected branch \"main\" would remove it");
    }
  });
  it("still reads the old name as git does", async () => {
    // Git resolves the old name as a branch name, so a fully qualified one
    // names no branch: `git branch -m refs/heads/main feature` fails with
    // "no branch named 'refs/heads/main'" and moves nothing. The guard
    // therefore allows it, and git refuses it.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m refs/heads/main feature", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(false);
  });
});
