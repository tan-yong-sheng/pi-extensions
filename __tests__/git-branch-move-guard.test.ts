import { describe, expect, it } from "bun:test";
import {
  decideBranchGuard,
  findBranchMoves,
  PROTECTED_BRANCHES,
  type BranchMove,
} from "../git-branch-move-guard.ts";

/** The target field of a single move, or null when the command moves no branch. */
function targetOf(command: string): string | null {
  const moves = findBranchMoves(command);
  return moves.length === 1 ? moves[0].target : moves.length === 0 ? null : `<${JSON.stringify(moves)}>`;
}

describe("findBranchMoves — git switch", () => {
  it("flags a plain switch to a feature branch", () => {
    expect(targetOf("git switch feat")).toBe("feat");
  });
  it("flags -c create-and-switch, ignoring the start point", () => {
    expect(targetOf("git switch -c newfeat")).toBe("new branch 'newfeat'");
    expect(targetOf("git switch -c newfeat main")).toBe("new branch 'newfeat'");
    expect(targetOf("git switch --create newfeat")).toBe("new branch 'newfeat'");
    expect(targetOf("git switch -cnewfeat")).toBe("new branch 'newfeat'");
  });
  it("flags switch to the previous branch", () => {
    expect(targetOf("git switch -")).toBe("previous branch (-)");
  });
  it("flags detach", () => {
    expect(targetOf("git switch --detach")).toBe("detached HEAD");
    expect(targetOf("git switch -d")).toBe("detached HEAD");
    expect(targetOf("git switch -d abc123")).toBe("detached HEAD");
  });
  it("allows bare usage, HEAD refresh, and landing on a protected branch", () => {
    expect(targetOf("git switch")).toBe(null);
    expect(targetOf("git switch HEAD")).toBe(null);
    expect(targetOf("git switch main")).toBe(null);
    expect(targetOf("git switch master")).toBe(null);
    expect(targetOf("git switch release")).toBe(null);
  });
  it("fails closed on indirection in the target", () => {
    expect(targetOf("git switch $BR")).toBe("opaque target (indirection)");
    expect(targetOf("git switch $(branch_of_day)")).toBe("opaque target (indirection)");
  });
});

describe("findBranchMoves — git checkout", () => {
  it("flags a plain checkout of a feature branch", () => {
    expect(targetOf("git checkout feat")).toBe("feat");
    expect(targetOf("git checkout -f feat")).toBe("feat");
    expect(targetOf("git checkout --force feat")).toBe("feat");
  });
  it("flags new-branch forms, ignoring start points", () => {
    expect(targetOf("git checkout -b feat2")).toBe("new branch 'feat2'");
    expect(targetOf("git checkout -b feat2 main")).toBe("new branch 'feat2'");
    expect(targetOf("git checkout -B feat2")).toBe("new branch 'feat2'");
    expect(targetOf("git checkout --branch feat2")).toBe("new branch 'feat2'");
    expect(targetOf("git checkout -bfeat2")).toBe("new branch 'feat2'");
  });
  it("flags orphan branches", () => {
    expect(targetOf("git checkout --orphan orph")).toBe("orphan branch 'orph'");
    expect(targetOf("git checkout --orphan=orph")).toBe("orphan branch 'orph'");
  });
  it("flags checkout to the previous branch", () => {
    expect(targetOf("git checkout -")).toBe("previous branch (-)");
  });
  it("flags detach forms", () => {
    expect(targetOf("git checkout --detach")).toBe("detached HEAD");
    expect(targetOf("git checkout -q --detach")).toBe("detached HEAD");
    expect(targetOf("git checkout --detach HEAD")).toBe("detached HEAD");
    expect(targetOf("git checkout --detach main")).toBe("detached HEAD");
  });
  it("allows HEAD refresh and protected-branch targets", () => {
    expect(targetOf("git checkout HEAD")).toBe(null);
    expect(targetOf("git checkout main")).toBe(null);
    expect(targetOf("git checkout -b main")).toBe(null);
  });
  it("allows the path-restore forms (HEAD never moves)", () => {
    expect(targetOf("git checkout -- .")).toBe(null);
    expect(targetOf("git checkout -- file.txt")).toBe(null);
    expect(targetOf("git checkout main -- file.txt")).toBe(null);
    expect(targetOf("git checkout feat -- file.txt src/x.ts")).toBe(null);
    expect(targetOf("git checkout main file.txt")).toBe(null); // legacy two-positional form
    expect(targetOf("git checkout -p feat")).toBe(null);
    expect(targetOf("git checkout -p")).toBe(null);
    expect(targetOf("git checkout .")).toBe(null); // file restore; `.` cannot name a branch
  });
  it("allows non-branch subcommands", () => {
    expect(targetOf("git status")).toBe(null);
    expect(targetOf("git commit -m x")).toBe(null);
    expect(targetOf("git branch -d feat")).toBe(null);
    expect(targetOf("git reset --hard HEAD~1")).toBe(null);
  });
  it("flags indirection targets", () => {
    expect(targetOf("git checkout $BR")).toBe("opaque target (indirection)");
  });
});

describe("findBranchMoves — context and wrappers", () => {
  it("sees -C repos and reports their dir", () => {
    const moves = findBranchMoves("git -C ./other switch feat");
    expect(moves).toEqual([{ target: "feat", gitDir: "./other" }]);
    expect(findBranchMoves("git -C ./other status")).toEqual([]);
  });
  it("finds moves after cd chains and mid-pipeline", () => {
    expect(targetOf("cd sub && git switch feat")).toBe("feat");
    expect(targetOf("git switch feat && git status")).toBe("feat");
    expect(targetOf("git switch feat | grep feat")).toBe("feat");
  });
  it("recurses into command substitutions and backticks", () => {
    expect(targetOf("echo $(git switch feat)")).toBe("feat");
    expect(targetOf('echo `git switch feat`')).toBe("feat");
  });
  it("recurses into shell -c and env -S payloads", () => {
    expect(targetOf("bash -c 'git switch feat'")).toBe("feat");
    expect(targetOf('env -S "git switch feat"')).toBe("feat");
  });
  it("sees attached and combined payload flags", () => {
    expect(targetOf('bash -c"git switch feat"')).toBe("feat");
    expect(targetOf("bash -ec 'git switch feat'")).toBe("feat");
    expect(targetOf('env --split-string="git switch feat"')).toBe("feat");
    expect(targetOf('env -S"git switch feat"')).toBe("feat");
    expect(targetOf('flock -c"git switch feat" true')).toBe("feat");
  });
  it("skips shell keywords that open the segment", () => {
    expect(targetOf("if git switch feat; then echo ok; fi")).toBe("feat");
    expect(targetOf("! git switch feat")).toBe("feat");
    expect(targetOf("while git switch feat; do break; done")).toBe("feat");
  });
  it("sees the repo that --git-dir or a GIT_DIR= prefix targets", () => {
    expect(findBranchMoves("git --git-dir /r/.git switch feat")).toEqual([
      { target: "feat", gitDir: "/r/.git" },
    ]);
    expect(findBranchMoves("git --git-dir=/r/.git switch feat")).toEqual([
      { target: "feat", gitDir: "/r/.git" },
    ]);
    expect(findBranchMoves("GIT_DIR=/r/.git git switch feat")).toEqual([
      { target: "feat", gitDir: "/r/.git" },
    ]);
    expect(findBranchMoves("git --git-dir /r/.git status")).toEqual([]);
  });
  it("ignores --exec-path, which prints the path and exits before any subcommand", () => {
    expect(targetOf("git --exec-path /usr/lib/git-core switch feat")).toBe(null);
    expect(targetOf("git --exec-path switch feat")).toBe(null);
  });
  it("sees through prefixes that still execute the command", () => {
    expect(targetOf("sudo git switch feat")).toBe("feat");
    expect(targetOf("env GIT_TERMINAL_PROMPT=0 git switch feat")).toBe("feat");
    expect(targetOf("time git switch feat")).toBe("feat");
    expect(targetOf("flock /tmp/l git switch feat")).toBe("feat");
    expect(targetOf("flock -c 'git switch feat' true")).toBe("feat");
    expect(targetOf("env -uS git switch feat")).toBe("feat"); // attached wrapper value must not eat the command
    expect(targetOf("env --argv0=sh git switch feat")).toBe("feat");
  });
  it("does not fire on quoted or echoed commands", () => {
    expect(targetOf('echo "git switch feat"')).toBe(null);
    expect(targetOf("echo git switch feat")).toBe(null);
    expect(targetOf("grep switch log.txt")).toBe(null);
    expect(targetOf("ls")).toBe(null);
  });
  it("reports every move in a compound command", () => {
    const moves = findBranchMoves("git checkout feat && git switch other");
    expect(moves.map((m) => m.target)).toEqual(["feat", "other"]);
  });
});

describe("decideBranchGuard — branch-conditional verdicts", () => {
  const repos = new Map<string, string | null>([
    ["/proj", "main"],
    ["/proj/sub", "main"], // same repo, subdirectory
    ["/featrepo", "feature-x"],
    ["/detached", null],
    ["/norepo", null],
  ]);
  const branchAt = (dir: string): string | null => {
    for (const [known, branch] of repos) {
      if (dir === known || dir.startsWith(known + "/")) return branch;
    }
    return null;
  };

  it("blocks moving off a protected branch in the session repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain('"main"');
      expect(decision.reason).toContain("'feat'");
      expect(decision.reason).toContain("worktree");
    }
  });
  it("blocks -C moves that target the protected session repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git -C . switch feat"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
  });
  it("fails closed when the -C directory is an indirection", async () => {
    const onProtected = await decideBranchGuard(
      findBranchMoves('git -C "$REPO" switch feat'),
      branchAt,
      "/proj",
    );
    expect(onProtected.blocked).toBe(true);
    const onFeature = await decideBranchGuard(
      findBranchMoves('git -C "$REPO" switch feat'),
      branchAt,
      "/featrepo",
    );
    expect(onFeature).toEqual({ blocked: false });
  });
  it("checks the repo that --git-dir or GIT_DIR targets", async () => {
    const viaFlag = await decideBranchGuard(
      findBranchMoves("git --git-dir /proj/.git switch feat"),
      branchAt,
      "/featrepo",
    );
    expect(viaFlag.blocked).toBe(true);
    const viaEnv = await decideBranchGuard(
      findBranchMoves("GIT_DIR=/proj/.git git switch feat"),
      branchAt,
      "/featrepo",
    );
    expect(viaEnv.blocked).toBe(true);
  });
  it("blocks checkout --detach from a protected branch", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git checkout --detach"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
  });
  it("blocks from subdirectories of the protected repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat"),
      branchAt,
      "/proj/sub",
    );
    expect(decision.blocked).toBe(true);
  });
  it("allows -C moves into an unprotected repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git -C /featrepo switch feat2"),
      branchAt,
      "/proj",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("allows ordinary switching on unprotected branches", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git checkout feat2"),
      branchAt,
      "/featrepo",
    );
    expect(decision).toEqual({ blocked: false });
    const backToMain = await decideBranchGuard(
      findBranchMoves("git switch main"),
      branchAt,
      "/featrepo",
    );
    // main is a protected target: findBranchMoves reports no move, so the
    // guard (which polices moving AWAY from protected branches) does not fire.
    expect(backToMain).toEqual({ blocked: false });
  });
  it("fails open when no branch can be named", async () => {
    for (const cwd of ["/detached", "/norepo"]) {
      const decision = await decideBranchGuard(
        findBranchMoves("git switch feat"),
        branchAt,
        cwd,
      );
      expect(decision).toEqual({ blocked: false });
    }
  });
  it("protects every configured trunk branch", async () => {
    for (const branch of PROTECTED_BRANCHES) {
      const d = await decideBranchGuard(
        [{ target: "feat" } as BranchMove],
        () => branch,
        "/anywhere",
      );
      expect(d.blocked, branch).toBe(true);
    }
    const d = await decideBranchGuard(
      [{ target: "feat" }],
      () => "feature-x",
      "/anywhere",
    );
    expect(d).toEqual({ blocked: false });
  });
});
