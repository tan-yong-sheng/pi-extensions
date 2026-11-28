// chain-exit-code.ts — annotate a failed compound bash command whose non-zero
// exit code came from the LAST segment, not the git/gh command earlier in it.
//
// Evidence (30-day trace mining, 2026-11): 548 of 1474 failed git/gh-touching
// bash calls (37%) were chains like
//   `git status --short | head; git log --oneline -5; ls docs/design-plans 2>/dev/null`
// where `ls` (missing dir) set the exit code and the agent could misread git
// as failed. Passive (ADR-0006): appends a note, never blocks.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import { splitSegments, splitTokens } from "./lib/shell-tokenize.ts";
import { bashExitCode } from "./lib/bash-result.ts";
import { boundedText } from "./lib/output-limits.ts";

const GIT_GH = /\b(?:git|gh)\b/;

/** Ceiling on the appended note; the note is a fixed sentence plus a snippet. */
const MAX_NOTE_CHARS = 800;

/**
 * Commands that usually continue a pipe (`git log | head`) rather than run as
 * their own step. `splitSegments` splits on `|`, so `git log | head` yields
 * `["git log", "head"]`; without this filter every piped git command would
 * look like a chain whose exit code came from `head`.
 */
const PIPE_FILTERS = new Set([
  "tail", "head", "cat", "grep", "egrep", "fgrep", "awk", "sed", "wc", "sort",
  "uniq", "jq", "cut", "tr", "column", "less", "more", "tee",
]);

/**
 * `&&` and `||` short-circuit, and `&` backgrounds, so the shell may never run
 * the last segment: in `git push && npm test` a failed push stops the line and
 * `npm test` never starts, yet it is still the last segment. Only `;` and a
 * newline guarantee every segment ran, so only those chains can be blamed on
 * the last one. A quoted `&&` also silences the note — a false negative is
 * cheap, a wrong owner sends the agent to a command that never ran.
 */
const SHORT_CIRCUIT = /&&|\|\||(?<![&>])&(?![&>])/;

/**
 * Note text when `command` is a compound command whose last segment is not
 * git/gh but an earlier segment is, and the call failed. Returns null when the
 * heuristic does not apply.
 */
export function chainExitNote(command: string): string | null {
  // A skipped last segment carries the exit code of nothing, so the whole
  // attribution falls apart the moment the line can short-circuit.
  if (SHORT_CIRCUIT.test(command)) return null;

  const segments = splitSegments(command);
  if (segments.length < 2) return null;

  const last = segments[segments.length - 1].trim();
  if (last.length === 0) return null;

  const lastCmd = splitTokens(last)[0];
  if (lastCmd !== undefined && PIPE_FILTERS.has(lastCmd)) return null;

  const earlier = segments.slice(0, -1);
  if (!earlier.some((s) => GIT_GH.test(s))) return null;
  if (GIT_GH.test(last)) return null;

  const snippet = last.length > 80 ? `${last.slice(0, 77)}...` : last;
  return boundedText(
    `[chain-exit] Compound command: the non-zero exit code came from the LAST segment (\`${snippet}\`), not from the git/gh command(s) before it. Those earlier commands may have succeeded — read their output above before assuming git/gh failed.`,
    MAX_NOTE_CHARS,
    "chain-exit note"
  );
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_result", (event) => {
    if (!isBashToolResult(event)) return;
    const input = event.input as { command?: unknown } | undefined;
    const command = typeof input?.command === "string" ? input.command : "";
    if (!command) return;

    const code = bashExitCode(event);
    const failed = event.isError || (code !== undefined && code !== 0);
    if (!failed) return;

    const note = chainExitNote(command);
    if (!note) return;

    return {
      content: [...event.content, { type: "text", text: note }],
      structuredContent: event.structuredContent,
    };
  });
}
