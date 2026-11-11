/**
 * The guard answers one question: which directory would this push run in?
 * The only authority on that question is the shell, so this test asks bash.
 *
 * Every case runs twice. A real bash runs the command in a sandbox whose
 * `git` is a shim that records the directory it was called in, and the guard
 * is asked for its targets on the same command from the same directory. The
 * two answers must agree wherever the guard would act on its answer:
 *
 * - the guard must never name a directory bash did not use, because that
 *   measures a repository the push does not touch;
 * - the guard must never miss a push outright, because then the push is
 *   never measured at all;
 * - the guard must never be confident about a push that does not happen,
 *   because that blocks a push the shell never made.
 *
 * A guard that answers "I do not know" is allowed: it warns and lets the
 * push through, which is the fail-open behaviour the extension documents.
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The guard under test can be pointed at another build, so the same corpus
// can be scored against a previous head:
//   PSG_GUARD=/tmp/old/pr-size-guard.ts bun test __tests__/pr-size-guard.oracle.test.ts
const { pushTargets } = (await import(
  process.env.PSG_GUARD ?? "../lib/push-command.ts"
)) as {
  pushTargets: (command: string, cwd: string) => {
    cwd: string;
    confident: boolean;
    dependsOn?: string[];
  }[];
};

type Case = { cmd: string; why: string; cwd?: string; cdpath?: string };

const CASES: Case[] = [
  { cmd: "git push", why: "baseline" },
  { cmd: "cd a; git push", why: "cd absolute" },
  { cmd: "cd a && git push", why: "cd and" },
  { cmd: "cd a || git push", why: "cd or (succeeds)" },
  { cmd: "cd nope; git push", why: "cd fails" },
  { cmd: "cd; git push", why: "bare cd goes home" },
  { cmd: "cd foo\\ bar; git push", why: "backslash-escaped operand" },
  { cmd: "cd -- a; git push", why: "cd -- operand" },
  { cmd: "cd -L a; git push", why: "cd -L option" },
  { cmd: "cd -P a; git push", why: "cd -P option" },
  { cmd: "cd rel; git push", why: "relative cd", cdpath: "{ROOT}/cdpath" },
  { cmd: "cd rel; git push", why: "relative cd, no CDPATH" },
  { cmd: "cd a | git push", why: "pipeline stage" },
  { cmd: "git -C foo\\ bar push", why: "escaped space in -C" },
  { cmd: "export CDPATH={ROOT}/cdpath; cd rel; git push", why: "CDPATH set in the same shell" },
  { cmd: 'echo "GIT_DIR=/tmp"; git push', why: "quoted override text" },
  { cmd: "! git push", why: "negated push" },
  { cmd: "cd a; ! git push", why: "negated push after cd" },
  { cmd: "!git push", why: "negated, no space" },
  { cmd: "echo '(git push)'", why: "quoted paren is text" },
  { cmd: "echo '{git push}'", why: "quoted brace is text" },
  { cmd: 'echo "; git push"', why: "quoted semicolon is text" },
  { cmd: 'echo "& git push"', why: "quoted ampersand is text" },
  { cmd: "echo 'git push'", why: "quoted words are text" },
  { cmd: "git -C */repo push", why: "glob in -C" },
  { cmd: "git -C a push", why: "relative -C" },
  { cmd: "git -C {ROOT}/a push", why: "absolute -C" },
  { cmd: "(cd a; git push)", why: "group" },
  { cmd: "{ cd a; git push; }", why: "brace group" },
  { cmd: "true && cd a && git push", why: "chain" },
  { cmd: "FOO=1 git push", why: "assignment prefix" },
  { cmd: "command git push", why: "command prefix" },
  { cmd: "ls cd a", why: "cd as an argument" },
  { cmd: "cd a; echo done; git push", why: "cd then other command" },
  { cmd: "cd a; cd b; git push", why: "two cds" },
  { cmd: "cd -; git push", why: "cd -" },
  { cmd: "cd a b; git push", why: "cd with extra word" },
  { cmd: "echo done; git push", why: "keyword as a plain word" },
  { cmd: "echo for; git push", why: "keyword 'for' as a plain word" },
  { cmd: "echo eval; git push", why: "keyword 'eval' as a plain word" },
  { cmd: "git commit -m done; git push", why: "keyword inside a message" },
  { cmd: "echo if; git push", why: "keyword 'if' as a plain word" },
  { cmd: "cd a/b; git push", why: "cd to a missing nested dir" },
  { cmd: "git -C */repo push", why: "glob that matches", cwd: "{ROOT}/glob" },
  { cmd: "echo x; cd a; git push", why: "plain command before cd" },
  { cmd: "cd \\~/x; git push", why: "escaped tilde in cd" },
  { cmd: "git -C \\~/x push", why: "escaped tilde in -C" },
  { cmd: "cd '*/repo'; git push", why: "quoted glob in cd" },
  { cmd: "git -C '*/repo' push", why: "quoted glob in -C" },
  { cmd: "cd foo\\*; git push", why: "escaped glob in cd" },
  { cmd: "git -C foo\\* push", why: "escaped glob in -C" },
  { cmd: "cd {ROOT}/missing && cd {ROOT}/tmp; git push", why: "a cd behind a failed cd" },
  { cmd: "CDPATH={ROOT}/cdpath cd rel; git push", why: "the cd itself sets CDPATH" },
  { cmd: "echo ok # ; git push", why: "a push behind a comment" },
  { cmd: "# git push", why: "a commented-out push" },
  { cmd: "git\npush", why: "git and push on two lines" },
  { cmd: "echo foo\\; git push", why: "an escaped separator is text" },
  {
    cmd: "cd {ROOT}/missing && cd {ROOT}/b; cd c && cd d && git push",
    why: "two gated cd chains",
  },
  { cmd: "command eval 'cd {ROOT}/b'; git push", why: "eval behind a command prefix" },
  { cmd: "cd {ROOT}/missing; cd ..; git push", why: "a failed cd the answer depends on" },
  { cmd: ">/dev/null git push", why: "a push behind a redirection" },
  { cmd: "2>&1 git push", why: "a push behind a file-descriptor duplication" },
  { cmd: "builtin eval 'cd {ROOT}/b'; git push", why: "eval behind the builtin prefix" },
  { cmd: "command -p eval 'cd {ROOT}/b'; git push", why: "eval behind a command option" },
  { cmd: "time -p eval 'cd {ROOT}/b'; git push", why: "eval behind a time option" },
  { cmd: "git -C link/../other push", why: "a -C path through a symlink" },
  { cmd: "cd link/../other; git push", why: "a cd through a symlink" },
  { cmd: "cd {ROOT}/work/link/../other; git push", why: "an absolute cd through a symlink" },
  { cmd: "command >/dev/null eval 'cd {ROOT}/b'; git push", why: "eval behind a redirection" },
  { cmd: ">/dev/null cd {ROOT}/b; git push", why: "a cd behind a redirection" },
  { cmd: "FOO= git push", why: "an assignment with an empty value" },
  { cmd: '"cd" {ROOT}/b; git push', why: "a cd whose command word is quoted" },
  {
    cmd: "cd {ROOT}/missing && cd {ROOT}/b && git push",
    why: "a cd that a cd that may fail gates",
  },
  {
    cmd: "cd -P {ROOT}/work/link/../other; git push",
    why: "a physical cd through a symlink",
  },
  {
    cmd: "source {ROOT}/script.sh; git push",
    why: "a sourced script that moves the shell",
  },
  {
    cmd: ". {ROOT}/script.sh; git push",
    why: "the dot source builtin that moves the shell",
  },
  {
    cmd: "command source {ROOT}/script.sh; git push",
    why: "a sourced script behind the command builtin",
  },
  {
    cmd: "builtin . {ROOT}/script.sh; git push",
    why: "a dot-sourced script behind the builtin builtin",
  },
  { cmd: "echo GIT_DIR=/tmp; git push", why: "an override as an argument" },
  { cmd: "false && git push", why: "a push behind a failing gate" },
  { cmd: "git 2>/dev/null push", why: "a redirection after the command name" },
  { cmd: "git > /dev/null push", why: "a redirection before the push word" },
  { cmd: 'cd "dir\\\\name"; git push', why: "a double-quoted backslash" },
  { cmd: "$'cd' {ROOT}/b; git push", why: "a cd in an ANSI-C span" },
  { cmd: 'c"d" {ROOT}/b; git push', why: "a cd built from two pieces" },
  { cmd: '""cd {ROOT}/b; git push', why: "a cd behind an empty span" },
  { cmd: "cat <<EOF\ngit push\nEOF", why: "a push inside a heredoc body" },
  { cmd: "cat <<EOF\nhello\nEOF\ngit push", why: "a push after a heredoc body" },
  { cmd: "git --no-pager push", why: "the no-pager option" },
  { cmd: "git -c core.pager=cat push", why: "a config option" },
  { cmd: "git -c 'core.pager=cat' push", why: "a quoted config option" },
  { cmd: "git --exec-path=/usr/lib/git-core push", why: "the exec-path option" },
  { cmd: "git --no-pager -C {ROOT}/a push", why: "an option before a -C" },
  { cmd: "git -c core.pager=cat -C {ROOT}/a push", why: "a config option before a -C" },
  { cmd: "cd a; git --no-pager push", why: "an option after a cd" },
  { cmd: "git --git-dir={ROOT}/a/.git push", why: "the git-dir option" },
  { cmd: "git --work-tree={ROOT}/a push", why: "the work-tree option" },
  { cmd: "nice git push", why: "a push behind nice" },
  { cmd: "time git push", why: "a push behind time" },
  { cmd: "nice echo git push", why: "echo's argument, not a push" },
  { cmd: "git -C {ROOT}/a -C {ROOT}/b push", why: "two -C options" },
  { cmd: "git --git-dir={ROOT}/a/.git --no-pager push", why: "a repository option before another option" },
  { cmd: "cd a; git -c core.pager=cat push", why: "a config option after a cd" },
  { cmd: "git --exec-path=/x -C {ROOT}/a push", why: "an option before a -C" },
  { cmd: "git -c core.pager push", why: "a config option without a value" },
  { cmd: "git -c core.pager=cat -C {ROOT}/a push", why: "a config option and a -C" },
  { cmd: "git -C {ROOT}/a --no-pager push", why: "a -C before an option" },
  { cmd: "git -C {ROOT}/a -c core.pager=cat push", why: "a -C before a config option" },
  { cmd: "time -f fmt git push", why: "the shell keyword's time, whose only option is -p" },
  { cmd: "nice -5 git push", why: "a push behind the legacy nice adjustment" },
  { cmd: "nice -n 5 git push", why: "a push behind a numeric nice adjustment" },
  { cmd: "nice --adjustment 5 git push", why: "a push behind the separated long adjustment" },
  { cmd: "nice -- git push", why: "a push behind nice, after its option delimiter" },
  { cmd: "nice -n echo git push", why: "nice rejects the adjustment and runs nothing" },
  { cmd: "time -- git push", why: "a push behind time, after its option delimiter" },
  { cmd: "time -p -- git push", why: "a push behind time's only option and its delimiter" },
  { cmd: "git -c a.b push", why: "a config option naming a boolean" },
];

const bash = Bun.which("bash");

/** The shim records where `git` ran; `git -C dir` does not move the shell, so
 * the shim resolves `-C` the way git does — a chdir, which the kernel
 * resolves component by component, symlinks and `..` included. `cd -P` is
 * that chdir: the shell hands the name to the kernel unchanged. The physical
 * path is what is recorded: `pwd -P` is the directory git enters, not the
 * logical one bash would keep. */
function writeShim(bin: string, log: string): void {
  writeFileSync(
    join(bin, "git"),
    `#!/bin/bash
dir=$PWD
seen=0
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    -C*) exit 0 ;;
    push) seen=1; break ;;
    *) shift ;;
  esac
done
[ "$seen" = 1 ] || exit 0
cd -P "$dir" 2>/dev/null || exit 0
echo "PUSH cwd=$(pwd -P)" >> ${log}
exit 0
`,
  );
  chmodSync(join(bin, "git"), 0o755);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The directory a path names, the way the kernel resolves it: `..` and
 * symlinks are applied component by component, so `link/../other` is
 * `/other` when `link` points at `/x`. `realpath` is not that — it folds the
 * `..` against the text, the way the shell does — and the shell's rule and
 * git's rule differ. The kernel's own answer is the one git's `chdir` gives,
 * so that is the one the comparison uses. */
function physical(path: string): string {
  const previous = process.cwd();
  try {
    process.chdir(path);
    return process.cwd();
  } catch {
    return path;
  } finally {
    try {
      process.chdir(previous);
    } catch {
      // The directory the test started in is gone; the answer above stands.
    }
  }
}

describe.skipIf(!bash)("the guard names the directory bash would use", () => {
  it("agrees with the shell on every command shape", () => {
    const root = mkdtempSync(join(tmpdir(), "pr-size-guard-oracle-"));
    const bin = join(root, "bin");
    const work = join(root, "work");
    const log = join(root, "push.log");
    const previousHome = process.env.HOME;
    const previousUserprofile = process.env.USERPROFILE;
    const previousCdpath = process.env.CDPATH;
    try {
      for (const dir of [
        "bin",
        "home",
        "work",
        "work/foo bar",
        "work/a",
        "work/b",
        "work/c",
        "work/c/d",
        "b/c",
        "b/c/d",
        "work/other",
        "work/rel",
        "work/~/x",
        "work/*/repo",
        "work/foo*",
        "work/dir\\name",
        "a",
        "b",
        "cdpath/rel",
        "glob/x/repo",
        "tmp",
        "other",
        "x",
      ]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      // A symlink, so a path that spells `..` after it is resolved by the
      // filesystem rather than by a lexical fold.
      symlinkSync(join(root, "x"), join(work, "link"));
      // A script that moves the shell, for the `source` shapes: a sourced
      // file runs in the current shell, so the push that follows it runs
      // where the script left the shell.
      writeFileSync(join(root, "script.sh"), `cd ${join(root, "other")}\n`);
      writeShim(bin, log);
      process.env.HOME = join(root, "home");
      process.env.USERPROFILE = join(root, "home");

      const failures: string[] = [];
      // The four verdicts the comparison can end in, counted so the numbers
      // a review cites can be re-run: `bun test` prints them.
      const counts = { ok: 0, miss: 0, wrong: 0, false: 0 };
      for (const raw of CASES) {
        const cmd = raw.cmd.replaceAll("{ROOT}", root);
        const cdpath = raw.cdpath?.replaceAll("{ROOT}", root);
        const cwd = raw.cwd?.replaceAll("{ROOT}", root) ?? work;
        // The guard reads CDPATH from its own environment, and in production
        // that is the environment the command inherits. Both sides get the
        // same value, or the comparison is not like-for-like.
        if (cdpath) process.env.CDPATH = cdpath;
        else delete process.env.CDPATH;
        writeFileSync(log, "");
        const env: Record<string, string> = {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: join(root, "home"),
          OLDPWD: join(root, "other"),
        };
        if (cdpath) env.CDPATH = cdpath;
        try {
          execFileSync("bash", ["-c", cmd], {
            cwd,
            env: { ...process.env, ...env },
            stdio: "ignore",
          });
        } catch {
          // A failing command still tells us what it did.
        }
        const out = readFileSync(log, "utf8").trim();
        const pushed = out.length > 0;
        const bashCwd = pushed ? out.match(/cwd=(.*)$/)?.[1] : undefined;

        const targets = pushTargets(cmd, cwd);
        // The guard measures a target only when it is confident AND the path
        // is a directory on this machine; otherwise it warns and lets the
        // push through. The directories the answer was derived from count
        // too: a `cd` that did not run leaves the shell where it was.
        const measured = targets.filter(
          (t) =>
            t.confident &&
            isDirectory(t.cwd) &&
            (t.dependsOn ?? []).every((path) => isDirectory(path)),
        );

        if (pushed && targets.length === 0) {
          counts.miss++;
          failures.push(`${raw.why}: the guard found no push, but bash ran one in ${bashCwd}`);
        } else if (
          pushed &&
          bashCwd !== undefined &&
          measured.some((t) => physical(t.cwd) !== physical(bashCwd))
        ) {
          counts.wrong++;
          failures.push(
            `${raw.why}: the guard would measure ${measured.map((t) => physical(t.cwd)).join(", ")}, bash pushed in ${bashCwd}`,
          );
        } else if (pushed && measured.length === 0) {
          // The push ran and the guard did not contradict it. When the guard
          // is unsure the size check does not run: a lost check, not a wrong
          // one.
          counts.miss++;
        } else if (!pushed && measured.length > 0) {
          counts.false++;
          failures.push(
            `${raw.why}: the guard would measure ${measured.map((t) => physical(t.cwd)).join(", ")}, but bash ran no push`,
          );
        } else {
          counts.ok++;
        }
      }
      console.log(
        `oracle: ok=${counts.ok} MISS=${counts.miss} WRONG=${counts.wrong} FALSE=${counts.false} of ${CASES.length} shapes`,
      );
      expect(failures).toEqual([]);
      // A guard that declines every shape would pass the comparison above —
      // a decline is allowed — so the misses are bounded too. Without this
      // the oracle would prove nothing about a build that answers "I do not
      // know" to everything. The bound is a share of the corpus, not a fixed
      // number: the corpus grows as rules are added, and the declines grow
      // with it — every new decline is a form the guard documents as one it
      // cannot follow.
      expect(counts.wrong).toBe(0);
      expect(counts.false).toBe(0);
      expect(counts.ok).toBeGreaterThanOrEqual(45);
      expect(counts.miss).toBeLessThanOrEqual(Math.floor(CASES.length / 3));
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserprofile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserprofile;
      if (previousCdpath === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = previousCdpath;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
