import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import guard, {
  countChangedLines,
  gitRunner,
  inspectDiff,
  isOversized,
  oversizeSummary,
  resolveBase,
  type CommandResult,
  type GitRunner,
} from "../pr-size-guard.ts";
import {
  commandWorkingDirectory,
  looksLikeGitPush,
  pushTargets,
} from "../lib/push-command.ts";
import { fixtureEnv, runIn } from "../lib/git-env.ts";

const cleanEnv = fixtureEnv();

const ok = (stdout = ""): CommandResult => ({ stdout, stderr: "", code: 0, killed: false });
const failed = (): CommandResult => ({ stdout: "", stderr: "fatal", code: 128, killed: false });

/** A git runner answering from a table keyed by the joined argv. */
function fakeGit(table: Record<string, string | undefined>): GitRunner {
  return async (args) => table[args.join(" ")];
}

describe("looksLikeGitPush", () => {
  it("matches the forms the guard has to see", () => {
    expect(looksLikeGitPush("git push")).toBe(true);
    expect(looksLikeGitPush("git push origin HEAD")).toBe(true);
    expect(looksLikeGitPush("cd repo && git push")).toBe(true);
    expect(looksLikeGitPush("git -C /path/to/repo push")).toBe(true);
    expect(looksLikeGitPush("git status\ngit push")).toBe(true);
    expect(looksLikeGitPush("FOO=1 git push")).toBe(true);
    expect(looksLikeGitPush("FOO=1 BAR=2 git push")).toBe(true);
    expect(looksLikeGitPush("command git push")).toBe(true);
    expect(looksLikeGitPush("sudo git push")).toBe(true);
    // Pinned individually so dropping one member of the WRAPPER alternation
    // fails here instead of passing silently.
    expect(looksLikeGitPush("env git push")).toBe(true);
    expect(looksLikeGitPush("env GIT_DIR=/tmp/x git push")).toBe(true);
  });

  it("ignores commands that are not a push", () => {
    expect(looksLikeGitPush("git status")).toBe(false);
    expect(looksLikeGitPush("git push-pr-review")).toBe(false);
    expect(looksLikeGitPush("echo hi")).toBe(false);
    expect(looksLikeGitPush("git commit -m push")).toBe(false);
    expect(looksLikeGitPush("")).toBe(false);
  });

  // The grammar used to stop at the command word, so an ordinary push that
  // carried an option or a wrapper was invisible: the push ran unchecked.
  // Each form is pinned so a narrower grammar fails here instead of silently
  // letting a push through.
  it("matches a push behind git's own options", () => {
    expect(looksLikeGitPush("git --no-pager push")).toBe(true);
    expect(looksLikeGitPush("git -c core.pager=cat push")).toBe(true);
    expect(looksLikeGitPush("git -c core.pager push")).toBe(true);
    expect(looksLikeGitPush("git --exec-path=/usr/lib/git-core push")).toBe(true);
    expect(looksLikeGitPush("git -C /repo push")).toBe(true);
    expect(looksLikeGitPush("git --git-dir=/repo/.git push")).toBe(true);
    expect(looksLikeGitPush("git --work-tree=/repo push")).toBe(true);
  });

  // Every spelling here is one git rejects before it runs the subcommand, so
  // no push happens and the guard must not claim one. `-C` is read with
  // `strcmp(cmd, "-C")` in git's own `git.c`: it is not a long option, and
  // the attached form stops with "unknown option: -C/repo". A `-c` name has
  // to pass `do_parse_config_key`, which needs a section before the last dot
  // and a variable name after it that starts with a letter; a value is
  // optional. `--exec-path` without `=` prints the path and exits.
  it("reads no push behind an option git rejects before the subcommand", () => {
    expect(looksLikeGitPush("git -C/repo push")).toBe(false);
    expect(looksLikeGitPush("git -ccore.pager=cat push")).toBe(false);
    expect(looksLikeGitPush("git --exec-path push")).toBe(false);
    expect(looksLikeGitPush("git --exec-path /usr/lib/git-core push")).toBe(false);
    for (const key of ["core", "push", "x=y.foo", ".=x", ".b=x", "a.=x", "a.1=x", "a b=x"]) {
      expect(looksLikeGitPush(`git -c ${key} push`)).toBe(false);
    }
    for (const key of ["a.b", "a.b.c", "a..b=x", "a.b-c=x", "1a.b=x", "a.b=", "a-b.c_d=x"]) {
      expect(looksLikeGitPush(`git -c ${key} push`)).toBe(key !== "a-b.c_d=x");
    }
  });

  // git rejects only a newline between the first and the last dot, so a quoted
  // SUBSECTION is a key it takes (`a."b c".d=x` reaches the subcommand), while
  // a quoted SECTION is not (`"a b".c=x` is "invalid key"). Each arm is as
  // wide as its own delimiter allows, so both are read the way git reads them.
  it("reads a quoted subsection as the key git takes, and a quoted section as none", () => {
    expect(looksLikeGitPush(`git -c 'a."b c".d=x' push`)).toBe(true);
    expect(looksLikeGitPush(`git -c "a.'b c'.d=x" push`)).toBe(true);
    expect(looksLikeGitPush(`git -c '"a b".c=x' push`)).toBe(false);
    expect(looksLikeGitPush(`git -c '"ab".c=x' push`)).toBe(false);
    // The shell dequotes `a.foo\ bar.d=x` to a key git takes, and the masked
    // view the grammar reads keeps the escaped space in one word, so this push
    // is measured. A real space ends the word: `git -c a.foo bar.d=x push` runs
    // `bar.d=x` as the subcommand, so there is no push to find.
    expect(looksLikeGitPush("git -c a.foo\\ bar.d=x push")).toBe(true);
    expect(looksLikeGitPush("git -c a.foo bar.d=x push")).toBe(false);
    expect(looksLikeGitPush(`git -c "core.pager=cat" push`)).toBe(true);
  });

  it("matches a push behind a nice or time wrapper", () => {
    expect(looksLikeGitPush("nice git push")).toBe(true);
    expect(looksLikeGitPush("nice -n 5 git push")).toBe(true);
    expect(looksLikeGitPush("nice -n5 git push")).toBe(true);
    expect(looksLikeGitPush("nice -n +5 git push")).toBe(true);
    expect(looksLikeGitPush("nice -n -5 git push")).toBe(true);
    expect(looksLikeGitPush("nice --adjustment=5 git push")).toBe(true);
    expect(looksLikeGitPush("nice --adjustment 5 git push")).toBe(true);
    expect(looksLikeGitPush("nice -5 git push")).toBe(true);
    expect(looksLikeGitPush("nice -- git push")).toBe(true);
    expect(looksLikeGitPush("time git push")).toBe(true);
    expect(looksLikeGitPush("time -p git push")).toBe(true);
    expect(looksLikeGitPush("time -- git push")).toBe(true);
    expect(looksLikeGitPush("time -p -- git push")).toBe(true);
  });

  // `nice echo git push` runs `echo`, not git: `git push` is echo's argument.
  // Reading any word after the wrapper as one of its options made the guard
  // report a push that never happens. `time` is the shell keyword, whose only
  // option is `-p`: `time -f fmt git push` runs `-f`, not git. GNU `nice`
  // takes a signed integer adjustment and nothing else, so `nice -n echo`
  // stops with "invalid adjustment" and runs no command at all.
  it("reads no push behind a wrapper whose command is not git", () => {
    expect(looksLikeGitPush("nice echo git push")).toBe(false);
    expect(looksLikeGitPush("time echo git push")).toBe(false);
    expect(looksLikeGitPush("nice -n 5 echo git push")).toBe(false);
    expect(looksLikeGitPush("time -f fmt git push")).toBe(false);
    expect(looksLikeGitPush("time -o out git push")).toBe(false);
    expect(looksLikeGitPush("nice -n echo git push")).toBe(false);
    expect(looksLikeGitPush("nice -n 5.5 git push")).toBe(false);
    expect(looksLikeGitPush("nice -n 5x git push")).toBe(false);
    expect(looksLikeGitPush("nice --adjustment=echo git push")).toBe(false);
    expect(looksLikeGitPush("nice +5 git push")).toBe(false);
    expect(looksLikeGitPush("nice -n -- git push")).toBe(false);
    expect(looksLikeGitPush("nice -N 5 git push")).toBe(false);
  });

  // `looksLikeGitPush`'s comment names these as a deliberate miss and points at
  // this list. Pinned so extending the grammar stays a visible decision and a
  // silent widening of what counts as a push fails the suite.
  it("misses these forms, as documented", () => {
    for (const command of [
      "/usr/bin/git push",
      "bash -c 'git push'",
      // Shell builtins and launchers that take the command as an argument are
      // misses by decision, not by omission. Following them means parsing an
      // argument string as a nested command, and a wrong guess there reports on
      // the session repo instead of the one being pushed. The cost is silence:
      // unlike a `GIT_DIR=` prefix, which the grammar does match and then
      // declines to guess at, these never reach the guard at all.
      "eval 'git push'",
      "exec git push",
      "nohup git push",
      "timeout 60 git push",
      // A wrapper that takes an option before the command (`sudo -u root`,
      // `env -i`, `command -p`) is a miss: WRAPPER accepts bare `sudo`/`env`/
      // `command` only. Listed rather than silently absent.
      "sudo -u root git push",
      "env -i git push",
      // Spellings git rejects, so no push runs: `-c` takes its value as a
      // separate word, the name has to name a section, and `--exec-path` on
      // its own prints the path and exits instead of running a subcommand.
      "git -ccore.pager=cat push",
      "git -c push push",
      "git --exec-path push",
      "git --exec-path /usr/lib/git-core push",
    ]) {
      expect(looksLikeGitPush(command)).toBe(false);
    }
  });

  // Measured before the fix: 50k blank lines cost 1.7s detection + 6.6s cwd
  // resolution on every bash tool call, because the `\s*` around the separator
  // rescanned the remaining blank run per line. After: ~3ms. An absolute cap
  // with >100x headroom is stabler than a ratio on a loaded machine, and 4x the
  // input now costs 3.9x the time (it was 13.8x).
  it("stays linear on a blank-line-heavy command", () => {
    const input = "\n".repeat(16_000) + "git status";
    looksLikeGitPush(input); // warm up the JIT so this measures the regex
    const started = performance.now();
    looksLikeGitPush(input);
    commandWorkingDirectory(input, "/repo");
    expect(performance.now() - started).toBeLessThan(500);
  });

  // A `-c` name is read dot by dot, and a dot left inside the repeated
  // subsection gives that repetition two ways to split a run of them: 28 dots
  // measured 1.1s per call, on a guard that runs for every bash command. The
  // subsection body excludes the dot instead, which accepts the same keys
  // because every dot but the last starts a new repetition.
  //
  // The run is 28 dots on purpose. That is where a reintroduced dot measures
  // 1.1s, so the assertion below has a 10,000x margin — and a regression costs
  // the suite about two seconds per arm instead of the hour a 40-dot run would
  // take to reach the same verdict.
  it("stays linear on a config name that is a long run of dots", () => {
    for (const input of [
      `git -c 'a${".".repeat(28)}1=x' push`,
      `git -c "a${".".repeat(28)}1=x" push`,
      `git -c a${".".repeat(28)}1=x push`,
    ]) {
      looksLikeGitPush(input); // warm up the JIT so this measures the regex
      const started = performance.now();
      looksLikeGitPush(input);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });
});

describe("commandWorkingDirectory", () => {
  it("resolves `git -C <path> push` against the session cwd", () => {
    expect(commandWorkingDirectory("git -C sub/dir push", "/sess")).toBe("/sess/sub/dir");
    expect(commandWorkingDirectory("git -C /abs/dir push", "/sess")).toBe("/abs/dir");
    expect(pushTargets("git -C /abs/dir push", "/sess")[0]?.confident).toBe(true);
  });

  // The path is a word of its own, so the shell expands a leading tilde in
  // it; `git -C '~/x'` names a literal `~` directory. There is no attached
  // spelling to handle: git rejects `-C~/x` before the subcommand runs, so
  // the guard reads no push there and has no cwd to answer with.
  it("leaves a tilde in a quoted -C path alone, as the shell does", () => {
    expect(pushTargets("git -C~/x push", "/sess")).toEqual([]);
    expect(commandWorkingDirectory("git -C '~/x' push", "/sess")).toBe("/sess/~/x");
    expect(commandWorkingDirectory("git -C ~/x push", "/sess")).toBe(join(homedir(), "x"));
  });

  // An option that does not move the command leaves the push in the directory
  // the shell is in, so the guard can still measure it.
  it("reads a push behind git's own options as running in the session cwd", () => {
    for (const command of [
      "git --no-pager push",
      "git -c core.pager=cat push",
      "git --exec-path=/usr/lib/git-core push",
    ]) {
      expect(commandWorkingDirectory(command, "/sess")).toBe("/sess");
      expect(pushTargets(command, "/sess")[0]?.confident).toBe(true);
    }
  });

  // `--git-dir` and `--work-tree` name the repository directly, the same way
  // `GIT_DIR=` does: the directory the command runs in is not the repository
  // the push reaches. The push is seen, but it cannot be measured.
  it("declines a push that names the repository itself", () => {
    for (const command of [
      "git --git-dir=/repo/.git push",
      "git --git-dir /repo/.git push",
      "git --work-tree=/repo push",
      // Another option after the repository option must not hide it: a
      // capture inside a repeated group is reset by the iteration that does
      // not take it, so the guard measured the repository in the cwd.
      "git --git-dir=/repo/.git --no-pager push",
      "git --no-pager --git-dir=/repo/.git push",
      "git --work-tree=/repo -c core.pager=cat push",
    ]) {
      const target = pushTargets(command, "/sess")[0];
      expect(target).toBeDefined();
      expect(target?.confident).toBe(false);
    }
  });

  // Git reads `-C` left to right, and each relative path is relative to the
  // directory the previous one entered. The guard places one of them, so a
  // command that carries more is matched and declined rather than measured
  // against a path the guard guessed.
  it("declines a push that carries more than one -C", () => {
    for (const command of [
      "git -C /a -C /b push",
      "git -C /a -C /b -C /c push",
      // The `-C` options may sit among the other options: git reads them left
      // to right, so each relative path is relative to the directory the
      // previous one entered.
      "git -C /a -C /b --no-pager -C /c push",
    ]) {
      const target = pushTargets(command, "/sess")[0];
      expect(target).toBeDefined();
      expect(target?.confident).toBe(false);
    }
  });

  // `nice` and `time` may be a shell function or a program from `PATH`, so
  // what they run is not knowable from the command. The push is seen, but it
  // cannot be measured.
  it("declines a push behind a nice or time wrapper", () => {
    for (const command of [
      "nice git push",
      "nice -n 5 git push",
      "nice -5 git push",
      "nice -- git push",
      "time git push",
      "time -p git push",
      "time -- git push",
    ]) {
      const target = pushTargets(command, "/sess")[0];
      expect(target).toBeDefined();
      expect(target?.confident).toBe(false);
    }
  });

  it("resolves a relative -C against the directory the push runs in", () => {
    // `cd other` moves the shell first, so `-C sub` names /sess/other/sub.
    // Session-relative resolution reported /sess/sub, a directory that does not
    // exist here — verified with real git: `cd other && git -C sub rev-parse
    // --show-toplevel` answers …/other/sub.
    expect(commandWorkingDirectory("cd other && git -C sub push", "/sess")).toBe("/sess/other/sub");
    // An absolute -C names the repository whatever the cwd is — even when the
    // cwd itself cannot be replayed, so the answer is still knowable.
    expect(commandWorkingDirectory("cd other && git -C /repo push", "/sess")).toBe("/repo");
    expect(pushTargets("cd other && git -C /repo push", "/sess")[0]?.confident).toBe(true);
    expect(pushTargets("( cd /a ); git -C /repo push", "/sess")[0]?.confident).toBe(true);
    // An expansion is resolved by the shell that runs the push, not here.
    expect(pushTargets("git -C $REPO push", "/sess")[0]?.confident).toBe(false);
  });

  // Operators inside quotes are text, not syntax. Reading `echo "; cd /b"` as a
  // separator made the walk apply a cd that never ran and report /b.
  it("does not split a list on an operator inside quotes", () => {
    expect(commandWorkingDirectory('cd /a && echo "; cd /b" && git push', "/sess")).toBe("/a");
    expect(commandWorkingDirectory('cd /a && echo "x; cd /b"; git push', "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a && echo 'a && cd /b' && git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory('cd /a && echo "a | cd /b" && git push', "/sess")).toBe("/a");
    expect(commandWorkingDirectory('cd /a && echo "a & cd /b" && git push', "/sess")).toBe("/a");
    // A quoted path still reaches the walk intact.
    expect(commandWorkingDirectory('cd "dir with space"; git push', "/sess")).toBe(
      "/sess/dir with space",
    );
    // An escaped quote does not end the string early.
    expect(commandWorkingDirectory('cd /a && echo "say \\"; cd /b" && git push', "/sess")).toBe("/a");
    // An escaped quote is a literal, so it opens no span: the `;` after it still
    // separates and bash runs `cd /b` (measured: the push records /b). A masker
    // that read that `"` as opening would blank the `;` and report /a.
    expect(commandWorkingDirectory('cd /a && echo \\" ; cd /b ; git push', "/sess")).toBe("/b");
    // Inside `$'…'` a backslash still escapes, so `\'` does not close the
    // string: the word is `x'`, the `;` after it separates, and bash runs the
    // push in /b (measured). Closing at the escaped `'` would read the rest as
    // one single-quoted span and report /a.
    expect(commandWorkingDirectory("cd /a && echo $'x\\'' ; cd /b ; git push", "/sess")).toBe("/b");
  });

  // A heredoc body is data, not commands: `cd` inside one moves no shell. The
  // walker reads it as ordinary text and applied it, reporting a directory the
  // push never ran in.
  it("declines a command whose heredoc body it would otherwise read as commands", () => {
    expect(pushTargets("cat <<EOF\ncd /b\nEOF\ngit push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cat <<'EOF'\ncd /b\nEOF\ngit push", "/sess")[0]?.confident).toBe(false);
    // A redirect that is not a heredoc keeps the list followable.
    expect(pushTargets("cd /a && cat >/dev/null; git push", "/sess")[0]?.cwd).toBe("/a");
  });

  // `eval` runs its argument as a command in the current shell, so the `cd` it
  // carries does move the shell — nothing here reads the payload, and reporting
  // the session directory was a confident wrong answer.
  it("declines a command whose cwd is decided by eval", () => {
    expect(pushTargets("eval \"cd /b\" ; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /a; eval \"cd /b\"; git push", "/sess")[0]?.confident).toBe(false);
  });

  // Quoting suppresses tilde expansion, for `-C` as much as for `cd`.
  it("keeps a quoted -C tilde literal", () => {
    expect(pushTargets("git -C '~/x' push", "/sess")[0]?.cwd).toBe("/sess/~/x");
    expect(pushTargets('git -C "~/x" push', "/sess")[0]?.cwd).toBe("/sess/~/x");
    // Unquoted, bash expands it — and `pi.exec` does not, so it must be resolved.
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    expect(pushTargets("git -C ~/x push", "/sess")[0]?.cwd).toBe(`${home}/x`);
  });

  // The shell expands these; the walk sees literal text, and the literal text is
  // not a directory bash would ever stand in.
  it("declines a cd whose argument the shell still has to expand", () => {
    expect(pushTargets("cd $PWD/../a; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd `dirname x`; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd ~root; git push", "/sess")[0]?.confident).toBe(false);
    // `~` and `~/x` are resolved here, so they stay followable.
    expect(pushTargets("cd ~; git push", "/sess")[0]?.cwd).toBe(process.env.HOME!);
    expect(pushTargets("cd ~/a; git push", "/sess")[0]?.confident).toBe(true);
  });

  // A word that mixes quoting with bare characters is rebuilt by the shell:
  // `cd /r/"a"2>/dev/null` changes to `/r/a2`, not to the literal spelling here.
  // Bash's own answer is the session directory because `/r/"a"2` does not exist,
  // and the walker cannot see that without an existence check it deliberately
  // does not do -- so it must decline instead of naming the quoted spelling.
  it("declines a cd argument that mixed quoting with bare characters", () => {
    expect(pushTargets('cd /r/"a"2>/dev/null; git push', "/sess")[0]?.confident).toBe(false);
    expect(pushTargets('cd /r/a"2>/dev/null"; git push', "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /r/'a'2; git push", "/sess")[0]?.confident).toBe(false);
  });

  // The same word rebuilt by the shell applies to `git -C`, and it must not ride
  // on the confidence of the directory walk it starts from.
  it("declines a `-C` argument that mixed quoting with bare characters", () => {
    expect(pushTargets('git -C /r/"a"2 push', "/sess")[0]?.confident).toBe(false);
    expect(pushTargets('git -C /r/"a"2 push', "/sess")[0]?.cwd).toBe("/sess");
    expect(pushTargets('cd sub && git -C "/x"2 push', "/sess")[0]?.confident).toBe(false);
    // An untouched quoted path is still resolved.
    expect(pushTargets('git -C "/x" push', "/sess")[0]).toEqual({ cwd: "/x", confident: true, dependsOn: [] });
  });

  it("resolves `cd <path> && git push`", () => {
    expect(commandWorkingDirectory("cd sub && git push", "/sess")).toBe("/sess/sub");
    expect(commandWorkingDirectory('cd "dir with space" && git push', "/sess")).toBe(
      "/sess/dir with space",
    );
  });

  // A `cd` that runs *after* the push cannot have changed the push's cwd. The
  // slice at `push.index` is what enforces that; without a test, iterating every
  // `cd` in the string passes and the guard inspects a directory the push never
  // saw.
  it("ignores a cd that runs after the push", () => {
    expect(commandWorkingDirectory("git push && cd /after", "/sess")).toBe("/sess");
    expect(commandWorkingDirectory("git push; cd /after", "/sess")).toBe("/sess");
  });

  it("falls back to the session cwd", () => {
    expect(commandWorkingDirectory("git push", "/sess")).toBe("/sess");
  });

  it("resets on an absolute cd instead of appending to the previous path", () => {
    expect(commandWorkingDirectory("cd a && cd /abs && cd b && git push", "/sess")).toBe(
      "/abs/b",
    );
    expect(commandWorkingDirectory("cd a && cd /abs && git push", "/sess")).toBe("/abs");
  });

  // Resolving per segment re-normalizes a path that grows with every relative
  // `cd`, so the cost is quadratic in the segment count: measured 16k relative
  // segments at 1.75s (4x per doubling) before this was folded into one
  // `resolve` call, which runs it in single-digit milliseconds. A cap rather
  // than a ratio, for the same reason as the regex test above.
  it("stays linear when many relative cd segments build a deep path", () => {
    const input = `${Array.from({ length: 16_000 }, () => "cd d").join(" && ")} && git push`;
    commandWorkingDirectory(input, "/sess"); // warm up
    const started = performance.now();
    commandWorkingDirectory(input, "/sess");
    expect(performance.now() - started).toBeLessThan(1500);
  });

  // Every prefix `looksLikeGitPush` accepts must resolve to the same repo the
  // guard then inspects; otherwise it measures ctx.cwd and warns about the
  // wrong branch. The detector accepted `sudo`/`env`/`command` while this
  // function only knew a bare `git -C`, so `sudo git -C ../other push` was
  // checked in the session cwd.
  it("follows the wrappers the detector accepts", () => {
    // The `-C` path is left as the command wrote it: the filesystem resolves
    // `..` (and any symlink in the path) the way the push's own `git` does,
    // and a lexical fold names a different directory whenever a symlink is in
    // the path. `git -C ../other` from /sess enters /other either way.
    expect(commandWorkingDirectory("sudo git -C ../other push", "/sess")).toBe("/sess/../other");
    expect(commandWorkingDirectory("command git -C ../o push", "/sess")).toBe("/sess/../o");
  });

  // An assignment word's value may be quoted and contain spaces. The wrapper
  // matcher stopped at the first space, so the `cd` behind it was invisible and
  // the push was reported in the session directory instead.
  it("follows a wrapper whose quoted value contains a space", () => {
    expect(pushTargets('FOO="hello world" cd /repo; git push', "/sess")[0]).toEqual({
      cwd: "/repo",
      confident: true,
      dependsOn: ["/repo"],
    });
    expect(pushTargets("FOO='hello world' cd /repo; git push", "/sess")[0]).toEqual({
      cwd: "/repo",
      confident: true,
      dependsOn: ["/repo"],
    });
    expect(pushTargets("FOO=plain cd /repo; git push", "/sess")[0]).toEqual({
      cwd: "/repo",
      confident: true,
      dependsOn: ["/repo"],
    });
  });

  // The same word hid the push from the detector. A guard that never fires says
  // nothing, so the operator gets no notice at all — the worst outcome here.
  it("detects a push behind a wrapper with a quoted value", () => {
    expect(looksLikeGitPush('FOO="hello world" git push')).toBe(true);
    expect(pushTargets('FOO="hello world" git push', "/sess")[0]?.cwd).toBe("/sess");
  });

  it("applies the last of several cd segments, as the shell does", () => {
    expect(commandWorkingDirectory("cd /a && cd /b && git push", "/sess")).toBe("/b");
    expect(commandWorkingDirectory("cd /a; cd /b && git push", "/sess")).toBe("/b");
  });

  // `pi.exec` passes argv, so a `~` the shell would have expanded reaches git
  // literally and every git call fails against a path that does not exist —
  // the guard then reports "could not determine the comparison base".
  it("expands a leading ~ the way the shell would", () => {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    expect(commandWorkingDirectory("cd ~/work/repo && git push", "/sess")).toBe(
      `${home}/work/repo`,
    );
    expect(commandWorkingDirectory("git -C ~/work/repo push", "/sess")).toBe(`${home}/work/repo`);
  });

  // Bash cwd rules, verified against real bash: a `cd` reaches a later push
  // only when it runs in the current shell — not as a pipeline stage, not as a
  // backgrounded job. A `cd` in a command list before a pipeline *does* reach
  // the pipeline's stages, because each stage inherits the main shell's cwd.
  // `cd` is a builtin, so any word that runs it in the current shell still
  // moves the push. All five of these were reported as confidently the session
  // repo before the wrapper words were recognised.
  it("recognises a cd behind a word that still runs it in the current shell", () => {
    for (const command of [
      "command cd /a && git push",
      "builtin cd /a && git push",
      "! cd /a && git push",
      "FOO=1 cd /a && git push",
      "time cd /a && git push",
    ]) {
      expect(commandWorkingDirectory(command, "/sess")).toBe("/a");
    }
    // The text `cd` as an argument is not a `cd`, and `nohup` cannot run a
    // builtin, so none of these move the push.
    for (const command of [
      "ls cd /a; git push",
      "echo cd /a; git push",
      "nohup cd /a; git push",
    ]) {
      expect(commandWorkingDirectory(command, "/sess")).toBe("/sess");
    }
  });

  it("follows the shell's cwd rules across pipelines and background jobs", () => {
    // `cd /a | git push` — the cd is a pipeline stage (subshell); push is /sess.
    expect(commandWorkingDirectory("cd /a | git push", "/sess")).toBe("/sess");
    // `cd /a | cat; git push` — same, the cd never reached the main shell.
    expect(commandWorkingDirectory("cd /a | cat; git push", "/sess")).toBe("/sess");
    expect(commandWorkingDirectory("cd /a | cat | git push", "/sess")).toBe("/sess");
    // `ls | cd /big; git push` — the mirror case: a cd inside a pipeline stage
    // must NOT be counted, or the guard inspects a repo the push never uses.
    expect(commandWorkingDirectory("ls | cd /big; git push", "/sess")).toBe("/sess");

    // `cd /a && echo hi | git push` — cd runs in the current shell, then the
    // pipeline inherits /a, so the push is in /a. (Earlier code checked /sess.)
    expect(commandWorkingDirectory("cd /a && echo hi | git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a && echo hi | cat; git push", "/sess")).toBe("/a");

    // A backgrounded list is a subshell, so its cd does not persist...
    expect(commandWorkingDirectory("cd /a & git push", "/sess")).toBe("/sess");
    // ...but a cd in its own list before an unrelated `&` job does.
    expect(commandWorkingDirectory("cd /a; sleep 1 & git push", "/sess")).toBe("/a");

    // `||` is a command-list separator, so the cd applies.
    expect(commandWorkingDirectory("cd /a && git push || cat", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a && echo done || git push", "/sess")).toBe("/a");
    // A pipe *after* the push does not move it.
    expect(commandWorkingDirectory("cd /a && git push | cat", "/sess")).toBe("/a");
  });

  // `&` is not always the background operator, and mistaking these for one
  // drops the `cd`: bash still runs the push in /a. Verified against bash.
  it("does not mistake a redirection for a background job", () => {
    expect(commandWorkingDirectory("cd /a &> /dev/null; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a &>> /dev/null; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a 2>&1; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a >&2; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a > /dev/null 2>&1; git push", "/sess")).toBe("/a");
    // A real background job still isolates the cd...
    expect(commandWorkingDirectory("cd /a & git push", "/sess")).toBe("/sess");
    // ...and so does a pipeline, even with `|&` or a redirection before it.
    expect(commandWorkingDirectory("cd /a |& cat; git push", "/sess")).toBe("/sess");
    expect(commandWorkingDirectory("cd /a 2>&1 | cat; git push", "/sess")).toBe("/sess");
  });

  // `&` backgrounds the whole AND-OR list, not just the command in front of it,
  // so a `cd` anywhere in that list runs in a subshell. Applying it reported a
  // confident /a for a push bash ran in the session directory.
  it("declines a cd inside a backgrounded AND-OR list", () => {
    expect(pushTargets("cd /a && true & git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /a && cd /b & git push", "/sess")[0]?.confident).toBe(false);
    // The push's own list is backgrounded here, and a subshell inherits the cwd
    // its list starts in, so the cd still decides it.
    expect(commandWorkingDirectory("cd /a && git push &", "/sess")).toBe("/a");
    // A cd in its own list before an unrelated background job is untouched.
    expect(commandWorkingDirectory("cd /a; sleep 1 & git push", "/sess")).toBe("/a");
  });

  // `|&` is one operator. Reading its `&` as backgrounding split the list and
  // promoted a pipeline stage's `cd` into a list of its own, so `cd .|&cd`
  // reported $HOME for a push that ran in the session directory.
  it("reads |& as one operator", () => {
    expect(commandWorkingDirectory("cd .|&cd\ngit push", "/sess")).toBe("/sess");
    expect(commandWorkingDirectory("cd /b|&cd /b\ngit push", "/sess")).toBe("/sess");
  });

  // `&&` runs its right side when the left succeeded, `||` when it failed. A
  // `cd` this walk applied succeeded, so `|| cd` never runs — the opposite of
  // what treating the two separators alike concluded.
  it("distinguishes || from &&", () => {
    expect(pushTargets("cd /a || cd /b; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd .\ncd || cd ..\ngit push", "/sess")[0]?.confident).toBe(false);
    expect(commandWorkingDirectory("cd /a && cd /b; git push", "/sess")).toBe("/b");
  });

  // `!` inverts the exit status, which swaps which conditional runs the next cd.
  it("inverts the status a `!` prefix negates", () => {
    expect(pushTargets("! cd /a && cd /big; git push", "/sess")[0]?.confident).toBe(false);
    expect(commandWorkingDirectory("! cd /a || cd /big; git push", "/sess")).toBe("/big");
    expect(commandWorkingDirectory("! cd /a; git push", "/sess")).toBe("/a");
  });

  // A `cd` whose status decides *whether* the push runs cannot also decide
  // *where* it runs: the push happens only in the world where that `cd`'s
  // assumed success was wrong, and there the cwd is the one from before it.
  // Reporting the applied directory was confidently wrong in both directions.
  it("declines a push whose own list a resolved cd gates", () => {
    expect(pushTargets("! cd /a && git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /a || git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /missing || git push", "/sess")[0]?.confident).toBe(false);
    // A gate that lets the push run keeps the answer the walk worked out, and
    // keeps its confidence: these assertions are what tell the two halves of the
    // rule apart, so they have to read `confident` and not only the directory.
    expect(pushTargets("cd /a && git push", "/sess")[0]).toEqual({ cwd: "/a", confident: true, dependsOn: ["/a"] });
    expect(pushTargets("! cd /a || git push", "/sess")[0]).toEqual({ cwd: "/a", confident: true, dependsOn: ["/a"] });
    // A gate this walk cannot resolve leaves the cwd alone either way, so the
    // answer stays knowable and the guard stays quiet.
    expect(pushTargets("make && git push", "/sess")[0]).toEqual({ cwd: "/sess", confident: true, dependsOn: [] });
    expect(pushTargets("true && git push", "/sess")[0]).toEqual({ cwd: "/sess", confident: true, dependsOn: [] });
  });

  // A wrapper option sits between the wrapper and the command it runs. Skipping
  // the cd silently reported the session repo with confidence.
  it("sees a cd behind a wrapper option", () => {
    expect(commandWorkingDirectory("time -p cd /a; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("command -p cd /a; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("time -p cd /a && git push", "/sess")).toBe("/a");
  });

  // Only the whole word `cd` is the builtin. A command whose name merely starts
  // with it (cdk, cdrecord) leaves the cwd alone — and must stay *confident*,
  // because declining would replace a real measurement with a notice on every
  // `cdk deploy && git push`.
  it("does not treat a word starting with cd as the builtin", () => {
    expect(pushTargets("cdx /a; git push", "/sess")[0]).toEqual({ cwd: "/sess", confident: true, dependsOn: [] });
    expect(pushTargets("cdk2 /a; git push", "/sess")[0]).toEqual({
      cwd: "/sess",
      confident: true,
      dependsOn: [],
    });
    expect(commandWorkingDirectory("cd /a; git push", "/sess")).toBe("/a");
  });

  // A `cd` with a further word is a usage error, so bash's cd fails and the
  // shell keeps its directory. Redirections after the argument are not.
  it("declines a cd with extra words", () => {
    expect(pushTargets("cd ..&>cd /a; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets('cd "/b"2>&1; echo hi; git push', "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd&>nohup cd /a; git push", "/sess")[0]?.confident).toBe(false);
    expect(commandWorkingDirectory("cd /a 2>&1; git push", "/sess")).toBe("/a");
    expect(commandWorkingDirectory("cd /a &> /dev/null; git push", "/sess")).toBe("/a");
  });

  it("checks every push in the command, not just the first", () => {
    const targets = pushTargets("git status; git push; cd /big && git push", "/sess");
    expect(targets.map((t) => t.cwd)).toEqual(["/sess", "/big"]);
    // The first-target helper still answers the first push.
    expect(commandWorkingDirectory("git status; git push; cd /big && git push", "/sess")).toBe(
      "/sess",
    );
  });

  // Syntax the list walk cannot replay. Each of these moves the cwd in a way
  // that is invisible to splitting on `;`/`&&`/`|`: a `{ …; }` or `if …; then`
  // body runs in the *current* shell, and `( … )` / `$( … )` run in one this
  // walker does not look inside. Reporting the session repo as if it were the
  // answer is the one outcome worth avoiding, so these decline instead.
  it("declines grouping and compound commands instead of guessing", () => {
    for (const command of [
      "( cd /a && git push )",
      "{ cd /a; }; git push",
      "if true; then cd /a; fi; git push",
      "for x in 1; do cd /a; done; git push",
      "while true; do cd /a; break; done; git push",
      "x=$(cd /a; pwd); git push",
      "cd $(git rev-parse x); git push",
      // A subshell that already agrees is still declined; agreeing by luck is
      // not the same property as being able to replay it.
      "( cd /a ); git push",
      // Pushes the old grammar never saw, because it only accepted `;`/`&`/`|`
      // or a newline as a command position. They matched nothing, so the guard
      // stayed silent — the one failure mode worse than a notice.
      "(git push)",
      "{ git push; }",
      "if true; then git push; fi",
      "while true; do git push; break; done",
      "$(git push)",
    ]) {
      // `[0]` is undefined when the command is not recognised at all, which is
      // the silent miss this list exists to catch.
      expect(pushTargets(command, "/sess")[0]?.confident).toBe(false);
    }
    // `${VAR}` is not a group opener, so it must not silence a normal push.
    expect(pushTargets("echo ${HOME}; git push", "/sess")[0]).toEqual({
      cwd: "/sess",
      confident: true,
      dependsOn: [],
    });
  });

  // Two ways the guard's own git calls cannot reproduce the command's target.
  // Guessing there means silently measuring the session repo, so both report
  // `confident: false` and the guard skips with a notice.
  it("reports an unknown target instead of guessing", () => {
    expect(pushTargets("GIT_DIR=/big/.git git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("GIT_WORK_TREE=/big git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd - && git push", "/sess")[0]?.confident).toBe(false);
    // A plain cd stays confident.
    expect(pushTargets("cd /a && git push", "/sess")[0]).toEqual({ cwd: "/a", confident: true, dependsOn: ["/a"] });
  });

  // A bare `cd` is not a no-op, and a `cd` after `&&`/`||` may never run. Both
  // were reported as a confidently-known directory the push never ran in.
  it("follows a bare cd to home and declines a conditional cd", () => {
    expect(pushTargets("cd /a; cd; git push", "/sess")[0]).toEqual({
      cwd: homedir(),
      confident: true,
      dependsOn: [homedir()],
    });
    expect(pushTargets("cd /a && cd && git push", "/sess")[0]).toEqual({
      cwd: homedir(),
      confident: true,
      // The second `cd` only runs when the first one did, so /a is part of
      // what the answer depends on: when /a is not there, the chain stops and
      // the push never runs.
      dependsOn: ["/a", homedir()],
    });
    // A `cd` reached only when the previous command's status allows it cannot be
    // assumed: bash short-circuits it and pushes from the session cwd.
    for (const command of [
      "false && cd /a; git push",
      "true || cd /a; git push",
      "cd /a && false && cd /b; git push",
      "ls && cd /b; git push",
    ]) {
      expect(pushTargets(command, "/sess")[0]?.confident).toBe(false);
    }
    // Chained cds are still followed, because each previous list was a cd.
    // The directory is the one the push runs in when the gate lets the second
    // `cd` through — but it is not certain, because the gate is the assumed
    // success of the first `cd`: had that `cd` failed, bash would have stayed
    // where it was. Only a push that is itself gated by the same chain proves
    // the second `cd` ran.
    expect(pushTargets("cd /a && cd /b; git push", "/sess")[0]).toEqual({
      cwd: "/b",
      confident: false,
      // The second `cd` only runs when the first one did, so /a is part of
      // what the answer depends on.
      dependsOn: ["/a", "/b"],
    });
    expect(pushTargets("cd /a && cd /b && git push", "/sess")[0]).toEqual({
      cwd: "/b",
      confident: true,
      // The second `cd` only runs when the first one did, so /a is part of
      // what the answer depends on.
      dependsOn: ["/a", "/b"],
    });
    // `\r` is not a separator, so `cd /a\r` is a cd into a missing directory.
    expect(pushTargets("cd /a\r\n git push", "/sess")[0]?.confident).toBe(false);
    // `pushd` moves the shell just as `cd` does, and `popd` moves it back.
    expect(pushTargets("pushd /a; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /a && pushd /b; git push", "/sess")[0]?.confident).toBe(false);
  });

  // `GIT_DIR` outranks `git -C`, and `export` puts it in the environment of
  // every later command in the shell. Both would otherwise be reported as the
  // confidently-known `-C` or session repo, which is the case this guard exists
  // to avoid.
  it("declines a repository override wherever it appears", () => {
    expect(pushTargets("GIT_DIR=/big/.git git -C /b push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("export GIT_DIR=/big/.git; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("env GIT_WORK_TREE=/big git -C /b push", "/sess")[0]?.confident).toBe(false);
    // The `-C` shortcut itself stays confident.
    expect(pushTargets("git -C /b push", "/sess")[0]).toEqual({ cwd: "/b", confident: true, dependsOn: [] });
    // A quoted span is a word the shell builds, not an assignment it reads:
    // `echo "GIT_DIR=/x"` sets nothing, so the push is still measurable.
    expect(pushTargets('echo "GIT_DIR=/x"; git push', "/sess")[0]).toEqual({
      cwd: "/sess",
      confident: true,
      dependsOn: [],
    });
  });
});

describe("countChangedLines", () => {
  it("sums added and deleted lines", () => {
    expect(countChangedLines("10\t5\ta.ts\n3\t0\tb.ts")).toBe(18);
  });

  it("skips binary rows, whose counts are '-'", () => {
    expect(countChangedLines("-\t-\timage.png\n7\t1\tc.ts")).toBe(8);
    expect(countChangedLines("-\t-\tonly-binary.bin")).toBe(0);
  });

  it("treats an empty diff as zero", () => {
    expect(countChangedLines("")).toBe(0);
  });
});

describe("inspectDiff", () => {
  it("counts against the merge base, so shared history is excluded", async () => {
    const seen: string[][] = [];
    const git: GitRunner = async (args) => {
      seen.push(args);
      if (args[0] === "merge-base") return "abc123";
      if (args.includes("--numstat")) return "100\t200\tbig.ts";
      return "big.ts\0other.ts\0";
    };

    expect(await inspectDiff(git, "origin/main")).toEqual({ lines: 300, files: 2 });
    expect(seen[1]).toContain("abc123...HEAD");
  });

  it("counts a rename as one file: --name-only reports only the target path", async () => {
    const git: GitRunner = async (args) => {
      if (args[0] === "merge-base") return "abc";
      if (args.includes("--numstat")) return "0\t0\told.ts => new.ts";
      return "new.ts\0";
    };
    expect(await inspectDiff(git, "main")).toEqual({ lines: 0, files: 1 });
  });

  it("returns undefined when the merge base or the diff cannot be read", async () => {
    expect(await inspectDiff(fakeGit({ "merge-base main HEAD": undefined }), "main")).toBeUndefined();
    expect(await inspectDiff(fakeGit({ "merge-base main HEAD": "abc" }), "main")).toBeUndefined();
  });

  // An unreadable merge base must not degrade into "nothing changed": the diff
  // would then run as `HEAD...HEAD`, come back empty, and the guard would exit
  // silently at `!isOversized` instead of reporting that it could not measure.
  // Assert the diff commands are never attempted, not merely that the result is
  // undefined — a `HEAD...HEAD` run also returns a zero size.
  it("does not attempt the diff when the merge base cannot be resolved", async () => {
    const attempted: string[][] = [];
    const git: GitRunner = async (args) => {
      attempted.push(args);
      if (args[0] === "merge-base") return undefined;
      return "";
    };
    expect(await inspectDiff(git, "main")).toBeUndefined();
    expect(attempted.map((a) => a[0])).toEqual(["merge-base"]);
  });

  // `--numstat` failing while `--name-only` succeeds is its own arm: a shared
  // "both undefined" fixture does not reach it, so dropping the numstat check
  // would leave a silent zero-line diff instead of a reported failure.
  it("returns undefined when only the numstat read fails", async () => {
    const git: GitRunner = async (args) => {
      if (args[0] === "merge-base") return "abc";
      if (args.includes("--name-only")) return "file.ts\0";
      return undefined;
    };
    expect(await inspectDiff(git, "main")).toBeUndefined();
  });

  it("does not measure a truncated numstat as a complete diff", async () => {
    const run = async (
      _command: string,
      args: string[],
    ): Promise<CommandResult> => {
      if (args[0] === "merge-base") {
        return { stdout: "abc", stderr: "", code: 0, killed: false };
      }
      if (args.includes("--numstat")) {
        return {
          stdout: "100\t200\tpartial.ts",
          stderr: "",
          code: 0,
          killed: false,
          stdoutTruncated: true,
        };
      }
      return { stdout: "partial.ts\0", stderr: "", code: 0, killed: false };
    };
    const git = gitRunner(run, tmpdir());
    expect(await inspectDiff(git, "main")).toBeUndefined();
  });

  it("returns a zero size for an empty diff rather than treating it as a failure", async () => {
    const git = fakeGit({
      "merge-base main HEAD": "abc",
      "diff --numstat abc...HEAD": "",
      "diff --name-only -z abc...HEAD": "",
    });
    expect(await inspectDiff(git, "main")).toEqual({ lines: 0, files: 0 });
  });
});

describe("resolveBase", () => {
  const noPr = async () => undefined;

  /** Sets PI_PR_SIZE_BASE for the duration of one test body. */
  async function withEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
    const previous = process.env.PI_PR_SIZE_BASE;
    if (value === undefined) delete process.env.PI_PR_SIZE_BASE;
    else process.env.PI_PR_SIZE_BASE = value;
    try {
      await fn();
    } finally {
      if (previous === undefined) delete process.env.PI_PR_SIZE_BASE;
      else process.env.PI_PR_SIZE_BASE = previous;
    }
  }

  it("prefers a verified explicit override, and does not even ask gh", async () => {
    await withEnv("parent-branch", async () => {
      let askedPr = false;
      const base = await resolveBase(
        fakeGit({
          "symbolic-ref --quiet --short HEAD": "feature/x",
          "rev-parse --verify parent-branch^{commit}": "sha",
        }),
        async () => {
          askedPr = true;
          return "main";
        },
      );
      expect(base).toBe("parent-branch");
      expect(askedPr).toBe(false);
    });
  });

  it("reads the per-branch config when no env override is set", async () => {
    await withEnv(undefined, async () => {
      const base = await resolveBase(
        fakeGit({
          "symbolic-ref --quiet --short HEAD": "feature/x",
          "config --get branch.feature/x.piPrBase": "parent-branch",
          "rev-parse --verify parent-branch^{commit}": "sha",
        }),
        noPr,
      );
      expect(base).toBe("parent-branch");
    });
  });

  it("ignores an override that does not resolve", async () => {
    await withEnv("gone", async () => {
      const base = await resolveBase(
        fakeGit({
          "symbolic-ref --quiet --short HEAD": "feature/x",
          "rev-parse --verify origin/main^{commit}": "sha",
        }),
        async () => "main",
      );
      expect(base).toBe("origin/main");
    });
  });

  it("uses the existing PR's base, preferring the remote-tracking ref", async () => {
    await withEnv(undefined, async () => {
      const base = await resolveBase(
        fakeGit({
          "symbolic-ref --quiet --short HEAD": "feature/x",
          "rev-parse --verify origin/develop^{commit}": "sha",
        }),
        async () => "develop",
      );
      expect(base).toBe("origin/develop");
    });
  });

  it("falls back to the remote default branch, then the usual names", async () => {
    await withEnv(undefined, async () => {
      expect(
        await resolveBase(
          fakeGit({
            "symbolic-ref --quiet --short HEAD": "feature/x",
            "symbolic-ref --quiet --short refs/remotes/origin/HEAD": "origin/trunk",
            "rev-parse --verify origin/trunk^{commit}": "sha",
          }),
          noPr,
        ),
      ).toBe("origin/trunk");

      expect(
        await resolveBase(
          fakeGit({
            "symbolic-ref --quiet --short HEAD": "feature/x",
            "rev-parse --verify main^{commit}": "sha",
          }),
          noPr,
        ),
      ).toBe("main");
    });
  });

  it("returns undefined when nothing resolves, so the caller allows the push", async () => {
    await withEnv(undefined, async () => {
      expect(
        await resolveBase(fakeGit({ "symbolic-ref --quiet --short HEAD": "feature/x" }), noPr),
      ).toBeUndefined();
    });
  });
});

describe("thresholds", () => {
  it("allows a diff at exactly the limits", () => {
    expect(isOversized({ lines: 800, files: 20 })).toBe(false);
  });

  it("flags a diff over either limit", () => {
    expect(isOversized({ lines: 801, files: 1 })).toBe(true);
    expect(isOversized({ lines: 1, files: 21 })).toBe(true);
  });

  it("names only the limit that was exceeded", () => {
    // Separator-agnostic on purpose: `toLocaleString()` groups thousands by the
    // running locale, and the suite runs under bun (en-US, locale-blind) while
    // production runs node — under `LANG=de_DE.UTF-8` node prints `900.000`.
    // Pinning the digits keeps the count asserted without pinning the runner.
    const digits = (summary: string) => summary.replace(/\D/g, "");
    expect(digits(oversizeSummary({ lines: 900_000, files: 3 }))).toBe("900000800");
    expect(oversizeSummary({ lines: 5, files: 25 })).toBe("25 changed files (limit 20)");
    expect(oversizeSummary({ lines: 900, files: 25 })).toBe(
      "900 changed lines (limit 800) and 25 changed files (limit 20)",
    );
  });
});

// The header's measured SDK fact: `pi.exec` resolves a killed child with
// `code: 0` and partial stdout. Reading only `code` would turn a truncated diff
// into a confident, too-small size — so `killed` has to win. Untested until
// now, which is exactly the kind of invariant that drifts silently.
describe("gitRunner", () => {
  it("treats a killed child as a failure even when code is 0", async () => {
    const run = async (): Promise<CommandResult> => ({
      stdout: "500\t400\ttruncated",
      stderr: "",
      code: 0,
      killed: true,
    });
    expect(await gitRunner(run, "/repo")(["diff"])).toBeUndefined();
  });

  it("treats a non-zero exit as a failure", async () => {
    const run = async (): Promise<CommandResult> => ({
      stdout: "partial",
      stderr: "fatal",
      code: 128,
      killed: false,
    });
    expect(await gitRunner(run, "/repo")(["diff"])).toBeUndefined();
  });

  it("returns trimmed stdout on success", async () => {
    const run = async (): Promise<CommandResult> => ({
      stdout: "  deadbee\n",
      stderr: "",
      code: 0,
      killed: false,
    });
    expect(await gitRunner(run, "/repo")(["rev-parse"])).toBe("deadbee");
  });
});

// ── wiring: handler registration, fail-open, and the notify path ─────────────

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** What the guard handed to `pi.sendMessage`, as the test saw it. */
type CapturedMessage = {
  message: { customType: string; content: string; display: boolean };
  options: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean };
};

/**
 * Builds a fake `pi` whose `exec` answers from `respond`, then runs the real
 * factory against it. `resolveGh` is injected so no test depends on whether the
 * machine has `gh` installed.
 */
function wire(
  respond: (name: string, args: string[]) => CommandResult,
  gh: string | null = "/bin/true",
  hasUI = true,
  git: string | null = "git",
  isDirectory: ((path: string) => boolean) | null = () => true,
  useProductionRunner = false,
  streaming = false,
) {
  const previousBase = process.env.PI_PR_SIZE_BASE;
  delete process.env.PI_PR_SIZE_BASE;

  const handlers = new Map<string, Handler>();
  const calls: { name: string; args: string[]; cwd?: string; timeout?: number; signal?: unknown }[] = [];
  const notifications: string[] = [];
  const headless: string[] = [];
  const llmMessages: CapturedMessage[] = [];
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
      return () => {};
    },
    // The SDK's `exec` takes no `env`, so its child inherits `process.env`.
    // Reproduced here so a test can tell the production default from a
    // regression back to `pi.exec` (issue #49).
    exec(name: string, args: string[], options: { cwd?: string } = {}) {
      return new Promise<CommandResult>((resolve) => {
        execFile(name, args, { cwd: options.cwd, env: process.env }, (error, stdout, stderr) => {
          const code = error ? ((error as { code?: number }).code ?? 1) : 0;
          resolve({ stdout: String(stdout), stderr: String(stderr), code, killed: false });
        });
      });
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/repo",
    mode: hasUI ? "tui" : "json",
    hasUI,
    // The SDK documents `signal` as "the current abort signal, or undefined
    // when the agent is not streaming" — the guard reads it to tell a run in
    // flight from an idle session.
    signal: (streaming ? new AbortController().signal : undefined) as AbortSignal | undefined,
    ui: {
      notify(message: string) {
        notifications.push(message);
      },
    },
  };

  guard(pi, {
    resolveGh: () => gh,
    resolveGit: () => git,
    ...(isDirectory ? { isDirectory } : {}),
    writeWarning: (message) => headless.push(message),
    sendMessage: (message, options) => {
      llmMessages.push({ message, options });
    },
    // Omitting `run` leaves the guard's production default (`runIn`) in place.
    ...(useProductionRunner
      ? {}
      : {
          run: (name: string, cwd: string, args: string[], options: { timeout: number; signal?: AbortSignal }) => {
            calls.push({ name, args, cwd, timeout: options.timeout, signal: options.signal });
            return Promise.resolve(respond(name, args));
          },
        }),
  });

  const restore = () => {
    if (previousBase === undefined) delete process.env.PI_PR_SIZE_BASE;
    else process.env.PI_PR_SIZE_BASE = previousBase;
  };
  return { handlers, calls, notifications, headless, llmMessages, ctx, restore };
}

const bashPush = { toolName: "bash", input: { command: "git push" } };

/** gh reports base main; git reports a 900-line diff against origin/main. */
function oversizedRepo(name: string, args: string[]): CommandResult {
  if (name === "/bin/true") return ok("main\n");
  const joined = args.join(" ");
  if (joined.startsWith("symbolic-ref --quiet --short HEAD")) return ok("feature/x\n");
  if (joined.startsWith("rev-parse --verify origin/main")) return ok("sha\n");
  if (joined.startsWith("merge-base")) return ok("abc\n");
  if (joined.includes("--numstat")) return ok("500\t400\tfile.ts\n");
  if (joined.includes("--name-only")) return ok("file.ts\0");
  if (joined.startsWith("rev-parse --short HEAD")) return ok("deadbee\n");
  return failed();
}

describe("wiring", () => {
  // Issue #49 at this call site. `runIn` is the production default; a fake
  // runner in the other tests would hide a regression back to `pi.exec`, whose
  // child inherits `GIT_DIR` and answers about the wrong repository. Measured:
  // with `GIT_DIR` aimed at a canary, `git rev-parse --absolute-git-dir` in the
  // target returned the canary's path through an inheriting spawn and the
  // target's path through `runIn`.
  it("keeps the production runner non-inheriting", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "psg-runin-"));
    const target = join(tmp, "target");
    const canary = join(tmp, "canary");
    mkdirSync(target);
    mkdirSync(canary);
    const runGit = (dir: string) =>
      execFileSync("git", ["init", "-q"], { cwd: dir, env: cleanEnv, stdio: "pipe" });
    runGit(target);
    runGit(canary);

    const saved = Object.entries({ GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE });
    process.env.GIT_DIR = join(canary, ".git");
    process.env.GIT_WORK_TREE = canary;
    try {
      const inherited = await new Promise<string>((resolve) => {
        execFile("git", ["rev-parse", "--absolute-git-dir"], { cwd: target, env: process.env }, (_e, out) =>
          resolve(String(out).trim()),
        );
      });
      expect(inherited).toBe(join(canary, ".git"));

      const result = await runIn("git", target, ["rev-parse", "--absolute-git-dir"]);
      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe(join(target, ".git"));
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("measures the target repository while GIT_DIR names a canary", async () => {
    // Issue #49 at the guard's own call site. The existing "non-inheriting" test
    // calls `runIn` directly, so it pins `lib/git-env.ts` and says nothing about
    // whether the guard uses it: reverting the production default to
    // `pi.exec` -- the exact defect -- left the whole file green. This drives the
    // real `guard(pi, {})` path, where `deps.run` is absent, over two real
    // repositories. The target carries the oversized diff and the canary does
    // not, so the warning only appears if the guard measured the target.
    const tmp = mkdtempSync(join(tmpdir(), "psg-inherit-"));
    const target = join(tmp, "target");
    const canary = join(tmp, "canary");
    mkdirSync(target);
    mkdirSync(canary);
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env: cleanEnv, stdio: "pipe" });

    for (const dir of [target, canary]) {
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.email", "t@example.com");
      git(dir, "config", "user.name", "t");
      execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "base"], {
        cwd: dir,
        env: cleanEnv,
        stdio: "pipe",
      });
      execFileSync("git", ["branch", "-q", "-M", "main"], { cwd: dir, env: cleanEnv, stdio: "pipe" });
      execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], {
        cwd: dir,
        env: cleanEnv,
        stdio: "pipe",
      });
      git(dir, "checkout", "-q", "-b", "feature/x");
    }
    // The target's feature branch is oversized; the canary's is one line.
    const lines = (file: string, dir: string, n: number) =>
      writeFileSync(join(dir, file), Array.from({ length: n }, (_, i) => `line ${i}`).join("\n") + "\n");
    lines("big.ts", target, 1_000);
    lines("big.ts", canary, 1);
    git(target, "add", "big.ts");
    git(target, "commit", "-q", "-m", "big");
    git(canary, "add", "big.ts");
    git(canary, "commit", "-q", "-m", "small");

    const savedGitDir = process.env.GIT_DIR;
    const savedWorkTree = process.env.GIT_WORK_TREE;
    // No GIT_WORK_TREE: it would also retarget the cwd, which is what makes the
    // canary detectable without confusing "wrong repo" with "wrong directory".
    delete process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = join(canary, ".git");
    try {
      const { handlers, notifications, headless, llmMessages, restore } = wire(
        () => failed(),
        "/bin/true",
        true,
        "git",
        () => true,
        true, // leave deps.run absent
      );
      const ctx = {
        cwd: target,
        mode: "tui",
        hasUI: true,
        signal: undefined as AbortSignal | undefined,
        ui: { notify: (m: string) => notifications.push(m) },
      };
      try {
        await handlers.get("tool_call")?.(
          { toolName: "bash", input: { command: "git push" } },
          ctx,
        );
      } finally {
        restore();
      }
      expect(llmMessages.map(m => m.message.content).join("\n")).toContain("oversized");
      expect(headless.join("\n")).not.toContain("oversized");
      expect(notifications.join("\n")).not.toContain("oversized");
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
      if (savedWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = savedWorkTree;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("registers a handler for each way a push can start", () => {
    const { handlers, restore } = wire(oversizedRepo);
    try {
      expect([...handlers.keys()].sort()).toEqual(["session_start", "tool_call", "user_bash"]);
    } finally {
      restore();
    }
  });

  it("spawns nothing for a command that is not a push", async () => {
    const { handlers, ctx, calls, notifications, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!({ toolName: "bash", input: { command: "git status" } }, ctx);
      expect(calls).toEqual([]);
      expect(notifications).toEqual([]);
    } finally {
      restore();
    }
  });

  // The fixture has to carry a push command, or the assertion proves nothing:
  // with `input: { path }` the regex returns false on undefined and the test
  // stays green even when `isBashToolCall` is deleted. Verified by removing the
  // narrowing — only this shape fails.
  it("ignores a non-bash tool call even when its input looks like a push", async () => {
    const { handlers, ctx, calls, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!(
        { toolName: "read", input: { command: "git push" } },
        ctx,
      );
      expect(calls).toEqual([]);
    } finally {
      restore();
    }
  });

  it("warns once per repo+HEAD+base, naming the reason and the base", async () => {
    const { handlers, ctx, llmMessages, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).toContain("oversized");
      expect(llmMessages[0].message.content).toContain("900 changed lines (limit 800)");
      expect(llmMessages[0].message.content).toContain("compared with origin/main");
      // The split advice names the condition that decides between a stack and
      // separate PRs, so it stays a decision prompt rather than a bare alarm.
      expect(llmMessages[0].message.content).toContain("gh stack");

      // The same push retried is silent.
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
    } finally {
      restore();
    }
  });

  // A warning the model cannot see is a warning nobody acts on. The oversized
  // verdict is the one warning worth the model's attention: it is the only one
  // the model can still do something about.
  it("delivers the oversized warning to the model", async () => {
    const { handlers, ctx, llmMessages, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.customType).toBe("pr-size");
      expect(llmMessages[0].message.display).toBe(true);
      expect(llmMessages[0].message.content).toContain("900 changed lines (limit 800)");
      expect(llmMessages[0].message.content).toContain("origin/main");
    } finally {
      restore();
    }
  });

  // The model's copy must read as a notice, not as the user speaking. A custom
  // message arrives as a USER-role turn, so an imperative here reads like the
  // user interjected and pulls the run off whatever it was doing.
  it("words the model's copy as a notice, not an instruction", async () => {
    const { handlers, ctx, llmMessages, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      const content = llmMessages[0].message.content;
      expect(content).toContain("notice, not an instruction");
      // It says the current task still stands, and leaves the decision to the
      // model rather than ordering an action.
      expect(content).toContain("still the task");
      expect(content).toContain("your call");
      // The actionable options stay available, but as an offer.
      expect(content).toContain("gh stack");
    } finally {
      restore();
    }
  });

  // While a run is in flight the warning has to reach the model in the CURRENT
  // turn — it can still act on it (split the change, explain it) before it does
  // anything else. `steer` with `triggerTurn: true` is the only mode that
  // does that; `followUp` would wait for the agent to have nothing left to do,
  // and `triggerTurn: false` would defer the message past the turn boundary.
  it("steers the warning into the current turn while a run is in flight", async () => {
    const { handlers, ctx, llmMessages, restore } = wire(oversizedRepo, "/bin/true", true, "git", () => true, false, true);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].options).toEqual({ deliverAs: "steer", triggerTurn: true });
    } finally {
      restore();
    }
  });

  // An idle `steer` would open a fresh turn to deliver a notice about a push
  // the user ran themselves: tokens spent on a turn nobody asked for. So an
  // idle warning waits for the next user prompt. `nextTurn` is the only
  // `deliverAs` the SDK honours together with `triggerTurn: false` — it is
  // checked first, because a `triggerTurn: false` message is otherwise
  // appended at the end of the turn whatever the mode named.
  it("queues the warning for the next prompt when the agent is idle", async () => {
    const { handlers, ctx, llmMessages, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].options).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
    } finally {
      restore();
    }
  });

  it("stays silent for a diff under the limits", async () => {
    const { handlers, ctx, notifications, llmMessages, restore } = wire((name, args) =>
      args.join(" ").includes("--numstat") ? ok("10\t5\tsmall.ts\n") : oversizedRepo(name, args),
    );
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(notifications).toEqual([]);
      expect(llmMessages).toEqual([]);
    } finally {
      restore();
    }
  });

  it("watches `!` commands too, without claiming them", async () => {
    const { handlers, ctx, notifications, llmMessages, restore } = wire(oversizedRepo);
    try {
      const result = await handlers.get("user_bash")!(
        { type: "user_bash", command: "git push", cwd: "/repo", excludeFromContext: false },
        ctx,
      );
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).toContain("oversized");
      // No UI notification for oversized warnings.
      expect(notifications).toEqual([]);
      // Returning nothing hands the command back to local execution unchanged.
      expect(result).toBeUndefined();
    } finally {
      restore();
    }
  });

  it("allows the push when no base can be resolved, and says how to set one", async () => {
    const { handlers, ctx, notifications, llmMessages, restore } = wire(() => failed());
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toContain("could not determine the comparison base");
      expect(notifications[0]).toContain("PI_PR_SIZE_BASE");
      // A diagnostic the model cannot act on stays on the UI/stderr surface.
      expect(llmMessages).toEqual([]);
    } finally {
      restore();
    }
  });

  // The contract this guard must never break: a `tool_call` handler that throws
  // blocks the tool, so an internal failure has to become a notification instead.
  it("fails open when the check itself throws", async () => {
    const { handlers, ctx, notifications, restore } = wire(() => {
      throw new Error("spawn git ENOENT");
    });
    try {
      const result = await handlers.get("tool_call")!(bashPush, ctx);
      expect(result).toBeUndefined();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toContain("check failed (spawn git ENOENT)");
      expect(notifications[0]).toContain("push is allowed");
    } finally {
      restore();
    }
  });

  it("reports a missing gh once per session without blocking anything", async () => {
    const { handlers, notifications, ctx, restore } = wire(oversizedRepo, null);
    try {
      await handlers.get("session_start")!({ type: "session_start" }, ctx);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toContain("`gh` was not found");
      expect(notifications[0]).toContain("PI_PR_SIZE_BASE");
    } finally {
      restore();
    }
  });

  it("does not warn about a missing gh when gh resolves", async () => {
    const { handlers, notifications, ctx, restore } = wire(oversizedRepo);
    try {
      await handlers.get("session_start")!({ type: "session_start" }, ctx);
      expect(notifications).toEqual([]);
    } finally {
      restore();
    }
  });

  it("falls back to git alone when gh is missing, and still warns", async () => {
    const { handlers, ctx, llmMessages, calls, restore } = wire(oversizedRepo, null);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(calls.every((c) => c.name === "git")).toBe(true);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).toContain("oversized");
    } finally {
      restore();
    }
  });

  // Oversized warnings go to the LLM only — no stderr or UI notification.
  it("sends oversized warning to LLM only in headless mode", async () => {
    const { handlers, ctx, notifications, headless, llmMessages, restore } = wire(oversizedRepo, "/bin/true", false);
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(notifications).toEqual([]);
      expect(headless).toEqual([]);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).toContain("oversized");
    } finally {
      restore();
    }
  });

  it("routes the missing-gh startup warning to stderr when there is no UI", async () => {
    const { handlers, ctx, notifications, headless, restore } = wire(oversizedRepo, null, false);
    try {
      await handlers.get("session_start")!({ type: "session_start" }, ctx);
      expect(notifications).toEqual([]);
      expect(headless).toHaveLength(1);
      expect(headless[0]).toContain("`gh` was not found");
    } finally {
      restore();
    }
  });

  // The non-blocking contract covers the reporting path too. Before the fix,
  // the catch arm called `warn` unprotected, so a throwing sink escaped the
  // handler — and `emitToolCall`/`emitUserBash` propagate that as a blocked
  // tool call / `!` command. A warning that cannot be delivered must stay a
  // missing warning, never a blocked push.
  it("stays fail-open when the warning sink itself throws", async () => {
    const { handlers, ctx, restore } = wire(oversizedRepo);
    (ctx.ui as unknown as { notify: () => void }).notify = () => {
      throw new Error("notify exploded");
    };
    try {
      await expect(handlers.get("tool_call")!(bashPush, ctx)).resolves.toBeUndefined();
    } finally {
      restore();
    }
  });

  // A throwing message sink is the same hazard class as a throwing notify
  // sink, and it sits on the same `tool_call` path. The warning-only contract
  // covers the reporting path too, so the guard must swallow it rather than
  // let it escape as a blocked push.
  it("stays fail-open when the model message sink throws", async () => {
    const previousBase = process.env.PI_PR_SIZE_BASE;
    delete process.env.PI_PR_SIZE_BASE;
    const handlers = new Map<string, Handler>();
    const notifications: string[] = [];
    const pi = {
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
        return () => {};
      },
      // The default `sendMessage` forwards here, so a throwing default is the
      // real failure mode — no injection needed.
      sendMessage() {
        throw new Error("sendMessage exploded");
      },
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      signal: new AbortController().signal,
      ui: { notify(message: string) { notifications.push(message); } },
    };
    guard(pi, {
      resolveGh: () => "/bin/true",
      isDirectory: () => true,
      run: (name, _cwd, args) => Promise.resolve(oversizedRepo(name, args)),
    });
    try {
      // The push is allowed and the model still gets the warning: the
      // UI notification was removed for oversized warnings.
      await expect(handlers.get("tool_call")!(bashPush, ctx)).resolves.toBeUndefined();
      expect(notifications).toHaveLength(0);
    } finally {
      if (previousBase === undefined) delete process.env.PI_PR_SIZE_BASE;
      else process.env.PI_PR_SIZE_BASE = previousBase;
    }
  });

  it("stays fail-open when the stderr writer throws", async () => {
    const previousBase = process.env.PI_PR_SIZE_BASE;
    delete process.env.PI_PR_SIZE_BASE;
    const handlers = new Map<string, Handler>();
    const pi = {
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
        return () => {};
      },
    } as unknown as ExtensionAPI;
    const ctx = { cwd: "/repo", mode: "json", hasUI: false, signal: undefined, ui: { notify() {} } };
    guard(pi, {
      resolveGh: () => "/bin/true",
      isDirectory: () => true,
      run: (name, _cwd, args) => Promise.resolve(oversizedRepo(name, args)),
      writeWarning: () => {
        throw new Error("write EPIPE");
      },
    });
    try {
      await expect(handlers.get("tool_call")!(bashPush, ctx)).resolves.toBeUndefined();
    } finally {
      if (previousBase === undefined) delete process.env.PI_PR_SIZE_BASE;
      else process.env.PI_PR_SIZE_BASE = previousBase;
    }
  });

  // OCR flagged that the fake runner cannot produce a rejected promise, so the
  // fail-open test only ever exercised a synchronous throw. Async rejection is
  // the realistic spawn failure, and it does stay contained — this pins that
  // rather than leaving it inferred.
  it("fails open when the runner rejects asynchronously", async () => {
    const previousBase = process.env.PI_PR_SIZE_BASE;
    delete process.env.PI_PR_SIZE_BASE;
    const handlers = new Map<string, Handler>();
    const notifications: string[] = [];
    const pi = {
      on(event: string, handler: Handler) {
        handlers.set(event, handler);
        return () => {};
      },
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd: "/repo",
      mode: "tui",
      hasUI: true,
      signal: undefined,
      ui: {
        notify(message: string) {
          notifications.push(message);
        },
      },
    };
    guard(pi, {
      resolveGh: () => null,
      isDirectory: () => true,
      writeWarning: (m) => notifications.push(m),
      run: () => Promise.reject(new Error("async spawn ENOENT")),
    });
    try {
      await expect(handlers.get("tool_call")!(bashPush, ctx)).resolves.toBeUndefined();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toContain("check failed (async spawn ENOENT)");
      expect(notifications[0]).toContain("push is allowed");
    } finally {
      if (previousBase === undefined) delete process.env.PI_PR_SIZE_BASE;
      else process.env.PI_PR_SIZE_BASE = previousBase;
    }
  });

  // The shell cwd has to be the repo the guard then inspects, not ctx.cwd.
  // `sudo git -C ../other push` is the discriminating case: the detector always
  // accepted the `sudo` prefix, but resolution ignored `-C` behind it and
  // measured the session cwd instead.
  it("inspects the repository the push actually targets", async () => {
    const { handlers, ctx, calls, restore } = wire(oversizedRepo);
    try {
      await handlers.get("tool_call")!(
        { toolName: "bash", input: { command: "sudo git -C ../other push" } },
        ctx,
      );
      expect(calls.length).toBeGreaterThan(0);
      // The path is the one the command wrote; the filesystem resolves it to
      // the repository the push enters, exactly as the push's own `git` does.
      expect(new Set(calls.map((c) => c.cwd))).toEqual(new Set(["/repo/../other"]));
    } finally {
      restore();
    }
  });

  // Issue #59 at the guard's own call site: a push that carried git's own
  // option was invisible to the guard, so it ran with no size check and no
  // notice at all. The grammar tests pin the detection; this one pins the
  // effect — the guard measures the repository the push would reach.
  it("measures a push that carries git's own options", async () => {
    for (const command of ["git --no-pager push", "git -c core.pager=cat push"]) {
      const { handlers, ctx, calls, restore } = wire(oversizedRepo);
      try {
        await handlers.get("tool_call")!({ toolName: "bash", input: { command } }, ctx);
        expect(calls.length).toBeGreaterThan(0);
        expect(new Set(calls.map((c) => c.cwd))).toEqual(new Set(["/repo"]));
      } finally {
        restore();
      }
    }
  });

  // `check` now loops over every push. Without a test that a *small* first push
  // does not end the loop, deleting the `continue` would leave the suite green
  // while the second repository went unchecked.
  it("keeps checking later pushes after a small one", async () => {
    let numstatCalls = 0;
    const respond = (name: string, args: string[]): CommandResult => {
      if (name === "/bin/true") return ok("main\n");
      const joined = args.join(" ");
      if (joined.startsWith("symbolic-ref --quiet --short HEAD")) return ok("feature/x\n");
      if (joined.startsWith("rev-parse --verify origin/main")) return ok("sha\n");
      if (joined.startsWith("merge-base")) return ok("abc\n");
      if (joined.includes("--numstat")) {
        numstatCalls += 1;
        // The first push is well under the limits; the second is well over.
        return numstatCalls === 1 ? ok("10\t5\ta.ts\n") : ok("500\t400\tb.ts\n");
      }
      if (joined.includes("--name-only")) return numstatCalls === 1 ? ok("a.ts\0") : ok("b.ts\0");
      if (joined.startsWith("rev-parse --short HEAD")) return ok("deadbee\n");
      return failed();
    };
    const { handlers, ctx, notifications, llmMessages, restore } = wire(respond);
    try {
      await handlers.get("tool_call")!(
        { toolName: "bash", input: { command: "git push; cd /big && git push" } },
        ctx,
      );
      expect(numstatCalls).toBe(2);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).toContain("oversized");
    } finally {
      restore();
    }
  });

  // The mirror case: an oversized first push must not end the loop either. Both
  // repositories are over the limit, so the operator needs to hear about both —
  // returning after the first warning left the second unchecked.
  it("keeps checking later pushes after an oversized one", async () => {
    let numstatCalls = 0;
    const respond = (name: string, args: string[]): CommandResult => {
      if (name === "/bin/true") return ok("main\n");
      const joined = args.join(" ");
      if (joined.startsWith("symbolic-ref --quiet --short HEAD")) return ok("feature/x\n");
      if (joined.startsWith("rev-parse --verify origin/main")) return ok("sha\n");
      if (joined.startsWith("merge-base")) return ok("abc\n");
      if (joined.includes("--numstat")) {
        numstatCalls += 1;
        return ok("500\t400\tb.ts\n");
      }
      if (joined.includes("--name-only")) return ok("b.ts\0");
      if (joined.startsWith("rev-parse --short HEAD")) return ok("deadbee\n");
      return failed();
    };
    const { handlers, ctx, notifications, llmMessages, restore } = wire(respond);
    try {
      await handlers.get("tool_call")!(
        { toolName: "bash", input: { command: "git push; cd /big && git push" } },
        ctx,
      );
      expect(numstatCalls).toBe(2);
      expect(llmMessages).toHaveLength(2);
    } finally {
      restore();
    }
  });

  // Some commands name a repository the guard's own git calls cannot
  // reproduce: a repository environment variable the guard does not inherit,
  // the shell's unobservable OLDPWD, or a subshell/compound body that moves the
  // cwd without starting a command list. Guessing would measure the session
  // repo and report a verdict about a repository the push never touches.
  it("skips a push whose repository cannot be determined instead of guessing", async () => {
    for (const command of [
      "GIT_DIR=/big/.git git push",
      "cd - && git push",
      "( cd /big && git push )",
      "if true; then cd /big; fi; git push",
      "git --git-dir=/big/.git push",
      "git --work-tree=/big push",
      "nice git push",
      "time git push",
    ]) {
      const { handlers, ctx, calls, notifications, restore } = wire(oversizedRepo);
      try {
        await handlers.get("tool_call")!({ toolName: "bash", input: { command } }, ctx);
        expect(calls).toEqual([]);
        expect(notifications[0]).toContain("could not determine which repository");
        // The notice must describe what actually happened, not name one cause.
        expect(notifications[0]).not.toContain("is not followed");
      } finally {
        restore();
      }
    }
  });

  // The timeout is what produces the `killed: true` that `gitRunner` exists to
  // catch. Drop it from the exec options and every git call can hang the guard
  // for as long as the child wants — with the suite still green.
  it("bounds every git call with the check timeout and the context signal", async () => {
    const { handlers, ctx, calls, restore } = wire(oversizedRepo);
    // A real signal, not `undefined`: the default fixture's `signal` is
    // undefined, which made `expect(call.signal).toBe(ctx.signal)` compare
    // undefined to undefined and pass with the option removed entirely.
    ctx.signal = new AbortController().signal;
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.timeout).toBe(5_000);
        expect(call.signal).toBe(ctx.signal);
      }
    } finally {
      restore();
    }
  });

  // A failed `gh pr view` can still print a partial ref to stdout. Reading it as
  // the base would silently compare against the wrong revision — the same class
  // of failure as inspecting the wrong repository. `origin/stale-base` must be
  // RESOLVABLE here, or both versions fall through to origin/main and the
  // assertion passes without proving anything.
  it("ignores a gh result that failed, even when it printed a ref", async () => {
    const { handlers, ctx, llmMessages, restore } = wire((name, args) => {
      if (name === "/bin/true") {
        return { stdout: "stale-base\n", stderr: "boom", code: 1, killed: false };
      }
      const joined = args.join(" ");
      if (joined.startsWith("rev-parse --verify origin/stale-base")) return ok("sha\n");
      return oversizedRepo(name, args);
    });
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).toContain("compared with origin/main");
      expect(llmMessages[0].message.content).not.toContain("stale-base");
    } finally {
      restore();
    }
  });

  // A killed `gh` child resolves with `code: 0` and partial stdout, so the
  // `killed` half of the guard is load-bearing on its own: without it a
  // timed-out `gh pr view` supplies a truncated ref as the base.
  it("ignores a killed gh result that printed a partial ref", async () => {
    const { handlers, ctx, llmMessages, restore } = wire((name, args) => {
      if (name === "/bin/true") {
        return { stdout: "partial-", stderr: "", code: 0, killed: true };
      }
      const joined = args.join(" ");
      if (joined.startsWith("rev-parse --verify origin/partial-")) return ok("sha\n");
      return oversizedRepo(name, args);
    });
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(llmMessages).toHaveLength(1);
      expect(llmMessages[0].message.content).not.toContain("partial-");
      expect(llmMessages[0].message.content).toContain("compared with origin/main");
    } finally {
      restore();
    }
  });

  // Two pushes at the same HEAD and base in DIFFERENT repositories are two
  // different diffs. Dropping `target` from the dedupe key collapses the second
  // into the first and silently skips its warning.
  it("warns separately for the same HEAD and base in two different repositories", async () => {
    const { handlers, ctx, llmMessages, restore } = wire(oversizedRepo);
    try {
      await handlers
        .get("tool_call")!({ toolName: "bash", input: { command: "git -C /repo-a push" } }, ctx);
      await handlers
        .get("tool_call")!({ toolName: "bash", input: { command: "git -C /repo-b push" } }, ctx);
      expect(llmMessages).toHaveLength(2);
    } finally {
      restore();
    }
  });
});

/**
 * Every case below was measured against real bash: the guard's answer and the
 * shell's answer disagreed, and the disagreement is what each one pins. The
 * commands use paths that are not on this machine, so the guard is driven with
 * an injected `isDirectory` rather than the filesystem.
 */
describe("the cwd the guard reports is the cwd bash would use", () => {
  it("reads a quoted separator as text, not as syntax", () => {
    expect(looksLikeGitPush('echo "; git push"')).toBe(false);
    expect(looksLikeGitPush("echo '(git push)'")).toBe(false);
    expect(looksLikeGitPush("echo '{git push}'")).toBe(false);
    expect(looksLikeGitPush('echo "& git push"')).toBe(false);
    // The guard reads pushes through `pushTargets`, not through this helper,
    // so the same rule is pinned on the path the guard actually takes.
    expect(pushTargets('echo "; git push"', "/sess")).toEqual([]);
    expect(pushTargets("echo '(git push)'", "/sess")).toEqual([]);
  });

  it("treats ! as the head of a pipeline", () => {
    expect(looksLikeGitPush("! git push")).toBe(true);
    expect(pushTargets("! git push", "/sess")[0]?.cwd).toBe("/sess");
    expect(pushTargets("cd /a; ! git push", "/sess")[0]?.cwd).toBe("/a");
  });

  it("treats a keyword that is only a word as text", () => {
    expect(pushTargets("echo done; git push", "/sess")[0]?.confident).toBe(true);
    expect(pushTargets("cd /a; echo done; git push", "/sess")[0]?.cwd).toBe("/a");
  });

  it("reads the options bash reads", () => {
    expect(pushTargets("cd -- /repo; git push", "/sess")[0]?.cwd).toBe("/repo");
    expect(pushTargets("cd -L /repo; git push", "/sess")[0]?.cwd).toBe("/repo");
    expect(pushTargets("cd -P /repo; git push", "/sess")[0]?.cwd).toBe("/repo");
  });

  it("drops the backslash the shell drops", () => {
    expect(pushTargets("cd foo\\ bar; git push", "/sess")[0]?.cwd).toBe("/sess/foo bar");
  });

  it("declines a relative cd that CDPATH could redirect", () => {
    const previous = process.env.CDPATH;
    process.env.CDPATH = "/elsewhere";
    try {
      expect(pushTargets("cd rel; git push", "/sess")[0]?.confident).toBe(false);
      // A name that starts with ./ is never looked up in CDPATH.
      expect(pushTargets("cd ./rel; git push", "/sess")[0]?.confident).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = previous;
    }
  });

  it("declines a glob the shell would expand", () => {
    expect(pushTargets("git -C */repo push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd */repo; git push", "/sess")[0]?.confident).toBe(false);
  });

  it("reads a quoted or escaped glob as the literal name it is", () => {
    // A glob inside quotes, or behind a backslash, is a literal character:
    // bash does not expand it, so the name is knowable.
    expect(pushTargets("cd '*/repo'; git push", "/sess")[0]).toEqual({
      cwd: "/sess/*/repo",
      confident: true,
      dependsOn: ["/sess/*/repo"],
    });
    expect(pushTargets("git -C '*/repo' push", "/sess")[0]).toEqual({
      cwd: "/sess/*/repo",
      confident: true,
      dependsOn: [],
    });
    expect(pushTargets("cd foo\\*; git push", "/sess")[0]).toEqual({
      cwd: "/sess/foo*",
      confident: true,
      dependsOn: ["/sess/foo*"],
    });
    expect(pushTargets("git -C foo\\* push", "/sess")[0]).toEqual({
      cwd: "/sess/foo*",
      confident: true,
      dependsOn: [],
    });
  });

  it("does not expand an escaped tilde", () => {
    // `\\~` is a literal `~`: bash does not expand it, so the directory is
    // the one under the cwd, not $HOME.
    expect(pushTargets("cd \\~/x; git push", "/sess")[0]).toEqual({
      cwd: "/sess/~/x",
      confident: true,
      dependsOn: ["/sess/~/x"],
    });
    expect(pushTargets("git -C \\~/x push", "/sess")[0]).toEqual({
      cwd: "/sess/~/x",
      confident: true,
      dependsOn: [],
    });
  });

  it("reads a -C path the shell builds from an escaped space", () => {
    expect(pushTargets("git -C foo\\ bar push", "/sess")[0]?.cwd).toBe("/sess/foo bar");
  });

  it("declines a relative cd when the cd itself sets CDPATH", () => {
    // The assignment reaches the `cd` as its own environment, so the name
    // would be looked up under that CDPATH rather than under the cwd.
    expect(pushTargets("CDPATH=/elsewhere cd rel; git push", "/sess")[0]?.confident).toBe(false);
  });

  it("declines a cd that a previous cd gates", () => {
    // The gate is the previous `cd`'s exit status. A `cd` that failed
    // short-circuits `&&` and runs the `||` side, so the gated `cd` may
    // never run and the directory it names is not the one bash uses.
    expect(pushTargets("cd /a && cd /b; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd /a || cd /b; git push", "/sess")[0]?.confident).toBe(false);
    // An unconditional `cd` after another `cd` is still followed.
    expect(pushTargets("cd /a; cd /b; git push", "/sess")[0]?.cwd).toBe("/b");
  });

  it("keeps every uncertain chain, not only the last one", () => {
    // The `cd /b` may never run: it is gated by a `cd` that failed. The
    // later chain proves its own `cd`s ran and said nothing about the
    // earlier one, so the answer stays uncertain. One slot for the doubt let
    // the later chain clear it.
    expect(
      pushTargets("cd /missing && cd /b; cd c && cd d && git push", "/sess")[0]?.confident,
    ).toBe(false);
    // A push outside every chain proves nothing about any of them.
    expect(pushTargets("cd /missing && cd /b; cd c; git push", "/sess")[0]?.confident).toBe(false);
    // An absolute `cd` does not depend on the ones before it, so the doubt
    // about them is moot.
    expect(pushTargets("cd /missing && cd /b; cd /c; git push", "/sess")[0]?.confident).toBe(true);
  });

  it("reads no push behind an escaped separator", () => {
    // `\;` is a literal semicolon in echo's argument, so echo prints it and
    // no push runs. The escaped character is text, not a separator.
    expect(pushTargets("echo foo\\; git push", "/sess")).toEqual([]);
    expect(looksLikeGitPush("echo foo\\; git push")).toBe(false);
    // A doubled backslash leaves the separator live.
    expect(pushTargets("echo foo\\\\; git push", "/sess")[0]?.cwd).toBe("/sess");
  });

  it("declines an eval that a prefix still runs in this shell", () => {
    // `command eval`, `time eval` and an assignment prefix all run the
    // shell's builtin, and the `cd` inside it moves this shell.
    expect(pushTargets("command eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("time eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("FOO=1 eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    // `builtin` runs a builtin, and `eval` is one, so `builtin eval` runs it
    // too — the earlier claim that it failed was wrong.
    expect(pushTargets("builtin eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("builtin command eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    // An option form still reaches the builtin.
    expect(pushTargets("command -p eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("command -- eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("time -p eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    // `env` runs a program, and `eval` is not one.
    expect(pushTargets("env eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(true);
    // A redirection may stand between the prefix and the `eval`: bash reads a
    // command's redirections before its arguments, so the builtin still runs.
    expect(pushTargets("command >/dev/null eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("time -p 2>/dev/null eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("builtin >/dev/null eval 'cd /a'; git push", "/sess")[0]?.confident).toBe(false);
  });

  it("keeps the directory a gated cd depends on", () => {
    // `cd /missing && cd /b && git push` reaches /b only when the first cd
    // succeeded, so the answer depends on /missing being there. The guard
    // checks every dependency, so a missing one leaves the push alone.
    expect(pushTargets("cd /missing && cd /b && git push", "/sess")[0]?.dependsOn)
      .toEqual(["/missing", "/b"]);
    // An unconditional cd reaches its own directory whatever came before, so
    // the earlier one is not part of the answer.
    expect(pushTargets("cd /missing; cd /b; git push", "/sess")[0]?.dependsOn)
      .toEqual(["/b"]);
  });

  it("follows a cd whose command word is quoted", () => {
    // `"cd" /a` builds the word `cd`, so the shell moves. The guard used to
    // miss the quoted word and report the session directory.
    expect(pushTargets('"cd" /a; git push', "/sess")[0]?.cwd).toBe("/a");
    expect(pushTargets("'cd' /a; git push", "/sess")[0]?.cwd).toBe("/a");
    // An escaped command word is the same word, but the guard does not read
    // an escaped word as written: it declines rather than measure.
    expect(pushTargets("\\cd /a; git push", "/sess")[0]?.confident).toBe(false);
    // A word that is not a cd is not a cd.
    expect(pushTargets('"cdx" /a; git push', "/sess")[0]?.cwd).toBe("/sess");
  });

  it("follows a cd whose command word is built from pieces", () => {
    // Bash concatenates the pieces of a word, so `c"d"` is the word `cd` and
    // the shell moves. The guard used to miss those spellings and report the
    // session directory.
    expect(pushTargets('c"d" /a; git push', "/sess")[0]?.cwd).toBe("/a");
    expect(pushTargets('"c"d /a; git push', "/sess")[0]?.cwd).toBe("/a");
    expect(pushTargets('""cd /a; git push', "/sess")[0]?.cwd).toBe("/a");
    expect(pushTargets("c'd' /a; git push", "/sess")[0]?.cwd).toBe("/a");
    // An ANSI-C span carries escapes the guard does not read, so it declines
    // rather than measure a word it cannot spell out.
    const ansi = pushTargets("$'cd' /a; git push", "/sess")[0];
    expect(ansi?.cwd).toBe("/a");
    expect(ansi?.confident).toBe(false);
    // A word that only starts like a cd is not a cd.
    expect(pushTargets('c"dx" /a; git push', "/sess")[0]?.cwd).toBe("/sess");
  });

  it("resolves a physical cd the way the kernel does", () => {
    // `cd -P` resolves the symlinks first and takes the parent of the
    // resolved directory, so the path the shell enters is not the path a
    // lexical fold names. The guard keeps the text and lets the filesystem
    // resolve it.
    expect(pushTargets("cd -P /a/link/../b; git push", "/sess")[0]?.cwd).toBe(
      "/a/link/../b",
    );
    // A logical cd folds `..` against the path it keeps.
    expect(pushTargets("cd /a/link/../b; git push", "/sess")[0]?.cwd).toBe("/a/b");
  });

  it("declines a sourced script that may move the shell", () => {
    // A sourced file runs in the current shell, so it may leave the shell
    // anywhere. The guard cannot see into it, so it declines.
    expect(pushTargets("source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets(". /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets('"source" /a/x.sh; git push', "/sess")[0]?.confident).toBe(false);
    // A path that merely starts with a dot is not the source builtin.
    expect(pushTargets("./x.sh; git push", "/sess")[0]?.confident).toBe(true);
  });

  it("declines a sourced script behind a prefix that reaches the builtin", () => {
    // `command` and `builtin` run the builtin in the current shell, so the
    // script still moves it. `env` and `sudo` run a PROGRAM named source,
    // and there is no such program, so they fail and move nothing.
    expect(pushTargets("command source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("builtin source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("command . /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("builtin . /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("command -p source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("command -- source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("time source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("FOO=1 source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("! source /a/x.sh; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("env source /a/x.sh; git push", "/sess")[0]?.confident).toBe(true);
    expect(pushTargets("sudo source /a/x.sh; git push", "/sess")[0]?.confident).toBe(true);
    // A command that merely ends in a dot is not the source builtin.
    expect(pushTargets("command ls /tmp; git push", "/sess")[0]?.confident).toBe(true);
  });

  it("reads a repository override only where it is an assignment", () => {
    // `echo GIT_DIR=/tmp` prints the text; it sets nothing. The guard used
    // to read it as an override and decline a push it could have measured.
    expect(pushTargets("echo GIT_DIR=/tmp; git push", "/sess")[0]?.confident).toBe(true);
    // These do set it, and the guard's own git calls never inherit it.
    expect(pushTargets("GIT_DIR=/tmp git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("export GIT_DIR=/tmp; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("env GIT_DIR=/tmp git push", "/sess")[0]?.confident).toBe(false);
  });

  it("knows the status of a command the shell fixes", () => {
    // `false` always fails, so the push behind it never happens; measuring
    // it would report a push the shell never made.
    expect(pushTargets("false && git push", "/sess")[0]?.confident).toBe(false);
    // `true` always succeeds, and `false ||` runs the push.
    expect(pushTargets("true && git push", "/sess")[0]?.confident).toBe(true);
    expect(pushTargets("false || git push", "/sess")[0]?.confident).toBe(true);
  });

  it("finds a push whose word a redirection stands in front of", () => {
    // Bash reads a command's redirections before its arguments, so these
    // really run `git push`.
    expect(looksLikeGitPush("git 2>/dev/null push")).toBe(true);
    expect(pushTargets("git 2>/dev/null push", "/sess")[0]?.cwd).toBe("/sess");
    expect(looksLikeGitPush("git > /dev/null push")).toBe(true);
    // The redirection's target is a word: `git > push` redirects to a file
    // called `push` and runs git with no arguments at all.
    expect(looksLikeGitPush("git > push")).toBe(false);
    expect(looksLikeGitPush("git 2> push")).toBe(false);
  });

  it("reads a double-quoted backslash the way bash does", () => {
    // Inside double quotes bash removes a backslash before a backslash, so
    // `cd "dir\\name"` names `dir\\name` with ONE backslash.
    expect(pushTargets('cd "dir\\\\name"; git push', "/sess")[0]?.cwd).toBe(
      "/sess/dir\\name",
    );
    // A backslash before anything else stays inside double quotes.
    expect(pushTargets('cd "dir\\name"; git push', "/sess")[0]?.cwd).toBe(
      "/sess/dir\\name",
    );
  });

  it("reads no push inside a heredoc body", () => {
    // A heredoc body is text bash reads, not code it runs.
    expect(looksLikeGitPush("cat <<EOF\ngit push\nEOF")).toBe(false);
    expect(pushTargets("cat <<EOF\ngit push\nEOF", "/sess")).toEqual([]);
    // A `cd` in the body moves no directory either.
    expect(pushTargets("cat <<EOF\ncd /a\nEOF\ngit push", "/sess")[0]?.cwd).toBe(
      "/sess",
    );
    // A push after the body is a push.
    expect(pushTargets("cat <<EOF\nhello\nEOF\ngit push", "/sess")[0]?.cwd).toBe(
      "/sess",
    );
  });

  it("finds a push that a redirection stands in front of", () => {    // Bash runs the command after its redirections, so these really push.
    // A matcher that only accepts the command word right after the
    // separator never sees them, and the push is never measured.
    expect(looksLikeGitPush(">/dev/null git push")).toBe(true);
    expect(pushTargets(">/dev/null git push", "/sess")[0]?.cwd).toBe("/sess");
    expect(looksLikeGitPush("2>&1 git push")).toBe(true);
    expect(looksLikeGitPush("< /dev/null git push")).toBe(true);
    // The redirection's target is a word, not the command: `> git push`
    // redirects to a file called `git` and runs `push`.
    expect(looksLikeGitPush("> git push")).toBe(false);
  });

  it("finds a cd that a redirection stands in front of", () => {
    // Bash runs the command after its redirections, so the shell really
    // moves: `>/dev/null cd /a; git push` pushes from /a.
    expect(pushTargets(">/dev/null cd /a; git push", "/sess")[0]?.cwd).toBe("/a");
    expect(pushTargets("2>&1 cd /a; git push", "/sess")[0]?.cwd).toBe("/a");
    // The redirection's target is a word, so `> cd /a` redirects to a file
    // named `cd` and runs `/a` — nothing moves the shell.
    expect(pushTargets("> cd /a; git push", "/sess")[0]?.cwd).toBe("/sess");
  });

  it("leaves a -C path alone when the tilde names a directory it cannot resolve", () => {
    // `~user`, `~+` and `~-` name another user's home, the previous
    // directory and the working directory; `~` with no HOME to expand is
    // the same case. The shell resolves all of them, so a path the guard
    // made up is not the path the push names.
    expect(pushTargets("git -C ~root/x push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("git -C ~/x push", "/sess")[0]?.confident).toBe(true);
    expect(pushTargets("cd ~root/x; git push", "/sess")[0]?.confident).toBe(false);
  });

  it("finds a push behind an assignment with an empty value", () => {
    // `FOO= git push` sets FOO to the empty string and then pushes; the
    // assignment is a word of its own.
    expect(looksLikeGitPush("FOO= git push")).toBe(true);
    expect(pushTargets("FOO= git push", "/sess")[0]?.cwd).toBe("/sess");
  });

  it("resolves a cd destination the way the shell does, and a -C path the way git does", () => {
    // The shell resolves a `cd` destination LOGICALLY: it folds `..` against
    // the path it keeps, so with `link` a symlink to /x, `cd link/../other`
    // lands in <base>/other. Git resolves a `-C` path with `chdir(2)`, which
    // the kernel applies component by component: `git -C link/../other`
    // enters /other, because the kernel follows `link` to /x and then takes
    // /x's parent. One rule cannot serve both, so each path gets its own.
    expect(pushTargets("cd link/../other; git push", "/sess")[0]?.cwd).toBe("/sess/other");
    expect(pushTargets("git -C link/../other push", "/sess")[0]?.cwd).toBe("/sess/link/../other");
    // A relative `-C` is resolved against the directory the push runs in,
    // and that directory is the one the shell entered: with `link` a symlink
    // to /x, `cd link/../other` lands in <base>/other, so the `-C` path is
    // resolved there and not in the spelling the shell kept.
    expect(pushTargets("cd link/../other; git -C sub push", "/sess")[0]?.cwd).toBe(
      "/sess/other/sub",
    );
    // The same, with an absolute destination: the shell folds the `..`
    // against the path it keeps, so the directory the push runs in is
    // /sess/other and the relative `-C` is resolved there.
    expect(pushTargets("cd /sess/link/../other; git -C sub push", "/sess")[0]?.cwd).toBe(
      "/sess/other/sub",
    );
    // The directory the answer depends on is the one the shell entered, which
    // is the folded name: bash checks the logical path, so the directory that
    // has to exist is the one the fold names.
    expect(pushTargets("cd /sess/link/../other; git push", "/sess")[0]?.dependsOn).toEqual([
      "/sess/other",
    ]);
  });

  it("declines a relative name after a physical cd", () => {
    // `cd -P` resolves symlinks physically, so a relative name is resolved
    // against the physical path, which the text does not spell out.
    expect(pushTargets("cd -P /a; cd b; git push", "/sess")[0]?.confident).toBe(false);
    // An absolute name is the same directory either way.
    expect(pushTargets("cd -P /a; git push", "/sess")[0]?.confident).toBe(true);
    // A relative `git -C` is a relative name too: it is resolved against the
    // directory the push runs in, which `cd -P` made physical.
    expect(pushTargets("cd -P /a; git -C b push", "/sess")[0]?.confident).toBe(false);
  });

  it("names the directories the answer was derived from", () => {
    // A `cd` that did not run leaves the shell where it was, so the answer
    // depends on the directory that `cd` named.
    expect(pushTargets("cd /a; git push", "/sess")[0]?.dependsOn).toEqual(["/a"]);
    // The first relative name is the directory the relative chain is built
    // on.
    expect(pushTargets("cd sub; git push", "/sess")[0]?.dependsOn).toEqual(["/sess/sub"]);
    // An absolute `cd` does not depend on the ones before it.
    expect(pushTargets("cd /a; cd /b; git push", "/sess")[0]?.dependsOn).toEqual(["/b"]);
  });

  it("reads no push behind a comment", () => {
    // A `#` that starts a word begins a comment: the rest of the line is
    // text the shell never reads.
    expect(pushTargets("echo ok # ; git push", "/sess")).toEqual([]);
    expect(pushTargets("# git push", "/sess")).toEqual([]);
    // A `#` inside a word is an ordinary character.
    expect(pushTargets("echo a#b; git push", "/sess")[0]?.cwd).toBe("/sess");
  });

  it("reads no push across a newline", () => {
    // A newline ends a command: `git` and `push` are two commands, and only
    // one of them is `git push`.
    expect(pushTargets("git\npush", "/sess")).toEqual([]);
  });

  it("declines a relative cd when the command itself sets CDPATH", () => {
    expect(pushTargets("export CDPATH=/elsewhere; cd rel; git push", "/sess")[0]?.confident).toBe(false);
  });

  it("allows the push when the directory it would measure is not there", async () => {
    const { handlers, ctx, calls, notifications, restore } = wire(
      oversizedRepo,
      "/bin/true",
      true,
      "git",
      () => false,
    );
    try {
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(calls).toEqual([]);
      expect(notifications[0]).toContain("is not a directory");
      expect(notifications[0]).toContain("push is allowed");
    } finally {
      restore();
    }
  });

  it("allows the push when a directory the answer depends on is not there", async () => {
    // The directory the push would run in exists, but the `cd` it was
    // derived from does not: that `cd` did not run, so the shell stayed
    // where it was and the answer names the wrong repository.
    const { handlers, ctx, calls, notifications, restore } = wire(
      oversizedRepo,
      "/bin/true",
      true,
      "git",
      (path) => path !== "/repo/missing",
    );
    try {
      await handlers.get("tool_call")!(
        { toolName: "bash", input: { command: "cd /repo/missing; cd ..; git push" } },
        ctx,
      );
      expect(calls).toEqual([]);
      expect(notifications[0]).toContain("/repo/missing");
      expect(notifications[0]).toContain("is not a directory");
      expect(notifications[0]).toContain("push is allowed");
    } finally {
      restore();
    }
  });

  it("allows the push when the path it would measure is a file", async () => {
    // The default check asks the filesystem, so the file case is pinned
    // against the real implementation rather than an injected answer.
    const dir = mkdtempSync(join(tmpdir(), "pr-size-guard-"));
    const file = join(dir, "not-a-directory");
    writeFileSync(file, "x\n");
    const { handlers, ctx, calls, notifications, restore } = wire(
      oversizedRepo,
      "/bin/true",
      true,
      "git",
      null,
    );
    try {
      await handlers
        .get("tool_call")!(
          { toolName: "bash", input: { command: `git -C ${file} push` } },
          ctx,
        );
      expect(calls).toEqual([]);
      expect(notifications[0]).toContain("is not a directory");
      expect(notifications[0]).toContain("push is allowed");
    } finally {
      restore();
    }
  });

  it("reports a missing git once, at session start", async () => {
    const { handlers, notifications, ctx, restore } = wire(
      oversizedRepo,
      "/bin/true",
      true,
      null,
    );
    try {
      await handlers.get("session_start")!({ type: "session_start" }, ctx);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toContain("`git` was not found");
      // A later push must not repeat the same line.
      await handlers.get("tool_call")!(bashPush, ctx);
      expect(notifications).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("recognizes a push in an if condition and marks it uncertain", () => {
    expect(looksLikeGitPush("if git push; then :; fi")).toBe(true);
    expect(pushTargets("if git push; then :; fi", "/sess")).toEqual([
      { cwd: "/sess", confident: false, dependsOn: [] },
    ]);
  });

  it("declines a cd with an invalid option flag unless introduced by --", () => {
    expect(pushTargets("cd -other; git push", "/sess")[0]?.confident).toBe(false);
    expect(pushTargets("cd -- -other; git push", "/sess")[0]?.cwd).toBe("/sess/-other");
    expect(pushTargets("cd -- -other; git push", "/sess")[0]?.confident).toBe(true);
  });

  it("recognizes a repository override behind a pipeline negation", () => {
    expect(pushTargets("! GIT_DIR=/tmp git push", "/sess")[0]?.confident).toBe(false);
  });

  it("does not replay a subsequent cd when locating a push", () => {
    // With `indices[1][0]` double-counting the match offset, the walker would
    // slice past the push and apply a subsequent cd that ran after it.
    const cmd = "echo 123456789012345678901234567890; git push; cd /leaked; echo done";
    expect(pushTargets(cmd, "/sess")).toEqual([
      { cwd: "/sess", confident: true, dependsOn: [] },
    ]);
  });
});
