/**
 * Repo gates: block `git commit` / `git push` that violate the project's size
 * and divergence rules, in every workspace.
 *
 * Replaces the per-repo `lefthook.yml` hooks that ran `scripts/check-*.mjs`
 * (both retired), which only fired in the one repository that carried them.
 * A Pi extension runs wherever the agent runs, so the rule follows the agent
 * instead of the checkout.
 *
 *   - commit → file-size gate: staged files over 5000 tokens (bytes/4) are
 *     blocked when new or grown past a small legacy tolerance; a file already
 *     over the limit at HEAD that did not grow is only warned (ratchet).
 *   - push   → divergence gate: a push that would conflict with its base is
 *     blocked; one that is merely behind but merges cleanly warns.
 *   - push   → PR-size gate: a push whose merge-base diff exceeds 1,000
 *     changed lines or 20 files is blocked; 501+ lines / 16+ files warns,
 *     with stronger wording past 800 lines. Generated paths never count.
 *     PI_PR_SIZE_EXCEPTION="<justification>" (as a command prefix or pi
 *     env) downgrades a block to a warn.
 *     Known gap: a human running `git push` in a terminal bypasses this
 *     extension — it only intercepts the agent's own tool calls.
 *
 * Warnings are injected into the model's context with `deliverAs: "steer"` and
 * `triggerTurn: false` so they are seen without starting a turn. Blocks return
 * `{ block: true, reason }`, which the harness surfaces to the model.
 *
 * The file-size gate measures the STAGED index at the moment the command is
 * issued. It therefore sees files staged by an earlier `git add` call, but not
 * files added earlier in the SAME command (`git add x && git commit`): the
 * add has not run yet when the handler fires. The push gates are unaffected —
 * they measure HEAD against the base, which is already committed.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { runGitIn } from "./lib/git-env.ts";
import {
  findCommitSites,
  findPushSites,
  type CommitSite,
} from "./git-trunk-commit-guard.ts";
import {
  checkDivergence,
  checkFileSize,
  checkPrSize,
  DEFAULT_FILE_SIZE_CONFIG,
  FILE_SPLIT_INSTRUCTIONS,
  SPLIT_INSTRUCTIONS,
  type FileSizeVerdict,
  type GitRunner,
  type PrSizeVerdict,
  type DivergenceVerdict,
} from "./lib/repo-gates.ts";
import { lookupPrHealth } from "./lib/pr-health-lookup.ts";
import { PUSH_DESTINATION_UNKNOWN } from "./git-trunk-commit-guard.ts";
import { defaultRunGh, type GhRunner } from "./lib/pr-snapshot.ts";

/** Bind a git runner to a commit/push site's cwd and git globals. */
function runnerFor(site: CommitSite): GitRunner {
  return (args) => runGitIn(site.cwd, [...site.globals, ...args]);
}

/**
 * The branch a push writes to, for the PR-health lookup (issue #211).
 * A known refspec destination is used as-is. A bare `git push` (or a `HEAD`
 * refspec) writes the current branch, resolved at runtime; a detached HEAD
 * or non-repo cwd resolves to null and the lookup is skipped. A push with
 * several refspecs names no single branch, so it is skipped too.
 */
async function pushedBranch(site: CommitSite, runner: GitRunner): Promise<string | null> {
  const dest = site.destination;
  if (dest && dest !== PUSH_DESTINATION_UNKNOWN && dest !== "HEAD") return dest;
  const bare = dest === "HEAD" || site.barePush === true;
  if (!bare) return null;
  const res = await runner(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (res.code !== 0) return null;
  const name = res.stdout.trim();
  return name.length > 0 ? name : null;
}

/**
 * The file-size policy is fixed by the project rules: there is no per-repo
 * override. A configurable override could only live in `.pi/`, which the
 * repository ignores, so it would be a machine-local bypass that no review
 * could see — the gate would look enforced while being locally switchable off.
 */
const FILE_SIZE_CONFIG = DEFAULT_FILE_SIZE_CONFIG;

function fileSizeBlockReason(verdict: FileSizeVerdict): string {
  const maxTokens = FILE_SIZE_CONFIG.maxTokens;
  const lines = verdict.blocked.map((f) => {
    const state = f.isNew ? "new file" : `grew from ${f.before === null ? "?" : `${Math.ceil((f.before ?? 0) / FILE_SIZE_CONFIG.bytesPerToken)} tokens`}`;
    return `  ${f.path} — ${f.tokens} tokens (${state}; limit ${maxTokens})`;
  });
  return [
    `file-token gate: ${verdict.blocked.length} staged file(s) exceed the ${maxTokens}-token limit.`,
    ...lines,
    "",
    FILE_SPLIT_INSTRUCTIONS,
  ].join("\n");
}

function prSizeBlockReason(verdict: PrSizeVerdict): string {
  const excluded = verdict.excludedLines > 0 || verdict.excludedFiles > 0
    ? [`  (excluded as generated: ${verdict.excludedLines} lines / ${verdict.excludedFiles} files)`]
    : [];
  return [
    `pr-size gate: this push is over the PR budget vs ${verdict.base} — ${verdict.reasons.join(", ")}.`,
    ...excluded,
    "",
    SPLIT_INSTRUCTIONS,
  ].join("\n");
}

function divergenceBlockReason(verdict: DivergenceVerdict): string {
  const conflictLines = verdict.conflicts.length > 0
    ? ["", "Conflicting paths:", ...verdict.conflicts]
    : [];
  return [
    `divergence gate: this branch conflicts with ${verdict.base} — pushing it would land a`,
    "branch that needs conflict resolution. Rebase or merge the base first:",
    "",
    `  git fetch ${verdict.base}`,
    `  git rebase ${verdict.base}`,
    ...conflictLines,
  ].join("\n");
}

function prSizeWarnReason(verdict: PrSizeVerdict): string {
  const excluded = verdict.excludedLines > 0 || verdict.excludedFiles > 0
    ? [`  (excluded as generated: ${verdict.excludedLines} lines / ${verdict.excludedFiles} files)`]
    : [];
  return [
    `pr-size gate: ${verdict.reasons.join("; ")} (base ${verdict.base}).`,
    ...excluded,
  ].join("\n");
}

function divergenceWarnReason(verdict: DivergenceVerdict): string {
  return `divergence gate: this branch is ${verdict.behind} commit(s) behind ${verdict.base} (the merge is clean). Rebase before pushing if you want the push to carry the newer base: git rebase ${verdict.base}`;
}

function warn(ctx: ExtensionContext, pi: ExtensionAPI, message: string): void {
  // Steer into the model's context without starting a turn. Fall back to a UI
  // notification when there is no session to steer into.
  try {
    pi.sendMessage(
      { customType: "repo-gates", content: message, display: true },
      { deliverAs: "steer", triggerTurn: false },
    );
  } catch {
    if (ctx.hasUI) ctx.ui.notify(message, "warning");
  }
}

export default function repoGates(pi: ExtensionAPI, runGh: GhRunner = defaultRunGh) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command.trim()) return;

    const warnings: string[] = [];

    // --- commit sites: file-size gate ---
    for (const site of findCommitSites(command, ctx.cwd)) {
      // Unresolved targets are already blocked fail-closed by
      // git-trunk-commit-guard; don't double-handle them here.
      if (site.unresolvedTarget) continue;
      const runner = runnerFor(site);
      let verdict: FileSizeVerdict;
      try {
        verdict = await checkFileSize(runner, FILE_SIZE_CONFIG);
      } catch {
        // Fail open: if the index cannot be measured (not a repo, git missing,
        // transient error), allow the commit rather than block on our own
        // failure. Matches git-trunk-commit-guard's `code !== 0 -> continue`.
        continue;
      }
      for (const w of verdict.warned) {
        warnings.push(`file-token gate: ${w.path} — ${w.tokens} tokens (${w.reason}).`);
      }
      if (verdict.blocked.length > 0) {
        return { block: true, reason: fileSizeBlockReason(verdict) };
      }
    }

    // --- push sites: divergence then PR-size then PR-health advisory ---
    // The health lookup is deduped per (cwd, branch) per command: two pushes
    // to the same branch in one command would otherwise pay for the same
    // gh round-trips twice.
    const healthSeen = new Set<string>();
    for (const site of findPushSites(command, ctx.cwd)) {
      if (site.unresolvedTarget) continue;
      const runner = runnerFor(site);
      // Command-prefix env (PI_PR_SIZE_EXCEPTION="why" git push ...) wins
      // over the pi process env, matching shell semantics.
      const siteEnv = site.env ?? {};
      // Judge the commit the push actually sends, not whatever HEAD is.
      const sourceRef = site.source ?? "HEAD";

      // Divergence first: a conflict means the push must not happen regardless
      // of size. env override order matches the original hook. Each gate fails
      // open on its own error so one bad measurement never blocks the push.
      let div: DivergenceVerdict | null = null;
      try {
        div = await checkDivergence(
          runner,
          siteEnv.PI_PUSH_BASE || siteEnv.PI_PR_SIZE_BASE || process.env.PI_PUSH_BASE || process.env.PI_PR_SIZE_BASE,
          sourceRef,
        );
      } catch {
        div = null;
      }
      if (div) {
        if (div.status === "block") {
          return { block: true, reason: divergenceBlockReason(div) };
        }
        if (div.status === "warn") warnings.push(divergenceWarnReason(div));
      }

      let pr: PrSizeVerdict | null = null;
      try {
        pr = await checkPrSize(
          runner,
          siteEnv.PI_PR_SIZE_BASE || process.env.PI_PR_SIZE_BASE,
          siteEnv.PI_PR_SIZE_EXCEPTION || process.env.PI_PR_SIZE_EXCEPTION,
          sourceRef,
        );
      } catch {
        pr = null;
      }
      if (pr) {
        if (pr.status === "block") {
          return { block: true, reason: prSizeBlockReason(pr) };
        }
        if (pr.status === "warn") warnings.push(prSizeWarnReason(pr));
      }

      // Advisory only: an unhealthy open PR on the pushed branch warns but
      // never blocks. PI_PR_HEALTH_WARN=0 (command prefix or pi env) disables
      // it; every gh/CLI failure resolves to null inside lookupPrHealth.
      const healthOff = (siteEnv.PI_PR_HEALTH_WARN || process.env.PI_PR_HEALTH_WARN) === "0";
      const branch = await pushedBranch(site, runner);
      if (!healthOff && branch) {
        const key = `${site.cwd}\0${branch}`;
        if (!healthSeen.has(key)) {
          healthSeen.add(key);
          try {
            const health = await lookupPrHealth(branch, site.cwd, runGh);
            if (health) warnings.push(`pr-health gate: ${health}`);
          } catch {
            // Advisory path: a lookup bug must not break the push.
          }
        }
      }
    }

    for (const message of warnings) warn(ctx, pi, message);
    return;
  });
}
