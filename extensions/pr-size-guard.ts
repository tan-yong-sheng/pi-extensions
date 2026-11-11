/**
 * PR size guard: warns before a `git push` whose PR diff exceeds 800 changed
 * lines or 20 files. Warning-only by contract — it never blocks a push and never
 * touches the repository.
 *
 * Both `bash` tool calls and `!` commands are watched, because either can push.
 *
 * Wiring decisions worth keeping:
 *   - `git`/`gh` run through `runIn` (argv arrays, no shell), so no user text
 *     reaches an interpreter. Deliberately not `pi.exec`: the SDK's exec
 *     options carry no `env`, so its child inherits an ambient `GIT_DIR` and
 *     every git read — including the one `gh` makes — targets the repository
 *     that variable names rather than the one the push runs in (issue #49).
 *     `runIn` spawns with those variables removed.
 *   - A child killed for exceeding the timeout resolves with whatever partial
 *     stdout had arrived (measured: `printf partial; sleep 5` with a 200 ms
 *     timeout gives `{stdout: "partial", code: 0, killed: true}`). Reading only
 *     `code` would therefore turn a truncated diff into a confident answer, so
 *     `killed` is checked first.
 *   - A failure inside the check becomes a notification, never a throw. A
 *     `tool_call` handler that throws blocks the tool, and blocking is exactly
 *     what this guard promises never to do.
 *   - `ctx.ui.notify` is a no-op in print/json modes, so a warning there would be
 *     lost. Headless runs get the same message on stderr instead — the only
 *     surface a CI or `-p` run can see. Never both: stderr would corrupt the TUI.
 *   - The oversized warning also reaches the model, through `pi.sendMessage`. A
 *     warning the model cannot see is a warning nobody acts on. It is worded as
 *     a notice rather than an instruction: a custom message arrives as a
 *     USER-role turn, so an imperative reads like the user interjected and
 *     pulls the run off its task.
 */
import { statSync, writeSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { runIn } from "./lib/git-env.ts";
import { plainText } from "./lib/output-limits.ts";
import { resolveExecutable } from "./lib/resolve-bin.ts";
import { splitTokens } from "./lib/shell-tokenize.ts";

const MAX_CHANGED_LINES = 800;
const MAX_CHANGED_FILES = 20;
const CHECK_TIMEOUT_MS = 5_000;
const PREFIX = "PR size guard:";

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

/** Runs one argv command. The only process seam the decision logic needs. */
export type CommandRunner = (
  command: string,
  args: string[],
  cwd: string,
) => Promise<CommandResult>;

/** Trimmed stdout of one `git` invocation, or undefined when it did not succeed. */
export type GitRunner = {
  (args: string[]): Promise<string | undefined>;
  isTruncated?: (args: readonly string[]) => boolean;
};

export interface DiffSize {
  lines: number;
  files: number;
}

/**
 * One grammar shared by detection and cwd resolution: a push the guard claims
 * to watch has to resolve to the same repository the guard then inspects.
 *
 * `\s*` is deliberately absent around the separators. `\n` is itself a
 * separator, so a `\s*` that also eats newlines makes every line start rescan
 * the rest of a blank-line run — quadratic on a heredoc-sized command (measured
 * 50k blank lines: 1.7s detection, 6.6s resolution).
 *
 * A command position is the start of the command, a list separator, a group
 * opener, or a reserved word that is followed by a command: `then git push`,
 * `do git push`, `(git push)` and `{ git push; }` all really run a push, and a
 * grammar that only accepts `;`/`&`/`|`/newline misses them silently — the
 * worst outcome for a guard, because the operator gets no notice at all.
 */
const LIST_START = String.raw`(?:^|[;&|(\{\n])[ \t]*`;
/**
 * The shell keywords that can also open a command (`then`, `do`, …) are list
 * starters themselves, so they are anchored the same way: a keyword that is
 * merely a WORD — `echo done; git push` — is text, not syntax, and must not
 * make the walker give up.
 *
 * `!` is a reserved word that negates the pipeline it starts, so `! git push`
 * really runs a push; it belongs at the head of a list, not inside a word. */
const SEGMENT = String.raw`${LIST_START}(?:(?:if|then|do|else|elif|while|until)\b[ \t]*)?(?:![ \t]+)*`;
const ASSIGNMENT = String.raw`[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;&|]*)`;

/** A `CDPATH` the command itself sets. The shell resolves a relative `cd`
 * through it, so a command that assigns one before the `cd` sends the shell
 * somewhere this walk cannot see. */
const CDPATH_ASSIGNED = /\bCDPATH\s*=/;
const WRAPPER = String.raw`(?:(?:${ASSIGNMENT})|(?:command|sudo|env))[ \t]+`;

/**
 * A redirection that stands between a command position and the command word.
 * Bash runs the command after its redirections, so `>/dev/null git push` and
 * `2>&1 git push` really push — a matcher that only accepts the command word
 * right after the separator never sees them, and the push is never measured.
 * The target of the redirection is a word, so it is read the way bash reads
 * one: quoted, or unquoted up to the next separator.
 */
const REDIRECTION = String.raw`(?:(?:[0-9]+|&)?(?:>>|<<-?|<<<|>|<|>&|<&|>\|)[ \t]*(?:"[^"]*"|'[^']*'|[^\s;&|])+[ \t]*)+`;

/**
 * A shell word: quoted whole, or bare up to the next separator, with a
 * backslash escaping the next character. Git takes its option values as
 * words, so the value of `-C` is read this way.
 */
const SHELL_WORD = String.raw`(?:"[^"]+"|'[^']+'|(?:\\.|[^\s;&|])+)`;

/**
 * The options git accepts between its own name and the subcommand that do not
 * move the command: `--no-pager` is a flag, `--exec-path=<path>` names the
 * directory the subcommands live in, and `-c <name>=<value>` sets a
 * configuration setting. A push behind one of them runs in the directory the
 * shell is in, so the option is matched and then ignored.
 *
 * The spellings are the ones git accepts. `--exec-path` on its own prints
 * the path and exits, and `--exec-path <path>` is not read as an option at
 * all: neither runs a subcommand, so neither is a push. `-c` takes its value
 * as a separate word (`-ca=b` is an unknown option), and the name has to
 * pass git's own key rules: `git -c push push` is a fatal error, not a push.
 *
 * Those rules are `do_parse_config_key` in git's `config.c`, and the guard
 * matches them rather than merely requiring a dot, because a name git
 * rejects runs no push and the guard must not measure a repository for it.
 * The last dot separates the variable name, everything before it is the
 * section, and the part before the FIRST dot may hold only alphanumerics and
 * `-` (`x=y.foo` names the section `x`, which has no dot left, so git reports
 * "key does not contain a section"); the variable name must be alphanumeric
 * and `-`, and must start with a letter (`a.1` and `a-b.c_d` are invalid).
 * The value is optional: a bare name is a boolean setting, and git accepts it.
 *
 * Between the first and the last dot git rejects only a newline, so a quoted
 * subsection is a key git takes: `a."b c".d=x` reaches the subcommand while
 * `"a b".c=x` does not, because that quotes the SECTION. Each arm therefore
 * excludes only the delimiter it cannot contain — a bare word has no spaces
 * or quotes of its own, a quoted span ends at its own quote — so the
 * subsection is as wide as git's and the section and variable name are not.
 *
 * The subsection body excludes the dot as well as its delimiter. A dot there
 * is not a gap in the language: the last dot is the one the `\.` before the
 * variable name takes, so every earlier dot starts a new repetition and
 * `(?:\.[^.]*)*` accepts exactly what `(?:\.[^.]*\.)*` would. Leaving the dot
 * inside instead gives the repeat two ways to split a run of dots, and a key
 * like `a........1=x` then costs time exponential in the run length (28 dots
 * measured 1.1s per call, on a guard that runs for every bash command).
 */
const CONFIG_SECTION = String.raw`[A-Za-z0-9-]+`;
const CONFIG_VARIABLE = String.raw`[A-Za-z][A-Za-z0-9-]*`;
const CONFIG_KEY = String.raw`${CONFIG_SECTION}(?:\.[^\s;&|"'.]*)*\.${CONFIG_VARIABLE}`;
const CONFIG_KEY_SQ = String.raw`${CONFIG_SECTION}(?:\.[^'.\n]*)*\.${CONFIG_VARIABLE}`;
const CONFIG_KEY_DQ = String.raw`${CONFIG_SECTION}(?:\.[^".\n]*)*\.${CONFIG_VARIABLE}`;
const CONFIG_ARG = String.raw`(?:${CONFIG_KEY}(?:=[^\s;&|"']*)?|"${CONFIG_KEY_DQ}(?:=[^"]*)?"|'${CONFIG_KEY_SQ}(?:=[^']*)?')`;
const GIT_OPTION = String.raw`(?:--no-pager|--exec-path=[^\s;&|]*|-c[ \t]+${CONFIG_ARG}|--config-env=${CONFIG_KEY}=[^\s;&|]*)`;

/**
 * The options that name the repository directly. `--git-dir` and
 * `--work-tree` move the repository out from under the directory the command
 * runs in, exactly as `GIT_DIR=` and `GIT_WORK_TREE=` do, so a push behind
 * one is matched and then declined: the guard would otherwise measure the
 * repository in the cwd instead of the one the push names.
 *
 * Whether one is there is read from the matched command rather than from a
 * capture in the grammar: a capture inside a repeated group is reset by the
 * iteration that does not take it, so `git --git-dir=/x --no-pager push` lost
 * the option and the guard measured the repository in the cwd.
 */
const REPO_OPTION = String.raw`(?:--git-dir|--work-tree)(?:[ \t]+|=)${SHELL_WORD}`;
const REPO_OPTION_WORD = /(?:^|[ \t])--(?:git-dir|work-tree)(?=[ \t]|$|=)/;

/**
 * `-C` takes its path as a separate word. It is not a long option, so git
 * reads it with `strcmp(cmd, "-C")` in `git.c` and the attached spelling is
 * rejected before any subcommand runs: `git -C/repo push` stops with
 * "unknown option: -C/repo" (git 2.43 and current master alike). Matching
 * the attached form measured a repository that no push ever reached, so it
 * is left out of the grammar entirely.
 */
const C_PREFIX = String.raw`-C[ \t]+`;

/**
 * One option between the command word and the subcommand. Every element ends
 * in whitespace, so a word that is not an option (`push` itself) cannot be
 * swallowed by one.
 *
 * `-C` is not an option element: it names the directory the push runs in, so
 * the guard reads its path instead of ignoring it. It may sit before or after
 * the options.
 */
const GIT_OPTION_ELEMENT = String.raw`(?:${GIT_OPTION}|${REPO_OPTION})[ \t]+`;

/**
 * `nice` and `time` run the command they are given, and the guard cannot see
 * what that command resolves to: either may be a shell function or a program
 * from `PATH` that does something else entirely. A push behind one is matched
 * and then declined, with a notice, rather than measured against a repository
 * that may not be the one the push names.
 *
 * Only the options the two take are consumed (`nice -n 5`, `nice -5`,
 * `time -p`), and the `--` that ends their options — bash's `time` keyword
 * takes `--` too, and `time -- git push` really does run git. `time` is the
 * shell keyword, whose only option is `-p`: in `time -f fmt git push` the
 * shell runs `-f`, not git. Consuming any word instead read `nice echo git
 * push` as a push behind `nice`: `echo` is the command there, and `git push`
 * is its argument.
 *
 * GNU `nice` takes a signed integer adjustment and nothing else, through
 * `-n`, `--adjustment` and the legacy `-<adjustment>`. Every other spelling is
 * a failure that runs no command: `nice -n echo git push` stops with "invalid
 * adjustment", so a word there is the command (`nice +5 git push` runs `+5`)
 * and not an adjustment. The value is what makes that distinction, so the
 * grammar pins the value to an integer and both spellings of `--adjustment`.
 */
const NICE_ADJUSTMENT = String.raw`[+-]?[0-9]+`;
const NICE_SEP = String.raw`(?:=|[ \t]+)`;
const NICE_OPTIONS = String.raw`(?:[ \t]+(?:-n[ \t]*${NICE_ADJUSTMENT}|--adjustment${NICE_SEP}${NICE_ADJUSTMENT}|-[0-9]+))`;
const TIME_OPTIONS = String.raw`(?:[ \t]+(?:-p))`;
const NICE_TIME = String.raw`(?:nice(?:${NICE_OPTIONS})*|time(?:${TIME_OPTIONS})*)(?:[ \t]+--)?[ \t]+`;

/** The trailing `(?![\w-])` is not decoration: `\b` puts a boundary before the
 * `-` in `git push-pr-review`, a different (alias) command, not a push. The
 * command word is captured so the caller can find it even when a
 * redirection's target spells it out too (`>git git push`).
 *
 * A redirection may also stand between the command name and the word `push`:
 * bash reads a command's redirections before its arguments, so
 * `git 2>/dev/null push` runs `git push` with its stderr discarded. The
 * redirection's target is a word, so `git > push` redirects to a file named
 * `push` and runs git with no arguments — that is not a push, and the
 * grammar does not match it.
 *
 * The groups are read by index in `pushTargets`: 1 the `nice`/`time`
 * wrapper, 2 the `git` word, 3 and 4 the spelling of the first `-C` and its
 * path, 5 and 6 the spelling of a later `-C` and its path.
 *
 * The `-C` options may sit anywhere among the other options, so the second
 * one is read after the options that follow it: `git -C a -C b --no-pager -C
 * c push` is three `-C` options, and a grammar that expects them together
 * misses the push entirely. */
const GIT_PUSH = new RegExp(
  `${SEGMENT}(?:(?:${REDIRECTION})|(?:${WRAPPER}))*(${NICE_TIME})?(git)[ \\t]+(?:${GIT_OPTION_ELEMENT})*(?:(${C_PREFIX})(${SHELL_WORD})[ \\t]+)?(?:(?:${GIT_OPTION_ELEMENT})*(?:(${C_PREFIX})(${SHELL_WORD})[ \\t]+))*(?:${GIT_OPTION_ELEMENT})*(?:(?:${REDIRECTION}))*push(?![\\w-])`,
  "m",
);

/** True when the command contains a push this grammar claims to watch. */
export function looksLikeGitPush(command: string): boolean {
  // A push behind a quoted string, `bash -c`, `$(...)`, or a launcher this
  // grammar does not know (an absolute `/usr/bin/git`, `exec`, `nohup`,
  // `timeout`) is a known miss: the guard stays out of the way rather than
  // parsing a shell it cannot see. `__tests__/pr-size-guard.test.ts` lists
  // them, so adding one is a visible decision instead of silent drift.
  //
  // The match runs against the SYNTAX view, not the raw text: a quoted `;`, `(` or `{`
  // is TEXT, and reading it as a separator made `echo "; git push"` look like
  // a push that never happens. An escaped separator is text too: `echo foo\;
  // git push` prints `foo; git push` and runs no push, so the syntax view
  // blanks the escaped character as well.
  const { syntax } = maskQuotedOperators(command);
  return GIT_PUSH.test(syntax);
}

export type PushTarget = {
  /** Absolute directory this push's `git` runs in. */
  cwd: string;
  /**
   * False when the command sets the target repo in a way this grammar cannot
   * follow — a `GIT_DIR`/`GIT_WORK_TREE` prefix, or `cd -`. The guard's own git
   * calls do not inherit the command's environment, so measuring would inspect
   * the wrong repository; the caller must skip instead of trusting `cwd`.
   */
  confident: boolean;
  /**
   * The directories the answer was derived from: the `cd` targets the shell
   * had to enter for the push to run where it does. A `cd` that did not run
   * leaves the shell where it was, and every later relative name is then
   * resolved against the wrong directory. The guard checks each of these
   * before it measures, because a target that is not a directory cannot be a
   * directory the shell entered.
   */
  dependsOn: string[];
};

/** What the walk found: the target, and whether the shell's path is the
 * physical one — which `cd -P` sets, and which a relative name is then
 * resolved against. */
type Walk = PushTarget & { physical: boolean };

/**
 * A `cd` in command position, with the words that can precede it without
 * stopping it from running in the current shell. Verified against bash: all of
 * `command cd /a`, `builtin cd /a`, `! cd /a`, `FOO=1 cd /a` and `time cd /a`
 * leave the shell in `/a`. Words that cannot run a builtin, such as `nohup` and
 * `sudo`, are deliberately absent, and so is every word that only happens to
 * precede the text `cd` — `ls cd /a` and `echo cd /a` must not count.
 * A redirection may stand in front of the command word, the same way it may
 * stand in front of a push: bash reads a command's redirections before its
 * arguments, so `>/dev/null cd /a` really moves the shell to `/a`.
 * The command word may be quoted: `"cd" /a` builds the word `cd` and moves
 * the shell, so the guard follows it. Bash builds that word out of pieces
 * too: `c"d"`, `"c"d` and `""cd` are the word `cd`, so the guard decodes the
 * word and compares it. An escaped command word (`\cd`) builds the same
 * word, but the guard declines it: the text it reads is not the text the
 * shell runs.
 * The argument is optional because a bare `cd` is not a no-op: bash sends it to
 * `$HOME`, so `cd /a; cd; git push` pushes from home, not from /a.
 */
/** The pieces a shell word is built from. Bash concatenates them, so `c"d"`
 * builds the word `cd` — and that word is the builtin. */
const WORD_PIECE = String.raw`(?:[^"'\s;&|<>]+|"[^"]*"|'[^']*')`;

const CD_AT_LIST_START = new RegExp(
  String.raw`^[ \t]*((?:(?:${ASSIGNMENT}|!)[ \t]+|(?:command|builtin|time)(?:[ \t]+-[a-zA-Z-]+)*[ \t]+)*)` +
    String.raw`(?:${REDIRECTION})*` +
    String.raw`(${WORD_PIECE}+)(?:[ \t]+(--|-[LP]))?(?:[ \t]+("[^"]+"|'[^']+'|(?:\\.|[^\s;&|<>])+))?`,
);

/**
 * What may follow a `cd` and its argument: nothing, or only redirections. A
 * `cd` with a further word (`cd&>nohup cd /a`) is a usage error, so bash's `cd`
 * fails and the shell keeps its directory. Assuming success there would report
 * a confident directory the push never ran in.
 */
const CD_TRAILER_ONLY_REDIRECTIONS =
  /^(?:[ \t]*(?:[0-9]*(?:&>>?|<<?-?|>>?)|>&|<&)[ \t]*[^\s;|]+)*[ \t]*$/;

/**
 * Join two path pieces WITHOUT normalizing them.
 *
 * This is the `git -C` rule, not the `cd` rule. Git enters the directory with
 * `chdir(2)`, which the kernel applies component by component: with `link` a
 * symlink to `/x`, `git -C link/../other` enters `/other`, because the kernel
 * follows `link` to `/x` and then takes `/x`'s parent. A lexical fold would
 * name `<base>/other` — a directory the push never touches. Keeping the text
 * as written lets the one authority that resolves paths — the filesystem —
 * do it, and the guard's own directory check and its own `git` call then
 * agree with the push.
 *
 * A `cd` destination is the other rule: the shell resolves it LOGICALLY, by
 * folding `..` against the path it keeps, so `cd link/../other` lands in
 * `<base>/other`. That fold is `resolve` below.
 */
function joinPath(base: string, rest: string): string {
  if (rest === "") return base;
  return base.endsWith("/") ? `${base}${rest}` : `${base}/${rest}`;
}

/**
 * The directory a push runs in, by replaying the shell's cwd rules.
 *
 * The command up to the push is a sequence of command *lists* separated by
 * `;`, `&&`, `||`, newline, or a backgrounding `&`. Inside one list, `|` starts
 * a pipeline: every stage runs in its own subshell, so a `cd` there never
 * reaches the main shell. A list that is backgrounded (`&`) is likewise a
 * subshell. Only a `cd` that is the whole command of a non-pipelined,
 * non-backgrounded list changes the cwd later commands inherit.
 *
 * Walking left to right (rather than slicing at the last boundary) is what
 * makes `cd /a && echo hi | git push` resolve to /a — the `cd` runs in the
 * current shell, then the pipeline inherits it — while `cd /a | cat; git push`
 * stays at the session cwd, because that `cd` is a pipeline stage.
 *
 * One premise this walk cannot verify: a `cd` that is syntactically valid is
 * assumed to succeed. When that premise is wrong the directory does not exist,
 * so the guard's own git call there fails and the operator gets a notice — but
 * only while the failing directory is the last one applied. A later `cd`
 * supersedes it, and the later directory can exist, so `cd /typo && cd /tmp`
 * would name /tmp while bash stayed in the session directory. A `cd` behind
 * `&&` or `||` is the sharper case: it runs only when the gate allows it, and
 * the gate is the previous list's exit status — assumed here, not observed.
 * The chain is still followed, because that is the directory the push runs in
 * when the gate does allow it, but the answer is marked uncertain: only a
 * push that is itself gated by the same chain proves the `cd` ran.
 */
function cwdAt(
  command: string,
  masked: string,
  locatedAt: readonly boolean[],
  end: number,
  startCwd: string,
): Walk {
  let base = startCwd;
  let relative = "";
  // Subshells, substitutions and compound commands can move the cwd in ways a
  // list walk cannot replay: `( cd /a && git push )` pushes from /a, and
  // `{ cd /a; }; git push` and `if …; then cd /a; fi; git push` do too, because
  // those bodies run in the current shell. Rather than report the session repo
  // as if it were the answer, mark the target unknown. Matched against the mask,
  // so punctuation that is only text inside quotes is not mistaken for syntax.
  let confident = !UNTRACKABLE_CWD.test(masked.slice(0, end));

  let listStart = 0;
  let hasPipe = false;
  // Set by the separator that introduced the list being applied. The two
  // conditionals are not interchangeable: a list after `&&` runs when the
  // previous command SUCCEEDED, one after `||` runs when it FAILED.
  let conditional: "always" | "and" | "or" = "always";
  // Whether the previous list is a `cd` this walk applied, and what it exited
  // with. That is the only left-hand side whose status can be inferred, so it is
  // the only one that makes a following `&&`/`||` followable.
  let previousSucceeded: boolean | undefined;
  // The `&&`/`||` chain a `cd` belongs to. A chain starts at a `cd` that is
  // not itself gated; a `cd` behind `&&` or `||` joins the chain it was gated
  // against. The chain matters because a gated `cd` may never run at all.
  let chainId = 0;
  // The chains whose gated `cd` may never have run. One slot was not enough:
  // a later chain overwrote the earlier chain's uncertainty, and the push's
  // own gate then cleared the lot — so a `cd` that never ran stayed in the
  // answer with the push's confidence.
  const uncertainChains = new Set<number>();
  // Whether the shell's directory is the physical path of the last `cd`, which
  // `cd -P` sets. A relative name is then resolved against that physical
  // path, which this walk cannot derive from the text.
  let physical = false;
  // The directories the answer was derived from: the `cd` targets the final
  // path depends on. A `cd` that did not run leaves the shell where it was,
  // and every later relative name is then resolved against the wrong
  // directory, so the guard checks each of these before it measures.
  const dependsOn: string[] = [];
  // Whether the AND-OR list being walked applied a `cd`. `&` backgrounds the
  // whole AND-OR list, not just its last command, so such a `cd` runs in a
  // subshell. The `cd` has already been folded into `base` by the `&&`/`||`
  // that preceded it, and folding a directory back out is not safe, so the
  // walk withdraws its confidence instead.
  let appliedInAndOrList = false;

  const applyList = (listEnd: number, backgrounded: boolean): void => {
    const list = command.slice(listStart, listEnd);
    let applied = false;
    let succeeded: boolean | undefined;
    if (!hasPipe && !backgrounded) {
      // The cd is located in the mask, then re-read from the command so a quoted
      // path keeps its real characters. Both strings are index-aligned.
      const inMasked = CD_AT_LIST_START.exec(masked.slice(listStart, listEnd));
      const cd = inMasked ? CD_AT_LIST_START.exec(list) : null;
      if (inMasked && !cd) confident = false;
      // The command word may be spelled with quotes: bash builds `cd` out of
      // `c"d"`, `"cd"` and `$'cd'` too. The word is decoded and compared, so
      // a list that starts with another command is left alone — and a word
      // the guard cannot read (`$'c\x64'`) declines rather than guesses.
      const cdWord = cd ? decodeShellWord(cd[2] ?? "") : undefined;
      if (cdWord && !cdWord.readable) confident = false;
      const isCd = cd !== null && cdWord?.readable === true && cdWord.value === "cd";
      if (cd && isCd) {
        // The mask and the command are index-aligned only where the mask did not
        // consume a backslash or an ANSI-C quote differently from the text. A
        // `cd` whose leading words came out of one of those spans is not
        // reliably a `cd` the shell runs, so decline rather than trust the
        // match. Only the words before the argument are checked: a quoted
        // argument is a real argument either way.
        const operand = cd[4];
        const words = cd[0].length - (operand?.length ?? 0);
        for (let k = cd.index; k < cd.index + words; k++) {
          if (!locatedAt[listStart + k]) confident = false;
        }
        const quoted = operand !== undefined && /^["']/.test(operand);
        // Bash expands a leading `~` only when it is neither quoted nor
        // escaped: `cd ~` goes home, `cd '~'` and `cd \~` name a literal `~`
        // directory. A bare `cd` goes home too.
        const expandsTilde =
          operand === undefined || (!quoted && tildeExpands(operand));
        let arg: string;
        if (operand === undefined) arg = "~";
        else if (quoted) arg = unquote(operand);
        else arg = unescapeWord(operand);
        // `!` inverts the status, so `! cd /a && cd /b` never runs the second
        // `cd` while `! cd /a || cd /b` does.
        const negated = ((cd[1] ?? "").match(/(?:^|[ \t])!/g) ?? []).length % 2 === 1;
        // `|| cd` runs only when the previous command failed, `&& cd` only when
        // it succeeded. The only status this walk knows is the one it assumed
        // for a `cd`, so a gated `cd` is followed for the best-effort chain —
        // but the directory it names is not certain, because the gate may
        // have gone the other way.
        const runsHere =
          conditional === "always" ||
          (conditional === "and" && previousSucceeded === true) ||
          (conditional === "or" && previousSucceeded === false);
        if (!runsHere) {
          confident = false;
        } else if (
          // A quoted argument followed directly by a word character is one
          // word to bash: `cd "/b"2>&1` is `cd /b2`, which fails.
          (/^["']/.test(operand ?? "") && /^[A-Za-z0-9_.-]/.test(list.slice(cd[0].length))) ||
          !CD_TRAILER_ONLY_REDIRECTIONS.test(list.slice(cd[0].length))
        ) {
          // Extra words make bash's `cd` fail, leaving the cwd untouched.
          confident = false;
        } else if (arg.startsWith("-") && cd[3] !== "--") {
          // A leading dash is an option to bash's `cd` unless preceded by `--`.
          // An invalid option (`cd -other`) or OLDPWD (`cd -`) fails or moves
          // the shell to an unobservable directory, leaving the target uncertain.
          confident = false;
        } else if (/[$`]/.test(arg) || /^~[^/]/.test(arg) || /["']/.test(arg)) {
          // An expansion (`$PWD/../a`), another user's home (`~root`), or a word
          // that mixed quoting with bare characters (`cd /r/"a"2>/dev/null`) is
          // resolved by the shell that runs the push, not here: `$PWD/../a` is /a
          // and the second is /r/a2, while the literal text names a directory that
          // does not exist. A quote surviving `unquote` signals that mixed case.
          confident = false;
        } else {
          // `cd -P` resolves symlinks physically, so the shell's directory is
          // the physical path of the target, and a relative name is resolved
          // against that path. This walk is lexical and cannot derive it.
          const physicalCd = cd[3] === "-P";
          // Quoting suppresses tilde expansion: `cd '~'` names a literal
          // `~` directory under the cwd, not $HOME.
          const segment = expandsTilde ? expandHome(arg) : arg;
          // A tilde the guard cannot expand names a directory the shell
          // resolves and this walk cannot: `~user`, `~+`, `~-`, or `~` with no
          // HOME. The push is then left alone.
          if (expandsTilde && segment === arg) confident = false;
          if (isAbsolute(segment)) {
            // The shell resolves a `cd` destination logically: it folds `..`
            // against the path it keeps, so `cd /a/link/../b` lands in `/a/b`
            // even when `link` is a symlink to `/x`. The fold is the shell's
            // own, and the directory it names is the one the shell enters.
            //
            // `cd -P` resolves PHYSICALLY: the kernel follows the symlinks
            // first and takes the parent of the resolved directory, so
            // `cd -P /a/link/../b` lands in `/x/..` and not in `/a/b`. That
            // is the `git -C` rule — the path as written — so the text is
            // kept and the filesystem resolves it.
            base = physicalCd ? segment : resolve(segment);
            relative = "";
            // The new directory does not depend on the ones before it, so
            // their uncertainty is moot and their targets are not part of the
            // answer -- unless this `cd` only runs when an earlier one
            // succeeded. Then the earlier target is part of what the answer
            // depends on: when it is not there, this `cd` never ran and the
            // shell stayed where it was. A relative `cd` after it records the
            // resolved path instead, and that path is only there when the
            // earlier one was.
            uncertainChains.clear();
            if (conditional === "always") dependsOn.length = 0;
            dependsOn.push(base);
          } else {
            // A relative name is resolved against the shell's directory, which
            // `cd -P` made physical, and `cd -P` resolves its own relative
            // name physically as well. Neither path is in the text.
            if (physical || physicalCd) confident = false;
            // A relative name is resolved through `CDPATH` when it is set and
            // does not start with `./` or `../`, so the directory the shell
            // moves to is not the one this walk would pick. A glob in the name
            // is expanded by the shell too, and names whatever matched —
            // neither is knowable from the text.
            if (
              (cdpathIsSet() ||
                CDPATH_ASSIGNED.test(command.slice(0, listStart)) ||
                CDPATH_ASSIGNED.test(cd[1] ?? "")) &&
              !segment.startsWith("./") &&
              !segment.startsWith("../")
            ) {
              confident = false;
            }
            if (hasUnquotedGlob(operand ?? "")) confident = false;
            // The first relative name after the last absolute `cd` is the
            // directory the relative chain is built on. A later one is a
            // prefix of the final path, which the guard checks anyway, and
            // resolving every one of them would make a deep chain quadratic.
            if (relative === "") dependsOn.push(resolve(base, segment));
            relative = relative ? `${relative}/${segment}` : segment;
          }
          // A logical `cd` puts the shell back on a path the text spells out;
          // only `-P` leaves it on a physical one.
          physical = physicalCd;
          succeeded = !negated;
          applied = true;
          if (conditional === "always") {
            chainId += 1;
          } else if (previousSucceeded !== undefined) {
            // The `cd` ran only because the gate let it through, and that gate
            // is an assumed status: the `cd` may never have run at all.
            uncertainChains.add(chainId);
          }
        }
      }
    }
    // A list whose status the shell fixes is known without running it:
    // `false && git push` never pushes, and measuring it would report a
    // push that did not happen.
    if (succeeded === undefined) succeeded = fixedStatus(list);
    previousSucceeded = succeeded;
    appliedInAndOrList ||= applied;
  };

  for (let i = 0; i < end; i++) {
    const ch = masked[i]!;
    // A backslash-hidden character is still raw in the mask, so those positions
    // have to be skipped here: `echo a\; cd /b` prints `a; cd /b` and runs no
    // `cd`. Line continuation is the sharper case -- a backslash ending a line
    // joins it to the next, which turns a following `cd /b` into an argument of
    // the line above; the push then runs where that line left the shell, and
    // reading the newline as a separator reported /b.
    if (!locatedAt[i]) continue;
    if (ch === "|") {
      if (masked[i + 1] === "|") {
        applyList(i, false);
        i += 1;
        listStart = i + 1;
        hasPipe = false;
        conditional = "or";
      } else {
        // Pipeline separator: later `cd`s in this list are subshell-bound. `|&`
        // is one operator, so its `&` must not be read as backgrounding.
        if (masked[i + 1] === "&") i += 1;
        hasPipe = true;
      }
      continue;
    }
    if (ch === "&") {
      if (masked[i + 1] === "&") {
        applyList(i, false);
        i += 1;
        listStart = i + 1;
        hasPipe = false;
        conditional = "and";
        continue;
      }
      // A redirection `&` does not start a subshell, so the list's `cd` still
      // reaches the main shell.
      if (isRedirectionAmp(masked, i)) continue;
      // `&` backgrounds the list that just ended, so a `cd` in it cannot persist.
      if (appliedInAndOrList) confident = false;
      applyList(i, true);
      listStart = i + 1;
      hasPipe = false;
      conditional = "always";
      appliedInAndOrList = false;
      continue;
    }
    if (ch === ";" || ch === "\n") {
      applyList(i, false);
      listStart = i + 1;
      hasPipe = false;
      conditional = "always";
      appliedInAndOrList = false;
    }
  }

  // The push sits in the tail list, which no separator ever closed, so its own
  // `cd` needs no handling here. A `cd` cannot precede the push inside that
  // list: `cd /a git push` is `cd` with extra words, which fails and leaves the
  // cwd untouched; a `cd` in an earlier list has already been folded in by
  // `applyList`. Repository overrides are checked in `pushTargets`, which also
  // covers the `git -C` shortcut.
  //
  // What the tail does need is its gate. A tail gated by `&&`/`||` whose gate
  // this walk resolved to a status that *skips* the push only runs if that
  // `cd`'s assumed success was wrong -- and in that world the push ran in the
  // directory from *before* the `cd`, which the walk has already overwritten.
  if (
    (conditional === "and" && previousSucceeded === false) ||
    (conditional === "or" && previousSucceeded === true)
  ) {
    confident = false;
  }
  // A `cd` that ran only because a gate let it through may never have run: the
  // gate was an assumed status. The push's own `&&` gate proves the chain it
  // is linked to ran -- the push ran, so the `cd` before it ran and succeeded,
  // and through the chain that proves every `cd` the chain gated. A push
  // outside that chain proves nothing about it, so the directory it would run
  // in stays uncertain. Every uncertain chain counts: one slot let a later
  // chain clear an earlier chain's doubt.
  if (conditional === "and" && previousSucceeded !== undefined) {
    uncertainChains.delete(chainId);
  }
  if (uncertainChains.size > 0) confident = false;

  // A physical `cd` leaves the shell on a path the text spells out only
  // physically: the kernel resolves it, and a lexical fold would name a
  // directory the shell never entered.
  const finalCwd = physical
    ? relative
      ? joinPath(base, relative)
      : base
    : resolve(base, relative);
  return { cwd: finalCwd, confident, physical, dependsOn };
}

/**
 * `&` is not always the background operator. `&>file` and `&>>file` are bash
 * redirections, and `2>&1` / `<&3` are file-descriptor duplications. None of
 * them start a subshell, so a `cd` in that list still reaches the main shell —
 * treating them as backgrounding drops the `cd` and measures the wrong repo.
 */
function isRedirectionAmp(command: string, i: number): boolean {
  return command[i + 1] === ">" || command[i - 1] === ">" || command[i - 1] === "<";
}

/**
 * The next word of the command, and the text bash builds from it. A quoted
 * word is literal; a bare word ends at the first separator.
 */
function readWord(command: string, at: number): { value: string; end: number } | undefined {
  if (at >= command.length) return undefined;
  const ch = command[at]!;
  if (ch === "'" || ch === '"') {
    const end = command.indexOf(ch, at + 1);
    if (end === -1) return undefined;
    return { value: command.slice(at + 1, end), end: end + 1 };
  }
  let end = at;
  while (end < command.length && !/[\s;&|<>]/.test(command[end]!)) end += 1;
  if (end === at) return undefined;
  return { value: command.slice(at, end), end };
}

/**
 * The bodies of the heredocs in the command: the text bash reads after the
 * command's own line, up to the delimiter line. The operators are found in
 * the view with the quoted spans blanked, so a `<<` inside a string is not an
 * operator. A heredoc without a delimiter line runs to the end of the input
 * and the command fails, so the rest of the command is body too.
 */
function heredocBodies(command: string, code: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let searchFrom = 0;
  for (;;) {
    const at = code.indexOf("<<", searchFrom);
    if (at === -1) break;
    searchFrom = at + 2;
    // A here-string (`<<<`) has no body.
    if (code.startsWith("<<<", at)) {
      searchFrom = at + 3;
      continue;
    }
    const stripTabs = code[at + 2] === "-";
    let cursor = at + 2 + (stripTabs ? 1 : 0);
    while (cursor < command.length && /[ \t]/.test(command[cursor]!)) cursor += 1;
    const delimiter = readWord(command, cursor);
    if (!delimiter || delimiter.value === "") continue;
    const lineEnd = command.indexOf("\n", cursor);
    if (lineEnd === -1) continue;
    let lineStart = lineEnd + 1;
    for (;;) {
      const end = command.indexOf("\n", lineStart);
      const stop = end === -1 ? command.length : end;
      const line = command.slice(lineStart, stop);
      const candidate = stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === delimiter.value) {
        ranges.push([lineEnd + 1, stop]);
        searchFrom = stop;
        break;
      }
      if (end === -1) {
        ranges.push([lineEnd + 1, command.length]);
        searchFrom = command.length;
        break;
      }
      lineStart = end + 1;
    }
  }
  return ranges;
}

/**
 * The command with operator characters inside quotes blanked to `_`, so the list
 * scan cannot split on a `;` or `&` that is only text: `echo "; cd /b"` moves no
 * shell anywhere, and reading its `;` as a separator reported /b as the push's
 * directory. Lengths are preserved, so an index in the mask indexes the command
 * too — structure comes from the mask, paths from the command.
 *
 * The second half of the result says, per character, whether that position may
 * be read as written: `true` for a bare character, for a quote, for the quote
 * that closes a span, and for every character of a plain quoted span, which
 * keeps each one at its own index. It is `false` for the character an escape
 * consumes — and for both halves of an escape inside a double quote or a
 * `$'…'` — and for every other character inside a `$'…'` body, whose spelling
 * may be reinterpreted rather than read. That is a different question from
 * "what text does bash end up with": a top-level `\x` keeps the backslash and
 * marks only the `x` false. The list scan skips the `false` positions, so an
 * escaped `;` cannot split a list; the `cd` matcher refuses a leading word that
 * runs through one.
 */
function maskQuotedOperators(command: string): {
  masked: string;
  located: boolean[];
  unquoted: string;
  syntax: string;
} {
  const blank = (ch: string): string =>
    ch === ";" || ch === "&" || ch === "|" || ch === "<" ||
    ch === ">" || ch === "\n" || ch === "(" || ch === "{" || ch === ")"
      ? "_"
      : ch;
  let out = "";
  // The command's code with every quoted span and every comment blanked out.
  // A quoted span is a word the shell builds, not syntax it reads:
  // `echo "GIT_DIR=/x"` sets nothing, so a repository override has to be told
  // apart from a string that only mentions one.
  let code = "";
  let located: boolean[] = [];
  let quote: string | null = null;
  let ansiC = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        ansiC = false;
        out += ch;
        code += " ";
        located.push(true);
      } else if (ch === "\\" && (quote === '"' || ansiC)) {
        // A backslash escapes the next character, so an escaped quote does not
        // close the string.
        out += ch + (command[i + 1] ?? "");
        code += "  ";
        located.push(false, false);
        i += 1;
      } else if (ansiC) {
        // Inside `$'…'` a backslash escape is still live: `$'x\\';` has no
        // separator, because the `;` it contains is escaped.
        if (ch === "\\") {
          out += ch + (command[i + 1] ?? "");
          code += "  ";
          located.push(false, false);
          i += 1;
        } else {
          out += blank(ch);
          code += " ";
          located.push(false);
        }
      } else {
        out += blank(ch);
        code += " ";
        // A plain quoted span keeps every character at its own index and the
        // command keeps the real text, so a leading word that runs through one
        // is still the word the shell reads. Only escapes (handled above) and
        // `$'…'` (handled above) diverge from the text.
        located.push(true);
      }
      continue;
    }
    if (ch === "\\") {
      // A backslash itself is escaped and stays in the word; the character it
      // escapes is too. Both are word characters, so neither is an operator.
      out += ch + (command[i + 1] ?? "");
      code += ch + (command[i + 1] ?? "");
      located.push(true, false);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      ansiC = ch === "'" && command[i - 1] === "$";
      out += ch;
      code += " ";
      located.push(true);
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]!))) {
      // A `#` that starts a word begins a comment: the rest of the line is
      // text the shell never reads, so a `git push` behind it is not a push.
      // The characters are blanked in place, so every index still lines up
      // with the command.
      let j = i;
      while (j < command.length && command[j] !== "\n") {
        out += "_";
        code += " ";
        located.push(false);
        j += 1;
      }
      i = j - 1;
      continue;
    }
    out += ch;
    code += ch;
    located.push(true);
  }
  // A heredoc body is text bash reads, not code it runs: a `git push` inside
  // one is not a push, and a `cd` inside one moves no directory. The body is
  // blanked out of every view before the grammar sees it.
  for (const [start, end] of heredocBodies(command, code)) {
    out = out.slice(0, start) + "_".repeat(end - start) + out.slice(end);
    code = code.slice(0, start) + " ".repeat(end - start) + code.slice(end);
    located = [
      ...located.slice(0, start),
      ...new Array<boolean>(end - start).fill(false),
      ...located.slice(end),
    ];
  }
  // The syntax view is the mask with every position the shell does not read as
  // syntax blanked to `_`: the escaped character of a `\;` is text, so
  // `echo foo\; git push` is one command, not two. The mask keeps the raw text
  // (the paths come from there); this view is what a separator may be read
  // from. Lengths are preserved, so an index in it indexes the command too.
  let syntax = "";
  for (let i = 0; i < out.length; i++) syntax += located[i] ? out[i]! : "_";
  return { masked: out, located, unquoted: code, syntax };
}

/** A redirection that may stand between a command prefix and the `eval` it
 * runs: bash reads a command's redirections before its arguments, so
 * `command >/dev/null eval '…'` runs the builtin with its output redirected.
 * The target is a word, so `> eval` redirects to a file named `eval` and runs
 * no builtin — the prefix then reaches no `eval`. */
const EVAL_REDIRECTION = String.raw`(?:(?:[0-9]+|&)?(?:>>|<<-?|<<<|>|<|>&|<&|\|\|)[ \t]*(?:"[^"]*"|'[^']*'|[^\s;&|])+)`;

/** The words that can precede a shell builtin and still run it in the current
 * shell: `command`, `time`, `builtin`, an assignment, and `!`. The first
 * three take options, and an option form still reaches the builtin:
 * `command -p eval`, `command -- eval` and `time -p eval` run it. `builtin`
 * runs a builtin, and `eval` is one, so `builtin eval` runs it too — the
 * earlier claim that it failed was wrong. `env` and `sudo` run a program
 * rather than the builtin — `env eval` fails outright, because `eval` is not a
 * program — so only the words that reach the builtin are listed. `time` is the
 * one whose option takes an argument (`time -o file eval`), so its options may
 * be followed by a word; the word may not be the builtin itself. A redirection
 * may stand between the prefix and the builtin, because bash reads it there.
 *
 * `builtinWord` names the builtin the prefix may precede, so the same shape
 * serves `eval` and `source`: both run in the current shell, and the script
 * either of them reads may move it. */
const builtinPrefix = (builtinWord: string): string =>
	String.raw`(?:(?:${ASSIGNMENT})|!|(?:(?:command|builtin)(?:[ \t]+(?:--|-[a-zA-Z-]+))*(?:[ \t]*${EVAL_REDIRECTION})*|(?:time)(?:[ \t]+(?:--|-[a-zA-Z-]+))*(?:[ \t]+(?!${builtinWord})[^\s;&|]+)?(?:[ \t]*${EVAL_REDIRECTION})*))[ \t]+`;

/** The spellings of the `source` builtin and of the `.` builtin. */
const SOURCE_BUILTIN = String.raw`source|["']source["']|\.|["']\.["']`;

/**
 * Syntax whose `cd` placement this walker cannot replay: subshells and
 * substitutions (their `cd` is isolated, or nested where we do not look), and
 * compound commands whose body runs in the current shell but does not start the
 * list (`{ …; }`, `if …; then`, `for …; do`). A bare `{` only counts as a group
 * when a separator precedes it, so `${VAR}` is not misread.
 *
 * A heredoc body is text, and the walker blanks it out, so a `cd` in it moves
 * no shell and a `git push` in it is not a push. A command with a heredoc
 * still declines, because that reading is a model of the shell: a form the
 * model does not know must not move the shell either.
 */
const UNTRACKABLE_CWD = new RegExp(
  String.raw`\r|[()]|(?:^|[\s;&|])\{|<<|${LIST_START}(?:if|then|elif|else|fi|while|until|do|done|for|case|esac|pushd|popd|(?:${builtinPrefix("eval\\b")})*eval)\b|${LIST_START}(?:${builtinPrefix(SOURCE_BUILTIN)})*(?:${SOURCE_BUILTIN})(?=[ \t]|$)`,
);

/**
 * Any of these names the repository directly, and beats both the cwd and
 * `git -C` — verified: `GIT_DIR=/x/.git git -C /tmp rev-parse --git-dir`
 * answers `/x/.git`. Scanning the whole prefix rather than only the push's own
 * list also catches `export GIT_DIR=…` and `env GIT_DIR=…`, which the guard's
 * own git calls never inherit.
 */
const REPO_OVERRIDE_NAMES =
  "GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES";

/** The words that hand an assignment to the command they run. */
const REPO_OVERRIDE_CARRIERS = new Set([
  "export",
  "env",
  "command",
  "sudo",
  "nohup",
  "time",
  "builtin",
  "eval",
  "!",
]);

/**
 * Whether the prefix sets a repository variable. The name has to be in an
 * ASSIGNMENT position: `GIT_DIR=/x git push`, `export GIT_DIR=/x` and
 * `env GIT_DIR=/x git push` set it, while `echo GIT_DIR=/x` only prints the
 * text. Reading that as an override made the guard decline a push it could
 * have measured.
 */
function hasRepoOverride(code: string): boolean {
  const pattern = new RegExp(`\\b(${REPO_OVERRIDE_NAMES})=`, "g");
  for (const match of code.matchAll(pattern)) {
    const before = code.slice(0, match.index!);
    const segStart = Math.max(
      before.lastIndexOf(";"),
      before.lastIndexOf("&"),
      before.lastIndexOf("|"),
      before.lastIndexOf("("),
      before.lastIndexOf("{"),
      before.lastIndexOf("}"),
      before.lastIndexOf("\n"),
    );
    const segment = before.slice(segStart + 1).trim();
    if (segment === "") return true;
    const words = segment.split(/[ \t]+/).filter(Boolean);
    if (words.length === 0) return true;
    let isPrefix = true;
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (REPO_OVERRIDE_CARRIERS.has(w)) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue;
      if (w.startsWith("-")) continue;
      const prev = words[i - 1];
      if (prev && prev.startsWith("-") && !prev.startsWith("--")) continue;
      if (prev && ["--user", "--group", "-u", "-g"].includes(prev)) continue;
      isPrefix = false;
      break;
    }
    if (isPrefix) return true;
  }
  return false;
}

/**
 * Every push in the command, each with the cwd it would run in. A command can
 * carry more than one push (`git push; cd /big && git push`), and missing the
 * second would let it slip past unchecked.
 */
export function pushTargets(command: string, cwd: string): PushTarget[] {
  const targets: PushTarget[] = [];
  const { masked, located, unquoted, syntax } = maskQuotedOperators(command);
  // The push is located in the SYNTAX view, so a quoted `;` or `(` cannot act
  // as a separator, and neither can an escaped one: the syntax view blanks
  // every character the shell reads as text. The `-C` path is then read from
  // the RAW command at the same offsets, because the mask blanks characters
  // that are text inside quotes and the path the shell builds is the raw text.
  for (const push of syntax.matchAll(new RegExp(GIT_PUSH.source, "gmd"))) {
    const pushStart =
      push.indices?.[2]?.[0] ??
      push.index! + push[0].search(/(?<![\w=-])git(?=\s)/);
    const inList = cwdAt(command, masked, located, pushStart, cwd);
    // `git -C <path> push` targets that repo, so it wins over any `cd`. A
    // relative path is relative to the directory the push runs in, not to the
    // session: `cd /a && git -C ../b push` pushes in /b's sibling of /a.
    // The path is a word of its own, so a leading `~` is expanded by the
    // shell, while `git -C '~/x'` names a literal `~` directory.
    const rawC = push.indices?.[4]
      ? command.slice(push.indices[4][0], push.indices[4][1])
      : undefined;
    // A second `-C` is more than the guard can place: git reads the options
    // left to right, and each relative path is relative to the directory the
    // previous one entered. The push is matched and then declined rather than
    // measured against a path the guard guessed.
    if (push.indices?.[5] !== undefined) {
      targets.push({ cwd: inList.cwd, confident: false, dependsOn: inList.dependsOn });
      continue;
    }
    const bare = rawC === undefined ? undefined : unquote(rawC);
    // A quote surviving `unquote` means the argument mixed quoting with bare
    // characters (`git -C /r/"a"2`); the word bash builds is not the text here.
    let cPath: string | undefined;
    if (bare === undefined || /["']/.test(bare)) {
      cPath = undefined;
    } else if (/^["']/.test(rawC!)) {
      // Quoted: the shell builds the word from the text as written, and a
      // quoted `~` is a literal name.
      cPath = bare;
    } else if (tildeExpands(bare)) {
      const word = unescapeWord(bare);
      const expanded = expandHome(word);
      // `~user`, `~+` and `~-` name a directory this guard cannot resolve:
      // another user's home, the previous directory, the working directory.
      // `~` without a HOME to expand is the same case. The shell resolves all
      // of them, so the path the guard would measure is not the path the push
      // names, and the push has to be left alone.
      cPath = expanded === word ? undefined : expanded;
    } else {
      cPath = unescapeWord(bare);
    }
    // An expansion names a repository this walk cannot resolve either.
    // A quoted span is a word, not syntax: `echo "GIT_DIR=/x"` sets nothing,
    // so only the code outside quotes can name a repository.
    const override = hasRepoOverride(unquoted.slice(0, pushStart));
    const expanded = rawC !== undefined && /[$`]/.test(rawC);
    // No `-C` at all leaves the walk intact; a `-C` that resolved relative to the
    // directory the push runs in inherits that directory's confidence; an absolute
    // one is confident by itself; one that produced no path at all (mixed quoting)
    // is unknowable and must not ride on the walk's confidence.
    let resolved: PushTarget;
    if (rawC === undefined) {
      resolved = inList;
    } else if (cPath === undefined) {
      resolved = { cwd: inList.cwd, confident: false, dependsOn: inList.dependsOn };
    } else if (isAbsolute(cPath)) {
      resolved = { cwd: cPath, confident: true, dependsOn: [] };
    } else {
      resolved = {
        cwd: joinPath(inList.cwd, cPath),
        // A relative `-C` is resolved against the directory the push
        // runs in, which `cd -P` made physical.
        confident: inList.confident && !inList.physical,
        dependsOn: inList.dependsOn,
      };
    }
    // A glob in the path is expanded by the shell, so the directory the push
    // names is whichever entry matched — not the text the guard can see.
    const globbed = rawC !== undefined && hasUnquotedGlob(rawC);
    // A `--git-dir`/`--work-tree` option names the repository directly, the
    // same way `GIT_DIR=` does: the directory the command runs in is not the
    // repository the push reaches. The push is matched and then declined,
    // with a notice, instead of being measured against the wrong repository.
    const repoOption = REPO_OPTION_WORD.test(push[0]);
    // `nice`/`time` may be a function or a program from `PATH`, so what they
    // run is not knowable from the command. The push is matched and declined.
    const wrapped = push.indices?.[1] !== undefined;
    targets.push({
      cwd: resolved.cwd,
      confident:
        resolved.confident && !override && !expanded && !globbed && !repoOption && !wrapped,
      dependsOn: resolved.dependsOn,
    });
  }
  return targets;
}

/**
 * The arguments each push in `command` carries, in the same order and count
 * as `pushTargets` returns targets. `pushTargets` answers *where* a push
 * runs; this answers *what* it sends, which a caller reproducing the push
 * (a `git push --dry-run`) needs and the target grammar deliberately does
 * not carry.
 *
 * The argument text runs from the end of the `push` keyword to the next
 * unquoted command separator, read in the syntax view so a quoted or escaped
 * `;` does not end it early. A redirection (`>log`, `2>&1`) is not an
 * argument and cannot be split into one, so a push carrying one is `null`:
 * the caller declines it rather than guessing at git's argv. A command
 * substitution, backtick, unquoted expansion (`$VAR`, `${VAR}`), or glob in
 * the argument span is also `null`: the shell rewrites those words before
 * git sees them, so the dry run would measure a different push. Git global
 * options before `push` (`-c`, `--config-env`, `--exec-path`) that can
 * change the remote or refspec are likewise `null`. Everything else —
 * flags, a remote, refspecs, quotes, escapes — is tokenized as written and
 * handed to git verbatim. Nothing here executes the arguments, so
 * reproducing them cannot run anything the push itself would not.
 */
export function pushArguments(command: string): Array<string[] | null> {
  const { syntax } = maskQuotedOperators(command);
  const out: Array<string[] | null> = [];
  for (const push of syntax.matchAll(new RegExp(GIT_PUSH.source, "gmd"))) {
    // Git global options before the `push` subcommand can change which remote
    // or refspec the push uses (`-c remote.pushDefault=…`, `--config-env`,
    // `--exec-path`). The dry run reproduces only the arguments after `push`,
    // so a push carrying one of these is measured against a different push
    // than the one the shell sends. Decline it.
    const prePush = push[0].slice(0, push[0].lastIndexOf("push"));
    if (/(?:^|[ \t])(?:-c|--config-env|--exec-path)(?=[ \t=]|$)/.test(prePush)) {
      out.push(null);
      continue;
    }
    const end = push.index! + push[0].length;
    // Scan for the next unquoted command separator, respecting shell
    // substitutions so a `;` inside `$(...)` or backticks does not end the
    // argument span early. An unclosed substitution is treated as running to
    // end of line: the push is malformed and git will reject it, so the
    // guard stays silent either way.
    let stop = end;
    let depth = 0;
    let inSubst = false;
    while (stop < syntax.length) {
      const ch = syntax[stop]!;
      if (inSubst) {
        if (ch === "`") {
          inSubst = false;
        } else if (ch === "(") {
          depth += 1;
        } else if (ch === ")") {
          if (depth === 0) inSubst = false;
          else depth -= 1;
        }
        stop += 1;
        continue;
      }
      if (ch === "`") {
        inSubst = true;
        stop += 1;
        continue;
      }
      if (ch === "$" && syntax[stop + 1] === "(") {
        inSubst = true;
        depth = 0;
        stop += 2;
        continue;
      }
      if (";|&\n".includes(ch)) break;
      stop += 1;
    }
    const segment = syntax.slice(end, stop);
    if (segment.includes("<") || segment.includes(">")) {
      out.push(null);
      continue;
    }
    // An unquoted expansion, glob, or command substitution in the argument
    // span means the shell rewrites the words before git sees them.
    // `$branch` may expand to a different ref than the literal text, and
    // `feature*` may match a different ref than the glob text. Passing the
    // raw token to git measures the wrong push, so the push is declined.
    // `hasUnquotedExpansion` is quote-aware: `'$(literal)'` is a literal
    // refspec and stays, while `$(cmd)` and `"$branch"` are declined.
    if (hasUnquotedExpansion(segment) || hasUnquotedGlob(segment)) {
      out.push(null);
      continue;
    }
    out.push(splitTokens(command.slice(end, stop)));
  }
  return out;
}

/**
 * Whether a raw argument span contains a `$` or backtick outside single or
 * double quotes. Single quotes suppress all expansion; double quotes suppress
 * `$` only when escaped, but `$` inside double quotes IS still expanded by
 * the shell, so both quote types are checked for `$`/backtick. A `\$` is
 * literal and does not count.
 */
function hasUnquotedExpansion(segment: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'") {
      // Single quotes suppress everything until the closing quote.
      const end = segment.indexOf("'", i + 1);
      i = end === -1 ? segment.length : end;
      continue;
    }
    if (ch === '"') {
      // Double quotes suppress some expansion but NOT `$`, backtick, or `!`.
      // Scan inside for those.
      i++;
      while (i < segment.length && segment[i] !== '"') {
        if (segment[i] === "\\") {
          i += 2;
          continue;
        }
        if (segment[i] === "$" || segment[i] === "`") return true;
        i++;
      }
      continue;
    }
    if (ch === "$" || ch === "`") return true;
  }
  return false;
}

/**
 * The directory the first push would run in. `check` goes through
 * `pushTargets` so it can see every push; this is the single-target view.
 */
export function commandWorkingDirectory(command: string, cwd: string): string {
  return pushTargets(command, cwd)[0]?.cwd ?? cwd;
}

/** Whether a word's leading `~` is one the shell expands. Bash expands it
 * only when the `~` is unquoted and unescaped, so `~/x` is $HOME/x while
 * `\~/x` and `'~/x'` are literal names under the current directory. */
function tildeExpands(value: string): boolean {
  if (!value.startsWith("~")) return false;
  let backslashes = 0;
  while (value[backslashes] === "\\") backslashes++;
  return backslashes % 2 === 0;
}

/** Whether the shell would expand a glob in this word. A `*`, `?` or `[`
 * inside quotes or behind a backslash is a literal character, so only the
 * characters bash would expand count. */
function hasUnquotedGlob(value: string): boolean {
  for (let i = 0; i < value.length; ) {
    const ch = value[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = value.indexOf(ch, i + 1);
      i = end === -1 ? value.length : end + 1;
      continue;
    }
    if (ch === "*" || ch === "?" || ch === "[") return true;
    i++;
  }
  return false;
}

/** `~/x` expands here because the child gets an argv array, so no shell has
 * already turned it into a path. */
function expandHome(value: string): string {
  if (value !== "~" && !value.startsWith("~/")) return value;
  const home = process.env.HOME || process.env.USERPROFILE;
  return home ? home + value.slice(1) : value;
}

/** The text inside a double-quoted span. Bash removes a backslash before
 * `$`, a backtick, `"`, `\` and a newline; every other backslash stays, so
 * `cd "dir\\name"` names `dir\name` — one backslash, not two. */
function decodeDoubleQuoted(span: string): string {
  return span
    .slice(1, -1)
    .replace(/\\(.)/g, (match, ch: string) =>
      // A backtick is 96; it is spelled as a code so the source carries no
      // literal backtick.
      ch === "$" || ch === '"' || ch === "\\" || ch === "\n" || ch.charCodeAt(0) === 96
        ? ch
        : match,
    );
}

/**
 * The word bash builds from a command word, and whether it can be read at
 * all. Quoted spans are literal and are concatenated with the bare text
 * around them, so `c"d"` is the word `cd`. An ANSI-C span (`$'…'`) carries
 * escapes this decoder does not read, so a word that contains one is
 * reported as unreadable and the caller declines.
 */
function decodeShellWord(word: string): { value: string; readable: boolean } {
  let value = "";
  let i = 0;
  while (i < word.length) {
    const ch = word[i]!;
    if (ch === "\\") {
      // A backslash escapes the next character, so `\cd` builds `cd`.
      value += word[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === "$" && (word[i + 1] === "'" || word[i + 1] === '"')) {
      const quote = word[i + 1]!;
      const end = word.indexOf(quote, i + 2);
      if (end === -1) return { value, readable: false };
      const body = word.slice(i + 2, end);
      if (body.includes("\\")) return { value, readable: false };
      value += body;
      i = end + 1;
      continue;
    }
    if (ch === "'") {
      const end = word.indexOf("'", i + 1);
      if (end === -1) return { value, readable: false };
      value += word.slice(i + 1, end);
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      const end = word.indexOf('"', i + 1);
      if (end === -1) return { value, readable: false };
      value += decodeDoubleQuoted(word.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    value += ch;
    i += 1;
  }
  return { value, readable: true };
}

/** A list whose command the shell fixes: `true` and `:` succeed, `false`
 * fails. Anything else is unknown — the guard must not guess it. */
const FIXED_STATUS =
  /^(\S+)(?:[ \t]*(?:[0-9]*(?:&>>?|<<?-?|>>?)|>&|<&)[ \t]*[^\s;|]+)*[ \t]*$/;

function fixedStatus(list: string): boolean | undefined {
  const text = stripComment(list).trim();
  const match = FIXED_STATUS.exec(text);
  if (!match) return undefined;
  const word = decodeShellWord(match[1] ?? "").value;
  if (word === "true" || word === ":") return true;
  if (word === "false") return false;
  return undefined;
}

/** The list without its trailing comment. A `#` starts a comment only at the
 * head of a word, so `false#x` is the word `false#x` and not a comment. */
function stripComment(list: string): string {
  const at = /(?:^|[ \t;&|(){}])#/.exec(list);
  return at ? list.slice(0, at.index) : list;
}

function unquote(value: string): string {
  // Inside double quotes bash removes a backslash before `$`, a backtick,
  // `"`, `\` and a newline, so a quoted path is not the text as written.
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return decodeDoubleQuoted(value);
  }
  return value.replace(/^['"]|['"]$/g, "");
}

/** The shell removes a backslash before the character it escapes, so the word
 * it builds from `foo\ bar` is `foo bar`. Inside quotes the backslash stays,
 * which is why this is only used for an unquoted operand. */
function unescapeWord(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

/** Whether `CDPATH` can redirect a relative `cd` somewhere else. */
function cdpathIsSet(): boolean {
  const value = process.env.CDPATH;
  return typeof value === "string" && value.length > 0;
}

export function gitRunner(run: CommandRunner, cwd: string, gitBin: string = "git"): GitRunner {
  const truncations = new Map<string, boolean>();
  const runner: GitRunner = async (args) => {
    const result = await run(gitBin, args, cwd);
    truncations.set(args.join("\0"), result.stdoutTruncated === true);
    if (result.killed || result.code !== 0) return undefined;
    return result.stdout.trim();
  };
  runner.isTruncated = (args) => truncations.get(args.join("\0")) ?? false;
  return runner;
}

/** Explicit base first: the only source that works for a stacked PR. */
async function configuredBase(git: GitRunner): Promise<string | undefined> {
  const fromEnv = process.env.PI_PR_SIZE_BASE?.trim();
  if (fromEnv) return fromEnv;
  const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch) return undefined;
  return (await git(["config", "--get", `branch.${branch}.piPrBase`])) || undefined;
}

/**
 * The commit-ish this push is judged against: explicit override, then an
 * existing PR's real base (correct for stacked PRs), then the remote default
 * branch, then the usual local branch names.
 */
export async function resolveBase(
  git: GitRunner,
  prBaseName: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const configured = await configuredBase(git);
  if (configured && (await git(["rev-parse", "--verify", `${configured}^{commit}`]))) {
    return configured;
  }

  const prBase = await prBaseName();
  if (prBase) {
    for (const candidate of [`origin/${prBase}`, prBase]) {
      if (await git(["rev-parse", "--verify", `${candidate}^{commit}`])) return candidate;
    }
  }

  const originHead = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead && (await git(["rev-parse", "--verify", `${originHead}^{commit}`]))) {
    return originHead;
  }

  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (await git(["rev-parse", "--verify", `${candidate}^{commit}`])) return candidate;
  }
  return undefined;
}

/** Added plus deleted lines in `git diff --numstat`; binary rows report "-". */
export function countChangedLines(numstat: string): number {
  let lines = 0;
  for (const row of numstat.split("\n")) {
    if (!row) continue;
    const [added, deleted] = row.split("\t");
    if (added === "-" || deleted === "-") continue;
    lines += (Number.parseInt(added ?? "", 10) || 0) + (Number.parseInt(deleted ?? "", 10) || 0);
  }
  return lines;
}

/**
 * The PR's diff size. The merge base is used so commits already shared with the
 * base are excluded, and a rename counts one file because `--name-only` reports
 * only the target path.
 */
export async function inspectDiff(git: GitRunner, base: string): Promise<DiffSize | undefined> {
  const mergeBase = await git(["merge-base", base, "HEAD"]);
  if (!mergeBase) return undefined;

  const numstatArgs = ["diff", "--numstat", `${mergeBase}...HEAD`];
  const numstat = await git(numstatArgs);
  if (numstat === undefined || git.isTruncated?.(numstatArgs)) {
    return undefined;
  }

  const names = await git(["diff", "--name-only", "-z", `${mergeBase}...HEAD`]);
  if (names === undefined) return undefined;

  return { lines: countChangedLines(numstat), files: names.split("\0").filter(Boolean).length };
}

export function isOversized(diff: DiffSize): boolean {
  return diff.lines > MAX_CHANGED_LINES || diff.files > MAX_CHANGED_FILES;
}

export function oversizeSummary(diff: DiffSize): string {
  return [
    diff.lines > MAX_CHANGED_LINES
      ? `${diff.lines.toLocaleString()} changed lines (limit ${MAX_CHANGED_LINES})`
      : undefined,
    diff.files > MAX_CHANGED_FILES ? `${diff.files} changed files (limit ${MAX_CHANGED_FILES})` : undefined,
  ]
    .filter(Boolean)
    .join(" and ");
}

/** The base branch of an existing PR, when `gh` is installed and authenticated. */
async function ghPrBase(
  run: CommandRunner,
  cwd: string,
  gh: string,
): Promise<string | undefined> {
  const result = await run(
    gh,
    ["pr", "view", "--json", "baseRefName", "--jq", ".baseRefName"],
    cwd,
  );
  if (result.killed || result.code !== 0) return undefined;
  const name = result.stdout.trim();
  return name.length > 0 ? name : undefined;
}

/**
 * Narrow seam so the decision logic can be driven without a Pi session or a
 * machine that happens to have `gh`. Pi calls the factory with `pi` alone, so
 * the defaults are the production behavior.
 */
export interface GuardDeps {
  resolveGh?: () => string | null;
  resolveGit?: () => string | null;
  /** Whether a path is a directory. Injected so a test can drive the guard
   * with paths that are not on this machine. */
  isDirectory?: (path: string) => boolean;
  /** Where a headless warning goes. Injected so a test can observe it. */
  writeWarning?: (message: string) => void;
  /** The pi API surface used to put the oversized warning into the model's
   * context. Injected so a test can observe the message without a real Pi
   * session. */
  sendMessage?: (
    message: { customType: string; content: string; display: boolean },
    options: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean },
  ) => void;
  /**
   * The process seam for `git`/`gh`. Defaults to `runIn`, which spawns with the
   * repository-local environment removed; injected so the decision logic can be
   * driven without spawning anything.
   */
  run?: CommandRunnerWithOptions;
}

/** One argv command plus the bounds the guard puts on it. */
export type CommandRunnerWithOptions = (
  command: string,
  cwd: string,
  args: string[],
  options: { timeout: number; signal?: AbortSignal },
) => Promise<CommandResult>;

/**
 * Prints one line. No ANSI, no control bytes — a CI log is the consumer.
 *
 * `writeSync(2, …)` rather than `process.stderr.write`: the latter reports a
 * closed pipe as an **async** `'error'` event, which no `try/catch` around the
 * call can see. Print/json mode registers no `stderr` error listener and the
 * TUI's listener exits on a dead terminal (EPIPE is in its
 * `DEAD_TERMINAL_ERROR_CODES`), so a warning written into a pipe the CI runner
 * already closed would kill Pi — turning this warning-only guard into a failed
 * command. Measured: `stderr.write` into a destroyed pipe exits 1, `writeSync`
 * throws `EPIPE` synchronously and is caught.
 *
 * The cost of that choice: `writeSync` is unbuffered, so a *full* stderr pipe
 * throws `EAGAIN` instead of queueing the line (measured, even with `O_NONBLOCK`
 * cleared — node keeps stdio non-blocking). The catch above swallows it, so a
 * warning can be dropped when stderr is congested. That is the intended side of
 * the trade: losing one warning beats blocking or killing a push. The message is
 * under `PIPE_BUF`, so a short write cannot truncate it.
 */
export function stderrWarning(message: string): void {
  writeSync(2, `${message}\n`);
}

/** One message for a missing `git`, so the startup notice and the per-push
 * notice state the same fact and the second is not repeated. */
const GIT_MISSING_WARNING = `${PREFIX} \`git\` was not found, so the pull request size cannot be measured; push is allowed.`;

export default function prSizeGuard(pi: ExtensionAPI, deps: GuardDeps = {}) {
  // Keyed by repo+HEAD+base: a push retried after an unrelated command must not
  // repeat the same warning. Scoped to this runtime, so a reload starts clean.
  const warned = new Set<string>();
  const resolveGh = deps.resolveGh ?? (() => resolveExecutable({ envVar: "GH_BIN", names: "gh" }));
  const resolveGit = deps.resolveGit ?? (() => resolveExecutable({ envVar: "GIT_BIN", names: "git" }));
  const writeWarning = deps.writeWarning ?? stderrWarning;
  const sendMessage = deps.sendMessage ?? ((message, options) => {
    pi.sendMessage(message, options);
  });
  const isDirectory =
    deps.isDirectory ??
    ((path: string) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    });
  const runProcess = deps.run ?? runIn;
  let ghBin: string | null | undefined;
  let gitBin: string | null | undefined;

  const ghExecutable = (): string | null => {
    if (ghBin === undefined) ghBin = resolveGh();
    return ghBin;
  };

  const gitExecutable = (): string | null => {
    if (gitBin === undefined) gitBin = resolveGit();
    return gitBin;
  };

  /**
   * One warning, on whichever surface the mode actually has: `ctx.ui.notify` in
   * the TUI/RPC, stderr in print/json, where the UI is a no-op.
   */
  const warn = (ctx: ExtensionContext, message: string): void => {
    // A sink that throws must never become the reason a push fails: the catch
    // arm in `check` reports through this same function, so an EPIPE on stderr
    // (CI) or a throwing `ctx.ui.notify` would otherwise escape the handler and
    // `tool_call` rejects there. Losing the message beats blocking the push,
    // and the second surface is not tried — stderr next to a live TUI corrupts
    // it, which is why the split is exclusive in the first place.
    try {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else writeWarning(message);
    } catch {
      // Best effort only. A warning that cannot be delivered is not an error
      // this guard may convert into a blocked `git push`.
    }
  };

  /**
   * The oversized warning also reaches the model, not just the TUI.
   *
   * `deliverAs: "steer"` with `triggerTurn: true` while a run is in flight:
   * the warning describes the push that just ran, and the model can still act
   * on it — open the PR, split it, explain it — before it does anything else.
   * Steering delivers it in the next provider request of the CURRENT turn.
   *
   * When the agent is idle, `steer` would open a fresh turn to deliver a
   * notice about a `!` push the user ran themselves: tokens spent on a turn
   * nobody asked for. So an idle warning is queued with `deliverAs:
   * "nextTurn"` and `triggerTurn: false` — it waits for the next user prompt.
   *
   * `nextTurn` is the only `deliverAs` that is honoured together with
   * `triggerTurn: false`: the SDK checks it first, because a
   * `triggerTurn: false` message is otherwise appended at the end of the turn
   * regardless of the mode named. `ctx.signal` is the discriminator — the SDK
   * defines it as "the current abort signal, or undefined when the agent is
   * not streaming".
   */
  const warnLLM = (ctx: ExtensionContext, message: string): void => {
    const streaming = ctx.signal !== undefined;
    try {
      sendMessage(
        { customType: "pr-size", content: message, display: true },
        streaming
          ? { deliverAs: "steer", triggerTurn: true }
          : { deliverAs: "nextTurn", triggerTurn: false },
      );
    } catch {
      // Best effort only. A warning that cannot be delivered is not an error
      // this guard may convert into a blocked `git push`.
    }
  };

  // An availability fact is a fact about the machine, not about the push: a
  // missing `git` does not become present because another push was attempted.
  // The warning is delivered once, so a session that pushes repeatedly does
  // not repeat the same line.
  const warnedAvailability = new Set<string>();
  const warnOnce = (ctx: ExtensionContext, message: string): void => {
    if (warnedAvailability.has(message)) return;
    warnedAvailability.add(message);
    warn(ctx, message);
  };

  pi.on("session_start", async (_event, ctx) => {
    // `git` is reported first: without it the guard cannot measure anything at
    // all, while a missing `gh` only costs the base-branch discovery.
    if (!gitExecutable()) {
      warnOnce(ctx, GIT_MISSING_WARNING);
    }
    if (ghExecutable()) return;
    warnOnce(
      ctx,
      `${PREFIX} \`gh\` was not found, so an existing PR's base cannot be discovered; the guard falls back to the remote default branch. For a stacked PR set PI_PR_SIZE_BASE or \`git config branch.<branch>.piPrBase <parent-branch>\`. Install gh: https://github.com/cli/cli#installation`,
    );
  });

  async function check(command: string, cwd: string, ctx: ExtensionContext): Promise<void> {
    try {
      const targets = pushTargets(command, cwd);
      if (targets.length === 0) return;

      const gitExe = gitExecutable();
      if (!gitExe) {
        warnOnce(ctx, GIT_MISSING_WARNING);
        return;
      }
      // Not `pi.exec`: its options carry no `env`, so the child inherits an
      // ambient `GIT_DIR` and every `git` — and `gh`, which shells out to it —
      // reads the repository that variable names instead of the target (issue
      // #49). `runIn` spawns with the repository-local variables removed. It
      // keeps the timeout and the context signal, and resolves a spawn failure
      // as `code: 1` rather than rejecting.
      const run: CommandRunner = (name, args, dir) =>
        runProcess(name, dir, args, { timeout: CHECK_TIMEOUT_MS, signal: ctx.signal });
      const gh = ghExecutable();

      for (const target of targets) {
        if (!target.confident) {
          warn(
            ctx,
            `${PREFIX} could not determine which repository this push targets from the command — grouping, a subshell, an \`eval\`, a repository environment variable, a \`--git-dir\`/\`--work-tree\` option, a \`nice\`/\`time\` wrapper or \`cd -\` is involved; push is allowed.`,
          );
          continue;
        }

        // A `cd` that did not run leaves the shell where it was, so every
        // later relative name is resolved against the wrong directory. The
        // directories the answer was derived from have to be directories for
        // the answer to hold.
        const missing = target.dependsOn.find((path) => !isDirectory(path));
        if (missing !== undefined) {
          warn(
            ctx,
            `${PREFIX} could not determine which repository this push targets — ${missing} is not a directory; push is allowed.`,
          );
          continue;
        }

        // A path that is not a directory is not the directory the push runs
        // in. That does not prove the `cd` failed — an earlier command in the
        // same list may create it (`mkdir sub && cd sub && git push`) — but it
        // does mean the repository the push would target cannot be named, and
        // naming one that is not there would measure the wrong repository.
        if (!isDirectory(target.cwd)) {
          warn(
            ctx,
            `${PREFIX} could not determine which repository this push targets — ${target.cwd} is not a directory; push is allowed.`,
          );
          continue;
        }

        const git = gitRunner(run, target.cwd, gitExe);
        const base = await resolveBase(
          git,
          async () => (gh ? ghPrBase(run, target.cwd, gh) : undefined),
        );
        if (!base) {
          warn(
            ctx,
            `${PREFIX} could not determine the comparison base; push is allowed. For a stacked PR, set PI_PR_SIZE_BASE or \`git config branch.<branch>.piPrBase <parent-branch>\`.`,
          );
          continue;
        }

        const diff = await inspectDiff(git, base);
        if (!diff) {
          warn(ctx, `${PREFIX} could not calculate the diff against ${base}; push is allowed.`);
          continue;
        }
        if (!isOversized(diff)) continue;

        const head = (await git(["rev-parse", "--short", "HEAD"])) ?? "unknown";
        const key = `${target.cwd}:${head}:${base}`;
        if (warned.has(key)) continue;
        warned.add(key);

        // The base name reaches the warning from `git config`, from `gh`, or
        // from the remote HEAD symref — repository state a cloned repository
        // controls. It is stripped of control bytes before it goes into the
        // message, because this copy is read as text by the model.
        const safeBase = plainText(base);
        const summary = oversizeSummary(diff);
        warn(
          ctx,
          `${PREFIX} this push is oversized: ${summary}, compared with ${safeBase}. Consider splitting by verification seam: if the layers depend on each other, \`gh stack\` keeps each reviewable; if they do not, separate PRs to trunk are simpler. If the change cannot be split, explain why in the PR body; genuinely mechanical changes may be exempt. Push is not blocked.`,
        );
        // The model's copy is worded as a notice, not an instruction. A custom
        // message reaches the model as a USER-role turn, so an imperative here
        // reads like the user interjected and can pull the run off its task.
        // The repo's position is the same one `sleep-guard` takes: prose is
        // advisory, and the model decides whether a cheaper action exists.
        warnLLM(
          ctx,
          [
            `${PREFIX} notice, not an instruction: the push that just ran is oversized (${summary}, compared with ${safeBase}).`,
            "The push was not blocked, and whatever you were doing before it is still the task — finish that first.",
            "If it is worth acting on: the change could be split by verification seam (`gh stack` when the layers depend on each other, separate PRs to trunk when they do not), or explained as-is in the PR body if it genuinely cannot be split.",
            "Whether to act on this is your call; ignore it if it does not apply.",
          ].join(" "),
        );
        // One warning per repository per command: `warned` dedupes a repeat of
        // the same cwd/HEAD/base, while a second push into a different repo is
        // still measured. Returning here would leave that one unchecked for as
        // long as the first stayed oversized.
        continue;
      }
    } catch (error) {
      // Never let this guard be the reason a push fails: a throw from a
      // `tool_call` handler blocks the tool, and a `user_bash` handler failure
      // blocks the command.
      const detail = error instanceof Error ? error.message : String(error);
      warn(ctx, `${PREFIX} check failed (${detail}); push is allowed.`);
    }
  }

  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;
    await check(event.input.command, ctx.cwd, ctx);
  });

  pi.on("user_bash", async (event, ctx) => {
    // Returning nothing hands the command back to local execution unchanged.
    await check(event.command, event.cwd, ctx);
  });
}
