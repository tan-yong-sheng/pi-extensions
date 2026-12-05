// subagent-usage-recorder.ts — the parent-session seam that records a child
// run's model usage.
//
// A subagent runs in its OWN session, so the tokens and cost it spends never
// reach the parent session's messages: the footer totals, the session stats
// and the per-model breakdown under-count every child. `pi.appendUsage()` is
// the documented way to record usage the session's own messages do not
// carry.
//
// The seam is bound by the host at session_start (the API is only available
// while a session is live) and cleared at shutdown, like every other
// host-bound seam. Fire and forget: a failing recorder must never break the
// dispatch that produced the usage — a missing footer total beats a failed
// dispatch.
//
// Both child paths land here: a foreground child through
// `recordForegroundUsage`, a background child through `recordBackgroundUsage`
// (fed by the captured `pi --mode json` log). The aggregation itself lives
// in `subagent-usage.ts`; this module owns the bound recorder and the
// once-per-run dedupe.

import { createHash } from "node:crypto";
import { aggregateLogUsage, aggregateMessages, toUsageRecord, UsageSink, type UsageRecord } from "./subagent-usage.ts";
import type { PueueTask } from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";

// Re-exported because it appears in this module's public surface: a caller
// writing a `UsageRecorder` or `UsageErrorHandler` needs the type, and
// reaching into subagent-usage.ts for it would leak the implementation split.
export type { UsageRecord };

/** The Pi surface `pi.appendUsage()` needs, as a seam. */
export type UsageRecorder = (record: UsageRecord) => void;

/** Where a failed `appendUsage()` is reported. Optional: the recorder must
 * never throw, so the host's debug sink is the only place a dropped usage
 * entry becomes visible. */
export type UsageErrorHandler = (error: unknown, record: UsageRecord) => void;

let usageRecorder: UsageRecorder | null = null;
let usageErrorHandler: UsageErrorHandler | null = null;

/** Background runs are deduped per captured log: the capture can run twice
 * for one task (a re-enqueue re-reads the log) and a child's cost must never
 * be counted twice — but a RESTARTED task reuses the pueue id with a new
 * log, and its usage must be recorded again. Keying on the log's content
 * separates the two: the same log read twice dedupes, a new run's log does
 * not. */
const usageSink = new UsageSink();

/** A short, stable fingerprint of a captured log, for the dedupe key. */
function logFingerprint(output: string): string {
	return createHash("sha256").update(output).digest("hex").slice(0, 16);
}

/** Bind the usage seam (the host calls this with the live Pi API). */
export function bindUsageRecorder(recorder: UsageRecorder, onError?: UsageErrorHandler): void {
	usageRecorder = recorder;
	usageErrorHandler = onError ?? null;
}

/** Clear the usage seam (session shutdown). */
export function clearUsageRecorder(): void {
	usageRecorder = null;
}

/** Record one entry, if the host bound the seam. Returns whether it landed. */
function recordUsage(record: UsageRecord): boolean {
	const recorder = usageRecorder;
	if (!recorder) return false;
	try {
		recorder(record);
		return true;
	} catch (error) {
		// A session that cannot take the usage entry keeps the run's output;
		// the cost is then missing from the footer totals, which is
		// strictly better than failing the dispatch. Report it so a dropped
		// entry is diagnosable instead of silent.
		try {
			usageErrorHandler?.(error, record);
		} catch {
			// The error handler is host code too; never let it break the run.
		}
		return false;
	}
}

/** Record a foreground child run's usage in the parent session. */
export function recordForegroundUsage(
	messages: readonly unknown[],
	options: { kind: string; note?: string },
): boolean {
	const summary = aggregateMessages(messages as never);
	const record = toUsageRecord(summary, options);
	if (!record) return false;
	return recordUsage(record);
}

/** Record a background child run's usage in the parent session.
 *
 * The child's usage rides in its JSON event stream: every `message_end`
 * carries the turn's usage. A shell task's log is not an event stream, so
 * it yields no usage and nothing is recorded.
 *
 * Deduped by task id: the capture can run twice for one task (a re-enqueue
 * re-reads the log), and a child's cost must never be counted twice. */
export function recordBackgroundUsage(
	taskId: number,
	output: string,
	options: { kind: string; note?: string },
): boolean {
	const key = `bg:${taskId}:${logFingerprint(output)}`;
	if (usageSink.has(key)) return false;
	const summary = aggregateLogUsage(output);
	if (!summary) return false;
	const record = toUsageRecord(summary, options);
	if (!record) return false;
	if (!recordUsage(record)) return false;
	usageSink.mark(key);
	return true;
}

/** Record a background subagent's usage from its captured log.
 *
 * Only a subagent dispatch carries `subagent:<agent>` in its label; a
 * plain shell task's log is not a `pi --mode json` stream, so it yields
 * no usage and nothing is recorded. */
export function recordSubagentLogUsage(task: PueueTask, output: string): void {
	const agent = taskMetadata(task).subagentAgent;
	if (!agent) return;
	recordBackgroundUsage(task.id, output, { kind: "subagent", note: agent });
}
