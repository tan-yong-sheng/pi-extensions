/**
 * Push divergence guard: warns when a `git push` publishes a branch that is
 * behind its base branch AND would conflict with it.
 *
 * This is the extension version of the `pre-push` hook. The hook ran inside
 * git's own process and printed to stderr — the TUI saw it, the LLM never
 * did. The extension runs inside Pi, so the warning goes through
 * `pi.sendMessage` and lands in the LLM's context as a real message. That is
 * the whole point: a warning the model cannot see is a warning nobody reads.
 *
 * Both `bash` tool calls and `!` commands are watched, because either can
 * push. The push target is resolved by `pushTargets` — the same grammar
 * `pr-size-guard` uses — so a `git -C /repo push` measures /repo, not the
 * session cwd.
 *
 * Wiring decisions worth keeping:
 *   - `git` runs through `runGitIn` (argv arrays, no shell), which strips the
 *     repository-local variables git exports to hooks. Deliberately not
 *     `pi.exec`: its options carry no `env`, so the child inherits an
 *     ambient `GIT_DIR` and reads the repository that variable names
 *     instead of the one the push runs in (issue #49).
 *   - The check is warning-only by contract. A `tool_call` handler that
 *     throws blocks the tool, so every path — including a crash — resolves
 *     to "push is allowed". `pi.sendMessage` is synchronous in practice but
 *     a throw there is caught for the same reason.
 *   - The delivery mode depends on whether a run is in flight. While one is,
 *     `deliverAs: "steer"` with `triggerTurn: true` puts the warning in the
 *     next provider request of the CURRENT turn, so the model can still act
 *     on it before it does anything else. While idle, the same warning would
 *     open a turn nobody asked for, so it is queued with `deliverAs:
 *     "nextTurn"` for the next user prompt.
 *   - `ctx.ui.notify` is a no-op in print/json modes, so a warning there
 *     would be lost. Headless runs get the same message on stderr instead —
 *     the only surface a CI or `-p` run can see. Never both: stderr would
 *     corrupt the TUI.
 */
import { writeSync } from "node:fs";
import { statSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onBashCommand } from "./lib/bash-tool-call.ts";
import {
  createDependencyReporter,
  type MissingDependency,
} from "./lib/dependency-notify.ts";
import { runGitIn } from "./lib/git-env.ts";
import { resolveExecutable } from "./lib/resolve-bin.ts";
import {
  boundedRunner,
  evaluateBranch,
  formatWarning,
  MAX_REFS_CHECKED,
  OVERALL_BUDGET_MS,
  type GitRunner,
  type PushedBranch,
} from "./lib/push-divergence.ts";
import { pushArguments, pushTargets } from "./lib/push-command.ts";
import {
  createWarner,
  unresolvableTargetWarning,
  type SendMessage,
} from "./lib/push-guard-warnings.ts";

const PREFIX = "push divergence:";

/** What a missing `git` costs this guard, in the words the warning uses. */
const GIT_DEPENDENCY: MissingDependency = {
  name: "git",
  impact: "pushes cannot be checked for divergence; push is allowed",
};

/** The timeout for each individual git call inside the check. */
const GIT_TIMEOUT_MS = 4_000;

export interface GuardDeps {
  /** The process seam for git. Defaults to `runGitIn`, which spawns with the
   * repository-local environment removed; injected so tests can drive the
   * decision logic without spawning anything. */
  runGit?: (cwd: string, args: string[], timeoutMs?: number) => Promise<{
    stdout: string;
    stderr: string;
    code: number;
    killed?: boolean;
  }>;
  /** Whether a path is a directory. Injected so a test can drive the guard
   * with paths that are not on this machine. */
  isDirectory?: (path: string) => boolean;
  /** Whether `git` resolves on this machine. Injected so a test can drive the
   * startup notice without a real PATH. */
  gitAvailable?: () => boolean;
  /** Where a headless warning goes. Injected so a test can observe it. */
  writeWarning?: (message: string) => void;
  /** The pi API surface the guard needs. Injected so a test can observe the
   * message without a real Pi session. */
  sendMessage?: SendMessage;
}

/** Prints one line to stderr. No ANSI, no control bytes — a CI log is the
 * consumer. `writeSync` rather than `process.stderr.write`: the latter
 * reports a closed pipe as an async 'error' event, which no try/catch can
 * see. See `stderrWarning` in pr-size-guard.ts for the full reasoning. */
function stderrWarning(message: string): void {
  writeSync(2, `${message}\n`);
}

/**
 * The git runner the check uses: `runGitIn` with the per-call timeout the
 * budget hands it, clamped to the per-call bound. Mirrors `defaultRunner`
 * in push-divergence.ts but takes the timeout from the caller.
 */
function makeGitRunner(
  runGit: NonNullable<GuardDeps["runGit"]>,
): GitRunner {
  return async (cwd, args, timeoutMs) => {
    const result = await runGit(cwd, args, timeoutMs);
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code,
      killed: result.killed,
    };
  };
}

/**
 * Parse `git push --dry-run --porcelain` output into the branches being
 * pushed. The porcelain format is `<flag>\t<from>:<to>\t<summary>` where
 * flag is `*` (new), `+` (forced), `-` (delete), `=` (up to date), or ` `
 * (fast-forward). Only branch-to-branch pushes are returned; tags,
 * deletions, and non-branch refs are skipped.
 *
 * `from` may be a full ref (`refs/heads/feature`), a rev expression
 * (`HEAD~1`), or a branch name (`feature`). `to` is always a full ref.
 */
function parseDryRunRefs(output: string): Array<{ from: string; to: string }> {
  const refs: Array<{ from: string; to: string }> = [];
  for (const line of output.split("\n")) {
    const match = /^[ *+=-]\t([^:]+):([^\t]+)/.exec(line);
    if (!match) continue;
    const [, from, to] = match;
    if (!to.startsWith("refs/heads/")) continue;
    refs.push({ from, to });
  }
  return refs;
}

export default function pushDivergenceGuard(pi: ExtensionAPI, deps: GuardDeps = {}) {
  const runGit = deps.runGit ?? (async (cwd: string, args: string[], timeoutMs?: number) => {
    // `boundedRunner` hands over the time left in the overall budget, which
    // starts larger than the per-call bound. The smaller of the two wins, as
    // in `defaultRunner`, so one call cannot spend the whole budget.
    return runGitIn(cwd, args, { timeout: Math.min(timeoutMs ?? GIT_TIMEOUT_MS, GIT_TIMEOUT_MS) });
  });
  const isDirectory = deps.isDirectory ?? ((path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  });
  const writeWarning = deps.writeWarning ?? stderrWarning;
  const sendMessage: SendMessage = deps.sendMessage ?? ((message, options) => {
    pi.sendMessage(message, options);
  });
  const gitAvailable = deps.gitAvailable ?? (() =>
    resolveExecutable({ envVar: "GIT_BIN", names: "git" }) !== null
  );

  const { warn, warnLLM } = createWarner({ writeWarning, sendMessage }, "push-divergence");
  // The divergence warning goes to the model only (`warnLLM`): adding a UI
  // notification would duplicate it on the user's screen. `warn` is used only
  // for diagnostic notices (missing git, unresolvable targets, check
  // failures) that have no LLM copy.

  // Missing binaries are reported through the shared reporter: it owns the
  // sentence (built from the dependency contract) and the once-per-session
  // rule. `warn` stays the delivery policy — TUI when there is one, stderr
  // when there is not.
  const dependencies = createDependencyReporter({
    consumer: "push divergence",
    deliver: (context, message) => warn(context, message),
  });

  async function check(command: string, cwd: string, ctx: ExtensionContext): Promise<void> {
    try {
      const targets = pushTargets(command, cwd);
      if (targets.length === 0) return;

      // `pushTargets` says where each push runs; `pushArguments` says what it
      // sends. The dry run below reproduces the push, so it needs the same
      // arguments the command carries — a bare `git push --dry-run` measures
      // the *default* push, which is a different push as soon as the command
      // names a remote or a refspec (`git push upstream feature:release`).
      // The two walks iterate the same matches in the same order, so they
      // line up by index; if they ever disagree the guard cannot tell which
      // arguments belong to which target and stays silent rather than
      // measuring the wrong push.
      const argLists = pushArguments(command);
      if (argLists.length !== targets.length) return;

      const gitRunner = makeGitRunner(runGit);
      const deadline = Date.now() + OVERALL_BUDGET_MS;
      const bounded = boundedRunner(gitRunner, deadline);

      for (let i = 0; i < targets.length; i++) {
        const target = targets[i]!;
        const pushArgs = argLists[i]!;
        if (pushArgs === null) continue;
        const refusal = unresolvableTargetWarning(PREFIX, target, isDirectory);
        if (refusal !== null) {
          warn(ctx, refusal);
          continue;
        }

        // Ask git what the push would send. `git push --dry-run --porcelain`
        // prints the same ref lines a pre-push hook receives on stdin,
        // without pushing. The `--porcelain` flag gives machine-readable
        // output; without it git prints human-readable progress. The push's
        // own arguments follow so the dry run measures the push that will
        // actually run, not the default one.
        if (Date.now() >= deadline) break;
        const dryRun = await bounded(target.cwd, ["push", "--dry-run", "--porcelain", ...pushArgs]);
        if (dryRun.killed || dryRun.code !== 0) continue;

        const refs = parseDryRunRefs(dryRun.stdout);
        if (refs.length === 0) continue;

        for (const ref of refs.slice(0, MAX_REFS_CHECKED)) {
          if (Date.now() >= deadline) break;

          // Resolve the local ref/rev to a SHA. `from` may be a full ref,
          // a branch name, or a rev expression like `HEAD~1`.
          const shaResult = await bounded(target.cwd, ["rev-parse", "--verify", ref.from]);
          if (shaResult.killed || shaResult.code !== 0) continue;
          const localSha = shaResult.stdout.trim();
          if (!localSha || /^0+$/.test(localSha)) continue;

          // The branch name is the remote ref without `refs/heads/`.
          const branch = ref.to.slice("refs/heads/".length);

          const verdict = await evaluateBranch(bounded, target.cwd, {
            branch,
            localSha,
          });
          if (verdict) {
            const message = formatWarning(verdict);
            warnLLM(ctx, message);
          }
        }
      }
    } catch (error) {
      // Never let this guard be the reason a push fails: a throw from a
      // `tool_call` handler blocks the tool, and a `user_bash` handler failure
      // blocks the command.
      const detail = error instanceof Error ? error.message : String(error);
      warn(ctx, `${PREFIX} check failed (${detail}); push is allowed.`);
    }
  }

  // Report a missing `git` once at startup rather than letting every later
  // check fail open in silence (CODING_STANDARDS §3). The guard degrades by
  // staying quiet — a push is never blocked — but the reader should know the
  // warning is off until `git` is on PATH.
  pi.on("session_start", (_event, ctx) => {
    if (gitAvailable()) return;
    dependencies.report(ctx, GIT_DEPENDENCY);
  });

  onBashCommand(pi, check);
}
