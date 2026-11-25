// peer-outbox.ts
//
// Durable outbound peer queue for cross-session messages.
//
// Seam: the transport is injected (the caller owns the Pi SDK and the
// upstream `send_pi_message` tool); this module owns the durable state and
// the classification of transport outcomes. It never touches the Pi SDK,
// so the interface is the test surface.
//
// Why this exists: the upstream transport REFUSES a message when the
// receiver latched after an observed cancellation ("stopped: Observed
// cancellation; local user must run /cross-session-resume (dropped
// messages never replay)"). The refusal is not an error to be retried
// blindly - it is a message that must survive until the receiver comes
// back. This module keeps it in a file-backed row and replays it.
//
// Reload rule: the durable rows are TRUTH (file-backed under
// bgTasksTmpDir()); every state change is persisted synchronously.

import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bgTasksTmpDir } from "../model/task-state.ts";

/** Outbound row states.
 * - pending: waiting to be (re)attempted.
 * - sent:    the transport accepted it (submitted/queued/accepted).
 * - confirmed: the receiver acknowledged it (accepted by a host listener).
 * - dropped:  the transport refused it and replay cannot help. */
export type PeerOutboundState = "pending" | "sent" | "confirmed" | "dropped";

export type PeerOutboundRow = {
	id: string;
	target: string;
	message: string;
	summary?: string;
	state: PeerOutboundState;
	attempts: number;
	/** False for rows whose outcome is uncertain (receipt unknown): the
	 * upstream transport says never auto-retry, so only an explicit
	 * `retry` may attempt them again. */
	auto: boolean;
	messageId?: string;
	lastError?: string;
	nextAttemptAt?: number;
	createdAt: number;
	updatedAt: number;
};

export type PeerState = {
	outbound: PeerOutboundRow[];
};

/** The transport result, normalized away from the upstream tool's shape.
 * `retryable` says the transport itself called this temporary. */
export type PeerSendResult = {
	/** Upstream receipt status: submitted | queued | accepted | refused. */
	status: string;
	messageId?: string;
	error?: string;
	retryable: boolean;
};

export interface PeerTransport {
	send(row: PeerOutboundRow): Promise<PeerSendResult>;
}

export interface PeerStore {
	load(): PeerState;
	save(state: PeerState): void;
}

/** How long a row waits before the next attempt. Doubles per attempt and
 * is capped, so a latched peer is polled cheaply instead of hot. */
export const PEER_BACKOFF_BASE_MS = 1_000;
export const PEER_BACKOFF_MAX_MS = 5 * 60_000;

/** Non-pending rows older than this are dropped on save. A peer row that
 * nobody retried for a week is dead weight, not history. */
export const PEER_ROW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Upstream error codes that mean "come back later": the receiver is busy,
 * its queue is full, or it is rate limiting. */
export const PEER_RETRYABLE_CODES = new Set(["busy", "queue_full", "rate_limited"]);

/** Upstream error codes whose outcome is unknown: the message may or may
 * not have landed. The upstream transport says never auto-retry these. */
export const PEER_UNCERTAIN_CODES = new Set([
	"timeout",
	"connection_closed",
	"cancelled",
	"transport_error",
	"invalid_response",
	"invalid_receipt",
]);

export function peerBackoffMs(attempts: number): number {
	const exponent = Math.max(0, attempts - 1);
	return Math.min(PEER_BACKOFF_BASE_MS * 2 ** exponent, PEER_BACKOFF_MAX_MS);
}

/** The upstream transport prefixes its errors with the code: "busy: ...",
 * "stopped: ...". Extract that code. */
export function peerErrorCode(error: string | undefined): string | undefined {
	if (!error) return undefined;
	const match = /^([a-z_]+):/.exec(error.trim());
	return match?.[1];
}

/** The refusal that is NOT an error: the receiver latched after an
 * observed cancellation. The message is kept and replayed; the receiver
 * clears the latch on its next incarnation (or the operator resumes it). */
export function isLatchedRefusal(error: string | undefined): boolean {
	return !!error && error.includes("Observed cancellation");
}

export type PeerOutcome = {
	state: PeerOutboundState;
	reason?: string;
	/** When the row may be attempted again (auto rows only). */
	nextAttemptAt?: number;
	/** Whether the next flush may attempt this row without an explicit
	 * retry. */
	auto: boolean;
};

/** Classify one transport outcome into a row decision.
 * - accepted by the receiver -> confirmed.
 * - submitted / queued -> sent (the receiver holds it; the message is
 *   not lost).
 * - busy / queue_full / rate_limited -> pending, retried with backoff.
 * - latched receiver ("Observed cancellation") -> pending, retried with
 *   backoff: the receiver comes back.
 * - unknown receipt -> pending but NOT auto-retried.
 * - anything else -> dropped. */
export function classifyOutcome(
	result: PeerSendResult,
	attempts: number,
	now: number,
): PeerOutcome {
	const error = result.error?.trim();
	const code = peerErrorCode(error);
	const backoff = now + peerBackoffMs(attempts);
	if (result.status === "accepted") {
		return { state: "confirmed", reason: error, auto: false };
	}
	if (result.status === "submitted" || result.status === "queued") {
		return { state: "sent", reason: error, auto: false };
	}
	if (result.retryable || (code && PEER_RETRYABLE_CODES.has(code))) {
		return { state: "pending", reason: error ?? `transport busy (${result.status})`, nextAttemptAt: backoff, auto: true };
	}
	if (isLatchedRefusal(error)) {
		return { state: "pending", reason: error, nextAttemptAt: backoff, auto: true };
	}
	if (code && PEER_UNCERTAIN_CODES.has(code)) {
		return { state: "pending", reason: error ?? `transport uncertain (${result.status})`, auto: false };
	}
	return { state: "dropped", reason: error ?? `transport refused (${result.status})`, auto: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object";
}

function coerceRow(value: unknown): PeerOutboundRow | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.id !== "string" || typeof value.target !== "string") return undefined;
	if (typeof value.message !== "string") return undefined;
	const state = value.state;
	if (state !== "pending" && state !== "sent" && state !== "confirmed" && state !== "dropped") {
		return undefined;
	}
	return {
		id: value.id,
		target: value.target,
		message: value.message,
		summary: typeof value.summary === "string" ? value.summary : undefined,
		state,
		attempts: typeof value.attempts === "number" ? value.attempts : 0,
		auto: value.auto === false ? false : true,
		messageId: typeof value.messageId === "string" ? value.messageId : undefined,
		lastError: typeof value.lastError === "string" ? value.lastError : undefined,
		nextAttemptAt: typeof value.nextAttemptAt === "number" ? value.nextAttemptAt : undefined,
		createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
		updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
	};
}

function coerceState(value: unknown): PeerState {
	if (!isRecord(value)) return { outbound: [] };
	return {
		outbound: Array.isArray(value.outbound)
			? value.outbound.map(coerceRow).filter((row): row is PeerOutboundRow => !!row)
			: [],
	};
}

export function peerStatePath(): string {
	return join(bgTasksTmpDir(), "peer-outbox.json");
}

export function filePeerStore(path: string = peerStatePath()): PeerStore {
	return {
		load(): PeerState {
			try {
				return coerceState(JSON.parse(readFileSync(path, "utf8")));
			} catch {
				return { outbound: [] };
			}
		},
		save(state: PeerState): void {
			try {
				writeFileSync(path, JSON.stringify(state), "utf8");
			} catch {
				// Best effort: a failed write loses replayability for this
				// row, never the caller's turn.
			}
		},
	};
}

export function memoryPeerStore(seed: PeerState = { outbound: [] }): PeerStore {
	let state: PeerState = { outbound: seed.outbound.map((row) => ({ ...row })) };
	return {
		load(): PeerState {
			return { outbound: state.outbound.map((row) => ({ ...row })) };
		},
		save(next: PeerState): void {
			state = { outbound: next.outbound.map((row) => ({ ...row })) };
		},
	};
}

/** Durable peer queue.
 *
 * Transport is injected so this class stays SDK-free and testable: the
 * caller owns the Pi SDK and the upstream tool call.
 */
export class PeerOutbox {
	private readonly store: PeerStore;
	private readonly transport: PeerTransport;
	private readonly now: () => number;

	constructor(store: PeerStore, transport: PeerTransport, now: () => number = Date.now) {
		this.store = store;
		this.transport = transport;
		this.now = now;
	}

	/** Queue a message. It is durable before the first attempt, so a
	 * refusal cannot lose it. */
	submit(target: string, message: string, summary?: string): PeerOutboundRow {
		const state = this.store.load();
		const at = this.now();
		const row: PeerOutboundRow = {
			id: randomUUID(),
			target,
			message,
			summary,
			state: "pending",
			attempts: 0,
			auto: true,
			createdAt: at,
			updatedAt: at,
		};
		state.outbound.push(row);
		this.persist(state);
		return row;
	}

	list(): PeerOutboundRow[] {
		return this.store.load().outbound;
	}

	status(id: string): PeerOutboundRow | undefined {
		return this.store.load().outbound.find((row) => row.id === id);
	}

	/** Re-arm a row now: clears the backoff, makes it auto-retryable, and
	 * lets the next flush try again. Used after the operator resumed the
	 * receiver, or to re-attempt an uncertain receipt. */
	retry(id: string): PeerOutboundRow | undefined {
		const state = this.store.load();
		const row = state.outbound.find((r) => r.id === id);
		if (!row) return undefined;
		if (row.state === "confirmed" || row.state === "dropped") return row;
		row.state = "pending";
		row.auto = true;
		row.nextAttemptAt = undefined;
		row.updatedAt = this.now();
		this.persist(state);
		return row;
	}

	/** Attempt one row now, ignoring its backoff. Used by the explicit
	 * send path (the caller just queued it) and by an explicit retry. */
	async attempt(id: string): Promise<{ row: PeerOutboundRow; outcome: PeerOutcome } | undefined> {
		const state = this.store.load();
		const row = state.outbound.find((r) => r.id === id);
		if (!row) return undefined;
		if (row.state === "confirmed" || row.state === "dropped") {
			return { row, outcome: { state: row.state, reason: row.lastError, auto: false } };
		}
		row.state = "pending";
		row.auto = true;
		const now = this.now();
		row.attempts += 1;
		row.updatedAt = now;
		const result = await this.sendThrough(row);
		const outcome = classifyOutcome(result, row.attempts, now);
		this.applyOutcome(row, outcome, result, now);
		this.persist(state);
		return { row, outcome };
	}

	/** Attempt every due row. Returns a per-row outcome list. */
	async flush(): Promise<Array<{ row: PeerOutboundRow; outcome: PeerOutcome }>> {
		const state = this.store.load();
		const now = this.now();
		const results: Array<{ row: PeerOutboundRow; outcome: PeerOutcome }> = [];
		for (const row of state.outbound) {
			if (row.state !== "pending" || !row.auto) continue;
			if (row.nextAttemptAt !== undefined && row.nextAttemptAt > now) continue;
			row.attempts += 1;
			row.updatedAt = now;
			const result = await this.sendThrough(row);
			const outcome = classifyOutcome(result, row.attempts, now);
			this.applyOutcome(row, outcome, result, now);
			results.push({ row, outcome });
		}
		this.persist(state);
		return results;
	}

	private async sendThrough(row: PeerOutboundRow): Promise<PeerSendResult> {
		try {
			return await this.transport.send(row);
		} catch (error) {
			return {
				status: "transport_error",
				error: error instanceof Error ? error.message : String(error),
				retryable: false,
			};
		}
	}

	private applyOutcome(
		row: PeerOutboundRow,
		outcome: PeerOutcome,
		result: PeerSendResult,
		now: number,
	): void {
		row.state = outcome.state;
		row.lastError = outcome.reason;
		row.nextAttemptAt = outcome.nextAttemptAt;
		row.auto = outcome.auto;
		if (result.messageId) row.messageId = result.messageId;
		row.updatedAt = now;
	}

	private persist(state: PeerState): void {
		const now = this.now();
		state.outbound = state.outbound.filter(
			(row) => row.state === "pending" || now - row.createdAt <= PEER_ROW_MAX_AGE_MS,
		);
		this.store.save(state);
	}
}
