/**
 * Shared warning delivery for the push guards.
 *
 * `pr-size-guard` and `push-divergence-guard` both watch `git push` and both
 * promise the same thing: warn, never block. They also both have to put the
 * warning where the model can see it, which is the part that is easy to get
 * subtly wrong — the delivery mode decides whether the model sees the warning
 * in the turn the push happened in, or not at all.
 *
 * What lives here:
 *   - `createWarner` builds the two warning sinks both guards use: `warn`
 *     (TUI or stderr) and `warnLLM` (the model's context).
 *   - `unresolvableTargetWarning` is the one message both guards emit when
 *     `pushTargets` cannot name the repository a push runs in.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PushTarget } from "./push-command.ts";

/** The `pi.sendMessage` surface both guards inject. */
export type SendMessage = (
  message: { customType: string; content: string; display: boolean },
  options: { deliverAs: "steer" | "followUp" | "nextTurn"; triggerTurn: boolean },
) => void;

/** The sinks a guard's warnings go through. */
export interface WarningSinks {
  /** Where a headless warning goes — stderr in production. */
  writeWarning: (message: string) => void;
  /** Puts the warning into the model's context. */
  sendMessage: SendMessage;
  /** When false, `warn` becomes a no-op — use when the LLM message is the
   * only desired surface (e.g. oversized PR / divergent push warnings). */
  notifyUI?: boolean;
}

export interface Warner {
  /** One warning, on whichever surface the mode actually has. No-op when
   * `notifyUI` is false. */
  warn: (ctx: ExtensionContext, message: string) => void;
  /** The same warning, as a message the model reads. */
  warnLLM: (ctx: ExtensionContext, message: string) => void;
}

/**
 * Build the two warning sinks for one guard.
 *
 * `customType` is the guard's own tag (`"pr-size"`, `"push-divergence"`), so
 * the model's copy is attributable in the session log.
 *
 * Both sinks swallow a throw. A `tool_call` handler that throws blocks the
 * tool, and a `user_bash` handler failure blocks the command — so a reporting
 * failure must never become the reason a push fails. Losing one warning beats
 * blocking a push.
 */
export function createWarner(sinks: WarningSinks & { notifyUI?: boolean }, customType: string): Warner {
  const { writeWarning, sendMessage, notifyUI = true } = sinks;

  const warn = (ctx: ExtensionContext, message: string): void => {
    if (!notifyUI) return;
    // `ctx.ui.notify` is a no-op in print/json modes, so stderr carries the
    // warning there — the only surface a CI or `-p` run can see. Never both:
    // stderr next to a live TUI corrupts it, which is why the split is
    // exclusive. A sink that throws (an EPIPE on a closed CI pipe, a throwing
    // `notify`) is caught for the same reason: the catch arm in `check`
    // reports through this function, so an unguarded throw would escape the
    // handler and block the push.
    try {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else writeWarning(message);
    } catch {
      // Best effort only.
    }
  };

  const warnLLM = (ctx: ExtensionContext, message: string): void => {
    // The delivery mode follows whether a run is in flight. While one is,
    // `steer` with `triggerTurn: true` puts the message in the next provider
    // request of the CURRENT turn, so the model can still act on it before it
    // does anything else. While idle, the same warning would open a turn
    // nobody asked for — a notice about a push the user ran themselves — so
    // it is queued with `deliverAs: "nextTurn"` for the next user prompt.
    //
    // `nextTurn` is the only `deliverAs` the SDK honours together with
    // `triggerTurn: false`: it checks that first, because a
    // `triggerTurn: false` message is otherwise appended at the end of the
    // turn whatever mode is named. `ctx.signal` is the discriminator — the
    // SDK defines it as "the current abort signal, or undefined when the agent
    // is not streaming".
    const streaming = ctx.signal !== undefined;
    try {
      sendMessage(
        { customType, content: message, display: true },
        streaming
          ? { deliverAs: "steer", triggerTurn: true }
          : { deliverAs: "nextTurn", triggerTurn: false },
      );
    } catch {
      // Best effort only.
    }
  };

  return { warn, warnLLM };
}

/**
 * The warning for a push target the guard cannot resolve to a directory, or
 * `null` when the target is resolvable.
 *
 * `pushTargets` reports `confident: false` when the command sets the target
 * repository in a way the grammar cannot follow — a `GIT_DIR`/`GIT_WORK_TREE`
 * prefix, a subshell, an `eval`, a repository environment variable, a
 * `--git-dir`/`--work-tree` option, a `nice`/`time` wrapper, or `cd -`. The
 * guard's own git calls do not inherit the command's environment, so measuring
 * would inspect the wrong repository.
 *
 * A `cd` that did not run leaves the shell where it was, so every later
 * relative name resolves against the wrong directory. The directories the
 * answer was derived from (`dependsOn`) have to be directories for the answer
 * to hold, and the target's own `cwd` has to be one too. A path that is not a
 * directory is not the directory the push runs in — that does not prove the
 * `cd` failed (an earlier command in the same list may create it, as in
 * `mkdir sub && cd sub && git push`), but it does mean the repository cannot
 * be named, and naming one that is not there would measure the wrong
 * repository.
 */
export function unresolvableTargetWarning(
  prefix: string,
  target: PushTarget,
  isDirectory: (path: string) => boolean,
): string | null {
  if (!target.confident) {
    return `${prefix} could not determine which repository this push targets from the command — grouping, a subshell, an \`eval\`, a repository environment variable, a \`--git-dir\`/\`--work-tree\` option, a \`nice\`/\`time\` wrapper or \`cd -\` is involved; push is allowed.`;
  }

  const missing = target.dependsOn.find((path) => !isDirectory(path));
  if (missing !== undefined) {
    return `${prefix} could not determine which repository this push targets — ${missing} is not a directory; push is allowed.`;
  }

  if (!isDirectory(target.cwd)) {
    return `${prefix} could not determine which repository this push targets — ${target.cwd} is not a directory; push is allowed.`;
  }

  return null;
}
