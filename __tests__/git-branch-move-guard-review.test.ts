import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideBranchGuard,
  findBranchMoves,
  pinnedBranchIn,
  worktreePathForGitDir,
  type PinnedWorktree,
} from "../git-branch-move-guard.ts";

const branchAt = async () => "main";
const pinnedAt = async () => null;
const targetOf = (cmd: string): string | null =>
  findBranchMoves(cmd, "/sess")[0]?.target ?? null;

describe("update-ref --stdin (a transaction the scanner cannot see)", () => {
  it("fails closed", () => {
    // `option no-deref` plus `update HEAD <sha>` detaches HEAD from a
    // transaction on stdin; `symref-update` rewrites it on newer git. The
    // scanner sees neither, so the move cannot be judged.
    for (const cmd of [
      "git update-ref --stdin",
      "git update-ref --stdin HEAD refs/heads/feat",
      "git update-ref --no-deref --stdin",
    ]) {
      const moves = findBranchMoves(cmd, "/sess");
      expect(moves.length, cmd).toBe(1);
      expect(moves[0].target, cmd).toBe("opaque target (indirection)");
    }
  });
  it("does not mistake --no-stdin for the transaction form", () => {
    // `--no-stdin` is the default: the refs are on the command line.
    expect(targetOf("git update-ref --no-stdin HEAD refs/heads/feat")).toBe("refs/heads/feat");
  });
});

describe("an opaque start point", () => {
  it("is shown as a placeholder, not as a literal ref", async () => {
    // The refused command named a start point the scanner cannot resolve.
    // Quoting it would print a ref that does not exist.
    const decision = await decideBranchGuard(
      findBranchMoves('git switch -c feat "$BASE"', "/proj"),
      branchAt,
      "/proj",
      pinnedAt,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("git worktree add -b feat .worktrees/feat <start-point>");
      expect(decision.reason).not.toContain("$BASE");
    }
  });
});

describe("worktreePathForGitDir", () => {
  it("resolves a main checkout's git dir", () => {
    expect(worktreePathForGitDir("/repo/.git")).toBe("/repo");
  });
  it("resolves a linked worktree's git dir through its gitdir file", () => {
    const root = mkdtempSync(join(tmpdir(), "gitdir-probe-"));
    const gitDir = join(root, ".git", "worktrees", "wt1");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "gitdir"), `${join(root, "wt1")}/.git\n`);
    expect(worktreePathForGitDir(gitDir)).toBe(join(root, "wt1"));
  });
  it("returns null for a path it cannot resolve", () => {
    expect(worktreePathForGitDir("/nowhere")).toBe(null);
    expect(worktreePathForGitDir("/nowhere/.git/worktrees/x")).toBe(null);
  });
});

describe("a command that targets another repository by git dir", () => {
  it("uses the pin of the worktree the git dir names", async () => {
    // `git --git-dir <task>/.git symbolic-ref HEAD ...` moves the task
    // worktree's HEAD even though the command runs elsewhere. The pin
    // belongs to the worktree the git dir names.
    const root = mkdtempSync(join(tmpdir(), "gitdir-pin-"));
    const task = join(root, "task");
    mkdirSync(join(task, ".git", "worktrees", "wt1"), { recursive: true });
    writeFileSync(join(task, ".git", "worktrees", "wt1", "gitdir"), `${join(task, ".git")}\n`);
    const records: PinnedWorktree[] = [{ path: task, branch: "feature-task" }];
    const gitDir = join(task, ".git", "worktrees", "wt1");
    expect(worktreePathForGitDir(gitDir)).toBe(task);
    // The registry lookup uses the resolved worktree path.
    expect(pinnedBranchIn(records, worktreePathForGitDir(gitDir) ?? "")).toBe("feature-task");
  });
});
