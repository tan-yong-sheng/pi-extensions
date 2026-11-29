// peer/inbound-peer.ts
//
// At-least-once delivery for inbound peer messages on the receiving host.
//
// Seam: peer/inbound-ledger.ts owns the file-backed record of submitted-but-
// unconfirmed messages; this module owns the message shape, the send call and
// the reconcile policy, so index.ts only binds pi.sendMessage once. Deleting
// this file pushes ~90 lines of policy back into index.ts, which the
// file-token gate refuses to grow — the policy would become untested.
//
// Pi 1.7.0 delivers a queued custom message through the agent-core steering
// queue, and `pi.sendMessage` resolving only means the message entered a
// queue, not that it reached the transcript. The queue itself is
// unobservable: Escape/dequeue destroys it (restoreQueuedMessagesToEditor →
// session.clearQueue), while programmatic aborts — session.abort(),
// ctx.abort(), compact() — leave it intact, and agent_settled reports only
// `aborted`, not which happened. submit() records every peer-message;
// reconcile() confirms records whose custom_message entry reached the
// session file and re-injects records this process never queued. A record
// this process queued keeps its marker on every settle, aborted or not:
// re-injecting it could duplicate a copy the abort left behind, so the
// accepted residual is a lost message when the queue copy was destroyed —
// it expires and notifies after INBOUND_MAX_AGE_MS. The ledger file
// persists across /reload, so a restart re-injects what the dead process
// queued and never re-delivers a message the transcript already shows.
//
// pi.sendMessage is fire-and-forget: in Pi 1.7.0 it returns void and
// swallows async send failures into pi's own error event
// (agent-session.js bindCore → sendCustomMessage().catch(emitError)), so
// `await opts.send(...)` below can only reject on a synchronous throw
// (e.g. an inactive extension). An async send failure is unobservable
// here: the record keeps its queuedHere marker and expires with a notify
// after INBOUND_MAX_AGE_MS — the same accepted residual as a destroyed
// queue copy. The try/catch around each send is kept for the synchronous
// case and for injected sends that do return a rejecting promise.

import {
	INBOUND_MAX_AGE_MS,
	INBOUND_MAX_ATTEMPTS,
	createInboundLedger,
	inboundLedgerPath,
	sweepExpiredLedgers,
	type InboundLedger,
} from "./inbound-ledger.ts";

/** Structural subset of peer/protocol.ts IncomingDetails this module reads. */
export interface PeerMessageDetails {
	from: { name: string; id: string; ref: string };
	text: string;
	summary: string;
	messageId: string;
	sentAt: number;
}

export interface InboundCustomMessage {
	customType: string;
	content: string;
	display: boolean;
	details: unknown;
}

export type PeerMessageSend = (
	message: InboundCustomMessage,
	options: { triggerTurn: boolean; deliverAs: "steer" },
	// pi.sendMessage returns void in Pi 1.7.0; awaiting it is still correct.
) => unknown;

export interface InboundPeerDelivery {
	/** Send a peer message and record it for at-least-once confirmation. */
	submit(details: PeerMessageDetails): Promise<void>;
	/** True while any record needs attention: inflight records awaiting
	 * transcript confirmation, or terminal records waiting to be reclaimed.
	 * Lets the host skip the O(session) getEntries() scan on quiet settles. */
	hasWork(): boolean;
	/** Confirm delivered records and re-inject ledger records this process
	 * never queued. Records this process queued are never re-injected: the
	 * steering queue is unobservable, so the queue copy may have survived
	 * an abort and a re-inject would duplicate it. The transcript is read
	 * through the provider, and only when a record can still be confirmed:
	 * scanning every session entry is not free. */
	reconcile(entries: () => readonly unknown[]): Promise<void>;
}

export interface InboundPeerOptions {
	agentDir: string;
	/** Null disables the ledger (send-only), e.g. a session with no id yet. */
	sessionId: string | null;
	/** PEER_AUTHORITY text appended to every peer message. */
	authority: string;
	send: PeerMessageSend;
	notify?: (text: string) => void;
	now?: () => number;
	/** Overrides the ledger path; tests use it to force write failures. */
	ledgerPath?: string;
}

/** The custom message a peer frame becomes, shared by first delivery and
 * re-injection so a retry is indistinguishable from the original. */
export function peerMessageCustom(
	details: PeerMessageDetails,
	authority: string,
): InboundCustomMessage {
	const from = details.from;
	return {
		customType: "peer-message",
		content: `Message from another Pi session "${from.name}" (${from.id}, runtime ${from.ref}):\n${details.text}\n\n${authority}`,
		display: true,
		details: {
			from,
			text: details.text,
			summary: details.summary,
			messageId: details.messageId,
			sentAt: details.sentAt,
		},
	};
}

interface SessionEntryLike {
	type?: unknown;
	customType?: unknown;
	details?: unknown;
}

/** Message ids of peer messages already in the transcript. */
function peerMessageIdsInTranscript(entries: readonly unknown[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const candidate = entry as SessionEntryLike;
		if (candidate.type !== "custom_message" || candidate.customType !== "peer-message") continue;
		const details = candidate.details;
		if (typeof details !== "object" || details === null) continue;
		const messageId = (details as { messageId?: unknown }).messageId;
		if (typeof messageId === "string") ids.add(messageId);
	}
	return ids;
}

export function createInboundPeerDelivery(opts: InboundPeerOptions): InboundPeerDelivery {
	const notify = opts.notify ?? (() => {});
	const ledgerPath = opts.sessionId
		? (opts.ledgerPath ?? inboundLedgerPath(opts.agentDir, opts.sessionId))
		: undefined;
	// Ledgers of other sessions age out; the current one is excluded so a
	// reload still finds its own records.
	if (opts.sessionId) {
		try {
			sweepExpiredLedgers(
				opts.agentDir,
				INBOUND_MAX_AGE_MS,
				opts.now?.() ?? Date.now(),
				ledgerPath,
			);
		} catch {
			// Housekeeping must never break delivery.
		}
	}
	const ledger: InboundLedger | null = opts.sessionId
		? createInboundLedger({
				path: ledgerPath as string,
				sessionId: opts.sessionId,
				now: opts.now,
				onPersistError: (error) => {
					notify(`Peer delivery ledger write failed: ${error.message}`);
				},
			})
		: null;

	// Message ids this process has queued. A record that is not in this set
	// was loaded from the ledger file: the process that queued it is gone,
	// so no queue copy of it survives and it has to be sent again. A record
	// in this set still has its queue copy, so a normal settle leaves it
	// alone (the steer is pending for the next run).
	const queuedHere = new Set<string>();
	// Sends per message id that are running or have succeeded. A record is
	// only removed when its send failed AND no other send for the same id
	// succeeded or is still running: a concurrent duplicate submission must
	// not lose the record of a message the queue accepted.
	const sends = new Map<string, { ok: number; pending: number }>();

	return {
		async submit(details) {
			const message = peerMessageCustom(details, opts.authority);
			// The record is written before the send: if the process exits after
			// the steering queue accepted the message but before the record
			// existed, the sender held a "queued" receipt and a later
			// clearQueue() would lose the message with nothing to reconcile.
			// A failed write is fatal here: sending without a durable record
			// would make the sender believe the message was accepted.
			// A duplicate submission (sender retry) keeps the record that is
			// already stored, so a later send failure must not delete it —
			// unless the record was dropped and note() just reopened it: that
			// record belongs to this submission, and the outbox retry
			// re-creates it.
			const wasDropped = ledger?.dropped().some((r) => r.messageId === details.messageId) ?? false;
			const created = ledger?.note({
				messageId: details.messageId,
				customType: message.customType,
				content: message.content,
				display: message.display,
				details: message.details,
				sentAt: details.sentAt,
			});
			const counter = sends.get(details.messageId) ?? { ok: 0, pending: 0 };
			counter.pending += 1;
			sends.set(details.messageId, counter);
			try {
				await opts.send(message, { triggerTurn: true, deliverAs: "steer" });
				counter.pending -= 1;
				counter.ok += 1;
				queuedHere.add(details.messageId);
			} catch (error) {
				counter.pending -= 1;
				// This catch only fires for a synchronous throw: pi's
				// sendMessage swallows async failures (see the header
				// note), so a send that fails after this point leaves the
				// record queuedHere-marked and it expires via reconcile.
				// A rejected submit is retried by the peer outbox as
				// injection_failed, so a record this call created must not
				// stay behind. A record that already existed (a duplicate
				// submission, or one reopened from a dropped state) stays:
				// it was durable before this send, so the failed retry does
				// not make it undeliverable. And the record stays when
				// another send for the same id succeeded or is running:
				// that send queued the message.
				const inUse = counter.ok > 0 || counter.pending > 0;
				if ((created || wasDropped) && !inUse) {
					try {
						ledger?.remove(details.messageId);
					} catch {
						// The record stays: it will be re-injected, not lost.
					}
				}
				throw error;
			}
		},

		hasWork() {
			if (!ledger) return false;
			// Terminal records count as work too: they are reclaimed by
			// reconcile. They never trigger the transcript scan.
			return ledger.inflight().length > 0 || ledger.dropped().length > 0;
		},

		async reconcile(readEntries) {
			const reportStoreFailure = (what: string, messageId: string | undefined, error: unknown) => {
				notify(
					`Peer delivery ${what} failed${messageId ? ` for ${messageId}` : ""}: ${error instanceof Error ? error.message : String(error)}`,
				);
			};
			if (!ledger) return;
			// Drop memory for records that reached a terminal state (confirmed,
			// expired, dropped, reclaimed) so a long-lived session does not
			// accumulate one entry per message. A queuedHere entry is only
			// meaningful while its record is inflight; a sends counter is
			// only meaningful while a send is running.
			const live = new Set(ledger.inflight().map((r) => r.messageId));
			for (const id of queuedHere) if (!live.has(id)) queuedHere.delete(id);
			for (const [id, counter] of sends) if (counter.pending === 0) sends.delete(id);
			if (ledger.inflight().length === 0) {
				// Only terminal records are left: reclaim them once they have
				// aged out, so their file does not live on forever. No
				// transcript scan is needed for them.
				try {
					ledger.reclaimDropped();
				} catch (error) {
					reportStoreFailure("reclaim", undefined, error);
				}
				return;
			}
			// The transcript is read first: a message that reached it must
			// be confirmed, not expired, even if the process died before
			// the settle that would have confirmed it.
			let delivered: Set<string>;
			try {
				delivered = peerMessageIdsInTranscript(readEntries());
			} catch (error) {
				// Without a scan nothing can be confirmed or expired. The
				// records stay inflight so the next settle can try again.
				notify(
					`Peer delivery reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
			let expired: { expired: string[] };
			try {
				expired = ledger.expireInflight(INBOUND_MAX_AGE_MS, undefined, delivered);
			} catch (error) {
				// The records keep their state, so the next settle retries.
				reportStoreFailure("expiry", undefined, error);
				return;
			}
			for (const messageId of expired.expired) {
				notify(`Peer message ${messageId} expired undelivered after ${INBOUND_MAX_AGE_MS}ms`);
			}
			if (ledger.inflight().length === 0) {
				try {
					ledger.reclaimDropped();
				} catch (error) {
					reportStoreFailure("reclaim", undefined, error);
				}
				return;
			}
			try {
				ledger.confirm(delivered);
			} catch (error) {
				// Without the confirmation the records stay inflight, so the
				// next settle retries it; nothing is lost by returning.
				reportStoreFailure("confirm", undefined, error);
				return;
			}
			// A record this process queued keeps its marker on every settle,
			// aborted or not: the steering queue is unobservable, so its
			// queue copy may have survived the abort and re-injecting would
			// duplicate it. Only a record loaded from the ledger file — a
			// fresh process after /reload — has no queue copy and is
			// re-injected on the first settle.
			for (const record of ledger.inflight()) {
				if (queuedHere.has(record.messageId)) continue;
				// A submit whose send is still in flight owns this record:
				// re-injecting now would race the original queue operation.
				if ((sends.get(record.messageId)?.pending ?? 0) > 0) continue;
				if (record.attempts >= INBOUND_MAX_ATTEMPTS) {
					try {
						ledger.markDropped(record.messageId, "attempts_exhausted");
						notify(`Peer message ${record.messageId} dropped after ${INBOUND_MAX_ATTEMPTS} delivery attempts`);
					} catch (error) {
						reportStoreFailure("drop", record.messageId, error);
					}
					continue;
				}
				// Reserve the attempt durably BEFORE the send: a crash after
				// the queue accepts the message but before the count is
				// persisted would leave the old count, letting the next
				// settle repeat it forever and bypass the cap. A
				// crash here consumes an attempt without delivery — bounded
				// by the cap. A send that throws synchronously counts as a
				// failed attempt; an async send failure is unobservable
				// (fire-and-forget, see the header note) and the record
				// expires via INBOUND_MAX_AGE_MS instead.
				try {
					ledger.recordAttempt(record.messageId);
				} catch (error) {
					reportStoreFailure("attempt", record.messageId, error);
					continue;
				}
				try {
					await opts.send(
						{
							customType: record.customType,
							content: record.content,
							display: record.display,
							details: record.details,
						},
						{ triggerTurn: true, deliverAs: "steer" },
					);
					queuedHere.add(record.messageId);
				} catch (error) {
					notify(
						`Peer message ${record.messageId} re-injection failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
		},
	};
}
