// status-log.ts
//
// Deep-read composition for `bg_task action=status` (plan Option A,
// approved 2026-09-27; blocking questions Q-A/Q-B answered 2026-10-01).
//
// Pure and import-safe: no pi, no pueue spawn, no fs. `handleAction` takes
// 17 positional params and has no unit-test entry point, so everything that
// decides *what the status read says* lives here, where a test can reach it.
// The tool body only fetches (with the resolved cap) and concatenates.

/** Q-A decision: `logLines="all"` fetches this many lines. Never maps to
 * pueue `--full` — the daemon's own help warns the JSON "cannot be
 * streamed" and huge logs "can use all of your machine's RAM". */
export const DEEP_READ_LINES = 200;

/** Ceiling for an explicit `logLines` integer. `all` means DEEP_READ_LINES; an
 * integer means exactly N, up to this cap.
 *
 * The bound is not about what this extension keeps — MAX_CLI_OUTPUT_CHARS
 * already caps that, after the fact. It is about the daemon: `pueue log
 * --json --lines N` makes pueued materialize a non-streamable JSON blob, and
 * its own help warns that huge logs "can use all of your machine's RAM". An
 * uncapped integer lets a caller hand the daemon an unbounded job, so the
 * ceiling is applied where the request becomes a `--lines` value. */
export const MAX_LOG_LINES = 1000; // Bounds LINE COUNT only. A single very long line can still produce a large response; the 8 MB `runPueue` cap applies to the client side, after pueued has built it, so it does not bound daemon allocation.

export type LogLinesRequest = "all" | number | undefined;

/** Validate the raw `logLines` tool param. Garbage drops to `undefined`
 * (default tail), the same fail-open contract as `parsePriority`/`parseDelay`.
 * The schema already constrains the shape; this is belt-and-braces because
 * the value crosses an untyped `params` record. */
export function parseLogLines(raw: unknown): LogLinesRequest {
	if (raw === "all") return "all";
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
	return undefined;
}

/** The `pueue log --lines N` value for a request. Default path is
 * byte-identical to pre-Option-A behavior (`--lines LOG_LINES`). An explicit
 * integer is honoured exactly, then clamped to MAX_LOG_LINES so the daemon
 * never receives an unbounded `--lines`. `parseLogLines` stays a pure
 * validator: clamping lives here, where the request becomes a CLI argument,
 * which also keeps the original request available for `logLinesClampNote`. */
export function logLinesArg(requested: LogLinesRequest, defaultLines: number): number {
	if (requested === "all") return DEEP_READ_LINES;
	if (requested !== undefined) return Math.min(requested, MAX_LOG_LINES);
	return defaultLines;
}

/** Disclose a clamped request. Fires on the request, not the output, so it
 * appears even when the tail never filled the cap — otherwise a running task
 * read at a clamped depth would silently answer a different question than
 * the one asked. Undefined when nothing was clamped, including `all`. */
export function logLinesClampNote(requested: LogLinesRequest, cap: number): string | undefined {
	if (typeof requested !== "number" || requested <= cap) return undefined;
	return `Requested ${requested} lines, above the ${cap}-line ceiling \u2014 showing the last ${cap}.`;
}

/** Physical line count of a returned tail. A trailing newline is a line
 * terminator, not an extra line; empty output is zero lines. */
export function countTailLines(output: string): number {
	if (!output) return 0;
	const lines = output.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

/**
 * Which of the three shapes a `pueue log --json` read came back in.
 *
 * Split out because the destructive case is easy to get wrong and impossible
 * to see from the call site: `runPueue` terminates the child once stdout
 * reaches its 8 MB cap, so a large log arrives as a PARTIAL body under a
 * non-zero exit. A shape test of `code === 0 && stdout` skips parsing there
 * and reports an empty log — telling the caller a task that produced megabytes
 * produced nothing.
 */
export type LogReadShape = "empty" | "decode-attempt" | "undecodable";

export function logReadShape(read: { code: number | null; stdout: string }): LogReadShape {
	if (!read.stdout.trim()) return "empty";
	if (read.code !== 0) return "undecodable";
	return "decode-attempt";
}

/** The `--- tail (N lines) ---` block. N is the cap actually requested —
 * identical to the old hard-coded template when the default is in effect.
 * `decodeNote` replaces the empty placeholder when the fetch returned
 * something that would not parse, so a truncated read is never reported as an
 * empty log. */
export function composeStatusTail(cap: number, output: string, decodeNote?: string): string {
	return `--- tail (${cap} lines) ---\n${output || decodeNote || "(no output yet)"}`;
}

/** Q-B decision: the truncation note fires on TERMINAL tasks only — a
 * running task's short tail is a live window, not a truncation, and
 * prompting there invites the polling the tool description forbids.
 *
 * Firing gate: the returned tail filled the requested cap. That is the
 * sole signal pueue exposes (no `total_lines` in `pueue log --json`), so
 * an exactly-cap-line log false-positives once — accepted by decision
 * (cost: one wasted call) over per-call bookkeeping.
 */
export function statusTruncationNote(input: {
	cap: number;
	fetchedLines: number;
	terminal: boolean;
}): string | undefined {
	if (!input.terminal) return undefined;
	if (input.fetchedLines < input.cap) return undefined;
	const base = `\u2026 earlier output truncated \u2014 showing the last ${input.cap} lines.`;
	return input.cap < DEEP_READ_LINES ? `${base} Deeper read: logLines=${DEEP_READ_LINES} or logLines=all.` : base;
}
