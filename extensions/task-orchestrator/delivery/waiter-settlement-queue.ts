// Coalesces completion-waiter resolutions so several tasks settling in the
// same tick reach Delivery as ONE observe pass. Each waiter is spawned per
// dispatch (`spawnCompletionWaiter`), and Delivery batches settled entries per
// observe pass — a single-task observe can therefore never share a
// notification, which is why bursts of completions used to arrive one message
// per task.
export interface WaiterSettlementQueueOptions {
	/** Called once per session with every id collected in the drained tick. */
	flush: (sessionId: string, numericIds: ReadonlySet<number>) => void;
	/** Timer delay for the automatic drain; 0 coalesces one macrotask's worth. */
	delayMs?: number;
}

export interface WaiterSettlementQueue {
	/** Buffer one settled task; schedules a drain if none is pending. */
	add(sessionId: string, numericId: number): void;
	/** Drain immediately (also cancels the pending timer). */
	drain(): void;
	/** Drop the timer and every buffered id (shutdown path). */
	stop(): void;
	/** Number of buffered ids across all sessions (diagnostics/tests). */
	size(): number;
}

export function createWaiterSettlementQueue({
	flush,
	delayMs = 0,
}: WaiterSettlementQueueOptions): WaiterSettlementQueue {
	const pending = new Map<string, Set<number>>();
	let timer: ReturnType<typeof setTimeout> | undefined;

	function drain(): void {
		if (timer) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (pending.size === 0) return;
		// Snapshot and clear before flushing: a resolution arriving during the
		// drain starts a fresh tick instead of being dropped.
		const drained = [...pending];
		pending.clear();
		for (const [sessionId, ids] of drained) {
			try {
				flush(sessionId, ids);
			} catch {
				// Delivery degrades to the poll fallback; never break the drain.
			}
		}
	}

	return {
		add(sessionId, numericId) {
			const ids = pending.get(sessionId) ?? new Set<number>();
			ids.add(numericId);
			pending.set(sessionId, ids);
			if (timer) return;
			timer = setTimeout(drain, delayMs);
		},
		drain,
		stop() {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			pending.clear();
		},
		size() {
			let total = 0;
			for (const ids of pending.values()) total += ids.size;
			return total;
		},
	};
}