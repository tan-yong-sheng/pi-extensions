// git-push-annotations.ts — annotate a failed `git push` result with what the
// pipe hid and which lefthook job failed.
//
// Evidence (30-day trace mining, 2026-11): 81% of `git push` calls pipe to
// `tail`/`head`, which cuts the pre-push hook's output; 44 pre-push failures
// in the window ended in "or use --no-verify to pass." with the hook name
// elided. The agent then re-ran the same push or guessed. This is passive
// (ADR-0006): it never blocks, it only appends a note to the tool result.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import { bashExitCode, bashOutputText } from "./lib/bash-result.ts";
import { boundedText } from "./lib/output-limits.ts";

/** Ceiling on one appended note. Every note here is a fixed sentence plus a
 * job name, so this only fires if a pathological number of jobs failed. */
const MAX_NOTE_CHARS = 1200;

/** True when a `git push` command pipes its output through tail/head. */
export function truncatedByTail(command: string): boolean {
  return /\bgit\s+push\b[^|]*\|\s*(?:sudo\s+)?(?:tail|head)\b/.test(command);
}

/** Strip ANSI escapes so lefthook's box markers are matchable. */
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * Names of lefthook jobs the run summary marked as failed. Lefthook v2 prints
 * `🥊 <name> (<time> seconds)` for a failed job and `✔️ <name>` for a passed
 * one; older versions used `✗`. Verified against lefthook v2.2.2.
 */
export function failingLefthookJobs(output: string): string[] {
  const text = stripAnsi(output);
  const jobs = new Set<string>();
  for (const re of [/🥊\s*([A-Za-z0-9_.-]+)/g, /✗\s*([A-Za-z0-9_.-]+)/g]) {
    for (const match of text.matchAll(re)) jobs.add(match[1]);
  }
  return [...jobs];
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_result", (event) => {
    if (!isBashToolResult(event)) return;
    const input = event.input as { command?: unknown } | undefined;
    const command = typeof input?.command === "string" ? input.command : "";
    if (!/\bgit\s+push\b/.test(command)) return;

    const code = bashExitCode(event);
    const failed = event.isError || (code !== undefined && code !== 0);
    if (!failed) return;

    const output = bashOutputText(event);
    const notes: string[] = [];

    if (truncatedByTail(command)) {
      notes.push(
        "[git-push-annotations] This push piped through `tail`/`head`, so earlier output — including any pre-push hook failure — was cut. To see the full hook log, re-run `git push` without the pipe."
      );
    }

    const jobs = failingLefthookJobs(output);
    if (jobs.length > 0) {
      notes.push(
        `[git-push-annotations] Push failed in lefthook pre-push job(s): ${jobs.join(", ")}. See lefthook.yml for what each checks; fix the cause and re-push.`
      );
    } else if (/lefthook|pre-push|--no-verify/i.test(output)) {
      notes.push(
        "[git-push-annotations] Push failed in a git hook. If the output above was truncated, re-run `git push` without the pipe to see which hook failed."
      );
    }

    if (notes.length === 0) return;
    return {
      content: [...event.content, { type: "text", text: boundedText(notes.join("\n"), MAX_NOTE_CHARS, "push annotation") }],
      // Appending to content without returning structuredContent would drop it.
      structuredContent: event.structuredContent,
    };
  });
}
