import { describe, expect, it } from "bun:test";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import protectGitBranches, {
  findCommitSites,
  protectedCheckoutThenCommit,
} from "../git-trunk-commit-guard.ts";
import { splitTokens } from "../lib/shell-tokenize.ts";

describe("findCommitSites", () => {
  const cwd = "/sess";

  it("detects the bare form", () => {
    expect(findCommitSites("git commit -m hi", cwd)).toHaveLength(1);
  });

  it("detects git global options between git and commit", () => {
    for (const cmd of [
      "git -C /x commit -m hi",
      "git -c user.name=x commit -m hi",
      "git --git-dir=/x/.git commit -m hi",
      "git --git-dir /x/.git --work-tree /x commit -m hi",
    ]) {
      expect(findCommitSites(cmd, cwd)).toHaveLength(1);
    }
  });

  it("detects absolute-path, wrapper, env-assignment, and shell-keyword prefixes", () => {
    for (const cmd of [
      "/usr/bin/git commit -m hi",
      "sudo git commit -m hi",
      "sudo -u alice git commit -m hi",
      "sudo -p myprompt git commit -m hi",
      "env git commit -m hi",
      "env -i FOO=1 git commit -m hi",
      "VAR=1 git commit -m hi",
      "command git commit -m hi",
      "nice -n 5 git commit -m hi",
      "if true; then git commit -m hi; fi",
      "cd /tmp && git commit -m hi",
      "cd -P /tmp && git commit -m hi",
      "(git commit -m hi)",
      "{ git commit -m hi; }",
      "echo hi\ngit commit -m hi",
      "bash -c 'git commit -m hi'",
      "bash -lc \"git commit -m hi\"",
      "eval git commit -m hi",
    ]) {
      expect(findCommitSites(cmd, cwd)).toHaveLength(1);
    }
  });

  it("does not let sudo -n swallow the git call (nice -n takes a value)", () => {
    // Shared value-flag sets mis-skip here: `sudo -n git commit` must
    // still resolve to git, while `nice -n 5 git commit` must skip `5`.
    expect(findCommitSites("sudo -n git commit -m hi", cwd)).toHaveLength(1);
  });

  it("detects commits behind plain and slot wrappers, incl. nesting", () => {
    for (const cmd of [
      "setsid git commit -m hi",
      "doas git commit -m hi",
      "doas -u alice git commit -m hi",
      "stdbuf -o0 git commit -m hi",
      "ionice -c2 git commit -m hi",
      "flock /tmp/l git commit -m hi",
      "flock -w 5 /tmp/l git commit -m hi",
      "flock /tmp/l -- git commit -m hi",
      "flock /tmp/l -c 'git commit -m hi'",
      "taskset 0 git commit -m hi",
      "taskset -c 0 git commit -m hi",
      "sudo flock /tmp/l git commit -m hi",
      "eval flock /tmp/l git commit -m hi",
      "flock /tmp/l bash -c 'git commit -m hi'",
    ]) {
      expect(findCommitSites(cmd, cwd)).toHaveLength(1);
    }
  });

  it("ignores the taskset set/query-pid form (runs no command)", () => {
    expect(findCommitSites("taskset -p 1234", cwd)).toHaveLength(0);
    expect(findCommitSites("taskset -p", cwd)).toHaveLength(0);
  });

  it("sees through the rtk proxy and its executor subcommands", () => {
    for (const cmd of [
      "rtk git commit -m hi",
      "/usr/bin/rtk git commit -m hi",
      "rtk -v git commit -m hi",
      "sudo rtk git commit -m hi",
      "rtk err git commit -m hi",
      "rtk summary git commit -m hi",
      "rtk test git commit -m hi",
      "rtk bypass git commit -m hi",
      "rtk proxy git commit -m hi",
      'rtk run -c "git commit -m hi"',
      'rtk run --command="git commit -m hi"',
      'rtk run --shell bash "git commit -m hi"',
      'rtk run --shell=bash "git commit -m hi"',
      'rtk err --shell bash "git commit -m hi"',
      "rtk err -- git commit -m hi",
      "rtk err rtk git commit -m hi",
      "rtk bypass --skip-env git commit -m hi",
    ]) {
      expect(findCommitSites(cmd, cwd), cmd).toHaveLength(1);
    }
  });

  it("does not treat rtk's internal subcommands, help, or quoted argv as commands", () => {
    for (const cmd of [
      "rtk rewrite git commit -m hi",
      "rtk init",
      "rtk --version",
      "rtk --help",
      "rtk --help git commit -m hi",
      "rtk err --help",
      // Direct argv execution: a lone quoted string is a program name
      // with spaces, not a shell command.
      'rtk err "git commit -m hi"',
      'rtk err "git commit -m hi" --raw',
      // bypass/proxy have no --shell flag (verified against `rtk bypass
      // --help`): rtk rejects the invocation, and the parser skips
      // `--shell` as an unknown flag so `bash` becomes the head — no
      // commit site is reported for a command that never runs.
      "rtk bypass --shell bash git commit -m hi",
    ]) {
      expect(findCommitSites(cmd, cwd), cmd).toHaveLength(0);
    }
  });

  it("preserves empty quoted args (cd \"\" fails, cwd unchanged)", () => {
    // `splitTokens` used to drop `""`, misreading `cd ""` as bare `cd`
    // (→ $HOME). Real `cd ""` fails, so the session cwd must be kept.
    expect(splitTokens('cd ""')).toEqual(["cd", ""]);
    expect(splitTokens("cd ''")).toEqual(["cd", ""]);
    const [s] = findCommitSites('cd "" && git commit -m hi', cwd);
    expect(s.cwd).toBe(cwd);
  });

  it("expands ~/ in GIT_DIR (argv lookup has no shell to do it)", () => {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    const [d] = findCommitSites("GIT_DIR=~/other/.git git commit -m hi", cwd);
    expect(d.unresolvedTarget).toBeUndefined();
    expect(d.globals).toEqual([`--git-dir=${home}/other/.git`]);
  });

  it("detects commits inside $(...) and backticks, unquoted and double-quoted", () => {
    for (const cmd of [
      "echo $(git commit -m hi)",
      'echo "$(git commit -m hi)"',
      "echo `git commit -m hi`",
    ]) {
      expect(findCommitSites(cmd, cwd)).toHaveLength(1);
    }
  });

  it("ignores single-quoted (non-expanding) command substitution", () => {
    expect(findCommitSites("echo '$(git commit -m hi)'", cwd)).toHaveLength(0);
  });

  it("ignores arithmetic and parameter expansion", () => {
    expect(findCommitSites("echo $((1 + 2))", cwd)).toHaveLength(0);
    expect(findCommitSites("echo ${HOME}", cwd)).toHaveLength(0);
  });

  it("honors GIT_DIR/GIT_WORK_TREE redirection", () => {
    const [d] = findCommitSites("GIT_DIR=/other/.git git commit -m hi", cwd);
    expect(d.globals).toEqual(["--git-dir=/other/.git"]);
    const [w] = findCommitSites("GIT_WORK_TREE=/other git commit -m hi", cwd);
    expect(w.globals).toEqual(["--work-tree=/other"]);
  });

  it("flags unresolvable env targets fail-closed", () => {
    const [s] = findCommitSites("GIT_DIR=$DIR git commit -m hi", cwd);
    expect(s.unresolvedTarget).toBe("GIT_DIR=$DIR");
  });

  it("tracks cd/pushd and preserves globals for the lookup", () => {
    const [rel] = findCommitSites("cd sub && git commit -m hi", "/sess");
    expect(rel.cwd).toBe("/sess/sub");
    const [g] = findCommitSites("git -C /other commit -m hi", cwd);
    expect(g.globals).toEqual(["-C", "/other"]);
  });

  it("does not leak a subshell cd into the parent", () => {
    const sites = findCommitSites("(cd /elsewhere && git commit -m a) && git commit -m b", cwd);
    expect(sites.map((s) => s.cwd)).toEqual(["/elsewhere", cwd]);
  });

  it("does not leak a checkout inside a subshell into the parent", () => {
    expect(
      protectedCheckoutThenCommit("(git checkout main) && git commit -m hi"),
    ).toBeNull();
  });

  it("ignores dry runs and non-commit invocations", () => {
    for (const cmd of ["git commit --dry-run -m hi", "git status", "git commit-tree HEAD", "echo hi"]) {
      expect(findCommitSites(cmd, cwd)).toHaveLength(0);
    }
  });

  it("treats --dry-run in option values and comments as a real commit", () => {
    for (const cmd of ['git commit -m "--dry-run"', "git commit -mfoo", "git commit -am msg", "git commit -m hi # --dry-run"]) {
      expect(findCommitSites(cmd, cwd)).toHaveLength(1);
    }
  });

  it("keeps flag/form comments while ignoring real dry runs", () => {
    // `#` inside a value is literal; a bare trailing `--dry-run` still exempts.
    expect(findCommitSites('git commit -m "a#b"', cwd)).toHaveLength(1);
    expect(findCommitSites("git commit -m hi --dry-run", cwd)).toHaveLength(0);
  });

  it("does not match commit text inside other words", () => {
    expect(findCommitSites("echo git committed", cwd)).toHaveLength(0);
  });
});

describe("protectedCheckoutThenCommit", () => {
  it("flags checkout-then-commit of a protected branch", () => {
    const on = (branch: string) => ({ branch, unresolvable: false });
    expect(protectedCheckoutThenCommit("git checkout main && git commit -m hi")).toEqual(on("main"));
    expect(protectedCheckoutThenCommit("git checkout refs/heads/main && git commit -m hi")).toEqual(on("main"));
    expect(protectedCheckoutThenCommit("git checkout -b release && git commit -m hi")).toEqual(on("release"));
    expect(protectedCheckoutThenCommit("git checkout -bmain && git commit -m hi")).toEqual(on("main"));
    expect(protectedCheckoutThenCommit("git checkout --orphan=main && git commit -m hi")).toEqual(on("main"));
    expect(protectedCheckoutThenCommit("git switch --create=main && git commit -m hi")).toEqual(on("main"));
    expect(protectedCheckoutThenCommit("git switch master && git commit -m hi")).toEqual(on("master"));
    expect(protectedCheckoutThenCommit("git checkout - && git commit -m hi")).toEqual({
      branch: "previous branch (-)",
      unresolvable: true,
    });
  });

  it("sees a checkout whose output is redirected", () => {
    // The file a command redirects to is not a git argument. Read as one
    // it made the checkout look like a path restore, and the commit onto
    // trunk went unseen.
    for (const cmd of [
      "git checkout main > out.txt && git commit -m hi",
      "git checkout > out.txt main && git commit -m hi",
      "git checkout main 2>&1 && git commit -m hi",
      "git switch main > out.txt && git commit -m hi",
    ]) {
      expect(protectedCheckoutThenCommit(cmd), cmd).toEqual({ branch: "main", unresolvable: false });
    }
  });

  it("sees a commit behind a redirect", () => {
    // The redirect target is not a git argument, but the commit is still
    // a commit.
    expect(findCommitSites("git commit -m hi > out.txt", "/sess")).toHaveLength(1);
    expect(findCommitSites("echo $(git commit -m hi) > out.txt", "/sess")).toHaveLength(1);
  });

  it("does not see a commented-out commit", () => {
    // `#` starts a comment at a word boundary; git ignores the rest of
    // the line.
    expect(findCommitSites("echo hi # git commit -m hi", "/sess")).toHaveLength(0);
    // A `#` inside a quoted message is not a comment.
    expect(findCommitSites("git commit -m '# not a comment' > out.txt", "/sess")).toHaveLength(1);
  });

  it("skips unknown short clusters in checkout (not branch names)", () => {
    // `-qm` is two boolean flags, not a branch called "qm".
    expect(protectedCheckoutThenCommit("git checkout -qm main && git commit -m hi")).toEqual({ branch: "main", unresolvable: false });
    // `-c` here is user.name config for checkout, not a branch-create flag.
    expect(protectedCheckoutThenCommit("git -c user.name=x checkout main && git commit -m hi")).toEqual({ branch: "main", unresolvable: false });
  });

  it("ignores remote-tracking refs (detached), not local protected branches", () => {
    expect(protectedCheckoutThenCommit("git checkout origin/main && git commit -m hi")).toBeNull();
    expect(protectedCheckoutThenCommit("git checkout refs/remotes/origin/main && git commit -m hi")).toBeNull();
  });

  it("ignores feature-branch checkouts, path checkouts, and uncommitted switches", () => {
    expect(protectedCheckoutThenCommit("git checkout feature/x && git commit -m hi")).toBeNull();
    expect(protectedCheckoutThenCommit("git checkout -- main")).toBeNull();
    expect(protectedCheckoutThenCommit("git checkout main")).toBeNull();
    expect(protectedCheckoutThenCommit("git commit -m hi")).toBeNull();
  });

  it("clears a pending switch when a later checkout resolves off trunk", () => {
    // A resolvable non-protected target means the commit lands off trunk;
    // the old `?? pending` kept the stale protected name and over-blocked.
    expect(protectedCheckoutThenCommit("git checkout main && git checkout feature && git commit -m hi")).toBeNull();
    // Detached HEAD at origin/main moves no local branch ref either.
    expect(protectedCheckoutThenCommit("git checkout main && git checkout origin/main && git commit -m hi")).toBeNull();
  });

  it("keeps a pending switch across a path checkout (HEAD unchanged)", () => {
    // `git checkout -- file` switches nothing: HEAD is still where the
    // first checkout left it, so the commit still lands on main.
    expect(protectedCheckoutThenCommit("git checkout main && git checkout -- file && git commit -m hi")).toEqual({
      branch: "main",
      unresolvable: false,
    });
  });

  it("fails closed on checkout targets that cannot be resolved statically", () => {
    expect(protectedCheckoutThenCommit('git checkout "$(echo main)" && git commit -m hi')).toEqual({
      branch: "$(echo main)",
      unresolvable: true,
    });
    expect(protectedCheckoutThenCommit("git checkout $BRANCH && git commit -m hi")).toEqual({
      branch: "$BRANCH",
      unresolvable: true,
    });
    expect(protectedCheckoutThenCommit("git checkout @~1 && git commit -m hi")).toEqual({
      branch: "@~1",
      unresolvable: true,
    });
    // A brace inside a word is an ordinary character, so the whole rev
    // suffix reaches the scanner.
    expect(protectedCheckoutThenCommit("git checkout @{-1} && git commit -m hi")).toEqual({
      branch: "@{-1}",
      unresolvable: true,
    });
  });
});

describe("fail-closed unresolvable targets", () => {
  const cwd = "/sess";

  it("fails closed on cd destinations the shell would expand", () => {
    // The static path (/sess/$(pwd)) does not exist, so the branch lookup
    // errors out; the old `code !== 0 → continue` then ALLOWED the commit.
    const [d] = findCommitSites('cd "$(pwd)" && git commit -m hi', cwd);
    expect(d.cwd).toBe(cwd);
    expect(d.unresolvedTarget).toBe("cd $(pwd)");
    const [v] = findCommitSites("cd $OLDPWD && git commit -m hi", cwd);
    expect(v.unresolvedTarget).toBe("cd $OLDPWD");
    const [g] = findCommitSites("cd /tmp/* && git commit -m hi", cwd);
    expect(g.unresolvedTarget).toBe("cd /tmp/*");
  });

  it("keeps the unresolved marker when a later cd is a no-op", () => {
    // `cd ""` fails in the real shell, so the cwd stays at the unresolved
    // destination; dropping the marker would look up the wrong repo.
    const [s] = findCommitSites('cd $X && cd "" && git commit -m hi', cwd);
    expect(s.unresolvedTarget).toBe("cd $X");
  });

  it("clears the unresolved marker when a later cd is resolvable", () => {
    const [s] = findCommitSites("cd $X; cd /sess && git commit -m hi", cwd);
    expect(s.unresolvedTarget).toBeUndefined();
    expect(s.cwd).toBe("/sess");
  });

  it("keeps the unresolved marker for a relative cd on an unresolved base", () => {
    // Round 3: `cd sub` resolves against the unexpanded `$X`, not the
    // recorded path — only an absolute destination re-establishes cwd.
    const [r] = findCommitSites("cd $X && cd sub && git commit -m hi", cwd);
    expect(r.unresolvedTarget).toBe("cd $X");
    const [t] = findCommitSites("cd $X && cd ~/sub && git commit -m hi", cwd);
    expect(t.unresolvedTarget).toBeUndefined();
  });

  it("tracks pushd and restores on bare popd", () => {
    // Round 3: the trunk guard never dispatched popd, so
    // `pushd /feature && popd && git commit` was analyzed in /feature.
    const [p] = findCommitSites("pushd /proj && git commit -m hi", cwd);
    expect(p.cwd).toBe("/proj");
    const [b] = findCommitSites("pushd /proj && popd && git commit -m hi", cwd);
    expect(b.cwd).toBe(cwd);
    expect(b.unresolvedTarget).toBeUndefined();
  });

  it("fails closed on popd with arguments, empty-stack popd, and rotation", () => {
    for (const cmd of [
      "pushd /proj && popd +1 && git commit -m hi",
      "popd && git commit -m hi",
      "pushd +1 && git commit -m hi",
    ]) {
      const [s] = findCommitSites(cmd, cwd);
      expect(s.unresolvedTarget, cmd).toMatch(/popd|pushd/);
    }
  });

  it("carries the marker into nested shell payloads", () => {
    const [s] = findCommitSites("cd $X && sh -c 'git commit -m hi'", cwd);
    expect(s.unresolvedTarget).toBe("cd $X");
  });

  it("fails closed on GIT_COMMON_DIR (git has no flag spelling for it)", () => {
    const [s] = findCommitSites("GIT_COMMON_DIR=/other/.git git commit -m hi", cwd);
    expect(s.unresolvedTarget).toBe("GIT_COMMON_DIR=/other/.git");
  });
});

describe("alias expansion (in-command -c definitions)", () => {
  const cwd = "/sess";

  it("treats an in-command alias to commit as a commit site", () => {
    expect(findCommitSites("git -c alias.ci=commit ci -m hi", cwd)).toHaveLength(1);
    expect(findCommitSites("git -c alias.ciam='commit --amend --no-edit' ciam", cwd)).toHaveLength(1);
  });

  it("expands alias chains and stops on cycles", () => {
    expect(findCommitSites("git -c alias.outer=ci -c alias.ci=commit outer -m hi", cwd)).toHaveLength(1);
    expect(findCommitSites("git -c alias.a=b -c alias.b=a a -m hi", cwd)).toHaveLength(0);
  });

  it("does not expand aliases that shadow builtins (git ignores them)", () => {
    expect(findCommitSites("git -c alias.commit=status commit -m hi", cwd)).toHaveLength(1);
    // `status` is a real builtin, so an alias body can never replace it:
    // the parser keeps `status` and reports no commit site.
    expect(findCommitSites("git -c alias.status=commit status -m hi", cwd)).toHaveLength(0);
  });

  it("ignores non-commit and shell-bang aliases (documented ceiling)", () => {
    expect(findCommitSites("git -c alias.st=status st", cwd)).toHaveLength(0);
    expect(findCommitSites("git -c alias.sh='!echo hi' sh", cwd)).toHaveLength(0);
  });

  it("sees a checkout alias in the TOCTOU check", () => {
    expect(
      protectedCheckoutThenCommit("git -c alias.co='checkout main' co && git commit -m hi"),
    ).toEqual({ branch: "main", unresolvable: false });
  });

  it("sees a commit on any line of a here-document body feeding a shell", () => {
    // The verifier reported this hole in this guard. The body is the
    // interpreter's program, so a commit on any line runs; pushing the whole
    // body as one segment made it a single word and hid every line after the
    // first. Both paths — the bare commit site and the checkout-then-commit
    // pattern — now see it.
    for (const cmd of [
      "bash <<'EOF'\ngit commit -m x\nEOF",
      "bash <<'EOF'\necho benign\ngit commit -m x\nEOF",
      "bash <<'EOF'\ngit status\ngit commit -m x\nEOF",
      "bash <<'EOF'\necho a; git commit -m x\nEOF",
    ]) {
      expect(findCommitSites(cmd, "/repo").length, cmd).toBe(1);
    }
    for (const cmd of [
      "bash <<'EOF'\ngit checkout main && git commit -m x\nEOF",
      "bash <<'EOF'\necho benign\ngit checkout main && git commit -m x\nEOF",
    ]) {
      expect(protectedCheckoutThenCommit(cmd), cmd).toEqual({
        branch: "main",
        unresolvable: false,
      });
    }
  });

  it("keeps the parent's pending branch across a command substitution", () => {
    // OCR high: a `$(...)` substitution runs in a subshell, so the checkout
    // inside it cannot be proven to leave the parent's HEAD on `main`. The
    // recursion must not clear the pending branch, or the later commit is
    // allowed against a `main` the guard already saw the parent switch to.
    expect(
      protectedCheckoutThenCommit("git checkout main && echo $(git checkout feature) && git commit -m hi"),
    ).toEqual({ branch: "main", unresolvable: false });
    expect(
      protectedCheckoutThenCommit("git checkout main && echo `git checkout feature` && git commit -m hi"),
    ).toEqual({ branch: "main", unresolvable: false });
  });
});

describe("the registered handler - a same-named tag does not unprotect a branch", () => {
  it("blocks a direct commit to a protected branch that has a tag of the same name", async () => {
    // `git symbolic-ref --short HEAD` answers the shortest UNAMBIGUOUS name.
    // With a tag named `main` in the repository it answers `heads/main`,
    // which is not in the protected set - so a direct commit to protected
    // `main` was allowed.
    //
    // The runner mimics git: it answers `heads/main` only when asked for the
    // short form, and `refs/heads/main` otherwise. That is what makes this
    // test fail against the old `--short` lookup.
    const runGit = async (
      _ctx: { cwd: string },
      args: string[],
    ): Promise<ExecResult> => ({
      stdout: args.includes("--short") ? "heads/main\n" : "refs/heads/main\n",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });

    let handler:
      | ((event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(
        name: string,
        h: (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>,
      ) {
        if (name === "tool_call") handler = h;
      },
    };
    protectGitBranches(pi as never, runGit as never);

    const decision = await handler?.(
      { toolName: "bash", input: { command: "git commit -m hi" } },
      { cwd: "/repo" },
    );
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("protected");
  });

  it("does not block when HEAD is not a branch ref", async () => {
    // Only `refs/heads/` names a branch. A HEAD pointing at a tag (or any
    // other ref) is not on a protected branch, so the commit is left alone -
    // the guard must not invent a branch name for it.
    const runGit = async (): Promise<ExecResult> => ({
      stdout: "refs/tags/main\n",
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });

    let handler:
      | ((event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>)
      | undefined;
    const pi = {
      on(
        name: string,
        h: (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>,
      ) {
        if (name === "tool_call") handler = h;
      },
    };
    protectGitBranches(pi as never, runGit as never);

    const decision = await handler?.(
      { toolName: "bash", input: { command: "git commit -m hi" } },
      { cwd: "/repo" },
    );
    expect(decision?.block).toBeUndefined();
  });
});
