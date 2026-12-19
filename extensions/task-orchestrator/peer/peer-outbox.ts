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
//
// Concurrency rule: every Pi session on the machine shares one
// peer-outbox.json. Mutations go through an atomic read-modify-write
// (lock file + temp-file rename) and a row is CLAIMED before it is sent,
// so two sessions never send the same row and one session never erases
// another's row. An interrupted send leaves the row pending but NOT
// auto-retryable, because the outcome is unknown: only an explicit retry
// may send it again.

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bgTasksTmpDir } from "../model/task-state.ts";
import { RETRYABLE_RECEIPT_CODES } from "./protocol.ts";

/** Outbound row states.
 * - pending: waiting to be (re)attempted.
 * - sent:    the transport accepted it (submitted/queued/accepted).
 * - confirmed: the receiver acknowledged it (accepted by a host listener).
 * - dropped:  the transport refused it and replay cannot help. */
export type PeerOutboundState = "pending" | "sent" | "confirmed" | "dropped";

export type PeerOutboundRow = {
	id: string;
	/** Pi session id of the session that queued the row. The file is shared
	 * by every session on the machine, so a view must filter on this: only
	 * the session that sent a message may see it in its own outbox. Absent
	 * on rows written before this field existed, and those have no owner to
	 * show. */
	owner?: string;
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
	/** When this session claimed the row for sending. A fresh claim blocks
	 * other sessions from sending the same row. */
	claimedAt?: number;
	/** The instance id the transport resolved the target to, recorded on a
	 * successful attempt. The target text is only a spelling the sender
	 * typed; peers join and leave, so a name or a short ref that was unique
	 * at send time can name two peers later. This is the identity the send
	 * actually reached, and it is what a per-peer view must match on. */
	resolvedInstanceId?: string;
	/** The session id behind that instance. A peer restart keeps the session
	 * id and changes the instance id, so a pane that only knew the instance
	 * would lose every row it sent before the restart. */
	resolvedPeerId?: string;
	createdAt: number;
	updatedAt: number;
};

export type PeerState = {
	outbound: PeerOutboundRow[];
};

/** The transport result, normalized away from the upstream tool shape. */
export type PeerSendResult = {
	/** Upstream status: submitted, queued, accepted, refused, ... */
	status: string;
	messageId?: string;
	error?: string;
	retryable: boolean;
	/** The peer the target resolved to, when the transport knows it. */
	resolvedInstanceId?: string;
	/** The session id behind that instance (stable across a restart). */
	resolvedPeerId?: string;
};

export interface PeerTransport {
	send(row: PeerOutboundRow): Promise<PeerSendResult>;
}

/** Durable storage for the queue.
 *
 * `update` is an atomic read-modify-write: concurrent sessions cannot
 * lose each other's rows. `load` is a plain read. */
export interface PeerStore {
	load(): PeerState;
	/** Atomic read-modify-write. `now` is the timestamp used for
	 * pruning, so a caller with its own clock decides what is old. */
	update(mutate: (state: PeerState) => void, now?: number): PeerState;
}

/** How long a row waits before the next attempt. Doubles per attempt and
 * is capped, so a latched peer is polled cheaply instead of hot. */
export const PEER_BACKOFF_BASE_MS = 1_000;
export const PEER_BACKOFF_MAX_MS = 5 * 60_000;

/** Non-pending rows older than this are dropped on save. A peer row that
 * nobody retried for a week is dead weight, not history. */
export const PEER_ROW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How long a send claim is honoured. A session that dies mid-send leaves
 * the claim behind; after the lease another session may claim the row,
 * but only an explicit retry re-arms it for automatic sending. */
export const PEER_CLAIM_LEASE_MS = 60_000;

/** Upstream error codes that mean "come back later": the receiver is busy,
 * its queue is full, or it is rate limiting. One list with the receiver's
 * retryable receipts (`RETRYABLE_RECEIPT_CODES` in protocol.ts): a code
 * the receiver retries on but the outbox does not keep would lose the
 * message. */
export const PEER_RETRYABLE_CODES: ReadonlySet<string> = RETRYABLE_RECEIPT_CODES;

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

/** Transport statuses whose outcome is unknown. A thrown exception is
 * reported with this status, so it is never mistaken for a refusal. */
export const PEER_UNCERTAIN_STATUSES = new Set(["transport_error", "timeout", "cancelled"]);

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
 * - unknown receipt (or a thrown transport error) -> pending but NOT
 *   auto-retried.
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
	if ((code && PEER_UNCERTAIN_CODES.has(code)) || PEER_UNCERTAIN_STATUSES.has(result.status)) {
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
		claimedAt: typeof value.claimedAt === "number" ? value.claimedAt : undefined,
		owner: typeof value.owner === "string" && value.owner ? value.owner : undefined,
		resolvedInstanceId: typeof value.resolvedInstanceId === "string" && value.resolvedInstanceId
			? value.resolvedInstanceId
			: undefined,
		resolvedPeerId: typeof value.resolvedPeerId === "string" && value.resolvedPeerId
			? value.resolvedPeerId
			: undefined,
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

/** Drop terminal rows that nobody retried for a week. Pending rows are
 * never pruned: they still carry a message the receiver has not taken. */
export function pruneRows(state: PeerState, now: number): void {
	state.outbound = state.outbound.filter((row) => {
		if (row.state === "pending") return true;
		return now - row.updatedAt < PEER_ROW_MAX_AGE_MS;
	});
}

export function peerStatePath(): string {
	return join(bgTasksTmpDir(), "peer-outbox.json");
}

function sleepMs(ms: number): void {
	const until = Date.now() + ms;
	while (Date.now() < until) {
		// Busy wait: the critical section is a single file write.
	}
}

/** File-backed store.
 *
 * - Writes are atomic: a temp file is written and renamed over the
 *   target, so an interrupted write cannot leave invalid JSON.
 * - Updates are serialized with a lock file, so two Pi sessions cannot
 *   lose each other's rows.
 * - Write failures are thrown: a message that could not be made durable
 *   must not be reported as durable. */
export function filePeerStore(path: string = peerStatePath()): PeerStore {
	const lockPath = `${path}.lock`;
	const read = (): PeerState => {
		try {
			return coerceState(JSON.parse(readFileSync(path, "utf8")));
		} catch {
			return { outbound: [] };
		}
	};
	const write = (state: PeerState): void => {
		const dir = dirname(path);
		mkdirSync(dir, { recursive: true });
		const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
		writeFileSync(tmp, JSON.stringify(state), "utf8");
		renameSync(tmp, path);
	};
	const withLock = <T>(body: () => T): T => {
		let handle: number | undefined;
		for (let attempt = 0; attempt < 200; attempt++) {
			try {
				handle = openSync(lockPath, "wx");
				break;
			} catch {
				sleepMs(10);
			}
		}
		if (handle === undefined) throw new Error(`peer outbox lock busy: ${lockPath}`);
		try {
			return body();
		} finally {
			try {
				closeSync(handle);
			} catch {
				// The handle is already gone; the lock file still needs removing.
			}
			try {
				unlinkSync(lockPath);
			} catch {
				// Another session may have cleaned it up already.
			}
		}
	};
	return {
		load: read,
		update(mutate: (state: PeerState) => void, now?: number): PeerState {
			return withLock(() => {
				const state = read();
				mutate(state);
				pruneRows(state, now ?? Date.now());
				write(state);
				return state;
			});
		},
	};
}

export function memoryPeerStore(seed: PeerState = { outbound: [] }): PeerStore {
	let state: PeerState = { outbound: seed.outbound.map((row) => ({ ...row })) };
	return {
		load(): PeerState {
			return { outbound: state.outbound.map((row) => ({ ...row })) };
		},
		update(mutate: (state: PeerState) => void, now?: number): PeerState {
			const next: PeerState = { outbound: state.outbound.map((row) => ({ ...row })) };
			mutate(next);
			pruneRows(next, now ?? Date.now());
			state = { outbound: next.outbound.map((row) => ({ ...row })) };
			return state;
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
	 * refusal cannot lose it. A storage failure throws: the caller must
	 * not claim the message is durable when it is not. */
	submit(target: string, message: string, summary?: string, owner?: string): PeerOutboundRow {
		const at = this.now();
		const row: PeerOutboundRow = {
			id: randomUUID(),
			owner,
			target,
			message,
			summary,
			state: "pending",
			attempts: 0,
			auto: true,
			createdAt: at,
			updatedAt: at,
		};
		this.store.update((state) => {
			state.outbound.push(row);
		}, this.now());
		return row;
	}

	/** Every row in the shared file, or only one session's rows when
	 * `owner` is given. A view passes `owner`; the flush pass does not,
	 * because a pending row still has to be replayed after its owning
	 * session exited. */
	list(options?: { owner?: string }): PeerOutboundRow[] {
		const rows = this.store.load().outbound;
		return options?.owner === undefined ? rows : rows.filter((row) => row.owner === options.owner);
	}

	/** One row by id. When `owner` is given, only that session's row is
	 * found: an explicit id must not be a way around the owner filter. A
	 * row written before owners existed belongs to nobody, so no session
	 * can read it. */
	status(id: string, owner?: string): PeerOutboundRow | undefined {
		const row = this.store.load().outbound.find((candidate) => candidate.id === id);
		if (!row) return undefined;
		if (owner !== undefined && row.owner !== owner) return undefined;
		return row;
	}

	/** Re-arm a row now: clears the backoff, makes it auto-retryable, and
	 * lets the next flush try again. Used after the operator resumed the
	 * receiver, or to re-attempt an uncertain receipt. */
	retry(id: string, owner?: string): PeerOutboundRow | undefined {
		let found: PeerOutboundRow | undefined;
		this.store.update((state) => {
			const row = state.outbound.find((r) => r.id === id);
			if (!row) return;
			if (owner !== undefined && row.owner !== owner) return;
			if (row.state === "confirmed" || row.state === "dropped") {
				found = { ...row };
				return;
			}
			row.state = "pending";
			row.auto = true;
			row.nextAttemptAt = undefined;
			row.claimedAt = undefined;
			row.updatedAt = this.now();
			found = { ...row };
		}, this.now());
		return found;
	}

	/** Withdraw a row before it delivers. A confirmed or already dropped row
	 * is returned unchanged: the receipt is the record and is not rewritten. */
	cancel(id: string, owner?: string): PeerOutboundRow | undefined {
		let found: PeerOutboundRow | undefined;
		this.store.update((state) => {
			const row = state.outbound.find((r) => r.id === id);
			if (!row) return;
			if (owner !== undefined && row.owner !== owner) return;
			if (row.state !== "confirmed" && row.state !== "dropped") {
				row.state = "dropped";
				row.auto = false;
				row.nextAttemptAt = undefined;
				row.lastError = "cancelled: withdrawn by the operator before delivery";
				row.updatedAt = this.now();
			}
			found = { ...row };
		}, this.now());
		return found;
	}

	/** Send one row once, if it is due and nobody else has claimed it.
	 *
	 * The row is claimed and marked non-auto BEFORE the send, so an
	 * interrupted send cannot repeat itself and no other session sends
	 * the same row. The outcome is persisted immediately after the send. */
	async attempt(id: string): Promise<{ row: PeerOutboundRow; outcome: PeerOutcome } | undefined> {
		const at = this.now();
		let claimed: PeerOutboundRow | undefined;
		this.store.update((state) => {
			const row = state.outbound.find((r) => r.id === id);
			if (!row) return;
			if (row.state !== "pending") return;
			if (row.claimedAt !== undefined && at - row.claimedAt < PEER_CLAIM_LEASE_MS) return;
			row.claimedAt = at;
			row.attempts += 1;
			// Unknown outcome until the send returns: block the automatic
			// retry so an interrupted send is not sent twice.
			row.auto = false;
			row.nextAttemptAt = undefined;
			row.updatedAt = at;
			claimed = { ...row };
		}, this.now());
		if (!claimed) return undefined;

		let result: PeerSendResult;
		try {
			result = await this.transport.send(claimed);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			result = { status: "transport_error", error: `transport_error: ${message}`, retryable: false };
		}

		const outcome = classifyOutcome(result, claimed.attempts, this.now());
		let finalRow: PeerOutboundRow | undefined;
		this.store.update((state) => {
			const row = state.outbound.find((r) => r.id === id);
			if (!row) return;
			row.state = outcome.state;
			row.auto = outcome.auto;
			row.nextAttemptAt = outcome.nextAttemptAt;
			row.lastError = outcome.reason;
			row.messageId = result.messageId ?? row.messageId;
			// Only a send the transport accepted names a peer. A refused or
			// uncertain outcome reached nobody, so it must not claim an
			// identity even if a transport reports one.
			if (outcome.state === "sent" || outcome.state === "confirmed") {
				row.resolvedInstanceId = result.resolvedInstanceId ?? row.resolvedInstanceId;
				row.resolvedPeerId = result.resolvedPeerId ?? row.resolvedPeerId;
			}
			row.claimedAt = undefined;
			row.updatedAt = this.now();
			finalRow = { ...row };
		}, this.now());
		if (!finalRow) return undefined;
		return { row: finalRow, outcome };
	}

	/** Attempt every row that is due for an automatic retry.
	 *
	 * `exclude` keeps one row out of the sweep, so a caller can retry a
	 * specific row without the sweep sending it first. */
	async flush(exclude?: string): Promise<Array<{ row: PeerOutboundRow; outcome: PeerOutcome }>> {
		const now = this.now();
		const due = this.list().filter((row) => {
			if (row.id === exclude) return false;
			if (row.state !== "pending" || !row.auto) return false;
			if (row.nextAttemptAt !== undefined && row.nextAttemptAt > now) return false;
			if (row.claimedAt !== undefined && now - row.claimedAt < PEER_CLAIM_LEASE_MS) return false;
			return true;
		});
		const results: Array<{ row: PeerOutboundRow; outcome: PeerOutcome }> = [];
		for (const row of due) {
			const outcome = await this.attempt(row.id);
			if (outcome) results.push(outcome);
		}
		return results;
	}
}
