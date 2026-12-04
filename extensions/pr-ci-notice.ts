// pr-ci-notice.ts — name the CI-wait command right after a push, not only when
// a merge is already blocked.
//
// Evidence (session mining, 2026-11): of 15 merges blocked with "CI/checks
// still running", zero were followed by a `pr-wait` call and 9 retried the
// merge immediately; agents polled `gh pr checks` / the check-runs API by hand
// instead. The watcher exists and works — nothing named it at the moment it was
// needed, and by the time the guard spoke the agent had moved on. This hook is
// passive (ADR-0006): it never blocks, it only appends one note to the tool
// result.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import { runGh } from "./lib/gh-runner.ts";
import { parsePrUrl } from "./lib/pr-snapshot.ts";
import { bashExitCode, bashOutputText } from "./lib/bash-result.ts";
import { boundedText } from "./lib/output-limits.ts";
import { prWaitCommand } from "./lib/pr-wait.ts";

/** Ceiling on the appended note; the note is one fixed sentence per PR. */
const MAX_NOTE_CHARS = 1200;

/** `gh pr view` runs on a short leash: a slow network must not delay the push result. */
const GH_TIMEOUT_MS = 5000;

/** One PR the notice can name. */
export interface NoticedPr {
  number: number;
  /** OWNER/REPO, when the URL carried it. */
  slug?: string;
  /** Non-github.com host, when the URL carried one. */
  host?: string;
}

export interface GhResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type RunGh = (args: string[], cwd: string) => Promise<GhResult>;

/** Advisory `gh` runner on a short leash. Binary resolution and
 * PI_PR_GUARD_GH live in lib/gh-runner.ts. */
export async function defaultRunGh(args: string[], cwd: string): Promise<GhResult> {
  const result = await runGh(args, cwd, {
    timeoutMs: GH_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
}

/** The shell command a bash result came from. */
export function bashCommand(event: { input?: unknown }): string | undefined {
  const input = event.input;
  if (!input || typeof input !== "object") return undefined;
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : undefined;
}

/** True when the command pushes a branch (a dry run or a branch delete is not a CI trigger). */
export function isPush(command: string): boolean {
  // Allow global options (`git -C <dir> push`, `git -c key=val push`).
  if (!/\bgit(?:\s+-C\s+\S+|\s+-c\s+\S+)*\s+push\b/.test(command)) return false;
  return !/--dry-run|\s-n\b|--delete|\s-d\b|--prune/.test(command);
}

/**
 * The checkout a `git -C <dir> push` targets. Without it, a push from a
 * worktree was looked up in the session's cwd and the notice named that
 * checkout's PR instead (greptile P2 on PR #249). The last `-C` wins, as git
 * applies them in order.
 */
export function pushedCheckout(command: string): string | undefined {
  let dir: string | undefined;
  for (const segment of command.split(/[|;&]+/)) {
    if (!/\bgit\b/.test(segment) || !/\bpush\b/.test(segment)) continue;
    const matches = [...segment.matchAll(/(?:^|\s)-C\s+("[^"]+"|'[^']+'|\S+)/g)];
    if (matches.length > 0) {
      dir = matches[matches.length - 1][1].replace(/^["']|["']$/g, "");
    }
  }
  return dir;
}

/** True when the command creates a PR. */
export function isPrCreate(command: string): boolean {
  return /\bgh\s+pr\s+create\b/.test(command);
}

/** The created PR, from `gh pr create` output (which prints its URL). */
export function prFromCreateOutput(output: string): NoticedPr | undefined {
  const parsed = parsePrUrl(output);
  if (!parsed) return undefined;
  const host = parsed.host === "github.com" ? undefined : parsed.host;
  return {
    number: parsed.number,
    slug: `${parsed.owner}/${parsed.repo}`,
    ...(host ? { host } : {}),
  };
}

/** The open PR for the current branch, or undefined when there is none. */
export async function pushedPr(cwd: string, runGh: RunGh): Promise<NoticedPr | undefined> {
  const r = await runGh(["pr", "view", "--json", "number,state,url"], cwd);
  if (!r.ok) return undefined;
  let parsed: { number?: unknown; state?: unknown; url?: unknown };
  try {
    parsed = JSON.parse(r.stdout) as typeof parsed;
  } catch {
    return undefined;
  }
  if (parsed.state !== "OPEN" || typeof parsed.number !== "number") return undefined;
  const url = typeof parsed.url === "string" ? parsed.url : "";
  const prUrl = parsePrUrl(url);
  const host = prUrl && prUrl.host !== "github.com" ? prUrl.host : undefined;
  return {
    number: parsed.number,
    slug: prUrl ? `${prUrl.owner}/${prUrl.repo}` : undefined,
    ...(host ? { host } : {}),
  };
}

/** The appended note: the exact command that waits, so nothing is left to guess. */
export function ciNotice(pr: NoticedPr, source: "push" | "create"): string {
  const where = pr.slug ? ` (${pr.slug})` : "";
  const verb = source === "create" ? "opened" : "pushed";
  // HOST/OWNER/REPO keeps `gh pr checks` on the same host even when GH_HOST is set.
  const repo = pr.slug ? `${pr.host ?? "github.com"}/${pr.slug}` : undefined;
  return (
    `[pr-ci-notice] PR #${pr.number}${where} ${verb}; CI runs now. ` +
    `Wait for it before merging: \`${prWaitCommand(pr.number, repo)}\`. ` +
    "That single call returns when the checks finish: exit 0 = every check passed, 8 = still " +
    "pending, and any other nonzero exit = a check failed or the command itself failed (right " +
    "after a push that often means no checks exist yet, so read its output); " +
    "do not poll `gh pr checks` in a loop."
  );
}

export default function prCiNotice(pi: ExtensionAPI, runGh: RunGh = defaultRunGh) {
  pi.on("tool_result", async (event, ctx) => {
    if (!isBashToolResult(event)) return;
    const command = bashCommand(event);
    if (!command) return;
    const code = bashExitCode(event);
    if (event.isError || (code !== undefined && code !== 0)) return;
    // The command already waits for CI; a second notice would be noise.
    if (command.includes("gh pr checks") && command.includes("--watch")) return;

    const notices: string[] = [];
    const created = isPrCreate(command) ? prFromCreateOutput(bashOutputText(event)) : undefined;
    if (created) {
      notices.push(ciNotice(created, "create"));
    } else if (isPush(command)) {
      const pr = await pushedPr(pushedCheckout(command) ?? ctx.cwd, runGh);
      if (pr) notices.push(ciNotice(pr, "push"));
    }
    if (notices.length === 0) return;

    return {
      content: [
        ...event.content,
        { type: "text", text: boundedText(notices.join("\n"), MAX_NOTE_CHARS, "pr-ci-notice") },
      ],
      // Appending to content without returning structuredContent would drop it.
      structuredContent: event.structuredContent,
    };
  });
}