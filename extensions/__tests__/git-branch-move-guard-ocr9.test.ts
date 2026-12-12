import { describe, expect, it } from "bun:test";
import {
  decideBranchGuard,
  findBranchMoves,
  PROTECTED_BRANCHES,
  type BranchMove,
} from "../git-branch-move-guard.ts";

function deletes(m: BranchMove): string[] | undefined {
  return m.kind === "delete" ? m.refs : undefined;
}

// Regression pins for the OCR review round on the candidate that closed the
// nested-eval bypass. Each case below was reported as a live bypass; the ones
// marked "verified false positive" were probed end to end and the guard
// already refused them, and the test keeps that true.

const onProtected = (): string => "main";
const onFeature = (): string => "feature";

async function decide(cmd: string, branch: () => string, pinned: string | null = null) {
  return decideBranchGuard(
    findBranchMoves(cmd, "/proj"),
    async () => branch(),
    "/proj",
    async () => (pinned === null ? null : { kind: "branch", name: pinned }),
    async () => false,
    () => false,
  );
}

/** Assert the command is refused and that its reason names `needle`. */
async function expectBlockedWith(cmd: string, branch: () => string, needle: string) {
  const d = await decide(cmd, branch);
  expect(d.blocked).toBe(true);
  if (!d.blocked) throw new Error(`expected blocked: ${cmd}`);
  expect(d.reason).toContain(needle);
}

describe("OCR round-9 findings", () => {
  it("blocks a rename of a protected branch from another checkout", async () => {
    // From `feature`, `git branch -m main backup` renamed away the protected
    // `main` ref. The checkout is not moving, but the protected set loses a
    // branch, so it is refused.
    await expectBlockedWith("git branch -m main backup", onFeature, "Renaming the protected branch");
  });

  it("blocks a rename of a protected branch onto another protected branch", async () => {
    // Unlike `switch release`, a rename removes the source ref, so `main`
    // would be gone even though `release` is protected.
    await expectBlockedWith("git branch -m main release", onProtected, "Renaming the protected branch");
  });

  it("blocks a forced rename whose destination is the current protected branch", async () => {
    // `git branch -M feature main` on `main` reached the force-create no-op
    // shortcut (creates === branch) and skipped the destination check, which
    // replaced the protected `main` ref with `feature`'s history.
    await expectBlockedWith("git branch -M feature main", onProtected, "protected branch");
  });

  it("keeps the force-create no-op for a plain switch", async () => {
    // `git switch -C main` on `main` is still the harmless tip rewrite: the
    // restriction above must not turn it into a blocked move.
    const d = await decide("git switch -C main", onProtected);
    expect(d.blocked).toBe(false);
  });

  it("fails closed on a multiple-operand delete from an unpinned checkout", async () => {
    // `git branch -D other main` from `feature` passed because the opaque
    // result carried no delete marker at all, so the decision step read it
    // as a landing move off an unprotected branch.
    const d = await decide("git branch -D other main", onFeature);
    expect(d.blocked).toBe(true);
    if (!d.blocked) throw new Error("expected blocked");
    expect(d.reason).toContain("opaque ref");
  });

  it("preserves every operand of a multiple-operand delete", () => {
    const moves = findBranchMoves("git branch -D other main", "/proj");
    expect(moves.length).toBe(1);
    expect(deletes(moves[0])).toEqual(["other", "main"]);
  });

  it("sees a switch behind a quoted comment inside an eval payload", async () => {
    // Verified false positive: `splitTokens` keeps the quoting inside the
    // payload, so `echo "#"; git switch feat` still splits into two commands
    // and the switch is seen. Rewriting the payload from raw text would hide
    // the `;` behind the outer quotes and lose the move.
    await expectBlockedWith(`eval 'echo "#"; git switch feat'`, onProtected, "'feat'");
  });

  it("sees a switch inside a here-document body in a command substitution", async () => {
    // The `)` in the body ended the captured substitution early, so the
    // switch after it was outside the extent the guard scanned.
    await expectBlockedWith(
      "echo \"$(cat <<EOF\n)\nEOF\ngit switch feat)\"",
      onProtected,
      "'feat'",
    );
  });

  it("sees a switch behind a parameter-expansion default value", async () => {
    // `${x:-)}` closed the substitution early for the same reason.
    await expectBlockedWith(
      "echo \"$(printf %s ${x:-)}; git switch feat)\"",
      onProtected,
      "'feat'",
    );
  });

  it("sees a switch behind an empty here-document delimiter", async () => {
    // An empty delimiter is valid and ends at the first blank line. The
    // queue dropped it, so the body's `)` closed the substitution early and
    // the checkout after it was never scanned.
    await expectBlockedWith(
      "echo \"$(cat <<''\n)\n\n; git checkout feat)\"",
      onProtected,
      "'feat'",
    );
  });

  it("sees a switch behind a tab-stripping here-document delimiter", async () => {
    // `<<-` strips leading tabs before the delimiter is matched, so the
    // tab-indented terminator ends the body. The queue ignored the flag, so
    // the body's `)` closed the substitution early.
    await expectBlockedWith(
      "echo \"$(cat <<-EOF\n\t)\n\tEOF\n; git checkout feat)\"",
      onProtected,
      "'feat'",
    );
  });

  it("sees a switch behind a bare brace in a parameter expansion", async () => {
    // Only `${` opens a nested expansion. A bare `{` is word content, so
    // `${x:-{}` closes at its single `}`; counting it as nesting left the
    // depth one too high and swallowed the enclosing `)`.
    await expectBlockedWith(
      "echo \"$(printf %s ${x:-{}; git checkout feat)\"",
      onProtected,
      "'feat'",
    );
  });

  it("sees a switch a here-document feeds to a shell's stdin", async () => {
    // A here-document body runs when the command reading it executes its
    // stdin. `bash <<'EOF'` is a command, not data, so the body is scanned
    // even though a quoted delimiter means the outer shell never expands it.
    // `cat > out.txt <<'EOF'` writes its body to a file, so it stays inert.
    for (const cmd of [
      "bash <<'EOF'\ngit switch feat\nEOF",
      "sh <<'EOF'\ngit switch feat\nEOF",
      "bash <<EOF\ngit switch feat\nEOF",
      "bash <<-EOF\n\tgit switch feat\n\tEOF",
      "bash <<''\ngit switch feat\n\n",
      "bash <<< 'git switch feat'",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
    // The body delivered to a file is data, and stays unscanned.
    const data = await decide(
      "cat > out.txt <<'EOF'\ngit switch feat\nEOF",
      onProtected,
    );
    expect(data.blocked).toBe(false);
  });

  it("reads the protected name a here-document body switches to", async () => {
    // The body's trailing newline must not travel with the branch name: a
    // target of `main\n` never matches the protected set, so switching back
    // onto trunk would be judged as an unresolved landing instead of a return.
    const moves = findBranchMoves("bash <<'EOF'\ngit switch main\nEOF", "/proj");
    expect(moves.length).toBe(1);
    expect(moves[0].kind).toBe("switch");
    if (moves[0].kind === "switch") {
      expect(moves[0].to).toBe("main");
      expect(PROTECTED_BRANCHES.has(moves[0].to)).toBe(true);
    }
  });

  it("reads the shell behind a redirection on the here-document line", async () => {
    // `heredocCommandWord` split the prefix on any `&` to find the last
    // command, so `bash > out.txt 2>&1 <<'EOF'` read as if the command were
    // `1` and the shell receiving the here-document was never found. The `&`
    // in `2>&1` and `&>` is part of the redirection, not a separator, and a
    // `|` after `>` is part of `>|`.
    for (const cmd of [
      "bash > out.txt 2>&1 <<'EOF'\ngit switch feat\nEOF",
      "bash 2>&1 <<'EOF'\ngit switch feat\nEOF",
      "bash > out.txt 2> err.txt <<'EOF'\ngit switch feat\nEOF",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
    // A real background separator still splits, and the command after it is
    // the one the here-document attaches to.
    await expectBlockedWith(
      "echo waiting & bash <<'EOF'\ngit switch feat\nEOF",
      onProtected,
      "'feat'",
    );
    // A filter still receives its body as data, even with redirections.
    const filtered = await decide(
      "cat > notes.txt 2>&1 <<'EOF'\ngit switch feat\nEOF",
      onProtected,
    );
    expect(filtered.blocked).toBe(false);
  });

  it("sees a switch on any line of a here-document body feeding a shell", async () => {
    // The body is the interpreter's program, so every command in it runs.
    // A single-line body proved nothing: pushing the whole body as one
    // segment made it a single word, so a switch on a later line was
    // invisible. Each of these really leaves main (proved with real bash
    // and real git in a scratch repo).
    const bodies = [
      "git switch feat",
      "echo benign-prelude\ngit switch -c BREAKS",
      "git status\ngit switch -c BREAKS",
      "\ngit switch feat",
      "# a comment\ngit switch feat",
      "echo a; git switch feat",
      "echo x | git switch feat",
      "cd . && git switch feat",
      "true\neval 'git switch feat'",
      "true\nbash -c 'git switch feat'",
    ];
    for (const body of bodies) {
      const d = await decide(`bash <<'EOF'\n${body}\nEOF`, onProtected);
      expect(d.blocked, body).toBe(true);
    }
    // And the target it names is the branch the body switches to, not the
    // body text up to the first newline.
    const named = await decide("bash <<'EOF'\necho hi\ngit switch feat\nEOF", onProtected);
    expect(named.blocked).toBe(true);
    if (!named.blocked) throw new Error("expected blocked");
    expect(named.reason).toContain("'feat'");
  });

  it("does not read a here-document body that only feeds a filter", async () => {
    // `cat <<'IN'` writes its body to stdout; it never runs it. The nested
    // here-document is inert, so the switch inside it is not a move — proved
    // with real bash and real git: HEAD stayed on main and no branch was
    // created. Scanning it would refuse a command that does nothing.
    const d = await decide(
      "bash <<'EOF'\ntrue\ncat <<'IN'\ngit switch feat\nIN\nEOF",
      onProtected,
    );
    expect(d.blocked).toBe(false);
  });

  it("sees a shell script flock runs after its lockfile", async () => {
    // `flock <lockfile> -c <script>` runs a shell script, so the switch
    // inside it really happens. The walk stopped at the lockfile positional
    // and never read the `-c` after it, so every variant let the move
    // through unseen (proved with real git: main -> feat).
    for (const cmd of [
      "flock /tmp/l -c 'git switch feat'",
      "flock -x /tmp/l -c 'git switch feat'",
      "flock -w 0 /tmp/l -c 'git switch feat'",
      "flock -E 1 /tmp/l -c 'git switch feat'",
      "flock -n /tmp/l -c 'git switch feat'",
      "flock -s /tmp/l -c 'git switch feat'",
      "flock /tmp/l --command 'git switch feat'",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
    // And the script form reaches the same rename rules as any other command.
    await expectBlockedWith(
      "flock /tmp/l -c 'git branch -m main backup'",
      onProtected,
      "Renaming the protected branch",
    );
  });

  it("sees a switch behind a shell option that takes a value", async () => {
    // The shell's own value-taking flags were not known, so the payload walk
    // stopped at the first non-dash token and never reached the `-c` whose
    // payload is the command: `bash -O extglob -c 'git switch feat'` moved
    // HEAD under real git with the guard seeing no move.
    for (const cmd of [
      "bash -O extglob -c 'git switch feat'",
      "bash -o posix -c 'git switch feat'",
      "bash --option posix -c 'git switch feat'",
      "sh -o posix -c 'git switch feat'",
      "zsh -o posix -c 'git switch feat'",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
    // `-O` takes an optional argument, so a bare one must not swallow the
    // `-c` that follows it.
    await expectBlockedWith("bash -O -c 'git switch feat'", onProtected, "'feat'");
  });

  it("sees a switch in the -c payload of every shell that takes one", async () => {
    // `ksh`, `csh`, `tcsh` and `ash` were absent from the payload-flag table,
    // so the payload walk never ran for them and `ksh -c 'git switch feat'`
    // was allowed with no move reported while bash/sh/dash/zsh were refused.
    // The value-flag table had entries for them too, which were unreachable
    // dead config precisely because they were missing here.
    for (const shell of ["bash", "sh", "dash", "zsh", "ksh", "csh", "tcsh", "ash"]) {
      await expectBlockedWith(
        `${shell} -c 'git switch feat'`,
        onProtected,
        "'feat'",
      );
    }
  });

  it("keeps a slot wrapper's positional when only its option took a value", async () => {
    // Distinguishing the two slot wrappers: `taskset -c 0` writes the mask
    // into the positional, so the next token is the command; `flock -w 0`
    // writes a timeout into a value slot and the lockfile positional is
    // still unfilled. Marking that slot filled stopped the walk early.
    for (const cmd of [
      "taskset -c 0 git switch feat",
      "flock -w 0 /tmp/l git switch feat",
      "flock -E 1 /tmp/l git switch feat",
      "flock /tmp/l git switch feat",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
  });

  it("sees a switch under a slot wrapper whose flag takes a value", async () => {
    // `taskset -c 0` fills the wrapper's positional slot with the mask, so
    // the token after it is the command. Eating a positional anyway consumed
    // `git` and left the switch unscanned, while `taskset 0` and `flock -x`
    // were both seen.
    for (const cmd of [
      "taskset -c 0 git switch feat",
      "taskset -c 0 git switch -c feat",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
  });

  it("keeps the slot wrapper's positional when no flag filled it", async () => {
    // `flock -x /tmp/l` and `taskset 0` still take their positional before
    // the command, so the command after it is still found.
    for (const cmd of [
      "flock -x /tmp/l git switch feat",
      "taskset 0 git switch feat",
    ]) {
      await expectBlockedWith(cmd, onProtected, "'feat'");
    }
  });

  it("names the repository's main checkout on every refusal that carries a recipe", async () => {
    // A recipe's paths are relative, so a caller in a linked worktree would
    // create `.worktrees` under that checkout instead of the main one. The
    // rename and delete refusals used to emit a recipe with no root named.
    for (const cmd of [
      "git branch -m main backup",
      "git branch -M main release",
      "git branch -D other main",
    ]) {
      await expectBlockedWith(cmd, onFeature, "run from the repository's main checkout");
    }
  });
});
