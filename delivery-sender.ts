// delivery-sender.ts
//
// Receipt ledger + host gateway seam for bg-tasks delivery (plan row 7).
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
		const receipt = this.ledger.enqueue(kind, sessionId, numericId);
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

	confirm(receiptId: string | undefined): void {
		if (receiptId) this.ledger.mark(receiptId, "confirmed");
	}

	/** Last N receipts for one session (trace-only `bg_task list` line). */
	recent(sessionId: string | undefined, count = 8): Receipt[] {
		return this.ledger.list(sessionId).slice(-count);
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

	enqueue(kind: DeliveryKind, sessionId: string, numericId: number): Receipt {
		const receipt: Receipt = {
			id: `r${++receiptSeq}`,
			kind,
			sessionId,
			numericId,
			taskId: `pueue:${numericId}`,
			state: "queued",
			at: Date.now(),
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
