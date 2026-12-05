/**
 * The bash tool-call seam.
 *
 * Several guards hook `tool_call` and narrow to a bash call before acting. Each
 * one used to re-derive that narrowing, and each one also re-derived the
 * `pi.exec` call shape. That duplication is not cosmetic: `git-trunk-commit-guard.ts`
 * drifted to an `exec` signature and result field the SDK no longer has, and
 * because Pi loads extensions through jiti — which never typechecks — the guard
 * silently became a permanent no-op. It blocked nothing, for as long as it sat
 * there.
 *
 * This module owns both pieces of SDK shape knowledge so that a change to
 * either is a one-file edit:
 *
 *   - narrowing a `tool_call` event to a bash call
 *   - the `pi.exec` signature and `ExecResult` field names
 *
 * Guards then express intent as predicates over plain values, which is what
 * makes them testable without a Pi session.
 */
import {
  isToolCallEventType,
  type BashToolCallEvent,
  type ExecResult,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { runGitIn } from "./git-env.ts";
import { readBranchFromHead } from "./git-branch-fast.ts";

/** Narrow a tool-call event to a bash call. */
export function isBashToolCall(event: ToolCallEvent): event is BashToolCallEvent {
  return isToolCallEventType("bash", event);
}

/**
 * Run `check` for every bash command, whether it came from the `bash` tool or
 * from a `!` command the user typed.
 *
 * Both push guards watch both surfaces: a `! git push` and a `bash` tool call
 * can push the same commit, so a guard watching only one would silently miss
 * half the pushes. Registering the pair here keeps the two surfaces from
 * drifting apart.
 */
export function onBashCommand(
  pi: ExtensionAPI,
  check: (command: string, cwd: string, ctx: ExtensionContext) => Promise<void>,
): void {
  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;
    await check(event.input.command, ctx.cwd, ctx);
  });

  pi.on("user_bash", async (event, ctx) => {
    // Returning nothing hands the command back to local execution unchanged.
    await check(event.command, event.cwd, ctx);
  });
}

export type GitCommandRunner = (
  ctx: Pick<ExtensionContext, "cwd">,
  args: string[],
) => Promise<ExecResult>;

/**
 * Run git in a working directory.
 *
 * Not `pi.exec("git", args, { cwd })`: the SDK's exec options carry no `env`, so
 * the child would inherit an ambient `GIT_DIR` and operate on the repository that
 * variable names instead of `cwd` (issue #49). `runGitIn` spawns git itself with
 * the repository-local variables removed.
 *
 * Callers must never build the command string themselves; that mistake is what
 * `git-trunk-commit-guard.ts` made.
 */
export async function execGit(
  ctx: Pick<ExtensionContext, "cwd">,
  args: string[],
): Promise<ExecResult> {
  return runGitIn(ctx.cwd, args);
}

/**
 * The current branch name, or null when there isn't a usable one.
 *
 * Returns null — not a sentinel, not a partial value — for every case where
 * there is no branch to protect: not a repository, detached HEAD, or a lookup
 * failure. Callers can therefore treat a non-null result as "this is the branch
 * we are on", with no further error handling.
 *
 * The lookup reads `.git/HEAD` first and spawns git only when the file does
 * not answer unambiguously. `readBranchFromHead` returns null in exactly the
 * cases where git has to decide, so the two paths cannot disagree: the fast
 * path only answers where git would give the same answer.
 */
export async function currentGitBranch(
  ctx: Pick<ExtensionContext, "cwd">,
  runGit: GitCommandRunner = execGit,
): Promise<string | null> {
  // Only the default runner may use the fast path. An injected runner exists
  // so a test can drive the lookup; a test that installs a fake git must see
  // its fake called.
  if (runGit === execGit) {
    const fast = readBranchFromHead(ctx.cwd);
    if (fast !== null) return fast;
  }
  const result = await runGit(
    ctx,
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
  );
  if (result.code !== 0) return null;
  const branch = result.stdout.trim();
  return branch.length > 0 ? branch : null;
}
