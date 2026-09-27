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
 * raw triggerTurn flags. */
export interface HostGateway {
	sendFollowUp(content: string, details: unknown): void;
	sendNotify(content: string, details: unknown): void;
	setFooter(text: string | undefined): void;
	notifyUI(message: string, level: "info" | "warning" | "error"): void;
	getSessionId(): string;
	isIdle(): boolean;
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
