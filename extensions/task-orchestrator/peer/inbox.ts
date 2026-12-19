// inbox.ts
//
// Admission control for inbound peer messages: duplicate suppression,
// per-sender rate limiting, and the status ledger the status command
// reads. Ported from npm:pi-cross-session@2.4.0 (MIT).
//
// Seam: policy only. No sockets, no SDK, no clock of its own - callers
// pass `now`. The socket lifecycle and the durable outbox live elsewhere;
// this module decides whether a frame may enter and what became of it.

import {
	DEDUP_WINDOW_MS,
	MAX_SEEN_MESSAGES,
	MAX_TRACKED_SENDERS,
	RATE_CAPACITY,
	RATE_REFILL_PER_SECOND,
	messageKeyFor,
	textKeyFor,	type Admission,
	type MessageFrame,
	type PublicPeer,
	type SenderState,
} from "./protocol.ts";

export type AdmissionPolicy = {
	admit(sender: PublicPeer, frame: MessageFrame, now: number): Admission;
	/** Number of tracked senders and seen messages, for status output. */
	stats(): { senders: number; seen: number };
};

/** Two-phase admission: `commit` records the message as seen, `rollback`
 * settles the rate token without recording it. A receiver that never
 * submits must still commit, otherwise a duplicate replay slips through. */
export function createAdmissionPolicy(): AdmissionPolicy {
	/** messageKey -> expiry. Keyed by instanceId+messageId so two sessions
	 * may legitimately reuse a messageId. */
	const seenMessages = new Map<string, number>();
	/** textHash -> expiry. Keyed by instanceId+sha256(text) so the same body
	 * sent twice by one session is a duplicate. */
	const seenTexts = new Map<string, number>();
	const senders = new Map<string, SenderState>();

	function prune(map: Map<string, number>, now: number, cap: number) {
		for (const [key, expiry] of map) {
			if (expiry <= now) map.delete(key);
		}
		// Map preserves insertion order, so the first keys are the oldest.
		while (map.size > cap) {
			const oldest = map.keys().next();
			if (oldest.done) break;
			map.delete(oldest.value);
		}
	}

	function senderState(instanceId: string, now: number): SenderState {
		let state = senders.get(instanceId);
		if (!state) {
			if (senders.size >= MAX_TRACKED_SENDERS) {
				// Evict the least recently updated sender; a full table must
				// not lock out a new peer forever.
				let oldestKey: string | undefined;
				let oldestAt = Infinity;
				for (const [key, value] of senders) {
					if (value.updatedAt < oldestAt) {
						oldestAt = value.updatedAt;
						oldestKey = key;
					}
				}
				if (oldestKey !== undefined) senders.delete(oldestKey);
			}
			state = { tokens: RATE_CAPACITY, updatedAt: now };
			senders.set(instanceId, state);
		}
		const elapsed = Math.max(0, now - state.updatedAt);
		state.tokens = Math.min(RATE_CAPACITY, state.tokens + elapsed * RATE_REFILL_PER_SECOND);
		state.updatedAt = now;
		return state;
	}

	return {
		admit(sender, frame, now) {
			prune(seenMessages, now, MAX_SEEN_MESSAGES);
			prune(seenTexts, now, MAX_SEEN_MESSAGES);

			const messageKey = messageKeyFor(sender.instanceId, frame.messageId);
			const textKey = textKeyFor(sender.instanceId, frame.text);
			if (seenMessages.has(messageKey) || seenTexts.has(textKey)) {
				return { admitted: false, reason: "duplicate" };
			}

			const state = senderState(sender.instanceId, now);
			if (state.tokens < 1) {
				return { admitted: false, reason: "rate_limited" };
			}
			state.tokens -= 1;

			return {
				admitted: true,
				commit: () => {
					seenMessages.set(messageKey, now + DEDUP_WINDOW_MS);
					seenTexts.set(textKey, now + DEDUP_WINDOW_MS);
					prune(seenMessages, now, MAX_SEEN_MESSAGES);
					prune(seenTexts, now, MAX_SEEN_MESSAGES);
				},
				rollback: () => {
					state.tokens = Math.min(RATE_CAPACITY, state.tokens + 1);
				},
				// Undo the dedup record so a durable retry of the same
				// messageId is admitted again. The sender keeps the row
				// pending on a retryable refusal (queue_full), so the
				// message must stay admissible. The rate token stays spent:
				// a refused frame still cost the receiver a parse, and
				// refunding it would let a sender bypass the rate limit.
				release: () => {
					seenMessages.delete(messageKey);
					seenTexts.delete(textKey);
				},
			};
		},
		stats: () => ({ senders: senders.size, seen: seenMessages.size + seenTexts.size }),
	};
}

export type StatusLedger = {
	set(key: string, status: string, now: number): void;
	get(key: string): string | undefined;
	has(key: string): boolean;
	/** A snapshot of every tracked row, oldest first. */
	entries(): Array<{ key: string; status: string; at: number }>;
	/** Drop settled rows beyond the cap; queued rows are never evicted. */
	evict(): void;
	readonly size: number;
};

/** Statuses keyed `${senderInstanceId}:${messageId}` so two sessions may
 * reuse a messageId without colliding. */
export function createStatusLedger(): StatusLedger {
	const rows = new Map<string, { status: string; at: number }>();
	return {
		set(key, status, now) {
			rows.set(key, { status, at: now });
			if (rows.size > MAX_SEEN_MESSAGES * 2) this.evict();
		},
		get: (key) => rows.get(key)?.status,
		has: (key) => rows.has(key),
		entries: () => [...rows].map(([key, row]) => ({ key, status: row.status, at: row.at })),
		evict() {
			// Map preserves insertion order, so the first keys are the oldest.
			// Queued rows are never evicted: they still owe the sender a receipt.
			for (const [key, row] of rows) {
				if (rows.size <= MAX_SEEN_MESSAGES) break;
				if (row.status === "queued") continue;
				rows.delete(key);
			}
		},
		get size() {
			return rows.size;
		},
	};
}
