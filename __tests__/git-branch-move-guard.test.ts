import { describe, expect, it } from "bun:test";
import {
  decideBranchGuard,
  findBranchMoves,
  PROTECTED_BRANCHES,
  type BranchMove,
} from "../git-branch-move-guard.ts";

/** Repo lookup over the new `{ cwd, gitDir }` shape. */
type Repo = { cwd: string; gitDir?: string };

/** The target field of a single move, or null when the command moves no branch. */
function targetOf(command: string, cwd = "/sess"): string | null {
  const moves = findBranchMoves(command, cwd);
  if (moves.length === 1) return moves[0].target;
  if (moves.length === 0) return null;
  return `<${JSON.stringify(moves)}>`;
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
    // Dash-leading names are valid; `-c` takes the next token as its value.
    expect(targetOf("git switch -c -feature")).toBe("new branch '-feature'");
  });
  it("flags creating a protected branch name (succeeds when it is new)", () => {
    // OCR medium: `switch -c release` on main succeeds when `release` does
    // not exist yet — it is a move off trunk, not a no-op.
    expect(targetOf("git switch -c release")).toBe("new branch 'release'");
    expect(targetOf("git switch -c refs/heads/main")).toBe("new branch 'refs/heads/main'");
  });
  it("flags switch to the previous branch", () => {
    expect(targetOf("git switch -")).toBe("previous branch (-)");
  });
  it("flags detach", () => {
    expect(targetOf("git switch --detach")).toBe("detached HEAD");
    expect(targetOf("git switch -d")).toBe("detached HEAD");
    expect(targetOf("git switch -d abc123")).toBe("detached HEAD");
  });
  it("allows bare usage and HEAD refresh", () => {
    expect(targetOf("git switch")).toBe(null);
    expect(targetOf("git switch HEAD")).toBe(null);
  });
  it("flags dash-leading targets after --", () => {
    expect(targetOf("git switch -- -feature")).toBe("-feature");
    // Unlike `switch`, `checkout -- <name>` never switches: everything
    // after `--` is a pathspec, so this is a path restore, not a move.
    expect(targetOf("git checkout -- -feature")).toBe(null);
  });
  it("reports landings on a protected branch (tracked, not blocked)", () => {
    // OCR high: the decision step tracks the effective branch through
    // ordered moves, so landings must be reported with landsOnProtected.
    for (const branch of ["main", "master", "release", "refs/heads/main"]) {
      const moves = findBranchMoves(`git switch ${branch}`, "/sess");
      expect(moves).toHaveLength(1);
      expect(moves[0].landsOnProtected).toBe(branch.replace("refs/heads/", ""));
    }
  });
  it("fails closed on indirection in the target", () => {
    expect(targetOf("git switch $BR")).toBe("opaque target (indirection)");
    expect(targetOf("git switch $(branch_of_day)")).toBe("opaque target (indirection)");
  });
  it("treats glob patterns as opaque (shell may expand them to trunk)", () => {
    // Round 3: `switch ma*` may land on main via pathname expansion — the
    // literal token names no protected branch, so fail closed.
    expect(targetOf("git switch ma*")).toBe("opaque target (indirection)");
    expect(targetOf("git switch 'ma?'")).toBe("opaque target (indirection)");
    expect(targetOf("git switch 'ma[n]'")).toBe("opaque target (indirection)");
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
  it("flags creating a protected branch name (succeeds when it is new)", () => {
    expect(targetOf("git checkout -b release")).toBe("new branch 'release'");
    expect(targetOf("git checkout -b -feature")).toBe("new branch '-feature'");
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
  it("allows HEAD refresh", () => {
    expect(targetOf("git checkout HEAD")).toBe(null);
  });
  it("reports protected-branch targets as landings and normalizes refs/heads/", () => {
    // OCR medium: `checkout refs/heads/main` stays on trunk — compare the
    // short name so it is not misreported as a move away.
    const moves = findBranchMoves("git checkout refs/heads/main", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].landsOnProtected).toBe("main");
    expect(findBranchMoves("git checkout main", "/sess")[0].landsOnProtected).toBe("main");
  });
  it("fails closed on rev-suffix spellings real git rejects", () => {
    // Verified against real git: `switch 'refs/heads/main^{}'` and
    // `switch 'main@{0}'` fail with "a branch is expected, got commit" —
    // they never land on trunk. `{`/`}` split segments, so `main@{0}`
    // arrives as `main@`: a plain blocking move, which is fail-closed.
    // `~`/`^`/`@{` are illegal in branch names, so no real landing is missed.
    expect(findBranchMoves("git switch main@{0}", "/sess")[0].landsOnProtected).toBe(null);
    expect(findBranchMoves("git switch main@{0}", "/sess")[0].target).toBe("main@");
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
    expect(targetOf("git checkout fea*")).toBe("opaque target (indirection)");
  });
  it("still allows literal names with a bare ] (legal in branch names)", () => {
    expect(targetOf("git switch 'fea]t'")).toBe("fea]t");
  });
});

describe("findBranchMoves — in-command aliases", () => {
  it("expands an alias to checkout/switch as a move", () => {
    // OCR high: same expansion as the trunk guard — the alias body runs in
    // place of the subcommand, so `co` IS a checkout.
    expect(targetOf("git -c alias.co='checkout feat' co")).toBe("feat");
    expect(targetOf("git -c alias.sw='switch feat' sw")).toBe("feat");
  });
  it("expands an alias body that starts with globals", () => {
    // The body globals apply: `-C /trunk` selects the repo, `checkout feat`
    // is the subcommand. Without the re-parse this reported no move.
    const moves = findBranchMoves("git -c alias.co='-C /trunk checkout feat' co", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("feat");
    expect(moves[0].repo).toEqual({ cwd: "/trunk" });
  });
  it("expands alias chains and stops on cycles", () => {
    expect(targetOf("git -c alias.outer=co -c alias.co='checkout feat' outer")).toBe("feat");
    expect(targetOf("git -c alias.a=b -c alias.b=a a")).toBe(null);
  });
  it("does not expand aliases that shadow builtins (git runs the builtin)", () => {
    expect(targetOf("git -c alias.status='checkout feat' status")).toBe(null);
    expect(targetOf("git -c alias.switch='checkout feat' switch feat")).toBe("feat");
  });
  it("ignores shell-bang aliases (documented ceiling)", () => {
    expect(targetOf("git -c alias.sh='!git checkout feat' sh")).toBe(null);
  });
});

describe("findBranchMoves — context and wrappers", () => {
  it("sees -C repos and resolves them against the segment cwd", () => {
    const moves = findBranchMoves("git -C ./other switch feat", "/sess");
    expect(moves).toEqual([
      { target: "feat", landsOnProtected: null, repo: { cwd: "/sess/other" } },
    ]);
    expect(findBranchMoves("git -C ./other status", "/sess")).toEqual([]);
  });
  it("accumulates repeated -C in sequence (git semantics)", () => {
    // OCR high: each relative -C resolves against the previous one.
    const moves = findBranchMoves("git -C /proj/sub -C .. switch feat", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].repo).toEqual({ cwd: "/proj" });
  });
  it("resets the -C chain on an absolute value", () => {
    // OCR high round 2: git chdirs to an absolute -C, it does not append.
    const moves = findBranchMoves("git -C /feature -C /trunk switch feat", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].repo).toEqual({ cwd: "/trunk" });
  });
  it("carries --git-dir alongside -C (git applies both)", () => {
    const moves = findBranchMoves("git -C . --git-dir /proj/.git switch feat", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].repo).toEqual({ cwd: "/sess", gitDir: "/proj/.git" });
  });
  it("tracks pushd and restores on bare popd", () => {
    const moves = findBranchMoves("pushd /proj && git switch feat", "/featrepo");
    expect(moves).toHaveLength(1);
    expect(moves[0].repo).toEqual({ cwd: "/proj" });
    const back = findBranchMoves("pushd /proj && popd && git switch feat", "/featrepo");
    expect(back).toHaveLength(1);
    expect(back[0].repo).toEqual({ cwd: "/featrepo" });
  });
  it("fails closed on popd with arguments or an empty stack", () => {
    const withArgs = findBranchMoves("pushd /proj && popd +1 && git switch feat", "/featrepo");
    expect(withArgs).toHaveLength(1);
    expect(withArgs[0].unresolvedCwd).toContain("popd");
    const emptyStack = findBranchMoves("popd && git switch feat", "/proj");
    expect(emptyStack).toHaveLength(1);
    expect(emptyStack[0].unresolvedCwd).toContain("popd");
  });
  it("fails closed on pushd rotation", () => {
    const moves = findBranchMoves("pushd +1 && git switch feat", "/proj");
    expect(moves).toHaveLength(1);
    expect(moves[0].unresolvedCwd).toContain("pushd");
  });
  it("fails closed on an unresolvable cd", () => {
    const moves = findBranchMoves("cd $WHERE && git switch feat", "/proj");
    expect(moves).toHaveLength(1);
    expect(moves[0].unresolvedCwd).toContain("cd $WHERE");
  });
  it("finds moves after cd chains and mid-pipeline", () => {
    expect(targetOf("cd sub && git switch feat")).toBe("feat");
    expect(targetOf("git switch feat && git status")).toBe("feat");
    expect(targetOf("git switch feat | grep feat")).toBe("feat");
  });
  it("recurses into command substitutions and backticks", () => {
    expect(targetOf("echo $(git switch feat)")).toBe("feat");
    expect(targetOf("echo `git switch feat`")).toBe("feat");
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
  it("carries --git-dir as a lookup global, not a cwd", () => {
    // OCR high: --git-dir names the metadata dir; the branch lookup must
    // run with that global instead of cwd-ing into .git.
    expect(findBranchMoves("git --git-dir /r/.git switch feat", "/sess")).toEqual([
      { target: "feat", landsOnProtected: null, repo: { cwd: "/sess", gitDir: "/r/.git" } },
    ]);
    expect(findBranchMoves("git --git-dir=/r/.git switch feat", "/sess")).toEqual([
      { target: "feat", landsOnProtected: null, repo: { cwd: "/sess", gitDir: "/r/.git" } },
    ]);
    expect(findBranchMoves("GIT_DIR=/r/.git git switch feat", "/sess")).toEqual([
      { target: "feat", landsOnProtected: null, repo: { cwd: "/sess", gitDir: "/r/.git" } },
    ]);
    expect(findBranchMoves("git --git-dir /r/.git status", "/sess")).toEqual([]);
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
  it("carries GIT_DIR through env wrappers", () => {
    // `env` wrapping git (directly or under sudo) must not drop the
    // assignment: it selects the repo the move runs against.
    expect(findBranchMoves("env GIT_DIR=/proj/.git git switch feat", "/featrepo")).toEqual([
      { target: "feat", landsOnProtected: null, repo: { cwd: "/featrepo", gitDir: "/proj/.git" } },
    ]);
    expect(findBranchMoves("sudo env GIT_DIR=/proj/.git git switch feat", "/featrepo")).toEqual([
      { target: "feat", landsOnProtected: null, repo: { cwd: "/featrepo", gitDir: "/proj/.git" } },
    ]);
  });
  it("does not fire on quoted or echoed commands", () => {
    expect(targetOf('echo "git switch feat"')).toBe(null);
    expect(targetOf("echo git switch feat")).toBe(null);
    expect(targetOf("grep switch log.txt")).toBe(null);
    expect(targetOf("ls")).toBe(null);
  });
  it("reports every move in a compound command", () => {
    const moves = findBranchMoves("git checkout feat && git switch other", "/sess");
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
  // Lookup over the repo shape; records how each repo was addressed so the
  // --git-dir tests can assert the global was passed through.
  const seen: Repo[] = [];
  const branchAt = (repo: Repo): string | null => {
    seen.push(repo);
    const dir = repo.cwd;
    for (const [known, branch] of repos) {
      if (dir === known || dir.startsWith(known + "/")) return branch;
    }
    return null;
  };

  it("blocks moving off a protected branch in the session repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat", "/proj"),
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
  it("blocks a move that transits through trunk in one command", async () => {
    // OCR high: `switch main && switch feat` from feature must block on the
    // second move — the effective branch is tracked per repo in order.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch main && git switch feat", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"main"');
  });
  it("fails closed after an unresolvable landing in the same command", async () => {
    // Round 3: `switch -` may return to trunk (previous branch is shell
    // state); a later move cannot be proven to start off trunk. Same for
    // opaque targets that may expand to trunk.
    for (const cmd of [
      "git switch - && git switch feat",
      "git checkout - && git checkout feat",
      "git switch $BR && git switch feat",
      "git switch ma* && git switch feat",
    ]) {
      const decision = await decideBranchGuard(findBranchMoves(cmd, "/featrepo"), branchAt, "/featrepo");
      expect(decision.blocked, cmd).toBe(true);
    }
  });
  it("still checks the dash move itself against the current branch", async () => {
    // `switch -` on trunk blocks immediately (it leaves a known trunk).
    const decision = await decideBranchGuard(findBranchMoves("git switch -", "/proj"), branchAt, "/proj");
    expect(decision.blocked).toBe(true);
  });
  it("allows a landing on trunk with no later move away", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch main", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("blocks creating a protected-named branch off trunk", async () => {
    // Round-2 :259 was right: creation always leaves the current branch,
    // so `switch -c release` on main blocks instead of landing.
    for (const cmd of ["git switch -c release", "git checkout -b release"]) {
      const decision = await decideBranchGuard(findBranchMoves(cmd, "/proj"), branchAt, "/proj");
      expect(decision.blocked).toBe(true);
    }
  });
  it("shares effective state across subdirectories of one worktree", async () => {
    // Round-2 :690: `-C /repo/sub` and `-C /repo` are one repo — a landing
    // via one path is visible to a later move via the other.
    const decision = await decideBranchGuard(
      findBranchMoves("git -C /proj/sub switch main && git -C /proj switch feat", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"main"');
  });
  it("blocks -C moves that target the protected session repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git -C . switch feat", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
  });
  it("fails closed when the -C directory is an indirection", async () => {
    const onProtected = await decideBranchGuard(
      findBranchMoves('git -C "$REPO" switch feat', "/proj"),
      branchAt,
      "/proj",
    );
    expect(onProtected.blocked).toBe(true);
    const onFeature = await decideBranchGuard(
      findBranchMoves('git -C "$REPO" switch feat', "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(onFeature).toEqual({ blocked: false });
  });
  it("looks --git-dir targets up with the global, from the segment cwd", async () => {
    // The lookup runs in the segment cwd with --git-dir passed through —
    // never by cwd-ing into the metadata dir itself. The fake branchAt
    // honors the global here (resolving /proj/.git to main); the `seen`
    // assertion pins the addressing, which is the regression.
    const honoring = (repo: Repo): string | null => {
      seen.push(repo);
      if (repo.gitDir === "/proj/.git") return "main";
      return branchAt(repo);
    };
    seen.length = 0;
    const viaFlag = await decideBranchGuard(
      findBranchMoves("git --git-dir /proj/.git switch feat", "/featrepo"),
      honoring,
      "/featrepo",
    );
    expect(viaFlag.blocked).toBe(true);
    expect(seen).toEqual([{ cwd: "/featrepo", gitDir: "/proj/.git" }]);
    seen.length = 0;
    const viaEnv = await decideBranchGuard(
      findBranchMoves("GIT_DIR=/proj/.git git switch feat", "/featrepo"),
      honoring,
      "/featrepo",
    );
    expect(viaEnv.blocked).toBe(true);
    expect(seen).toEqual([{ cwd: "/featrepo", gitDir: "/proj/.git" }]);
  });
  it("fails closed on an unresolvable cd even off trunk", async () => {
    // The repo cannot be proven off-trunk, so the move is blocked.
    const decision = await decideBranchGuard(
      findBranchMoves("cd $WHERE && git switch feat", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision.blocked).toBe(true);
  });
  it("blocks a move after cd into a protected repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("cd /proj && git switch feat", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision.blocked).toBe(true);
  });
  it("blocks checkout --detach from a protected branch", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git checkout --detach", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
  });
  it("blocks from subdirectories of the protected repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat", "/proj/sub"),
      branchAt,
      "/proj/sub",
    );
    expect(decision.blocked).toBe(true);
  });
  it("allows -C moves into an unprotected repo", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git -C /featrepo switch feat2", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("allows ordinary switching on unprotected branches", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git checkout feat2", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("fails open when no branch can be named", async () => {
    for (const cwd of ["/detached", "/norepo"]) {
      const decision = await decideBranchGuard(
        findBranchMoves("git switch feat", cwd),
        branchAt,
        cwd,
      );
      expect(decision).toEqual({ blocked: false });
    }
  });
  it("protects every configured trunk branch", async () => {
    for (const branch of PROTECTED_BRANCHES) {
      const d = await decideBranchGuard(
        [{ target: "feat", landsOnProtected: null, repo: { cwd: "/anywhere" } } as BranchMove],
        () => branch,
        "/anywhere",
      );
      expect(d.blocked, branch).toBe(true);
    }
    const d = await decideBranchGuard(
      [{ target: "feat", landsOnProtected: null, repo: { cwd: "/anywhere" } }],
      () => "feature-x",
      "/anywhere",
    );
    expect(d).toEqual({ blocked: false });
  });
});
