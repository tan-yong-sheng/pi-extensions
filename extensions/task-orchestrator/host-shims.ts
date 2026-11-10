// host-shims.ts
//
// Host-owned dispatch side effects, shared by both dispatch paths (C3).
// The delivery truth lives in Delivery; these shims are the thin host
// wiring dispatchTask needs via injected runners: queue marks, footer
// scheduling, waiter loops, daemon snapshots, blob writes. index.ts binds
// the real implementations once (they close over the process singleton);
// subagent.ts imports this module statically — never index.ts. The old
// subagent → index dynamic import (the fallow-confirmed cycle) is gone:
// index → host-shims ← subagent, one-directional both ways.

import type { NoteDispatchEntry } from "./model/dispatch-entry.ts";

export type HostShims = {
	markQueued: (sessionId: string, numericId: number, state?: string) => void;
	requestFooterRefresh: () => void;
	catchUpTransitions: (sessionId: string | undefined) => Promise<void>;
	noteTaskDispatched: () => void;
	spawnCompletionWaiter: (sessionId: string | undefined, numericId: number) => void;
	stampDaemonCreatedAt: (groupName: string, numericId: number) => Promise<void>;
	noteDispatch: (
		sessionId: string | undefined,
		numericId: number,
		entry: NoteDispatchEntry,
	) => void;
	/** Drop a dispatch record written by noteDispatch. The record is now
	 * persisted BEFORE the task starts (C1), so a failed start must take
	 * the record with it — a surviving blob would later vanish-note a
	 * task that never ran. */
	removeDispatch: (numericId: number) => void;
};

let bound: HostShims | null = null;

/** Called once by index.ts; closes over the process singleton. */
export function bindHostShims(shims: HostShims): void {
	bound = shims;
}

function shims(): HostShims {
	if (!bound) throw new Error("host shims not bound (index.ts binds on load)");
	return bound;
}

export function markTaskQueued(sessionId: string, numericId: number, state = "queued"): void {
	shims().markQueued(sessionId, numericId, state);
}

export function requestFooterRefresh(): void {
	try {
		shims().requestFooterRefresh();
	} catch {
		// Host wiring is best-effort; the poll loop still covers refreshes.
	}
}

export function catchUpTransitions(sessionId: string | undefined): Promise<void> {
	return shims().catchUpTransitions(sessionId);
}

export function noteTaskDispatched(): void {
	shims().noteTaskDispatched();
}

export function spawnCompletionWaiter(sessionId: string | undefined, numericId: number): void {
	shims().spawnCompletionWaiter(sessionId, numericId);
}

export function stampDaemonCreatedAt(groupName: string, numericId: number): Promise<void> {
	return shims().stampDaemonCreatedAt(groupName, numericId);
}

export function noteDispatch(
	sessionId: string | undefined,
	numericId: number,
	entry: Parameters<HostShims["noteDispatch"]>[2],
): void {
	shims().noteDispatch(sessionId, numericId, entry);
}

export function removeDispatch(numericId: number): void {
	shims().removeDispatch(numericId);
}


