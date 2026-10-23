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
    expect(moves[0].renames).toBe("main");
    expect(moves[0].creates).toBe("feature");
    expect(moves[0].createsFrom).toBe("main");
  });
  it("flags a rename of the current branch with one name", () => {
    // `git branch -m <new>` renames whatever branch HEAD is on.
    const moves = findBranchMoves("git branch -m feature", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].renamesCurrent).toBe(true);
    expect(moves[0].creates).toBe("feature");
  });
  it("ignores the commands that move no branch", () => {
    for (const cmd of [
      "git branch",
      "git branch feature",
      "git branch -d feature",
      "git branch -D feature",
      "git branch -c feature copy",
      "git branch --list",
      "git branch --set-upstream-to origin/main feature",
    ]) {
      expect(findBranchMoves(cmd, "/sess").length, cmd).toBe(0);
    }
  });
  it("fails closed on an opaque name", () => {
    const moves = findBranchMoves("git branch -m $TARGET", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("opaque target (indirection)");
  });
});

describe("decideBranchGuard — git branch (rename)", () => {
  it("blocks a rename of the protected branch", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m main feature", "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("On protected branch \"main\"");
      expect(decision.reason).toContain("renamed branch 'feature'");
      // The recipe opens a worktree with the same history.
      expect(decision.reason).toContain("git worktree add -b feature .worktrees/feature main");
    }
  });
  it("blocks a rename of the current branch under a pin", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -m feature-task other", "/proj"),
      async () => "feature-task",
      "/proj",
      async () => "feature-task",
    );
    expect(decision.blocked).toBe(true);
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
});
