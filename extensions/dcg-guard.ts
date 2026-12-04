// dcg-guard.ts — block destructive shell commands with dcg
// https://github.com/Dicklesworthstone/destructive_command_guard
//
// Vendored from the recipe in dcg's docs/pi-integration.md. dcg ships no Pi
// installer (its `dcg install` targets OMP and other agents, not Pi), so this
// file is copied by hand and maintained here. Fixes to the *rules* go to dcg;
// fixes to this adapter go to this repo.
import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBashToolCall } from "./lib/bash-tool-call.ts";
import { shellQuote } from "./lib/shell-quote.ts";
import {
  extractInnerCommands,
  redirectTail,
  splitSegments,
  splitWords,
  substitutionSpans,
} from "./lib/shell-tokenize.ts";
import { unwrapPrefixes } from "./lib/unwrap-prefixes.ts";

const DCG_BIN = process.env.DCG_BIN ?? "dcg";

type Decision = { deny: boolean; reason: string };

// Fail open when dcg itself cannot run (not installed, fd exhaustion, ...),
// so a broken install never wedges Pi. Flip this to fail closed instead.
const UNAVAILABLE: Decision = { deny: false, reason: "" };

/**
 * True when dcg's denial is a parse failure, not a destructive-command match.
 * dcg misreads some heredocs as PowerShell and answers exit 1 with "A visible
 * PowerShell alias/executable block script has syntax that dcg cannot safely
 * segment". That is a guard limitation: dcg found no dangerous command, it
 * just could not read the line. Blocking on it stopped legitimate
 * `git commit -F - <<'EOF'` and `gh pr create --body-file` work (30-day trace).
 * A real deny names a rule_id and its reason never contains this phrase.
 */
export function isDcgSegmentFailure(reason: string): boolean {
  return /cannot safely segment/i.test(reason);
}

function dcgDecision(command: string): Promise<Decision> {
  return new Promise((resolve) => {
    // Resolve exactly once: "error" and "close" can both fire, and a
    // synchronous spawn failure must not race a later event.
    let settled = false;
    const settle = (decision: Decision) => {
      if (settled) return;
      settled = true;
      resolve(decision);
    };

    // Pi runs on Bun, and Bun's spawn() differs from Node in two ways that
    // matter here: a failed posix_spawn (ENOENT, ENFILE, EAGAIN, ...) is
    // thrown synchronously from spawn() rather than delivered as an "error"
    // event, and when the stdio pipes cannot be set up the returned child can
    // have no `stdout` at all. Handle both, or the extension crashes and the
    // host aborts the tool call instead of failing open.
    let child: ChildProcess;
    try {
      child = spawn(DCG_BIN, ["--robot", "test", "--dialect", "posix", command], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      settle(UNAVAILABLE);
      return;
    }

    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.on("error", () => settle(UNAVAILABLE));

    child.on("close", (code) => {
      if (code === 1) {
        // Denied. The reason lives in the robot-mode JSON.
        let reason = "Blocked by dcg (destructive command).";
        try {
          const parsed = JSON.parse(stdout) as { reason?: unknown; rule_id?: unknown } | null;
          if (typeof parsed?.reason === "string") reason = parsed.reason;
          // A parse failure is not evidence of a destructive command; fail open.
          if (isDcgSegmentFailure(reason)) {
            settle(UNAVAILABLE);
            return;
          }
          if (typeof parsed?.rule_id === "string") reason += ` [${parsed.rule_id}]`;
        } catch {
          /* keep the default reason */
        }
        settle({ deny: true, reason });
      } else {
        // 0 = allowed; >=3 = dcg error -> fail open.
        settle(UNAVAILABLE);
      }
    });
  });
}

/**
 * The `rtk` extension rewrites recognised commands before this handler
 * runs, and dcg has no `rtk` wrapper rule: `rtk git push --force` parses
 * as the program `rtk` and every structured deny is missed. Rewrite only
 * the segments rtk touched — proxy passthrough and executor argv forms
 * become the inner command, `-c`/`--shell` payloads become their script
 * text — and leave every other segment byte-identical for dcg's own
 * parser. Segments joined with `;` keep every simple command dcg would
 * have seen; operators between them do not change deny matching.
 *
 * Three details keep the rewrite honest: words the shell would expand
 * (`$(…)`, `` `…` ``, `$VAR`) stay live instead of being single-quoted
 * into literals; a segment's redirection tail is re-appended because
 * tokenizing drops it; and an `rtk` inside a command substitution is
 * appended as its own segment, since the substitution executes it.
 */
/** Double-quote a word that carries a live shell expansion, keeping the
 * expansion live for dcg: `$` and backticks stay unescaped inside double
 * quotes, only `"` and `\` are escaped. Re-emitting such a word through
 * `shellQuote` would single-quote it and hide the substitution from dcg.
 *
 * A substitution body is copied byte for byte. The shell parses `$(…)` in a
 * fresh quoting context, so escaping a `"` or `\` in there changes the
 * nested command's arguments: `$(printf "%s" x)` prints `x`, but
 * `$(printf \"%s\" x)` prints `"x"`, and dcg would be judging text the
 * shell never runs. */
function liveQuote(text: string): string {
  let out = "";
  let last = 0;
  const escape = (part: string): string => part.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  for (const span of substitutionSpans(text)) {
    out += escape(text.slice(last, span.start)) + text.slice(span.start, span.end);
    last = span.end;
  }
  return `"${out}${escape(text.slice(last))}"`;
}

/** Join rewritten segments back into one command line. `splitSegments`
 * emits bare `(` and `)` as marker segments for subshells and process
 * substitutions; a `;` next to a marker (`( ; cmd ; )`, `cat < ; ( …`)
 * is invalid shell, so markers hug their neighbour — and a `(` right
 * after a `<`/`>` redirect operator — with a space instead.
 *
 * A `(` directly after `<`/`>` is process substitution, not a redirect
 * whose target is a subshell: `<(`/`>(` is one token, and a space there
 * makes bash reject the line (`echo < ( cmd )`) or changes what runs.
 * The matching `)` must hug back for the same reason. */
function joinSegments(segments: string[]): string {
  let out = "";
  let prev = "";
  // One entry per open paren: true when it opened a process substitution.
  const hugClose: boolean[] = [];
  segments.forEach((seg, idx) => {
    if (idx === 0) {
      out = seg;
      prev = seg;
      return;
    }
    if (seg === "(") {
      const hug = /[<>]$/.test(prev);
      hugClose.push(hug);
      out += (hug ? "" : " ") + seg;
    } else if (seg === ")") {
      out += (hugClose.pop() === true ? "" : " ") + seg;
    } else {
      const sep = prev === "(" || /[<>]$/.test(prev) ? " " : " ; ";
      out += sep + seg;
    }
    prev = seg;
  });
  return out;
}

export function dcgInput(command: string): string {
  let changed = false;
  const out: string[] = [];

  /** Rewrite one segment, returning the segment(s) dcg should see. A
   * `-c`/`--shell` payload is a script, so it is split into its own
   * commands and each one rewritten: re-tokenizing the whole payload as a
   * single word list turns its `;` into an argument
   * (`echo one ; git push` became `echo one ';' git push`), which hides
   * every command after the first from dcg.
   *
   * A multi-command payload is wrapped in a brace group before the outer
   * segment's redirections are re-appended, so `> log` still applies to the
   * whole script and not only to its last command. */
  const rewrite = (seg: string): string[] => {
    let current = seg;
    let segChanged = false;
    for (;;) {
      const words = splitWords(current);
      const unwrapped = unwrapPrefixes(words.map((w) => w.text));
      if (!unwrapped.rtk) break;
      changed = true;
      segChanged = true;
      const scan = unwrapped.scans[0];
      if (scan !== undefined) {
        const parts = splitSegments(scan);
        if (parts.length > 1) {
          const inner = parts.flatMap((part) => rewrite(part));
          const tail = redirectTail(seg);
          // One command per line: a part ending in `# comment` must not
          // comment out the closing `; }`, and a here-doc body keeps its
          // own lines. dcg parses and judges inside brace groups.
          const group = `{\n${inner.join(" ;\n")}\n}`;
          return [tail === "" ? group : `${group} ${tail}`];
        }
        if (scan === current) break; // no progress: stop instead of looping
        current = scan;
        continue;
      }
      if (unwrapped.rest.length === 0) {
        current = ":"; // help/version: runs nothing
        continue;
      }
      // `rest` is always a suffix of the token list, so the words' expands
      // flags line up with it: a word the shell would expand stays live
      // instead of being single-quoted into a literal.
      const k = words.length - unwrapped.rest.length;
      const aligned =
        k >= 0 && unwrapped.rest.every((t, idx) => t === words[k + idx].text);
      current = unwrapped.rest
        .map((t, idx) =>
          aligned && words[k + idx].expands ? liveQuote(t) : shellQuote(t),
        )
        .join(" ");
    }
    if (!segChanged) return [seg];
    // Token rebuilds drop redirections; put the segment's own tail back.
    const tail = redirectTail(seg);
    return [tail === "" ? current : `${current} ${tail}`];
  };

  for (const seg of splitSegments(command)) out.push(...rewrite(seg));
  // A substitution runs its command even when the outer word is quoted, so
  // an rtk inside `$(…)`/backticks still executes: rewrite those inner
  // commands too and append them as extra segments for dcg to judge.
  const extras: string[] = [];
  for (const seg of out) {
    for (const inner of extractInnerCommands(seg)) {
      const rewritten = dcgInput(inner);
      if (rewritten !== inner) extras.push(rewritten);
    }
  }
  if (!changed && extras.length === 0) return command;
  return joinSegments([...out, ...extras]);
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (!isBashToolCall(event)) return;
    const command = event.input.command;
    if (!command.trim()) return;

    let decision: Decision;
    try {
      decision = await dcgDecision(dcgInput(command));
    } catch {
      // Anything unexpected inside the guard is a guard failure, not a
      // reason to abort the tool call.
      decision = UNAVAILABLE;
    }
    if (decision.deny) {
      return { block: true, reason: decision.reason };
    }
  });
}
