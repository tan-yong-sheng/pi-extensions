import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import protectBranchSwitching from "../git-branch-move-guard.ts";
import {
  decideBranchGuard,
  findBranchMoves,
  pinnedBranchIn,
  PROTECTED_BRANCHES,
  readWorktreeRecords,
  type BranchMove,
  type PinLookup,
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

/** Pre-union field accessors, narrowed by the move kind. */
function creates(m: BranchMove): string | undefined {
  return m.kind === "create" ? m.name : m.kind === "rename" ? m.to : undefined;
}
function createsFrom(m: BranchMove): string | undefined {
  return m.kind === "create" || m.kind === "rename" ? m.from : undefined;
}
function createsOrphan(m: BranchMove): boolean | undefined {
  return m.kind === "create" ? m.orphan : undefined;
}
function createsForced(m: BranchMove): boolean | undefined {
  return m.kind === "create" || m.kind === "rename" ? m.forced : undefined;
}
function landsOnProtected(m: BranchMove): string | null {
  if (m.kind === "switch") return PROTECTED_BRANCHES.has(m.to) ? m.to : null;
  if (m.kind === "create") {
    const short = m.name.startsWith("refs/heads/") ? m.name.slice("refs/heads/".length) : m.name;
    return PROTECTED_BRANCHES.has(short) ? short : null;
  }
  if (m.kind === "rename") return PROTECTED_BRANCHES.has(m.to) ? m.to : null;
  return null;
}
function deletes(m: BranchMove): string[] | undefined {
  return m.kind === "delete" ? m.refs : undefined;
}
function unknownLanding(m: BranchMove): boolean {
  return m.kind === "previous" || (m.kind === "opaque" && m.target.includes("eval payload"));
}

describe("findBranchMoves — git switch", () => {
  it("flags a plain switch to a feature branch", () => {
    expect(targetOf("git switch feat")).toBe("feat");
  });
  it("flags -c create-and-switch; the label names the branch", () => {
    expect(targetOf("git switch -c newfeat")).toBe("new branch 'newfeat'");
    expect(targetOf("git switch -c newfeat main")).toBe("new branch 'newfeat'");
    expect(targetOf("git switch --create newfeat")).toBe("new branch 'newfeat'");
    expect(targetOf("git switch -cnewfeat")).toBe("new branch 'newfeat'");
    // Dash-leading names are valid; `-c` takes the next token as its value.
    expect(targetOf("git switch -c -feature")).toBe("new branch '-feature'");
  });
  it("keeps the start point of a creation for the worktree recipe", () => {
    // The recipe has to create the branch where the refused move would
    // have: a recipe without the start point branches off HEAD instead.
    const moves = findBranchMoves("git switch -c feat main", "/sess");
    expect(moves.length).toBe(1);
    expect(creates(moves[0])).toBe("feat");
    expect(createsFrom(moves[0])).toBe("main");
    // The attached form takes the start point as the next positional too.
    expect(createsFrom(findBranchMoves("git switch -cfeat main", "/sess")[0])).toBe("main");
    expect(createsFrom(findBranchMoves("git switch -c feat", "/sess")[0])).toBe(undefined);
    // `checkout -b` names its start point the same way.
    expect(createsFrom(findBranchMoves("git checkout -b feat main", "/sess")[0])).toBe("main");
    expect(createsFrom(findBranchMoves("git checkout -b feat", "/sess")[0])).toBe(undefined);
  });
  it("flags creating a protected branch name (succeeds when it is new)", () => {
    // OCR medium: `switch -c release` on main succeeds when `release` does
    // not exist yet — it is a move off trunk, not a no-op.
    expect(targetOf("git switch -c release")).toBe("new branch 'release'");
    expect(targetOf("git switch -c refs/heads/main")).toBe("new branch 'refs/heads/main'");
  });
  it("flags switch --orphan as a creation, not a landing", () => {
    // `git switch --orphan <branch>` starts an unborn branch. Reading it
    // as a landing would name the checkout form in the recipe, which
    // cannot create the branch at all.
    const moves = findBranchMoves("git switch --orphan feat", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("orphan branch 'feat'");
    expect(creates(moves[0])).toBe("feat");
    expect(createsOrphan(moves[0])).toBe(true);
    expect(createsFrom(findBranchMoves("git switch --orphan feat main", "/sess")[0])).toBe("main");
  });
  it("flags a force-create as a creation that resets an existing branch", () => {
    // `switch -C`/`checkout -B` reset the branch when it already exists,
    // so the recipe cannot be the plain create form.
    for (const cmd of ["git switch -C feat", "git switch --force-create feat", "git checkout -B feat"]) {
      const moves = findBranchMoves(cmd, "/sess");
      expect(moves.length, cmd).toBe(1);
      expect(creates(moves[0]), cmd).toBe("feat");
      expect(createsForced(moves[0]), cmd).toBe(true);
    }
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
      expect(landsOnProtected(moves[0])).toBe(branch.replace("refs/heads/", ""));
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
  it("fails closed on an option git does not take", () => {
    // OCR high: an option the parser does not know may take a value, and
    // a parser that treats it as valueless reads the wrong token as the
    // branch — the move it judges is then the wrong one.
    expect(targetOf("git switch --unknown-option feat")).toBe("opaque target (indirection)");
    expect(targetOf("git switch --no-unknown-option feat")).toBe("opaque target (indirection)");
    expect(targetOf("git checkout --unknown-option feat")).toBe("opaque target (indirection)");
    expect(targetOf("git checkout --no-unknown-option feat")).toBe("opaque target (indirection)");
  });
  it("reads the options git does take", () => {
    // The options git 2.43 documents are known options, not unknown ones.
    expect(targetOf("git switch --guess feat")).toBe("feat");
    expect(targetOf("git switch --no-guess feat")).toBe("feat");
    expect(targetOf("git switch --recurse-submodules feat")).toBe("feat");
    expect(targetOf("git switch --track=direct feat")).toBe("feat");
    expect(targetOf("git checkout --guess feat")).toBe("feat");
    expect(targetOf("git checkout --overlay feat")).toBe("feat");
    expect(targetOf("git checkout -l feat")).toBe("feat");
    expect(targetOf("git checkout --no-overlay feat")).toBe("feat");
  });
  it("does not read a conflict style as the branch", () => {
    // `--conflict <style>` takes the next token; the branch is the one
    // after it.
    expect(targetOf("git switch --conflict merge feat")).toBe("feat");
    expect(targetOf("git checkout --conflict merge feat")).toBe("feat");
    expect(targetOf("git switch --conflict=merge feat")).toBe("feat");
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
  it("reads a full ref path as the commit-ish it is", () => {
    // `git checkout refs/heads/main` does not stay on trunk: git looks the
    // argument up as a branch name (refs/heads/<name>), fails, and takes
    // it as the ref it is — so HEAD detaches at that commit (checked
    // against real git: "Note: switching to 'refs/heads/main'" and then
    // "You are in 'detached HEAD' state"). Reading the path as the branch
    // it ends in would let a protected checkout leave the branch by
    // detaching.
    const moves = findBranchMoves("git checkout refs/heads/main", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("detached HEAD");
    expect(landsOnProtected(moves[0])).toBe(null);
    expect(landsOnProtected(findBranchMoves("git checkout main", "/sess")[0])).toBe("main");
  });
  it("fails closed on rev-suffix spellings real git rejects", () => {
    // Verified against real git: `switch 'refs/heads/main^{}'` and
    // `switch 'main@{0}'` fail with "a branch is expected, got commit" —
    // they never land on trunk. A brace inside a word is an ordinary
    // character, so the whole rev suffix reaches the scanner: a plain
    // blocking move, which is fail-closed. `~`/`^`/`@{` are illegal in
    // branch names, so no real landing is missed.
    expect(landsOnProtected(findBranchMoves("git switch main@{0}", "/sess")[0])).toBe(null);
    expect(findBranchMoves("git switch main@{0}", "/sess")[0].target).toBe("main@{0}");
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
    // A branch delete is a move when it may target the current or pinned branch.
    // The decision step handles the check.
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

describe("findBranchMoves — shell redirections and comments", () => {
  // The file a command redirects to is not a git argument. Read as one it
  // made a branch switch look like the legacy `<ref> <paths...>` file
  // restore, and the move went unseen. Real git switches in every form
  // below (verified against git 2.43).
  it("sees a move whose output is redirected", () => {
    for (const cmd of [
      "git switch feat > out.txt",
      "git switch feat >out.txt",
      "git switch feat >> out.txt",
      "git switch feat 2> err.txt",
      "git switch feat 2>err.txt",
      "git switch feat 2>&1",
      "git switch feat &> out.txt",
      "git switch feat &>> out.txt",
      "git switch feat >| out.txt",
      "git switch feat <<< word",
      "git switch > out.txt feat",
      "git checkout feat > out.txt",
      "git checkout feat 2>&1",
    ]) {
      expect(targetOf(cmd), cmd).toBe("feat");
    }
  });
  it("sees a move that ends in a comment", () => {
    // `#` starts a comment at a word boundary; git ignores the rest of
    // the line, so the branch switch still happens.
    expect(targetOf("git switch feat # a note")).toBe("feat");
    expect(targetOf("git checkout feat # a note")).toBe("feat");
  });
  it("keeps a redirect out of a creation's start point", () => {
    // `2>&1` is not a start point. The recipe has to create the branch
    // from HEAD, not from a branch named `2>`.
    const moves = findBranchMoves("git switch --orphan feat 2>&1", "/sess");
    expect(moves).toHaveLength(1);
    expect(creates(moves[0])).toBe("feat");
    expect(createsFrom(moves[0])).toBe(undefined);
  });
  it("keeps a quoted or escaped > in the name", () => {
    // A quoted or escaped `>` is part of the name, not a redirection.
    expect(targetOf('git checkout "feat>x"')).toBe("feat>x");
    expect(targetOf("git checkout feat\\>x")).toBe("feat>x");
    // A `#` inside a name is not a comment.
    expect(targetOf("git checkout feat#notacomment")).toBe("feat#notacomment");
  });
  it("sees the other rewrites behind a redirect too", () => {
    // The rewrite vectors are read from the same command text, so a
    // redirect hides none of them.
    expect(targetOf("git symbolic-ref HEAD refs/heads/feat > out.txt")).toBe("refs/heads/feat");
    expect(targetOf("git update-ref --no-deref HEAD refs/heads/feat 2>&1")).toBe("detached HEAD");
    expect(targetOf("git branch -m main feature > out.txt")).toBe("renamed branch 'feature'");
  });
  it("keeps the repository the move lands in when a redirect follows a cd", () => {
    // The redirect is dropped from the segment, but the `cd` still selects
    // the repository the move happens in.
    const moves = findBranchMoves("cd /repo && git checkout feat > out.txt", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("feat");
    expect(moves[0].repo?.cwd).toBe("/repo");
  });
  it("keeps a global option in front of the subcommand", () => {
    expect(targetOf("git -C /repo checkout feat > out.txt")).toBe("feat");
  });
});

describe("findBranchMoves — the shell reads the command before git does", () => {
  it("sees a move whose line is continued with a backslash", () => {
    // `git checkout \<newline>feat` runs `git checkout feat`. Cutting it in
    // two left the checkout without a branch, and the move went unseen.
    const moves = findBranchMoves("git checkout \\\nfeat", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("feat");
  });
  it("does not read an escaped separator as a separator", () => {
    // `\;` is a semicolon in a word, so the shell runs one command.
    expect(findBranchMoves("echo \\; git switch feat", "/sess")).toHaveLength(0);
  });
  it("does not read a separator inside a comment as a separator", () => {
    // The comment hides the rest of the line, separator included.
    const moves = findBranchMoves("git switch main # && git switch feat", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("'main'");
  });
  it("does not close a quoted span at an escaped quote", () => {
    // The shell keeps the semicolon inside the argument, so no git command
    // runs at all.
    expect(findBranchMoves('echo "x\\"; git switch feat"', "/sess")).toHaveLength(0);
  });
  it("does not read a here-document body as a command", () => {
    // `cat <<EOF ... EOF` writes a file; the body never runs.
    expect(findBranchMoves("cat <<'EOF'\ngit checkout main\nEOF", "/sess")).toHaveLength(0);
    expect(findBranchMoves("cat <<EOF\ngit checkout main\nEOF\ngit status", "/sess")).toHaveLength(0);
  });
  it("sees a command that runs after a comment inside a substitution", () => {
    // The `)` in the comment is text: the substitution ends at the last
    // `)`, and the checkout after the comment's newline runs inside it.
    const moves = findBranchMoves('echo "$(echo x # )\ngit checkout feat)"', "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("feat");
  });
  it("reads a brace that opens a word as part of the branch name", () => {
    // `{variant}` is one word, and git allows braces in ref names, so
    // `git switch {variant}` switches to the branch `{variant}` — not to
    // `variant}`, and not to a group.
    const moves = findBranchMoves("git switch {variant}", "/sess");
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("{variant}");
  });
  it("sees the command that runs after a here-document with an escaped delimiter", () => {
    // The delimiter is the word with its quotes removed, and a backslash
    // inside double quotes escapes `$`: `<<"E\$"` names the delimiter `E$`.
    // A tokenizer that kept the backslash never found the end of the body
    // and swallowed the checkout that follows it — a branch move nobody
    // saw. (Checked against dash and bash: the body ends at `E$` and the
    // checkout after it runs.)
    const moves = findBranchMoves(
      'cat <<"E\\$"\n$(git checkout feat)\nE$\ngit checkout feat2',
      "/sess",
    );
    expect(moves).toHaveLength(1);
    expect(moves[0].target).toBe("feat2");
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
      { kind: "switch", to: "feat", target: "feat", repo: { cwd: "/sess/other" } },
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
  it("appends trailing operands to env -S payloads", () => {
    // GNU env -S: once -S is seen, all remaining operands are appended to
    // the split command. `env -S "git" switch feat` runs `git switch feat`.
    expect(targetOf('env -S "git" switch feat')).toBe("feat");
    expect(targetOf('env -S "git switch" feat')).toBe("feat");
    expect(targetOf('env --split-string "git" switch feat')).toBe("feat");
    expect(targetOf('env --split-string="git" switch feat')).toBe("feat");
    expect(targetOf('env -S"git" switch feat')).toBe("feat");
    expect(targetOf('env -iS "git" switch feat')).toBe("feat");
    expect(targetOf('env -i -S "git" switch feat')).toBe("feat");
    // Nested: env -S "env -S" git" switch feat" splits to env -S git" switch feat
    expect(targetOf('env -S "env -S" git" switch feat')).toBe("feat");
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
      { kind: "switch", to: "feat", target: "feat", repo: { cwd: "/sess", gitDir: "/r/.git" } },
    ]);
    expect(findBranchMoves("git --git-dir=/r/.git switch feat", "/sess")).toEqual([
      { kind: "switch", to: "feat", target: "feat", repo: { cwd: "/sess", gitDir: "/r/.git" } },
    ]);
    expect(findBranchMoves("GIT_DIR=/r/.git git switch feat", "/sess")).toEqual([
      { kind: "switch", to: "feat", target: "feat", repo: { cwd: "/sess", gitDir: "/r/.git" } },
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
  it("sees through the rtk proxy and its executor subcommands", () => {
    // Regression: the rtk extension rewrites git commands before this
    // guard runs, and this file has its own wrapper walk, so
    // `rtk git switch feat` used to report no move at all.
    expect(targetOf("rtk git switch feat")).toBe("feat");
    expect(targetOf("/usr/bin/rtk git switch feat")).toBe("feat");
    expect(targetOf("rtk -v git switch feat")).toBe("feat");
    expect(targetOf("sudo rtk git switch feat")).toBe("feat");
    expect(targetOf("rtk err git switch feat")).toBe("feat");
    expect(targetOf("rtk summary git switch feat")).toBe("feat");
    expect(targetOf("rtk test git switch feat")).toBe("feat");
    expect(targetOf("rtk bypass git switch feat")).toBe("feat");
    expect(targetOf("rtk proxy git switch feat")).toBe("feat");
    expect(targetOf(`rtk run -c "git switch feat"`)).toBe("feat");
    expect(targetOf(`rtk run --command="git switch feat"`)).toBe("feat");
    expect(targetOf(`rtk err --shell bash "git switch feat"`)).toBe("feat");
    expect(targetOf("rtk err -- git switch feat")).toBe("feat");
    // rtk's internal subcommands and help run nothing.
    expect(targetOf("rtk rewrite git switch feat")).toBe(null);
    expect(targetOf("rtk --help git switch feat")).toBe(null);
    expect(targetOf("rtk err --help")).toBe(null);
    // Quoted argv without --shell is a program name with spaces.
    expect(targetOf(`rtk err "git switch feat"`)).toBe(null);
    // Executor payloads can nest another rtk invocation.
    expect(targetOf(`rtk run -c 'rtk git switch feat'`)).toBe("feat");
    expect(targetOf(`rtk run -c 'rtk run -c "git switch feat"'`)).toBe("feat");
    // `env -C`/`GIT_DIR=` prefixes reach the wrapped git through rtk.
    expect(
      findBranchMoves("env -C /proj rtk git switch feat", "/sess").map((m) => m.repo.cwd)
    ).toEqual(["/proj"]);
    expect(
      findBranchMoves("GIT_DIR=/proj/.git rtk git switch feat", "/sess").map((m) => m.repo.gitDir)
    ).toEqual(["/proj/.git"]);
  });
  it("carries GIT_DIR through env wrappers", () => {
    // `env` wrapping git (directly or under sudo) must not drop the
    // assignment: it selects the repo the move runs against.
    expect(findBranchMoves("env GIT_DIR=/proj/.git git switch feat", "/featrepo")).toEqual([
      { kind: "switch", to: "feat", target: "feat", repo: { cwd: "/featrepo", gitDir: "/proj/.git" } },
    ]);
    expect(findBranchMoves("sudo env GIT_DIR=/proj/.git git switch feat", "/featrepo")).toEqual([
      { kind: "switch", to: "feat", target: "feat", repo: { cwd: "/featrepo", gitDir: "/proj/.git" } },
    ]);
  });
  it("honours env -u/-i unsetting a carried GIT_DIR", () => {
    // `env -u GIT_DIR` removes the variable for the wrapped command, so
    // the move must not be checked against the repo the outer env named.
    expect(
      findBranchMoves("env GIT_DIR=/proj/.git env -u GIT_DIR git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual([undefined]);
    expect(
      findBranchMoves("env GIT_DIR=/proj/.git env --unset=GIT_DIR git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual([undefined]);
    expect(
      findBranchMoves("env GIT_DIR=/proj/.git env -i git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual([undefined]);
    // A segment prefix is shadowed the same way.
    expect(
      findBranchMoves("GIT_DIR=/proj/.git env -u GIT_DIR git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual([undefined]);
    // An inner assignment re-sets what an outer unset removed.
    expect(
      findBranchMoves("env -u GIT_DIR env GIT_DIR=/proj/.git git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual(["/proj/.git"]);
    // The unset reaches through rtk the same as a carried assignment.
    expect(
      findBranchMoves("env GIT_DIR=/proj/.git env -u GIT_DIR rtk git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual([undefined]);
    // Short options cluster: `-iu` is `-i` plus `-u GIT_DIR`, so the move
    // is still found and still sees no GIT_DIR.
    expect(
      findBranchMoves("env GIT_DIR=/proj/.git env -iu GIT_DIR git switch feat", "/featrepo").map((m) => m.repo.gitDir)
    ).toEqual([undefined]);
    expect(
      findBranchMoves("env -iu GIT_DIR git switch feat", "/proj").map((m) => m.repo.cwd)
    ).toEqual(["/proj"]);
  });
  it("tracks GIT_DIR export state like the shell", () => {
    const gitDir = (cmd: string): (string | undefined)[] =>
      findBranchMoves(cmd, "/sess").map((m) => m.repo.gitDir);
    // A bare assignment is a shell variable only: git does not inherit it.
    expect(gitDir("GIT_DIR=/proj/.git; git switch feat")).toEqual([undefined]);
    // `export` makes it visible, and a later assignment keeps the export.
    expect(gitDir("export GIT_DIR=/proj/.git; git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("GIT_DIR=/proj/.git; export GIT_DIR; git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("export GIT_DIR=/a/.git; GIT_DIR=/b/.git; git switch feat")).toEqual(["/b/.git"]);
    // `unset` and `export -n` remove it from the child environment again.
    expect(gitDir("export GIT_DIR=/proj/.git; unset GIT_DIR; git switch feat")).toEqual([undefined]);
    expect(gitDir("export GIT_DIR=/proj/.git; export -n GIT_DIR; git switch feat")).toEqual([undefined]);
    // Subshells, pipeline stages and background jobs do not change the parent.
    for (const cmd of [
      "( export GIT_DIR=/proj/.git ); git switch feat",
      "export GIT_DIR=/proj/.git | cat; git switch feat",
      "export GIT_DIR=/proj/.git & git switch feat",
    ]) {
      expect(gitDir(cmd)).toEqual([undefined]);
    }
    // Conditional segments only persist when the condition is known.
    expect(gitDir("true && export GIT_DIR=/proj/.git; git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("false && export GIT_DIR=/proj/.git; git switch feat")).toEqual([undefined]);
    expect(gitDir("false || export GIT_DIR=/proj/.git; git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("true || export GIT_DIR=/proj/.git; git switch feat")).toEqual([undefined]);
  });
  it("does not let an rtk child argv move the parent cwd", () => {
    // `rtk bypass cd /featrepo` execs `cd` as a program — it fails, so the
    // parent shell's cwd is unchanged and the next segment's move runs
    // under the session cwd, not /featrepo.
    expect(
      findBranchMoves("rtk bypass cd /featrepo; git switch feat", "/proj").map((m) => m.repo.cwd)
    ).toEqual(["/proj"]);
    // `env -C` inside the child argv really does chdir for the wrapped
    // command, so that move is checked under /featrepo.
    expect(
      findBranchMoves("rtk bypass env -C /featrepo git switch feat", "/proj").map((m) => m.repo.cwd)
    ).toEqual(["/featrepo"]);
  });
  it("parses exec options like bash", () => {
    const target = (cmd: string): (string | null)[] =>
      findBranchMoves(cmd, "/proj").map((m) => m.target);
    // An unknown option makes bash reject `exec` before the command slot;
    // the shell continues, so the next segment's move is still found.
    expect(findBranchMoves("exec -z true; git switch feat", "/proj")).toHaveLength(1);
    expect(findBranchMoves("exec -z git switch feat", "/proj")).toEqual([]);
    // Valid `-c`/`-l` clusters, `-a name` and `--` still replace the shell.
    expect(findBranchMoves("exec -cl true; git switch feat", "/proj")).toEqual([]);
    expect(target("exec -a name git switch feat")).toEqual(["feat"]);
    expect(target("exec -ca name git switch feat")).toEqual(["feat"]);
    expect(findBranchMoves("exec -ac name git switch feat", "/proj")).toEqual([]);
    expect(findBranchMoves("exec -- -c git switch feat", "/proj")).toEqual([]);
  });
  it("does not read exec's command word as an env assignment", () => {
    const gitDir = (cmd: string): (string | undefined)[] =>
      findBranchMoves(cmd, "/sess").map((m) => m.repo.gitDir);
    // `exec GIT_DIR=/x git ...` makes bash exec a file literally named
    // `GIT_DIR=/x` — it fails, so no move runs and no GIT_DIR is seen.
    // Only `env` interprets NAME=value operands; exec's command slot is
    // argv0, not shell syntax.
    expect(findBranchMoves("exec GIT_DIR=/proj/.git git switch feat", "/sess")).toEqual([]);
    expect(findBranchMoves("exec GIT_DIR=/proj/.git env git switch feat", "/sess")).toEqual([]);
    expect(findBranchMoves("exec -a name GIT_DIR=/proj/.git git switch feat", "/sess")).toEqual([]);
    expect(findBranchMoves("exec -- GIT_DIR=/proj/.git git switch feat", "/sess")).toEqual([]);
    expect(gitDir("exec FOO=bar git switch feat")).toEqual([]);
    // Preserved: a prefix assignment before `exec` does reach the exec'd
    // command's environment, and `env`'s own NAME=value operands still apply.
    expect(gitDir("GIT_DIR=/proj/.git exec env git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("exec env GIT_DIR=/proj/.git git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("export GIT_DIR=/proj/.git; exec env git switch feat")).toEqual(["/proj/.git"]);
    expect(gitDir("export GIT_DIR=/proj/.git; exec env -i git switch feat")).toEqual([undefined]);
  });
  it("does not let a pipe before exec end the parent shell", () => {
    for (const cmd of [
      "echo x | exec true; git switch feat",
      "echo x |& exec true; git switch feat",
      "echo x | exec true && cat; git switch feat",
    ]) {
      expect(findBranchMoves(cmd, "/proj")).toHaveLength(1);
    }
    // A pipe after exec is still a pipeline stage, not a shell exit.
    expect(findBranchMoves("exec true | cat; git switch feat", "/proj")).toHaveLength(1);
  });
  it("does not let a wrapper child command move the parent cwd", () => {
    // `env`/`sudo`/`exec`/`nohup`/`nice`/`flock`/`taskset` run `cd` as an
    // external command; there is no `cd` binary, so it fails and the parent
    // shell's cwd is unchanged. The next segment is checked under /proj.
    for (const wrapper of ["env", "sudo -u root", "nohup", "nice", "flock /tmp/l", "taskset 0x1"]) {
      expect(
        findBranchMoves(`${wrapper} cd /featrepo; git switch feat`, "/proj").map((m) => m.repo.cwd)
      ).toEqual(["/proj"]);
    }
    expect(
      findBranchMoves("env -C /featrepo cd sub; git switch feat", "/proj").map((m) => m.repo.cwd)
    ).toEqual(["/proj"]);
    expect(
      findBranchMoves("bash -c 'env -C /featrepo cd sub; git switch feat'", "/proj").map((m) => m.repo.cwd)
    ).toEqual(["/proj"]);
    // exec replaces this shell; a failed `exec cd` exits before the next segment.
    expect(findBranchMoves("exec cd /featrepo; git switch feat", "/proj")).toEqual([]);
    // exec in ( ), a pipeline or & cannot end the parent; execfail keeps it alive.
    for (const prefix of ["(exec true); ", "exec true | cat; ", "exec true & "]) {
      expect(findBranchMoves(`${prefix}git switch feat`, "/proj")).toHaveLength(1);
    }
    // `execfail` is a shopt, not a `set -o` option: `shopt -s execfail`
    // keeps the shell alive after a failed exec.
    expect(findBranchMoves("shopt -s execfail; exec cd /x; git switch feat", "/proj")).toHaveLength(1);
    expect(findBranchMoves('bash -O execfail -c "exec cd /x; git switch feat"', "/proj")).toHaveLength(1);
    // A failing redirect, a backgrounded list, and a subshell shopt keep the shell alive.
    for (const c of [
      "exec true < /missing; git switch feat",
      "exec true && : & git switch feat",
      "shopt -s execfail; ( shopt -u execfail ); exec /missing; git switch feat",
    ]) {
      expect(findBranchMoves(c, "/proj")).toHaveLength(1);
    }
    // `command`, `builtin` and `time` run in the current shell, so their
    // `cd` does move the cwd the next segment is checked under.
    for (const wrapper of ["command", "builtin", "time"]) {
      expect(
        findBranchMoves(`${wrapper} cd /featrepo; git switch feat`, "/proj").map((m) => m.repo.cwd)
      ).toEqual(["/featrepo"]);
    }
    // `env -C` still applies to the wrapped git command itself.
    expect(findBranchMoves("env -C /featrepo git switch feat", "/proj").map((m) => m.repo.cwd)).toEqual([
      "/featrepo",
    ]);
  });
  it("fails closed when an rtk argv path carries an opaque env -C dir", () => {
    // The rtk script path already marks this unresolved; the argv path must
    // too, or the move is judged against the session repo instead of failing
    // closed when the real target repository is unknown.
    const moves = findBranchMoves('env -C "$D" rtk bypass git switch main', "/proj");
    expect(moves).toHaveLength(1);
    expect(moves[0].unresolvedCwd).toBeDefined();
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
  it("blocks deleting the branch the checkout is on", async () => {
    // OCR high: `git update-ref -d HEAD` removes the branch HEAD points
    // at — the checkout is left on a branch that no longer exists — and
    // `--no-deref -d HEAD` removes HEAD itself, which leaves the
    // checkout in no repository at all.
    for (const cmd of [
      "git update-ref -d HEAD",
      "git update-ref --delete HEAD",
      "git update-ref --no-deref -d HEAD",
      "git update-ref -d --no-deref HEAD",
      "git update-ref -d refs/heads/main",
      "git update-ref -d $REF",
    ]) {
      const decision = await decideBranchGuard(
        findBranchMoves(cmd, "/proj"),
        branchAt,
        "/proj",
      );
      expect(decision.blocked, cmd).toBe(true);
      if (decision.blocked) expect(decision.reason, cmd).toContain("Deleting");
    }
  });
  it("refuses the delete form git itself rejects", async () => {
    // `--delete=HEAD` is not a form git accepts ("unknown option"), so
    // the command does nothing. The guard cannot rely on that across git
    // versions, so it fails closed.
    const decision = await decideBranchGuard(
      findBranchMoves("git update-ref --delete=HEAD", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain("opaque");
  });
  it("allows deleting a branch the checkout is not on", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git update-ref -d refs/heads/other", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("allows deleting the current branch where the guard has nothing to protect", async () => {
    // Off trunk with no pin, the guard protects no branch, so deleting
    // the branch this checkout stands on is as ordinary as any other
    // delete.
    const decision = await decideBranchGuard(
      findBranchMoves("git update-ref -d refs/heads/feature-x", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("allows deleting HEAD where the guard has nothing to protect", async () => {
    // `git update-ref -d HEAD` removes the branch HEAD points at, so the
    // checkout is left standing on a branch that no longer exists. That
    // is still ordinary ref maintenance off trunk with no pin: the guard
    // speaks for the protected set and the pin, and for nothing else.
    const decision = await decideBranchGuard(
      findBranchMoves("git update-ref -d HEAD", "/featrepo"),
      branchAt,
      "/featrepo",
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("blocks deleting the branch a detached worktree is pinned to", async () => {
    // A detached worktree has no branch of its own, so deleting the
    // branch it was pinned to leaves the pin pointing at nothing: the
    // worktree can never be brought back to the branch it exists for.
    const decision = await decideBranchGuard(
      findBranchMoves("git update-ref -d refs/heads/feat-task", "/featrepo"),
      () => null,
      "/featrepo",
      () => ({ kind: "branch", name: "feat-task" }),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"feat-task"');
  });
  it("fails closed when the registry could not be read", async () => {
    // The registry holds the pin this checkout may carry. A registry that
    // cannot be read might hold one, and judging the checkout by the
    // protected set alone is the state the pin exists to prevent.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat", "/featrepo"),
      branchAt,
      "/featrepo",
      () => ({ kind: "unreadable" }),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain("registry could not be read");
  });
  it("fails closed on a force-create when the pin cannot be resolved", async () => {
    // `/proj` is on `main`, so `switch -C main` takes the force-create
    // shortcut (it rewrites the tip of the branch HEAD already names).
    // The shortcut must not skip the pin lookup that every other move
    // performs, or an unreadable registry would let a pinned checkout
    // move as if it carried no pin.
    for (const kind of ["unresolved", "unreadable"] as const) {
      const decision = await decideBranchGuard(
        findBranchMoves("git switch -C main", "/proj"),
        branchAt,
        "/proj",
        () => ({ kind }),
      );
      expect(decision.blocked).toBe(true);
    }
  });
  it("blocks a force-create away from the branch this checkout is pinned to", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch -C main", "/proj"),
      branchAt,
      "/proj",
      () => ({ kind: "branch", name: "feature-x" }),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"feature-x"');
  });
  it("allows a force-create of the branch HEAD is on when nothing is pinned", async () => {
    // On trunk with no pin, rewriting the tip of the branch this checkout
    // stands on is ordinary work, not a branch move.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch -C main", "/proj"),
      branchAt,
      "/proj",
      () => null,
    );
    expect(decision).toEqual({ blocked: false });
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
  it("allows a landing that stays on a protected branch", async () => {
    // The inner allow is "lands on any protected branch", not an equality
    // check against the current one: from main, a move to another protected
    // name lands without leaving trunk, so the tracker takes it instead.
    for (const [cwd, target] of [
      ["/proj", "main"],
      ["/proj", "master"],
      ["/proj", "release"],
      ["/proj", "production"],
      ["/featrepo", "main"],
      ["/featrepo", "master"],
    ] as const) {
      const decision = await decideBranchGuard(
        findBranchMoves(`git switch ${target}`, cwd),
        branchAt,
        cwd,
      );
      expect(decision, `${cwd} switch ${target}`).toEqual({ blocked: false });
    }
  });
  it("blocks leaving the protected branch a landing moved HEAD onto", async () => {
    // The first landing is tracked as production, so the second move leaves
    // a protected branch even though the pre-command branch was main.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch production && git switch feat", "/proj"),
      branchAt,
      "/proj",
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"production"');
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
    // An opaque -C dir means the target repository is unknown: the move is
    // blocked outright, not judged against whichever repo the session sits
    // in — the same posture `cd "$D"` and `--git-dir "$D"` already take.
    for (const cwd of ["/proj", "/featrepo"]) {
      for (const cmd of ['git -C "$REPO" switch feat', 'env -C "$REPO" git switch feat']) {
        const decision = await decideBranchGuard(findBranchMoves(cmd, cwd), branchAt, cwd);
        expect(decision.blocked).toBe(true);
      }
    }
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
        [{ kind: "switch", to: "feat", target: "feat", repo: { cwd: "/anywhere" } } as BranchMove],
        () => branch,
        "/anywhere",
      );
      expect(d.blocked, branch).toBe(true);
    }
    const d = await decideBranchGuard(
      [{ kind: "switch", to: "feat", target: "feat", repo: { cwd: "/anywhere" } }],
      () => "feature-x",
      "/anywhere",
    );
    expect(d).toEqual({ blocked: false });
  });
});

describe("findBranchMoves — git symbolic-ref (bypass vector)", () => {
  it("flags symbolic-ref HEAD to a feature branch", () => {
    expect(targetOf("git symbolic-ref HEAD refs/heads/feat")).toBe("refs/heads/feat");
    expect(targetOf("git symbolic-ref HEAD feat")).toBe("feat");
  });
  it("allows symbolic-ref HEAD (read-only, no value)", () => {
    expect(targetOf("git symbolic-ref HEAD")).toBe(null);
  });
  it("parses symbolic-ref options before the ref", () => {
    // OCR high: `git symbolic-ref -m reason HEAD refs/heads/feat` rewrites
    // HEAD exactly as the bare form does. Reading the ref positionally
    // took `-m` for the ref and missed the rewrite — a bypass of both the
    // protected-branch rule and the worktree pin.
    for (const cmd of [
      "git symbolic-ref -m reason HEAD refs/heads/feat",
      "git symbolic-ref --quiet -m reason HEAD refs/heads/feat",
      "git symbolic-ref -mreason HEAD refs/heads/feat",
      "git symbolic-ref -- HEAD refs/heads/feat",
      "git symbolic-ref --short HEAD refs/heads/feat",
      "git symbolic-ref --no-recurse HEAD refs/heads/feat",
    ]) {
      expect(targetOf(cmd), cmd).toBe("refs/heads/feat");
    }
  });
  it("allows the symbolic-ref read forms", () => {
    for (const cmd of [
      "git symbolic-ref HEAD",
      "git symbolic-ref --short HEAD",
      "git symbolic-ref --quiet --short HEAD",
      "git symbolic-ref --no-recurse HEAD",
    ]) {
      expect(targetOf(cmd), cmd).toBe(null);
    }
  });
  it("fails closed on an unrecognized symbolic-ref option", () => {
    // git may grow an option that takes a value and shifts which token is
    // the ref; a missed rewrite is the one failure the guard cannot undo.
    expect(targetOf("git symbolic-ref --unknown-option HEAD refs/heads/feat")).toBe(
      "opaque target (indirection)",
    );
  });
  it("ignores symbolic-ref on non-HEAD refs", () => {
    expect(targetOf("git symbolic-ref refs/notes/commits refs/notes/other")).toBe(null);
  });
  it("recognizes landing on a protected branch", () => {
    const moves = findBranchMoves("git symbolic-ref HEAD refs/heads/main");
    expect(moves.length).toBe(1);
    expect(landsOnProtected(moves[0])).toBe("main");
  });
  it("flags opaque new values (fail-closed)", () => {
    expect(targetOf("git symbolic-ref HEAD $TARGET")).toBe("opaque target (indirection)");
    expect(targetOf("git symbolic-ref HEAD $(cat branch)")).toBe("opaque target (indirection)");
  });
  it("respects -C and --git-dir context", () => {
    const moves = findBranchMoves("git -C /repo symbolic-ref HEAD refs/heads/feat");
    expect(moves.length).toBe(1);
    expect(moves[0].repo.cwd).toBe("/repo");
  });
});

describe("findBranchMoves — git update-ref (bypass vector)", () => {
  it("treats a plain update-ref of HEAD as a tip rewrite, not a move", () => {
    // Without `--no-deref`, git dereferences HEAD: the branch HEAD points
    // at is updated and HEAD stays symbolic on it. The branch identity
    // does not change, so this is not a branch move. (Checked against
    // real git: `git update-ref HEAD refs/heads/feat` moves `main` to
    // `feat`'s commit and leaves HEAD on `main`.)
    expect(targetOf("git update-ref HEAD refs/heads/feat")).toBe(null);
    expect(targetOf("git update-ref HEAD abc123")).toBe(null);
    expect(targetOf("git update-ref HEAD refs/tags/v1.0")).toBe(null);
  });
  it("treats --no-deref HEAD as a detach, whatever the value names", () => {
    // With `--no-deref`, git writes the value into HEAD itself: HEAD
    // stops being a symref and the checkout detaches, so the branch is
    // left. The value is resolved to an object id either way.
    for (const cmd of [
      "git update-ref --no-deref HEAD refs/heads/feat",
      "git update-ref --no-deref HEAD abc123",
      "git update-ref --no-deref --create-reflog HEAD refs/heads/feat",
      "git update-ref --create-reflog --no-deref HEAD refs/heads/feat",
      "git update-ref -m reason --no-deref HEAD refs/heads/feat",
      "git update-ref -mreason --no-deref HEAD refs/heads/feat",
    ]) {
      expect(targetOf(cmd), cmd).toBe("detached HEAD");
    }
  });
  it("reports a delete so the decision can judge the operand", () => {
    // OCR high: `git update-ref -d HEAD` removes the branch HEAD points
    // at, and `--no-deref -d HEAD` removes HEAD itself. The scanner
    // cannot know which branch the checkout is on, so it reports the
    // operand and the decision compares it with the branch in hand.
    expect(targetOf("git update-ref -d HEAD")).toBe("HEAD");
    expect(targetOf("git update-ref --delete HEAD")).toBe("HEAD");
    expect(targetOf("git update-ref --no-deref -d HEAD")).toBe("HEAD");
    // The delete flag takes no value, so the ref is the first operand and
    // an option may come between them. Reading the token after the flag
    // would name the option and miss the delete of HEAD.
    expect(targetOf("git update-ref -d --no-deref HEAD")).toBe("HEAD");
    expect(targetOf("git update-ref --no-deref -d --create-reflog HEAD")).toBe("HEAD");
    expect(targetOf("git update-ref -d refs/heads/feat")).toBe("'refs/heads/feat'");
    expect(targetOf("git update-ref --delete refs/heads/feat")).toBe("'refs/heads/feat'");
    expect(targetOf("git update-ref -d $REF")).toBe("an indirect ref name");
  });
  it("fails closed on an unrecognized update-ref option", () => {
    expect(targetOf("git update-ref --unknown-option HEAD refs/heads/feat")).toBe(
      "opaque target (indirection)",
    );
  });
  it("ignores update-ref on non-HEAD refs", () => {
    expect(targetOf("git update-ref refs/heads/feat abc123")).toBe(null);
    expect(targetOf("git update-ref --no-deref refs/heads/feat abc123")).toBe(null);
  });
  it("reads HEAD in a value position as a value, not as the ref", () => {
    // `update-ref <ref> <newvalue> [<oldvalue>]`: only the first operand is
    // the ref being written. `git update-ref --no-deref refs/heads/topic
    // HEAD <old-oid>` writes the branch to HEAD's commit and leaves HEAD
    // attached (probed against git 2.43), so a parser that looked for HEAD
    // anywhere in the operands would call it a detach and block ordinary
    // ref maintenance on a protected checkout.
    expect(targetOf("git update-ref --no-deref refs/heads/topic HEAD")).toBe(null);
    expect(targetOf("git update-ref --no-deref refs/heads/topic HEAD abc123")).toBe(null);
    expect(targetOf("git update-ref refs/heads/topic HEAD abc123")).toBe(null);
    expect(targetOf("git update-ref refs/heads/topic abc123 HEAD")).toBe(null);
  });
  it("flags an opaque branch ref (fail-closed)", () => {
    expect(targetOf("git update-ref HEAD refs/heads/$BRANCH")).toBe(null);
    expect(targetOf("git update-ref --no-deref HEAD refs/heads/$BRANCH")).toBe(
      "opaque target (indirection)",
    );
  });
});

describe("readWorktreeRecords / pinnedBranchIn", () => {
  const dirs: string[] = [];
  const registryDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "guard-registry-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("returns no records when the registry is absent", () => {
    expect(readWorktreeRecords(join(registryDir(), "missing"))).toEqual({ status: "ok", records: [] });
  });
  it("reports an unreadable registry as unknown rather than empty", () => {
    // A file that exists but cannot be parsed may hold live pins, and a
    // pinned checkout must not look unpinned because the guard could not
    // read the registry. The decision fails closed on an unknown pin.
    const dir = registryDir();
    writeFileSync(join(dir, "worktrees-registry.json"), "{not json");
    expect(readWorktreeRecords(dir)).toEqual({ status: "unreadable" });
  });
  it("reports a registry that is not an array as unknown", () => {
    const dir = registryDir();
    writeFileSync(join(dir, "worktrees-registry.json"), JSON.stringify({ records: [] }));
    expect(readWorktreeRecords(dir)).toEqual({ status: "unreadable" });
  });
  it("reports a registry holding a malformed row as unknown", () => {
    // A row that does not parse may be the pin for the checkout that is
    // moving. Dropping it would make that checkout look unpinned, so one
    // malformed row makes the whole registry unreadable and the guard
    // fails closed on every row in it.
    const dir = registryDir();
    writeFileSync(
      join(dir, "worktrees-registry.json"),
      JSON.stringify([
        { path: "/repo/.worktrees/a", branch: "feat-a", slug: "a" },
        { path: "", branch: "feat-b" },
        { path: "/repo/.worktrees/c" },
        { branch: "feat-d" },
        { path: "/repo/.worktrees/e", branch: "" },
        null,
        "nope",
        { path: "/repo/.worktrees/f", branch: "feat-f" },
      ]),
    );
    expect(readWorktreeRecords(dir)).toEqual({ status: "unreadable" });
  });
  it("keeps every row when they all parse", () => {
    const dir = registryDir();
    writeFileSync(
      join(dir, "worktrees-registry.json"),
      JSON.stringify([
        { path: "/repo/.worktrees/a", branch: "feat-a", slug: "a" },
        { path: "/repo/.worktrees/f", branch: "feat-f", slug: "f" },
      ]),
    );
    const snapshot = readWorktreeRecords(dir);
    const rows = snapshot.status === "ok" ? snapshot.records : [];
    expect(rows.map((row) => ({ path: row.path, branch: row.branch }))).toEqual([
      { path: "/repo/.worktrees/a", branch: "feat-a" },
      { path: "/repo/.worktrees/f", branch: "feat-f" },
    ]);
  });
  it("reports a registry path that is a dangling symlink as unknown", () => {
    // The path exists, so the entry resolving to nothing is an unreadable
    // registry rather than an absent one: a pin may be hiding behind it.
    const dir = registryDir();
    symlinkSync("/nonexistent/target", join(dir, "worktrees-registry.json"));
    expect(readWorktreeRecords(dir)).toEqual({ status: "unreadable" });
  });
  it("treats a row with an empty branch as no pin", () => {
    // A pin to an empty name could never be landed on, so the row is
    // malformed: it yields no pin rather than a pin nothing can satisfy.
    expect(pinnedBranchIn([{ path: "/repo", branch: "" }], "/repo")).toBe(null);
  });
  it("joins the cwd to the record that contains it", () => {
    const records = [{ path: "/repo/.worktrees/a", branch: "feat-a" }];
    expect(pinnedBranchIn(records, "/repo/.worktrees/a")).toBe("feat-a");
    expect(pinnedBranchIn(records, "/repo/.worktrees/a/src/deep")).toBe("feat-a");
    expect(pinnedBranchIn(records, "/repo/.worktrees")).toBe(null);
    expect(pinnedBranchIn(records, "/elsewhere")).toBe(null);
  });
  it("does not let a sibling with a shared prefix match", () => {
    const records = [{ path: "/repo/.worktrees/a", branch: "feat-a" }];
    expect(pinnedBranchIn(records, "/repo/.worktrees/ab")).toBe(null);
  });
  it("finds a worktree through a symlink or a .. segment", () => {
    // OCR medium: the lookup compared lexical paths, so a command run
    // through a symlink to the worktree, or through a `..` segment, did
    // not find the pin it was recorded under.
    const root = registryDir();
    const task = join(root, "task");
    mkdirSync(join(task, "sub"), { recursive: true });
    const link = join(root, "link");
    symlinkSync(task, link);
    const records = [{ path: task, branch: "feature-task" }];
    expect(pinnedBranchIn(records, join(link, "sub"))).toBe("feature-task");
    expect(pinnedBranchIn(records, `${root}/other/../task`)).toBe("feature-task");
  });
  it("prefers the longest matching path for a nested worktree", () => {
    const records = [
      { path: "/repo", branch: "main" },
      { path: "/repo/.worktrees/a", branch: "feat-a" },
    ];
    expect(pinnedBranchIn(records, "/repo/.worktrees/a/src")).toBe("feat-a");
    expect(pinnedBranchIn(records, "/repo/src")).toBe("main");
  });
  it("matches a Windows path whatever separator it uses", () => {
    // A Windows path uses `\`, and a command run in a subdirectory of a
    // pinned worktree has to find the pin through it.
    const records = [{ path: "C:\\repo\\.worktrees\\a", branch: "feat-a" }];
    expect(pinnedBranchIn(records, "C:\\repo\\.worktrees\\a")).toBe("feat-a");
    expect(pinnedBranchIn(records, "C:\\repo\\.worktrees\\a\\src")).toBe("feat-a");
    expect(pinnedBranchIn(records, "C:\\repo\\.worktrees\\ab")).toBe(null);
    // A record written with `/` matches a cwd written with `\`.
    const mixed = [{ path: "D:/repo/.worktrees/b", branch: "feat-b" }];
    expect(pinnedBranchIn(mixed, "D:\\repo\\.worktrees\\b\\src")).toBe("feat-b");
  });
  it("matches a Windows path whatever case it is written in", () => {
    // A Windows filesystem does not distinguish `C:\Repo` from `c:\repo`,
    // so a record written with different casing still names the tree.
    const records = [{ path: "C:\\Repo\\.worktrees\\a", branch: "feat-a" }];
    expect(pinnedBranchIn(records, "c:\\repo\\.worktrees\\a")).toBe("feat-a");
    expect(pinnedBranchIn(records, "c:\\repo\\.worktrees\\a\\src")).toBe("feat-a");
    expect(pinnedBranchIn(records, "c:\\repo\\.worktrees\\ab")).toBe(null);
  });
  it("keeps a POSIX path case-sensitive", () => {
    // A Linux filesystem does distinguish them, so the pin of one tree
    // must not answer for another.
    const records = [{ path: "/repo/.worktrees/A", branch: "feat-a" }];
    expect(pinnedBranchIn(records, "/repo/.worktrees/A")).toBe("feat-a");
    expect(pinnedBranchIn(records, "/repo/.worktrees/a")).toBe(null);
  });
  it("matches a UNC path whatever case it is written in", () => {
    // A Windows UNC share is case-insensitive too, so a record written
    // with different casing still names the tree.
    const records = [{ path: "\\\\Server\\Share\\repo\\.worktrees\\a", branch: "feat-a" }];
    expect(pinnedBranchIn(records, "\\\\server\\share\\repo\\.worktrees\\a")).toBe("feat-a");
    expect(pinnedBranchIn(records, "\\\\server\\share\\repo\\.worktrees\\a\\src")).toBe("feat-a");
    expect(pinnedBranchIn(records, "\\\\server\\share\\repo\\.worktrees\\ab")).toBe(null);
  });
});

describe("decideBranchGuard — pinned worktree", () => {
  const branches = new Map<string, string | null>([
    ["/task", "feature-task"],
    ["/task/sub", "feature-task"],
    ["/detached-task", null],
    ["/plain", "feature-plain"],
    ["/trunky", "main"],
  ]);
  const branchAt = (repo: Repo): string | null => {
    for (const [known, branch] of branches) {
      if (repo.cwd === known || repo.cwd.startsWith(known + "/")) return branch;
    }
    return null;
  };
  const pinned = (pinnedBranch: string | null) => (): PinLookup | null =>
    pinnedBranch === null ? null : { kind: "branch", name: pinnedBranch };
  /** Pins /task only, so the fail-open boundary is exercised too. */
  const pinTask = (repo: Repo): PinLookup | null =>
    repo.cwd === "/task" || repo.cwd.startsWith("/task/")
      ? { kind: "branch", name: "feature-task" }
      : null;

  it("blocks a move off the pinned branch, even a non-protected one", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat2", "/task"),
      branchAt,
      "/task",
      pinned("feature-task"),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain('"feature-task"');
      expect(decision.reason).toContain("'feat2'");
      expect(decision.reason).toContain("pinned to");
    }
  });
  it("blocks a move onto a protected branch from the pin", async () => {
    for (const target of ["main", "master", "production"]) {
      const decision = await decideBranchGuard(
        findBranchMoves(`git switch ${target}`, "/task"),
        branchAt,
        "/task",
        pinned("feature-task"),
      );
      expect(decision.blocked, target).toBe(true);
    }
  });
  it("allows landing back on the pinned branch", async () => {
    for (const cmd of [
      "git switch feature-task",
      "git checkout feature-task",
      "git symbolic-ref HEAD refs/heads/feature-task",
      "git update-ref HEAD refs/heads/feature-task",
    ]) {
      const decision = await decideBranchGuard(
        findBranchMoves(cmd, "/task"),
        branchAt,
        "/task",
        pinned("feature-task"),
      );
      expect(decision, cmd).toEqual({ blocked: false });
    }
  });
  it("keeps commits, fetches, pushes, rebases and file restores open", async () => {
    // The pin must not turn into a general freeze: only a branch move is in
    // scope, and the landing back on the pinned branch stays allowed.
    for (const cmd of [
      "git commit -am wip",
      "git commit --amend --no-edit",
      "git push origin HEAD",
      "git fetch --all",
      "git rebase main",
      "git merge main",
      "git pull --rebase",
      "git reset --hard HEAD~1",
      "git checkout -- .",
      "git checkout feature-task -- src/app.ts",
      "git switch feature-task",
      "git switch feature-task && git commit -m x",
    ]) {
      const decision = await decideBranchGuard(
        findBranchMoves(cmd, "/task"),
        branchAt,
        "/task",
        pinned("feature-task"),
      );
      expect(decision, cmd).toEqual({ blocked: false });
    }
  });
  it("blocks branch creation under the pin", async () => {
    for (const cmd of ["git switch -c newb", "git checkout -b newb"]) {
      const decision = await decideBranchGuard(
        findBranchMoves(cmd, "/task"),
        branchAt,
        "/task",
        pinned("feature-task"),
      );
      expect(decision.blocked, cmd).toBe(true);
    }
  });
  it("names the start point a creation under the pin would have had", async () => {
    // OCR medium: `switch -c feat` with no start point creates the branch
    // at the current HEAD. The recipe runs from the repository's main
    // checkout, so without a start point it would create the branch at
    // that checkout's HEAD instead — a different history than the
    // refused move intended.
    for (const cmd of ["git switch -c feat", "git checkout -b feat", "git switch -C feat"]) {
      const decision = await decideBranchGuard(
        findBranchMoves(cmd, "/task"),
        branchAt,
        "/task",
        pinned("feature-task"),
      );
      expect(decision.blocked, cmd).toBe(true);
      if (decision.blocked) {
        expect(decision.reason, cmd).toContain("feature-task");
        expect(decision.reason, cmd).toContain(".worktrees/feat");
      }
    }
  });
  it("fails closed on a detached HEAD in a pinned worktree", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat2", "/detached-task"),
      branchAt,
      "/detached-task",
      pinned("feature-task"),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain('"feature-task"');
      expect(decision.reason).toContain("git switch feature-task");
    }
  });
  it("allows the landing back on the pin from a detached HEAD", async () => {
    // The refusal tells the model to run `git switch feature-task`, so
    // that command has to be the one move the guard lets through.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feature-task", "/detached-task"),
      branchAt,
      "/detached-task",
      pinned("feature-task"),
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("fails closed when HEAD is not on the pinned branch", async () => {
    // OCR high: the pin replaces the protected set, so a tree that has
    // already left the pin (a stale record, a prior bypass) must not fall
    // back to the protected-set rule — that leaves the pin unprotected
    // exactly when it stopped holding.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch elsewhere", "/plain"),
      branchAt,
      "/plain",
      pinned("feature-task"),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain('"feature-task"');
      expect(decision.reason).toContain("HEAD is on");
    }
  });
  it("blocks a move off the pin when the command lands on it first", async () => {
    // OCR medium: the landing must update the tracked branch, so a later
    // move in the same command is judged from the pin and blocked.
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feature-task && git switch elsewhere", "/plain"),
      branchAt,
      "/plain",
      pinned("feature-task"),
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"feature-task"');
  });
  it("still fails open on a detached HEAD with nothing pinned", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git switch feat2", "/detached-task"),
      branchAt,
      "/detached-task",
      pinned(null),
    );
    expect(decision).toEqual({ blocked: false });
  });
  it("keeps the protected-set rule where the pin does not apply", async () => {
    // /trunky is on main and unpinned: trunk still blocks a move off it.
    expect(
      (await decideBranchGuard(findBranchMoves("git switch feat", "/trunky"), branchAt, "/trunky", pinTask))
        .blocked,
    ).toBe(true);
    // /plain is off trunk and unpinned: ordinary branch work stays open.
    expect(
      await decideBranchGuard(findBranchMoves("git switch feat2", "/plain"), branchAt, "/plain", pinTask),
    ).toEqual({ blocked: false });
  });
  it("applies the pin per path, not to every repo in the command", async () => {
    const decision = await decideBranchGuard(
      findBranchMoves("git -C /plain switch feat2 && git -C /task switch feat2", "/plain"),
      branchAt,
      "/plain",
      pinTask,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) expect(decision.reason).toContain('"feature-task"');
  });
});

describe("protectBranchSwitching — registry wiring", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const registryWith = (records: unknown[]): string => {
    const dir = mkdtempSync(join(tmpdir(), "guard-wiring-"));
    dirs.push(dir);
    writeFileSync(join(dir, "worktrees-registry.json"), JSON.stringify(records));
    return dir;
  };
  type Handler = (
    event: unknown,
    ctx: { cwd: string },
  ) => Promise<{ block?: boolean; reason?: string } | undefined>;

  /** Registers the real handler against a fake pi, and returns a runner. */
  function harness(registryDir: string, branchByCwd: Record<string, string | null>) {
    let handler: Handler | undefined;
    const pi = {
      on(_event: string, registered: Handler) {
        handler = registered;
      },
      exec(_command: string, args: string[], opts: { cwd: string }) {
        if (args[0] !== "symbolic-ref") return Promise.resolve({ code: 1, stdout: "", stderr: "" });
        const branch = branchByCwd[opts.cwd] ?? null;
        return Promise.resolve(
          branch === null
            ? { code: 1, stdout: "", stderr: "" }
            : { code: 0, stdout: `${branch}\n`, stderr: "" },
        );
      },
    };
    protectBranchSwitching(pi as never, () => readWorktreeRecords(registryDir));
    return async (command: string, cwd: string): Promise<{ block?: boolean; reason?: string } | undefined> =>
      await handler?.({ toolName: "bash", input: { command } }, { cwd });
  }

  it("blocks a move off the branch a real registry record pins", async () => {
    const run = harness(registryWith([{ path: "/task", branch: "feature-task" }]), {
      "/task": "feature-task",
    });
    const decision = await run("git switch elsewhere", "/task");
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("feature-task");
  });
  it("leaves an unrecorded path on the protected-set rule", async () => {
    const run = harness(registryWith([{ path: "/elsewhere", branch: "feature-other" }]), {
      "/task": "feature-task",
    });
    expect(await run("git switch another", "/task")).toBeUndefined();
  });
  it("never throws when the registry cannot be read", async () => {
    const run = harness(join(tmpdir(), "guard-registry-absent-xyz"), { "/task": "feature-task" });
    expect(await run("git switch elsewhere", "/task")).toBeUndefined();
  });
  it("fails closed when the registry exists but cannot be parsed", async () => {
    // The file is there and may hold a live pin, so the pin is unknown —
    // not absent. A checkout that cannot be checked fails closed.
    const dir = mkdtempSync(join(tmpdir(), "guard-registry-broken-"));
    writeFileSync(join(dir, "worktrees-registry.json"), "{ not json");
    const run = harness(dir, { "/task": "feature-task" });
    const decision = await run("git switch elsewhere", "/task");
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("registry could not be read");
  });
});

describe("findBranchMoves — round-11 bypass fixes", () => {
  it("refuses a checkout with trailing -- and no pathspec", () => {
    // git checkout feat -- is still a branch switch (probed against git 2.43).
    const moves = findBranchMoves("git checkout feat --", "/proj");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("feat");
  });
  it("allows a checkout with -- and pathspecs (file restore)", () => {
    const moves = findBranchMoves("git checkout feat -- path.txt", "/proj");
    expect(moves.length).toBe(0);
  });
  it("detects update-ref with all-zero value as a delete", () => {
    // git update-ref refs/heads/feat 000...000 deletes the branch.
    const moves = findBranchMoves(
      "git update-ref refs/heads/feat 0000000000000000000000000000000000000000",
      "/proj",
    );
    expect(moves.length).toBe(1);
    expect(deletes(moves[0])).toEqual(["refs/heads/feat"]);
  });
  it("detects branch -D as a delete (may target the pin)", () => {
    const moves = findBranchMoves("git branch -D feature-task", "/proj");
    expect(moves.length).toBe(1);
    expect(deletes(moves[0])).toEqual(["feature-task"]);
  });
  it("carries env -C through to the git parsing", () => {
    // env -C /target git switch feat targets /target, not the session cwd.
    // The workDir is carried through to attachRepo.
    const moves = findBranchMoves("env -C /target git switch feat", "/sess");
    expect(moves.length).toBe(1);
    expect(moves[0].repo?.cwd).toBe("/target");
  });
  it("blocks delete of a branch pinned by another worktree", async () => {
    // A detached worktree runs `git branch -D feature-task` where feature-task
    // is pinned by another worktree. The guard must block this cross-worktree
    // destruction of the pin.
    const moves = findBranchMoves("git branch -D feature-task", "/other");
    const decision = await decideBranchGuard(
      moves,
      async () => null, // detached
      "/other",
      async () => null, // this worktree has no pin
      async () => false, // not a path
      (branch) => branch === "feature-task", // but feature-task is pinned elsewhere
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("another worktree is pinned to");
  });
  it("blocks rename of a branch pinned by another worktree", async () => {
    const moves = findBranchMoves("git branch -m feature-task renamed", "/other");
    const decision = await decideBranchGuard(
      moves,
      async () => null, // detached
      "/other",
      async () => null, // this worktree has no pin
      async () => false,
      (branch) => branch === "feature-task", // but feature-task is pinned elsewhere
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("another worktree's pin");
  });
  it("sees a move inside an eval", () => {
    // eval 'git switch feat' is a branch move.
    const moves = findBranchMoves("eval 'git switch feat'", "/proj");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("feat");
  });
  it("detects SHA-256 all-zero value as a delete", () => {
    // git update-ref refs/heads/feat 000...000 (64 zeroes) deletes the branch in SHA-256 repos.
    const moves = findBranchMoves(
      "git update-ref refs/heads/feat 0000000000000000000000000000000000000000000000000000000000000000",
      "/proj",
    );
    expect(moves.length).toBe(1);
    expect(deletes(moves[0])).toEqual(["refs/heads/feat"]);
  });
  it("fails closed on multiple branch -D operands", () => {
    // git branch -D unrelated feature-task deletes both. The guard cannot
    // reduce two operands to the one ref it judges, so the result keeps its
    // delete nature and every operand, and the ref the decision step judges
    // is opaque so it fails closed.
    const moves = findBranchMoves("git branch -D unrelated feature-task", "/proj");
    expect(moves.length).toBe(1);
    expect(deletes(moves[0])).toEqual(["unrelated", "feature-task"]);
  });
  it("fails closed on a multiple-operand delete that names a protected branch", async () => {
    // An unpinned feature checkout cannot judge a delete by the current
    // branch, so the opaque result must not let the command through: one
    // of the operands is `main`.
    const decision = await decideBranchGuard(
      findBranchMoves("git branch -D other main", "/proj"),
      async () => "feature",
      "/proj",
      async () => null,
      async () => false,
      () => false,
    );
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.reason).toContain("opaque ref");
    }
  });
  it("fails closed on forced rename to pinned branch", async () => {
    // git branch -M old pinned-branch overwrites the destination.
    const moves = findBranchMoves("git branch -M old pinned-branch", "/proj");
    const decision = await decideBranchGuard(
      moves,
      async () => null,
      "/proj",
      async () => null,
      async () => false,
      (branch) => branch === "pinned-branch",
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("overwrite");
  });
  it("fails closed on forced rename to protected branch", async () => {
    // git branch -M old main replaces trunk (when old is not current).
    // The move lands on protected "main".
    const moves = findBranchMoves("git branch -M old main", "/proj");
    // The scanner should detect this as a rename to a protected branch.
    // The move.landsOnProtected should be "main".
    expect(moves.length).toBe(1);
    expect(landsOnProtected(moves[0])).toBe("main");
    expect(creates(moves[0])).toBe("main");
    expect(createsForced(moves[0])).toBe(true);
  });
  it("fails closed on opaque delete that may target a pin", async () => {
    // git branch -D "$REF" cannot be checked against pins.
    const moves = findBranchMoves("git branch -D $REF", "/proj");
    const decision = await decideBranchGuard(
      moves,
      async () => null,
      "/proj",
      async () => null,
      async () => false,
      (branch) => branch === "feature-task",
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("opaque");
  });
  it("blocks delete of protected branch from feature checkout", async () => {
    // git branch -D main from a feature checkout removes trunk.
    const moves = findBranchMoves("git branch -D main", "/feat");
    const decision = await decideBranchGuard(
      moves,
      async () => "feature",
      "/feat",
      async () => null,
      async () => false,
      () => false,
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("protected branch");
  });
  it("blocks forced rename of protected branch to another protected branch", async () => {
    // git branch -M main release replaces protected branch `release`.
    const moves = findBranchMoves("git branch -M main release", "/main");
    const decision = await decideBranchGuard(
      moves,
      async () => "main",
      "/main",
      async () => null,
      async () => false,
      () => false,
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("protected branch");
  });
  it("sees a move inside nested eval", () => {
    // bash -c "eval 'git switch feat'" should still detect the move.
    const moves = findBranchMoves("bash -c \"eval 'git switch feat'\"", "/proj");
    expect(moves.length).toBe(1);
    expect(moves[0].target).toBe("feat");
  });
  it("refuses an eval payload holding unresolved expansion", () => {
    // `eval "$CMD"` expands to a command only at run time; the recursion
    // below sees `$CMD` and emits no move, so a literal read of the command
    // would let the switch through. The payload is reported as an
    // unresolvable landing instead, which fails closed.
    for (const payload of ["$CMD", "$(cat /tmp/x)", "`cat /tmp/x`"]) {
      const moves = findBranchMoves(`eval "${payload}"`, "/proj");
      expect(moves.length).toBe(1);
      expect(unknownLanding(moves[0])).toBe(true);
      expect(landsOnProtected(moves[0])).toBe(null);
    }
  });
  it("keeps an unresolved location unresolved through an opaque payload", () => {
    // `cd "$D"` cannot be resolved, and the opaque eval payload could move
    // the branch anywhere — the move must carry the unresolved marker so
    // the decision step fails closed instead of judging /proj's branch.
    const moves = findBranchMoves('cd "$D"; eval "$E"', "/proj");
    const opaque = moves.find((m) => unknownLanding(m));
    expect(opaque?.unresolvedCwd).toBeDefined();
  });
  it("blocks an opaque eval payload off a protected branch", async () => {
    // The move above is a switch to an unknown landing, so a checkout on a
    // protected branch refuses it.
    const decision = await decideBranchGuard(
      findBranchMoves("eval \"$CMD\"", "/main"),
      async () => "main",
      "/main",
      async () => null,
      async () => false,
      () => false,
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain('protected branch "main"');
  });
  it("fails a move after an opaque eval payload", async () => {
    // From off trunk the eval itself is not a move, but the branch it
    // lands on is unknown, so the next move in the same command cannot be
    // proven to start off trunk and fails closed.
    const decision = await decideBranchGuard(
      findBranchMoves('eval "$CMD" && git switch main', "/proj"),
      async () => "feature/x",
      "/proj",
      async () => null,
      async () => false,
      () => false,
    );
    if (!decision.blocked) throw new Error("expected blocked");
    expect(decision.reason).toContain("unresolvable destination");
  });
  it("applies the opaque-payload check to a nested eval", () => {
    // A payload inside a command substitution or a `bash -c` string goes
    // through the inner scanner, which recurses into `eval` on its own
    // path. That path has to apply the same unresolved-expansion check,
    // or `bash -c "eval '$CMD'"` reports no move at all.
    for (const cmd of [
      "bash -c \"eval '$CMD'\"",
      'sh -c "eval \'$CMD\'"',
      "echo $(eval '$CMD')",
    ]) {
      const moves = findBranchMoves(cmd, "/proj");
      expect(moves.length).toBeGreaterThan(0);
      const opaque = moves.find((m) => unknownLanding(m));
      if (!opaque) throw new Error(`expected an opaque landing for: ${cmd}`);
      expect(opaque.target).toContain("eval payload");
    }
  });

  describe("captureParen — here-doc and nested substitution tracking", () => {
    it("skips a here-document body inside a command substitution", () => {
      // The `)` inside the here-document body is text, not syntax. Counting
      // it as the substitution's close truncated the extracted command and
      // left the checkout outside its extent.
      const moves = findBranchMoves(
        "echo $(cat <<EOF\n)\nEOF\ngit checkout feat)",
        "/main",
      );
      // The checkout is inside the substitution's extent, so the guard
      // still sees it as a move from the protected checkout.
      expect(moves.some((m) => m.target === "feat")).toBe(true);
    });
    it("balances a nested substitution inside a double-quoted span", () => {
      // In `git switch $(printf '%s' "$(git checkout feat)")`, the inner
      // substitution's `)` was counted as the outer close, so the extracted
      // command was truncated before `feat` and the move went unseen.
      const moves = findBranchMoves(
        "git switch $(printf '%s' \"$(git checkout feat)\")",
        "/main",
      );
      expect(moves.length).toBeGreaterThan(1);
      expect(moves.some((m) => m.target === "feat")).toBe(true);
    });
  });
});
