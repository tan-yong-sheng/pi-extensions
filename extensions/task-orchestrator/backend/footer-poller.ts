// footer-poller.ts
//
// Coalescing scheduler for the footer poll. One pass runs at a time; a
// request that arrives while a pass is running is never dropped — the
// running pass runs one more pass, and that extra pass takes its snapshot
// AFTER the request.
//
// Two entry points, two contracts:
//   - refresh(): the pass this request started, or an immediate resolve
//     when a pass was already running. The extra pass still happens
//     (never dropped) — the caller just does not wait for it. This is the
//     historical behaviour every poll call site relies on.
//   - refreshWithin(deadlineMs): a pass that started AFTER this request,
//     bounded by a deadline. The bound is what makes the promise safe to
//     await from a lifecycle hook: the daemon is optional and a stalled
//     pueue command can take its full CLI timeout, and a best-effort UI
//     refresh must never hold up agent completion.
//
// The pass body stays with the caller; this module owns only the
// coalescing protocol. The protocol is the load-bearing part: dropping a
// refresh while a stale poll held the lock lost a dispatch's refresh and
// stranded the tail's queued→done edge, so it lives here — where it is
// testable — rather than inline in the host wiring.

export type FooterPass = () => Promise<void>;

/** Releases a waiter parked on a pass that has not run yet. */
type Waiter = () => void;

export class FooterPoller {
	private running = false;
	private queued = false;
	// Bumped by reset(). A pass whose generation no longer matches was
	// orphaned by a shutdown: it must not touch the poller's state,
	// because a newer pass may own the lock by then.
	private generation = 0;
	// Waiters satisfied by the pass that is running NOW. A request that
	// arrived during the previous pass waits for this one, because this
	// one takes its snapshot after that request.
	private currentWaiters: Waiter[] = [];
	// Waiters that want the NEXT pass to start. A request arriving during
	// the running pass lands here and moves to `currentWaiters` when the
	// next pass starts.
	private waitingForNext: Waiter[] = [];

	constructor(
		private readonly pass: FooterPass,
		/** Whether a pass may run at all. False during session
		 * shutdown: the daemon is going away and a pass would spawn a
		 * `pueue status` against a daemon nobody will read. */
		private readonly canRun: () => boolean = () => true,
	) {}

	async refresh(): Promise<void> {
		// The guard covers the INITIAL pass too, not just the coalesced
		// extra one: a refresh that lands during shutdown must not spawn
		// a `pueue status` either.
		if (!this.canRun()) return;
		if (this.running) {
			// Never dropped: the running pass runs one more pass. This
			// caller does not wait for it — that is the historical
			// contract every poll call site relies on.
			this.queued = true;
			return;
		}
		await this.runPass();
	}

	async refreshWithin(deadlineMs: number): Promise<void> {
		if (!this.canRun()) return;
		if (this.running) {
			this.queued = true;
			const done = new Promise<void>((resolve) => {
				this.waitingForNext.push(resolve);
			});
			await withinDeadline(done, deadlineMs);
			return;
		}
		await withinDeadline(this.runPass(), deadlineMs);
	}

	/** Forget the queue and release every waiter (session shutdown). A
	 * waiter left unresolved would hang the caller that awaits it.
	 *
	 * A pass that is still in flight is ORPHANED, not cancelled: it may
	 * not clear the lock or release waiters, because a pass started after
	 * this reset may own the state by the time the stale one settles.
	 * Orphaning also keeps the next session's refresh from queueing
	 * behind a stale pass that may sit on the daemon's whole CLI
	 * timeout. */
	reset(): void {
		this.queued = false;
		this.generation += 1;
		this.running = false;
		this.release(this.currentWaiters);
		this.currentWaiters = [];
		this.release(this.waitingForNext);
		this.waitingForNext = [];
	}

	/** Run one pass, then one more if a request arrived during it. */
	private async runPass(): Promise<void> {
		const generation = this.generation;
		this.running = true;
		// The pass that starts now satisfies the requests that arrived
		// during the previous pass: its snapshot is taken after them.
		this.currentWaiters = this.waitingForNext;
		this.waitingForNext = [];
		try {
			await this.pass();
		} catch {
			// The pass body owns its own error handling; a failed pass
			// must not leave the poller wedged with running=true.
		}
		if (generation !== this.generation) {
			// reset() orphaned this pass. A newer pass may own the lock
			// now, so this one must not clear it or release waiters that
			// belong to the newer state.
			return;
		}
		this.running = false;
		this.release(this.currentWaiters);
		this.currentWaiters = [];
		const more = this.queued;
		this.queued = false;
		if (more && this.canRun()) {
			// Fire-and-forget: the extra pass is never dropped, but its
			// caller (refresh) already resolved on its own pass.
			void this.runPass();
			return;
		}
		// No further pass will run, so nobody may keep waiting for one.
		this.release(this.waitingForNext);
		this.waitingForNext = [];
	}

	private release(waiters: Waiter[]): void {
		for (const waiter of waiters) waiter();
	}
}

/** Resolve when `promise` settles or after `deadlineMs`, whichever comes
 * first. The promise is NOT cancelled: a late pass still updates the
 * footer, it just stops being waited for. */
function withinDeadline(promise: Promise<void>, deadlineMs: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, deadlineMs);
		void promise.then(
			() => {
				clearTimeout(timer);
				resolve();
			},
			() => {
				clearTimeout(timer);
				resolve();
			},
		);
	});
}
