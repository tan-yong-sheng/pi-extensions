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
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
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
  resolveFileSizeConfig,
  FILE_SPLIT_INSTRUCTIONS,
  SPLIT_INSTRUCTIONS,
  type FileSizeConfig,
  type FileSizeVerdict,
  type GitRunner,
  type PrSizeVerdict,
  type DivergenceVerdict,
} from "./lib/repo-gates.ts";

/** Bind a git runner to a commit/push site's cwd and git globals. */
function runnerFor(site: CommitSite): GitRunner {
  return (args) => runGitIn(site.cwd, [...site.globals, ...args]);
}

/**
 * Per-repo override at `<repo>/.pi/repo-gates.json`. Missing or malformed file
 * falls back to the defaults. Only the file-size section is configurable; the
 * PR-size and divergence budgets are fixed by the project rules.
 */
/**
 * Nearest ancestor (or self) containing a `.git` entry — a directory for a
 * normal clone, a file for a linked worktree. Falls back to `cwd` when no
 * repository marker is found, so the config lookup degrades to the old
 * cwd-relative behavior instead of escaping to an unrelated parent.
 */
function repoRootFor(cwd: string): string {
  let dir = cwd;
  for (let i = 0; i < 64; i++) {
    try {
      if (existsSync(join(dir, ".git"))) return dir;
    } catch {
      // unreadable dir: keep walking
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return cwd;
}

function fileSizeConfigFor(cwd: string): FileSizeConfig {
  try {
    const raw = JSON.parse(readFileSync(join(repoRootFor(cwd), ".pi", "repo-gates.json"), "utf8"));
    return resolveFileSizeConfig(raw?.fileSize ?? raw);
  } catch {
    return resolveFileSizeConfig(undefined);
  }
}

function fileSizeBlockReason(verdict: FileSizeVerdict, config: FileSizeConfig): string {
  const maxTokens = config.maxTokens;
  const lines = verdict.blocked.map((f) => {
    const state = f.isNew ? "new file" : `grew from ${f.before === null ? "?" : `${Math.ceil((f.before ?? 0) / config.bytesPerToken)} tokens`}`;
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

export default function repoGates(pi: ExtensionAPI) {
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
      const config = fileSizeConfigFor(site.cwd);
      let verdict: FileSizeVerdict;
      try {
        verdict = await checkFileSize(runner, config);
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
        return { block: true, reason: fileSizeBlockReason(verdict, config) };
      }
    }

    // --- push sites: divergence then PR-size ---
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
    }

    for (const message of warnings) warn(ctx, pi, message);
    return;
  });
}
