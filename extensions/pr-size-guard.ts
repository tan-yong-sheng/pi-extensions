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
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { runIn } from "./lib/git-env.ts";
import { plainText } from "./lib/output-limits.ts";
import { pushTargets } from "./lib/push-command.ts";
import { resolveExecutable } from "./lib/resolve-bin.ts";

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
