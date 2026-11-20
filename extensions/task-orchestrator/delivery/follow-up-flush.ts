/** Cap on entries per batched follow-up message. Keeps one composed body
 * small enough that a single model turn can absorb it; larger flushes spill
 * into a second message (still one turn each, but bounded). */
export const FOLLOW_UP_BATCH_MAX_ENTRIES = 8;

/** Cap on the UTF-8 byte length of the composed body per batched follow-up
 * message, measured on the composed text (wrapper and separators included).
 * 64 KiB leaves ample headroom under typical context budgets while still
 * grouping a realistic burst. */
export const FOLLOW_UP_BATCH_MAX_BYTES = 64 * 1024;

/** One prepared entry: its own notification body (used for the receipt hash
 * and for batch composition) plus the per-entry details payload. */
export type FollowUpPrepared<T> = {
	entry: T;
	content: string;
	details: unknown;
};

/** A planned batch: the prepared items it covers, the single composed body
 * sent as one follow-up message, and the per-item details array carried in
 * the message details payload. */
export type FollowUpBatchPlan<T> = {
	items: FollowUpPrepared<T>[];
	/** Single composed body sent as one follow-up message. */
	content: string;
	/** Per-item details array carried in the message details payload. */
	details: unknown[];
};

/** Compose the per-entry bodies of one batch into the single body sent as
 * one follow-up message. Defaults to a plain newline join; the extension
 * passes composeFollowUpBatch so a multi-entry batch is wrapped in a
 * `<background-task-batch>` envelope while a single entry stays byte-identical
 * to the pre-batch body. */
export type FollowUpCompose = (bodies: readonly string[]) => string;

const joinBodies: FollowUpCompose = (bodies) => bodies.join("\n");

/** Group prepared entries into batches bounded by count and by the UTF-8 byte
 * length of the composed body. The size is measured on the composed text so
 * the wrapper and separators count toward the cap.
 *
 * A single entry whose own body exceeds the cap still ships alone: it cannot
 * be split without corrupting its content, so the cap is a grouping bound,
 * not a hard truncation limit. */
export function planFollowUpBatches<T>(
	prepared: readonly FollowUpPrepared<T>[],
	maxEntries = FOLLOW_UP_BATCH_MAX_ENTRIES,
	maxBytes = FOLLOW_UP_BATCH_MAX_BYTES,
	compose: FollowUpCompose = joinBodies,
): FollowUpBatchPlan<T>[] {
	const batches: FollowUpBatchPlan<T>[] = [];
	let items: FollowUpPrepared<T>[] = [];
	const flush = () => {
		if (items.length === 0) return;
		batches.push({
			items,
			content: compose(items.map((item) => item.content)),
			details: items.map((item) => item.details),
		});
		items = [];
	};
	for (const item of prepared) {
		if (items.length > 0) {
			const candidate = compose([...items.map((current) => current.content), item.content]);
			if (items.length >= maxEntries || Buffer.byteLength(candidate, "utf8") > maxBytes) flush();
		}
		items.push(item);
	}
	flush();
	return batches;
}

/** Batched settled follow-up flush. `prepare` turns each entry into its
 * FollowUpPrepared (body + details) without sending. `sendBatch` sends one
 * planned batch as a single message and returns the per-item receipt ids in
 * item order (or undefined when no send path is bound). `confirm` runs per
 * item with its receipt id so delivery truth stays per-entry.
 *
 * Entries are grouped by planFollowUpBatches; each group crosses Pi as ONE
 * sendBatch call (one transport message, one follow-up turn) instead of N
 * separate sends. The first send may start an idle Pi session immediately;
 * later sends in the same flush then queue behind that turn, so every entry
 * still carries triggerTurn=true semantics via the single follow-up message.
 *
 * A failed batch leaves that batch and everything after it unconfirmed
 * (same retry semantics as the former per-entry flush): prepare failures
 * stop before the failing entry, send failures drop the whole batch. */
export function flushFollowUpBatches<T>(
	entries: readonly T[],
	prepare: (entry: T) => FollowUpPrepared<T>,
	sendBatch: (batch: FollowUpBatchPlan<T>) => (string | undefined)[] | undefined,
	confirm: (item: FollowUpPrepared<T>, receiptId: string | undefined) => void,
	onError: (item: FollowUpPrepared<T>, error: unknown) => void,
	compose: FollowUpCompose = joinBodies,
): number {
	// Prepare lazily with break-on-error so a prepare failure on entry N
	// leaves entries 0..N-1 sendable and N..end pending.
	const prepared: FollowUpPrepared<T>[] = [];
	for (const entry of entries) {
		try {
			prepared.push(prepare(entry));
		} catch (error) {
			onError({ entry, content: "", details: undefined }, error);
			break;
		}
	}
	const batches = planFollowUpBatches(prepared, FOLLOW_UP_BATCH_MAX_ENTRIES, FOLLOW_UP_BATCH_MAX_BYTES, compose);
	let sent = 0;
	for (const batch of batches) {
		let receiptIds: (string | undefined)[] | undefined;
		try {
			receiptIds = sendBatch(batch);
		} catch (error) {
			for (const item of batch.items) onError(item, error);
			break;
		}
		if (!receiptIds) {
			// No send path bound: drop the whole batch, nothing confirmed.
			for (const item of batch.items) onError(item, new Error("no send path bound"));
			break;
		}
		for (let i = 0; i < batch.items.length; i++) {
			try {
				confirm(batch.items[i], receiptIds[i]);
				sent++;
			} catch (error) {
				// The message already went out, so later items in this batch
				// still get their delivery truth recorded; only the failing
				// item is reported as unconfirmed.
				onError(batch.items[i], error);
			}
		}
	}
	return sent;
}
