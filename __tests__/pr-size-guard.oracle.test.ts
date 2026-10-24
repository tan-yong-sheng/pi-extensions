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
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pushTargets } from "../pr-size-guard.ts";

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
];

const bash = Bun.which("bash");

/** The shim records where `git` ran; `git -C dir` does not move the shell, so
 * the shim resolves `-C` the way git does. */
function writeShim(bin: string, log: string): void {
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
dir=$PWD
while [ $# -gt 0 ]; do
  case "$1" in
    -C) dir="$2"; shift 2 ;;
    push) break ;;
    *) shift ;;
  esac
done
case "$dir" in
  /*) ;;
  *) dir="$PWD/$dir" ;;
esac
echo "PUSH cwd=$dir" >> ${log}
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

describe.skipIf(!bash)("the guard names the directory bash would use", () => {
  it("agrees with the shell on every command shape", () => {
    const root = mkdtempSync(join(tmpdir(), "pr-size-guard-oracle-"));
    const bin = join(root, "bin");
    const work = join(root, "work");
    const log = join(root, "push.log");
    const previousHome = process.env.HOME;
    const previousCdpath = process.env.CDPATH;
    try {
      for (const dir of [
        "bin",
        "home",
        "work",
        "work/foo bar",
        "work/a",
        "work/b",
        "work/other",
        "work/rel",
        "work/~/x",
        "work/*/repo",
        "work/foo*",
        "a",
        "b",
        "cdpath/rel",
        "glob/x/repo",
        "other",
      ]) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      writeShim(bin, log);
      process.env.HOME = join(root, "home");
      process.env.USERPROFILE = join(root, "home");

      const failures: string[] = [];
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
        // push through.
        const measured = targets.filter((t) => t.confident && isDirectory(t.cwd));

        if (pushed && targets.length === 0) {
          failures.push(`${raw.why}: the guard found no push, but bash ran one in ${bashCwd}`);
        } else if (pushed && measured.some((t) => t.cwd !== bashCwd)) {
          failures.push(
            `${raw.why}: the guard would measure ${measured.map((t) => t.cwd).join(", ")}, bash pushed in ${bashCwd}`,
          );
        } else if (!pushed && measured.length > 0) {
          failures.push(
            `${raw.why}: the guard would measure ${measured.map((t) => t.cwd).join(", ")}, but bash ran no push`,
          );
        }
      }
      expect(failures).toEqual([]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousCdpath === undefined) delete process.env.CDPATH;
      else process.env.CDPATH = previousCdpath;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
