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
 * byte-identical to pre-Option-A behavior (`--lines LOG_LINES`). */
export function logLinesArg(requested: LogLinesRequest, defaultLines: number): number {
	if (requested === "all") return DEEP_READ_LINES;
	if (requested !== undefined) return requested;
	return defaultLines;
}

/** Physical line count of a returned tail. A trailing newline is a line
 * terminator, not an extra line; empty output is zero lines. */
export function countTailLines(output: string): number {
	if (!output) return 0;
	const lines = output.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines.length;
}

/** The `--- tail (N lines) ---` block. N is the cap actually requested —
 * identical to the old hard-coded template when the default is in effect. */
export function composeStatusTail(cap: number, output: string): string {
	return `--- tail (${cap} lines) ---\n${output || "(no output yet)"}`;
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
	requested: LogLinesRequest;
	cap: number;
	fetchedLines: number;
	terminal: boolean;
}): string | undefined {
	if (!input.terminal) return undefined;
	if (input.fetchedLines < input.cap) return undefined;
	const base = `\u2026 earlier output truncated \u2014 showing the last ${input.cap} lines.`;
	return input.cap < DEEP_READ_LINES ? `${base} Deeper read: logLines=${DEEP_READ_LINES} or logLines=all.` : base;
}
