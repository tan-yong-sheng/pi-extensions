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
import { DcgClient } from "./lib/dcg-client.ts";
import { resolveExecutable } from "./lib/resolve-bin.ts";
import { shellQuote } from "./lib/shell-quote.ts";
import {
  extractInnerCommands,
  redirectTail,
  splitSegments,
  splitWords,
  substitutionSpans,
} from "./lib/shell-tokenize.ts";
import { unwrapPrefixes } from "./lib/unwrap-prefixes.ts";

let resolvedBin: string | null = null;

/**
 * The dcg executable.
 *
 * An explicit `DCG_BIN` wins unchanged, so a caller that points at a specific
 * build still gets exactly that. Without one, `resolveExecutable` checks the
 * platform bin directories (`~/.local/bin`, Homebrew) before PATH, because a
 * dcg installed there is invisible to a bare `spawn("dcg")` and the guard
 * would fail open without ever saying so. The bare name stays as the last
 * resort: if nothing resolves, spawning it produces the ENOENT that fails
 * open, which is the documented behaviour.
 *
 * Read at use time so a changed `DCG_BIN` is honoured.
 */
function dcgBin(): string {
  const override = process.env.DCG_BIN?.trim();
  if (override) return override;
  if (resolvedBin === null) resolvedBin = resolveExecutable({ names: "dcg" }) ?? "dcg";
  return resolvedBin;
}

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

/**
 * The warm dcg server.
 *
 * dcg compiles 101 enabled regex packs on every process start (~95 ms of the
 * ~96 ms a `dcg --robot test` call costs). Keeping one `dcg mcp-server`
 * alive for the session moves that cost to a one-time ~29 ms startup and
 * answers each question in ~0.9 ms.
 *
 * The server is the PRIMARY path. `dcgDecision` (the spawn path) is the
 * FALLBACK, used when the server cannot be started or has died. Both paths
 * run the same rule engine with the same dialect, so they reach the same
 * verdict; `dcg-guard.test.ts` holds that equivalence in place.
 */
let server: DcgClient | null = null;
let serverBin: string | null = null;

/** The server for the current `DCG_BIN`, replaced when that value changes. */
function dcgServer(): DcgClient {
  const bin = dcgBin();
  if (server && serverBin !== bin) {
    server.stop();
    server = null;
  }
  if (!server) {
    server = new DcgClient({ bin });
    serverBin = bin;
  }
  return server;
}

/**
 * Ask the warm server. Returns null when the server could not answer, which
 * is the caller's signal to fall back to the spawn path.
 */
async function dcgDecisionFromServer(command: string): Promise<Decision | null> {
  try {
    const verdict = await dcgServer().check(command, "posix");
    if (verdict.allowed) return { deny: false, reason: "" };
    const reason = verdict.reason ?? "Blocked by dcg (destructive command).";
    // A parse failure is not evidence of a destructive command; fail open.
    if (isDcgSegmentFailure(reason)) return UNAVAILABLE;
    return { deny: true, reason: verdict.ruleId ? `${reason} [${verdict.ruleId}]` : reason };
  } catch {
    // The server is unreachable or misbehaving. Drop it so the next call
    // rebuilds it, and let the caller fall back.
    server?.stop();
    server = null;
    return null;
  }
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
      child = spawn(dcgBin(), ["--robot", "test", "--dialect", "posix", command], {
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
  let quoted = false;
  const escape = (part: string): string => part.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const open = (): void => {
    if (!quoted) {
      out += '"';
      quoted = true;
    }
  };
  const close = (): void => {
    if (quoted) {
      out += '"';
      quoted = false;
    }
  };
  open();
  for (const span of substitutionSpans(text)) {
    // `<(…)`/`>(…)` is literal inside double quotes, so it has to sit
    // outside them; `$(…)` and backticks expand inside double quotes and
    // stay put.
    if (text[span.start] === "<" || text[span.start] === ">") {
      out += escape(text.slice(last, span.start));
      close();
      out += text.slice(span.start, span.end);
      open();
    } else {
      out += escape(text.slice(last, span.start)) + text.slice(span.start, span.end);
    }
    last = span.end;
  }
  out += escape(text.slice(last));
  close();
  return out;
}

/** A segment and the separator before it in the source. */
type SegmentWithSep = { text: string; sep: string };

/** `splitSegments` with each segment's preceding separator (`|`, `&&`, ...). */
function splitWithSeps(command: string): SegmentWithSep[] {
  const seps: string[] = [];
  return splitSegments(command, seps).map((text, i) => ({ text, sep: seps[i] ?? "" }));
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
function joinSegments(segments: SegmentWithSep[]): string {
  const explicitSep = (sep: string): string | undefined => {
    if (["|", "|&", "&&", "||", "&"].includes(sep)) return ` ${sep} `;
    if (sep === ";") return " ; ";
    if (sep === "\n") return " ; ";
    return undefined;
  };
  let out = "";
  let prev = "";
  // One entry per open paren: true when it opened a process substitution.
  const hugClose: boolean[] = [];
  segments.forEach((seg, idx) => {
    const text = seg.text;
    if (idx === 0) {
      out = text;
      prev = text;
      return;
    }
    if (text === "(") {
      const hug = /[<>]$/.test(prev);
      hugClose.push(hug);
      out += (explicitSep(seg.sep) ?? (hug ? "" : " ")) + text;
    } else if (text === ")") {
      out += (hugClose.pop() === true ? "" : " ") + text;
    } else {
      // Keep a real pipe/and/or separator: flattening it to `;` turns
      // `git status | sh` into `git status ; sh`, which dcg allows.
      const sep = explicitSep(seg.sep) ?? (prev === "(" || /[<>]$/.test(prev) ? " " : " ; ");
      out += sep + text;
    }
    prev = text;
  });
  return out;
}

export function dcgInput(command: string): string {
  let changed = false;
  const out: SegmentWithSep[] = [];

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
  const rewrite = (seg: SegmentWithSep): SegmentWithSep[] => {
    let current = seg.text;
    let segChanged = false;
    // Redirections dropped by each descent: the outer segment's tail, then
    // the payload's own tail. Both still apply to what finally runs, so
    // they are re-appended together.
    const tails: string[] = [];
    const withTails = (text: string): string => {
      const tail = tails.filter((t) => t !== "").join(" ");
      return tail === "" ? text : `${text} ${tail}`;
    };
    for (;;) {
      const words = splitWords(current);
      const unwrapped = unwrapPrefixes(words.map((w) => w.text));
      if (!unwrapped.rtk) break;
      changed = true;
      segChanged = true;
      const scan = unwrapped.scans[0];
      if (scan !== undefined) {
        const parts = splitWithSeps(scan);
        if (parts.length > 1) {
          const inner = parts.flatMap((part) => rewrite(part));
          const tail = redirectTail(current);
          if (tail !== "") tails.push(tail);
          // One command per line: a part ending in `# comment` must not
          // comment out the closing `; }`, and a here-doc body keeps its
          // own lines. Inside the group the parts are joined with the same
          // marker-aware rule as top-level segments, so a process
          // substitution in the payload stays valid shell.
          return [{ text: withTails(`{\n${joinSegments(inner)}\n}`), sep: seg.sep }];
        }
        if (scan === current) break; // no progress: stop instead of looping
        const outerTail = redirectTail(current);
        if (outerTail !== "") tails.push(outerTail);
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
      const before = current;
      current = unwrapped.rest
        .map((t, idx) =>
          aligned && words[k + idx].expands ? liveQuote(t) : shellQuote(t),
        )
        .join(" ");
      // Token rebuilds drop redirections; put this level's own tail back
      // (the payload's redirects, not just the outer segment's).
      const ownTail = redirectTail(before);
      if (ownTail !== "") tails.push(ownTail);
    }
    if (!segChanged) return [{ text: seg.text, sep: seg.sep }];
    return [{ text: withTails(current), sep: seg.sep }];
  };

  for (const seg of splitWithSeps(command)) out.push(...rewrite(seg));
  // A substitution runs its command even when the outer word is quoted, so
  // an rtk inside `$(…)`/backticks still executes: rewrite those inner
  // commands too and append them as extra segments for dcg to judge.
  const extras: SegmentWithSep[] = [];
  for (const seg of out) {
    for (const inner of extractInnerCommands(seg.text)) {
      const rewritten = dcgInput(inner);
      if (rewritten !== inner) extras.push({ text: rewritten, sep: ";" });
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
      // The warm server first; the spawn path when it cannot answer.
      // Both see the same rewritten command: the rtk wrappers are
      // unwrapped before dcg judges anything.
      const rewritten = dcgInput(command);
      decision =
        (await dcgDecisionFromServer(rewritten)) ?? (await dcgDecision(rewritten));
    } catch {
      // Anything unexpected inside the guard is a guard failure, not a
      // reason to abort the tool call.
      decision = UNAVAILABLE;
    }
    if (decision.deny) {
      return { block: true, reason: decision.reason };
    }
  });

  // The server is a child process. Tear it down when the session ends so it
  // does not outlive Pi.
  pi.on("session_shutdown", () => {
    server?.stop();
    server = null;
  });
}
