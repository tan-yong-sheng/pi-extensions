// subagent-usage.ts
//
// Seam: pure usage accounting. A subagent runs in its OWN session (its own
// `pi --mode json -p` child), so the tokens and cost it spends never appear
// in the parent session's messages. Pi's `pi.appendUsage()` exists for
// exactly this case: it records usage the session's own messages do not
// carry, so the footer totals, the session stats and the per-model
// breakdown count it.
//
// This module turns a child's usage into that record. It is pure so the
// arithmetic is testable without a Pi runtime and without a child.
//
// Two sources, one shape:
//   - the parent's in-process view of a FOREGROUND subagent (the assistant
//     messages it got back);
//   - the JSON event stream a BACKGROUND subagent wrote to its pueue log
//     (`message_end` records carry the same usage).
//
// Why aggregate instead of taking the last message: a run has many turns,
// and every turn's tokens were paid for. The last message alone would
// under-report the cost of a multi-turn run.

/** One assistant message's usage, as Pi reports it. */
export type ChildUsage = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		total?: number;
	};
};

/** The usage of a whole child run, summed over its turns. */
export type AggregatedUsage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

/** Where a run's usage came from, and what it cost. */
export type UsageSummary = {
	provider?: string;
	model?: string;
	usage: AggregatedUsage;
	/** How many assistant turns carried usage. */
	turns: number;
};

function emptyUsage(): AggregatedUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** True when a usage object carries nothing worth recording. */
export function isEmptyUsage(usage: AggregatedUsage): boolean {
	return (
		usage.input === 0 &&
		usage.output === 0 &&
		usage.cacheRead === 0 &&
		usage.cacheWrite === 0 &&
		usage.cost.total === 0
	);
}

/** Fold one usage object into the running total. */
export function addUsage(target: AggregatedUsage, usage: ChildUsage | undefined): AggregatedUsage {
	if (!usage) return target;
	target.input += usage.input ?? 0;
	target.output += usage.output ?? 0;
	target.cacheRead += usage.cacheRead ?? 0;
	target.cacheWrite += usage.cacheWrite ?? 0;
	// totalTokens is a per-message total (input+output+cache), so summing it
	// across turns double-counts nothing but also says nothing about the
	// run's peak context. The footer wants the run's context size, so the
	// LAST turn's total wins rather than the sum.
	if (typeof usage.totalTokens === "number") target.totalTokens = usage.totalTokens;
	const cost = usage.cost;
	if (cost) {
		target.cost.input += cost.input ?? 0;
		target.cost.output += cost.output ?? 0;
		target.cost.cacheRead += cost.cacheRead ?? 0;
		target.cost.cacheWrite += cost.cacheWrite ?? 0;
		target.cost.total += cost.total ?? 0;
	}
	return target;
}

/** Aggregate the usage of a run's assistant messages. */
export function aggregateMessages(messages: readonly unknown[]): UsageSummary {
	const usage = emptyUsage();
	let provider: string | undefined;
	let model: string | undefined;
	let turns = 0;
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		const record = message as Record<string, unknown>;
		if (record.role !== "assistant") continue;
		if (typeof record.provider === "string" && record.provider) provider = record.provider;
		if (typeof record.model === "string" && record.model) model = record.model;
		const childUsage = record.usage as ChildUsage | undefined;
		if (!childUsage) continue;
		turns++;
		addUsage(usage, childUsage);
	}
	return { provider, model, usage, turns };
}

/** Aggregate the usage in a `pi --mode json` event stream.
 *
 * The stream's `message_end` records carry the child's assistant messages,
 * so the same aggregation applies. Lines that do not parse are skipped:
 * `pueue log --lines N` starts mid-stream.
 */
export function aggregateLogUsage(jsonLines: string | undefined): UsageSummary | undefined {
	if (!jsonLines) return undefined;
	const messages: unknown[] = [];
	for (const line of jsonLines.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!record || typeof record !== "object") continue;
		const event = record as Record<string, unknown>;
		if (event.type !== "message_end") continue;
		const message = event.message;
		if (!message || typeof message !== "object") continue;
		messages.push(message);
	}
	if (messages.length === 0) return undefined;
	const summary = aggregateMessages(messages);
	return summary.turns > 0 ? summary : undefined;
}

/** A usage sink that records each run's cost ONCE.
 *
 * The capture of a child's log can run twice for one task (a re-enqueue
 * re-reads the log), and a child's cost must never be counted twice. The
 * sink keeps the ids it has recorded and drops the repeats.
 *
 * The set is per instance, so a reload re-reads and re-records — the same
 * behaviour as the delivery truth the usage rides on. */
export class UsageSink {
	private readonly recorded = new Set<string>();

	/** Record one run's usage. Returns false when it was already recorded
	 * or when the run spent nothing worth recording. */
	record(summary: UsageSummary | undefined, options: { kind: string; note?: string }, key: string): boolean {
		if (this.recorded.has(key)) return false;
		const record = toUsageRecord(summary, options);
		if (!record) return false;
		this.recorded.add(key);
		return true;
	}

	/** Whether this run's usage was already recorded. */
	has(key: string): boolean {
		return this.recorded.has(key);
	}

	/** Mark a run as recorded (the caller records the entry itself). */
	mark(key: string): void {
		this.recorded.add(key);
	}
}

/** The record `pi.appendUsage()` takes. */
export type UsageRecord = {
	kind: string;
	provider: string;
	model: string;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		totalTokens: number;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
	};
	note?: string;
};

/** Build the `pi.appendUsage()` record for a child run.
 *
 * Returns undefined when the run spent nothing worth recording: an
 * appendUsage of zeros would still add a row to the session transcript.
 * `provider`/`model` are required by the API, so an unknown provider falls
 * back to "unknown" rather than dropping the usage.
 */
export function toUsageRecord(
	summary: UsageSummary | undefined,
	options: { kind: string; note?: string },
): UsageRecord | undefined {
	if (!summary || summary.turns === 0) return undefined;
	if (isEmptyUsage(summary.usage)) return undefined;
	return {
		kind: options.kind,
		provider: summary.provider ?? "unknown",
		model: summary.model ?? "unknown",
		usage: {
			input: summary.usage.input,
			output: summary.usage.output,
			cacheRead: summary.usage.cacheRead,
			cacheWrite: summary.usage.cacheWrite,
			totalTokens: summary.usage.totalTokens,
			cost: {
				input: summary.usage.cost.input,
				output: summary.usage.cost.output,
				cacheRead: summary.usage.cost.cacheRead,
				cacheWrite: summary.usage.cost.cacheWrite,
				total: summary.usage.cost.total,
			},
		},
		...(options.note ? { note: options.note } : {}),
	};
}
