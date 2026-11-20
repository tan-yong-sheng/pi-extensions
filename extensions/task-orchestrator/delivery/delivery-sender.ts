// delivery-sender.ts
//
// Receipt ledger + host gateway seam for task-orchestrator delivery (plan row 7).
// One deep module at the waiter/poll/catch-up/reconcile/restart/kill seam:
// N producers cross one enqueue/confirm/supersede interface (leverage);
// all drop-vs-keep decisions live here (locality). Tests cross the same
// seam (interface is the test surface).
//
// Reload rule (requirement): the ledger is TRACE, not truth — in-memory
// ring + BG_TASKS_DEBUG, may lose history across reload. Delivery truth
// stays file-backed (pending/outbox in bgTasksTmpDir()); every
// enqueue/confirm/supersede persists synchronously there (see delivery.ts).
// The gateway holds no state (rebind on session_start, null on shutdown).

import { createHash } from "node:crypto";

export type DeliveryKind = "followUp" | "immediate" | "vanish";
export type ReceiptState = "queued" | "sent" | "confirmed" | "superseded" | "dropped";
export type Receipt = {
	id: string;
	kind: DeliveryKind;
	sessionId: string;
	numericId: number;
	taskId: string;
	state: ReceiptState;
	reason?: string;
	at: number;
	/** Short hash of the sent body (see contentHash): two receipts for one
	 * pueue:N with the SAME hash are resends of one run (suspect); with
	 * DIFFERENT hashes they are distinct runs (restart / vanish→Success).
	 * Trace only, never delivery truth. */
	hash?: string;
};

/** Narrow host seam: one Pi adapter + the test fake. No backend port.
 * Wake intent lives here (Lavish §2b): followUp requests a turn,
 * notify is terminal-visible with no turn. Callers pass kind, never
 * raw triggerTurn flags. Narrow by construction: two sends, nothing
 * else — footer/notify/session/idle cross their own host paths, never
 * this interface (Q2 narrow-cut verdict; a broader seam has one adapter
 * = hypothetical). */
export interface HostGateway {
	sendFollowUp(content: string, details: unknown): void;
	sendNotify(content: string, details: unknown): void;
}

/** Short content hash for send instrumentation (step 2 of the per-run
 * once plan): two receipts for one pueue:N with the SAME hash are
 * resends of one run (suspect); with DIFFERENT hashes they are distinct
 * runs (restart -i / vanish→Success). Trace only, never delivery truth. */
export function contentHash(content: string): string {
	return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

/** One wake mapping (Lavish §2b): kind implies turn, no call site
 * decides triggerTurn inline. followUp → turn; immediate →
 * terminal-visible, no turn. Lives here so bodies and tests share it. */
export function wakeFor(kind: DeliveryKind): { triggerTurn: boolean } {
	return kind === "followUp" ? { triggerTurn: true } : { triggerTurn: false };
}

/** Optional direct-pi fallback for the pre-session_start edge: the gateway
 * holds no state, so when it is unbound the Sender falls back to a raw
 * sendMessage-equivalent. Injected once; the Sender never imports the SDK
 * (Q6 fallback-inside-Sender verdict). */
export type DirectSender = (content: string, details: unknown, kind: DeliveryKind) => void;

export interface SenderBind {
	gateway?: HostGateway;
	direct?: DirectSender;
}

/** One Sender behind the host seam (C1): all Pi sends — followUp bodies,
 * immediate notes, vanish notes, superseded notes — cross send(kind,…).
 * Receipt ledger transitions ride along: queued at send start, sent after
 * the send succeeds, confirmed on host confirm, dropped with reason on
 * throw. Callers learn send + supersede; wakeFor, ledger, and the unbound
 * fallback stay inside. */
export class Sender {
	private bound: SenderBind = {};
	constructor(
		private readonly ledger: ReceiptLedger,
		private readonly debug: (...args: unknown[]) => void = () => {},
	) {}

	bind(bind: SenderBind): void {
		this.bound = bind;
	}

	clear(): void {
		this.bound = {};
	}

	get isBound(): boolean {
		return !!this.bound.gateway || !!this.bound.direct;
	}

	/** Send one note of the given kind; returns the receipt id when a
	 * ledger entry was taken (caller confirms/drops it), or undefined
	 * when no send path was bound (best-effort skip, never throw). */
	send(kind: DeliveryKind, sessionId: string, numericId: number, content: string, details: unknown): string | undefined {
		const receipt = this.ledger.enqueue(kind, sessionId, numericId, contentHash(content));
		try {
			if (this.bound.gateway) {
				if (kind === "followUp") this.bound.gateway.sendFollowUp(content, details);
				else this.bound.gateway.sendNotify(content, details);
			} else if (this.bound.direct) {
				this.bound.direct(content, details, kind);
			} else {
				this.ledger.mark(receipt.id, "dropped", "no send path bound");
				this.debug(`send skipped pueue:${numericId} (${kind}): no send path bound`);
				return undefined;
			}
			this.ledger.mark(receipt.id, "sent");
			return receipt.id;
		} catch (error) {
			this.ledger.mark(receipt.id, "dropped", error instanceof Error ? error.message : String(error));
			this.debug(`send failed pueue:${numericId} (${kind}): ${error instanceof Error ? error.message : String(error)}`);
			throw error;
		}
	}

	/** Send N notes of one kind as ONE transport message (batched follow-up
	 * flush): one receipt per item so confirm/supersede stay per-id, one
	 * gateway/direct call so Pi queues a single follow-up turn instead of N.
	 * `content` is the composed batch body; each item's own `content` feeds
	 * its receipt hash so per-id resend/multi-run detection is unchanged.
	 * Returns the receipt ids in item order, or undefined when no send path
	 * was bound (best-effort skip, never throw). On throw every receipt is
	 * dropped and the error rethrows — the caller confirms none of them. */
	sendBatch(
		kind: DeliveryKind,
		items: readonly { sessionId: string; numericId: number; content: string }[],
		content: string,
		details: unknown,
	): string[] | undefined {
		if (items.length === 0) return [];
		const receipts = items.map((item) => this.ledger.enqueue(kind, item.sessionId, item.numericId, contentHash(item.content)));
		try {
			if (this.bound.gateway) {
				if (kind === "followUp") this.bound.gateway.sendFollowUp(content, details);
				else this.bound.gateway.sendNotify(content, details);
			} else if (this.bound.direct) {
				this.bound.direct(content, details, kind);
			} else {
				for (const receipt of receipts) this.ledger.mark(receipt.id, "dropped", "no send path bound");
				this.debug(`send skipped batch x${items.length} (${kind}): no send path bound`);
				return undefined;
			}
			for (const receipt of receipts) this.ledger.mark(receipt.id, "sent");
			return receipts.map((receipt) => receipt.id);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			for (const receipt of receipts) this.ledger.mark(receipt.id, "dropped", message);
			this.debug(`send failed batch x${items.length} (${kind}): ${message}`);
			throw error;
		}
	}

	confirm(receiptId: string | undefined): void {
		if (receiptId) this.ledger.mark(receiptId, "confirmed");
	}

	/** Last N receipts for one session (trace-only `bg_task list` line).
	 * Includes the content hash so resends of one run (same hash) are
	 * distinguishable from distinct runs (different hash). */
	recent(sessionId: string | undefined, count = 8): Receipt[] {
		return this.ledger.list(sessionId).slice(-count);
	}

	/** Per-id duplicate classification for the receipts line (step 2):
	 * `resend-suspect` = a body confirmed twice for one id (one run sent
	 * twice); `multi-run` = distinct bodies for one id (restart -i /
	 * vanish→Success, allowed). The two are independent — an A,A,B
	 * history flags both. Grouping includes the session (list(undefined)
	 * spans sessions and numeric ids collide across them). Unhashed
	 * receipts carry no body evidence and never flag; unconfirmed sends
	 * never flag. */
	dupeSummary(sessionId: string | undefined): string {
		const byId = new Map<string, { numericId: number; hashes: Array<string | undefined> }>();
		for (const r of this.ledger.list(sessionId)) {
			if (r.state !== "confirmed") continue;
			const key = `${r.sessionId}\0${r.numericId}`;
			const group = byId.get(key) ?? { numericId: r.numericId, hashes: [] };
			group.hashes.push(r.hash);
			byId.set(key, group);
		}
		const resends = new Set<number>();
		const multiRuns = new Set<number>();
		for (const { numericId, hashes } of byId.values()) {
			const defined = hashes.filter((h): h is string => h !== undefined);
			if (defined.length >= 2 && new Set(defined).size < defined.length) resends.add(numericId);
			if (new Set(defined).size > 1) multiRuns.add(numericId);
		}
		if (resends.size === 0 && multiRuns.size === 0) return "";
		const parts: string[] = [];
		if (resends.size > 0) parts.push(`resend-suspect: ${[...resends].sort((a, b) => a - b).map((id) => `pueue:${id}`).join(", ")}`);
		if (multiRuns.size > 0) parts.push(`multi-run: ${[...multiRuns].sort((a, b) => a - b).map((id) => `pueue:${id}`).join(", ")}`);
		return parts.join("; ");
	}

	/** Supersede queued/sent receipts for one id before a restart re-runs
	 * it; returns the superseded count (caller emits one coalesced note). */
	supersede(sessionId: string, numericId: number, reason: string): number {
		return this.ledger.supersede(sessionId, numericId, reason);
	}
}

let receiptSeq = 0;

/** In-memory ring (default last 50). Trace only — never delivery truth. */
export class ReceiptLedger {
	private items: Receipt[] = [];
	constructor(
		private readonly max = 50,
		private readonly debug: (...args: unknown[]) => void = () => {},
	) {}

	enqueue(kind: DeliveryKind, sessionId: string, numericId: number, hash?: string): Receipt {
		const receipt: Receipt = {
			id: `r${++receiptSeq}`,
			kind,
			sessionId,
			numericId,
			taskId: `pueue:${numericId}`,
			state: "queued",
			at: Date.now(),
			...(hash !== undefined ? { hash } : {}),
		};
		this.items.push(receipt);
		this.trim();
		this.debug(`receipt queued ${receipt.id} ${kind} pueue:${numericId}`);
		return receipt;
	}

	mark(id: string, state: ReceiptState, reason?: string): void {
		const found = this.items.find((r) => r.id === id);
		if (!found) return;
		found.state = state;
		if (reason !== undefined) found.reason = reason;
		this.debug(`receipt ${state} ${found.id} pueue:${found.numericId}${reason ? ` (${reason})` : ""}`);
	}

	/** Mark all queued/sent receipts for id as superseded; returns count. */
	supersede(sessionId: string, numericId: number, reason: string): number {
		let n = 0;
		for (const r of this.items) {
			if (r.sessionId === sessionId && r.numericId === numericId && (r.state === "queued" || r.state === "sent")) {
				r.state = "superseded";
				r.reason = reason;
				n++;
			}
		}
		if (n > 0) this.debug(`receipt superseded pueue:${numericId} x${n} (${reason})`);
		return n;
	}

	list(sessionId?: string): Receipt[] {
		return sessionId ? this.items.filter((r) => r.sessionId === sessionId) : [...this.items];
	}

	private trim(): void {
		while (this.items.length > this.max) this.items.shift();
	}
}
