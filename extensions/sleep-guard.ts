// sleep-guard.ts — block bash commands that wait on a foreground `sleep`
//
// AGENTS.md says "do not poll" in prose: polling burns a whole turn to learn
// nothing, and the harness already has a door for it (`bg_task` with a
// follow-up, or a scheduled wakeup). Prose is advisory; the model can always
// decide a poll is cheaper than a re-dispatch. This makes the rule structural —
// a blocked tool call cannot be argued with.
//
// The token rule is ported from pstack's `sleep-wait.ts` (MIT), which is
// deliberately *not* a shell parser: heredoc bodies, quoted strings and comments
// are stripped first, then `sleep <literal>` of at least MIN_WAIT_S blocks
// anywhere in the line unless that sleep is itself directly backgrounded.
//
// It errs toward blocking: a wrongly blocked command costs one rephrased turn,
// a missed poll loop costs minutes. Known misses and over-blocks are listed in
// `__tests__/sleep-guard.test.ts`, so changing one is a visible decision rather
// than a silent drift.
//
// PI_SLEEP_GUARD_MIN_S raises or lowers the threshold; 0 disables the guard.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";

const DEFAULT_MIN_WAIT_S = 2;
const SLEEP_UNITS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

function configuredMinWait(): number {
  const raw = process.env.PI_SLEEP_GUARD_MIN_S;
  if (raw === undefined) return DEFAULT_MIN_WAIT_S;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MIN_WAIT_S;
}

/** Seconds a literal sleep argument asks for (30, 2.5, 1m, 1m30s, infinity); 0 when not literal. */
export function sleepSeconds(arg: string): number {
  if (/^inf(inity)?$/.test(arg)) return Infinity;
  const parts = arg.match(/\d*\.?\d+[smhd]?/g);
  if (!parts || parts.join("") !== arg) return 0;
  return parts.reduce((sum, part) => {
    const unit = /[smhd]$/.exec(part)?.[0] ?? "";
    return sum + Number(part.slice(0, part.length - unit.length)) * SLEEP_UNITS[unit];
  }, 0);
}

/** One line with quoted strings replaced by "" and any comment cut off. */
function stripQuotesAndComment(line: string): string {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) {
        quote = undefined;
        out += '""';
      }
    } else if (c === "\\") {
      out += c + (line[i + 1] ?? "");
      i++;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) break;
    else out += c;
  }
  return out;
}

/** The text the shell would run: heredoc bodies, quoted strings and comments removed. */
function shellText(command: string): string {
  const kept: string[] = [];
  let terminator: string | undefined;
  for (const line of command.split("\n")) {
    if (terminator !== undefined) {
      if (line.trim() === terminator) terminator = undefined;
      continue;
    }
    kept.push(stripQuotesAndComment(line));
    terminator = /<<-?\s*(["']?)(\w+)\1/.exec(line)?.[2];
  }
  return kept.join("\n");
}

/**
 * Whether a command line waits on a foreground `sleep`.
 *
 * `minWaitS` of 0 or less is never a wait, which is how the env override disables
 * the guard without a second branch at the call site.
 */
export function isForegroundWait(command: string, minWaitS = DEFAULT_MIN_WAIT_S): boolean {
  if (minWaitS <= 0) return false;
  for (const m of shellText(command).matchAll(/\bsleep\s+([^\s;|&()<>]+)\s*(&(?![&>]))?/g)) {
    if (m[2] === undefined && sleepSeconds(m[1]) >= minWaitS) return true;
  }
  return false;
}

/**
 * `gh` subcommands an agent polls while waiting for CI. Only consulted once a
 * foreground sleep has already been found, so this never widens what blocks.
 */
const CI_POLL = /\bgh\s+(?:pr\s+(?:checks|view)\b|run\s+(?:watch|view)\b|api\s+(?:graphql\b|repos\/\S+\/(?:check-runs|actions\/runs)\b))/;

/**
 * A targeted reason for a `sleep` that only polls CI. The generic sleep block
 * says "do not poll"; this names the door to use instead, because the
 * CI-poll sleeps in the 30-day trace all hit the generic message and retried.
 */
export function ciWaitSteer(command: string): string | null {
  if (!CI_POLL.test(command)) return null;
  return [
    "Blocked: this waits on CI with a foreground `sleep`.",
    "Polling CI with sleep burns a turn per check and still reads a stale status.",
    "Instead: check once now (`gh pr checks`), and if checks are still pending, background the watcher — `bg_task` running `gh pr checks --watch` or `gh run watch <id>` — so its completion wakes you. Do not sleep-loop.",
  ].join("\n");
}

function blockReason(command: string): string {
  return [
    "Blocked: this command waits on a foreground `sleep`.",
    "",
    "A sleep spends a whole turn to learn nothing, and the answer is often already available:",
    "- The command should outlive the turn -> run it with bg_task (background). Its completion",
    "  wakes you; do not poll it.",
    "- You need to act later -> call schedule_wakeup, or use `/loop <interval> <prompt>`.",
    "- You need output from something already running -> check it with bg_task status once,",
    "  or wait for the follow-up.",
    "- The sleep is genuinely part of the command (a retry backoff, a rate limiter) -> say so",
    "  and keep it under the threshold, or background it with `&`.",
    "",
    `Command: ${command.slice(0, 200)}`,
  ].join("\n");
}

export default function sleepGuard(pi: ExtensionAPI) {
  const minWaitS = configuredMinWait();
  pi.on("tool_call", async (event) => {
    if (!isBashToolCall(event)) return;
    const command = String(event.input?.command ?? "");
    if (!isForegroundWait(command, minWaitS)) return;
    return { block: true, reason: ciWaitSteer(command) ?? blockReason(command) };
  });
}
