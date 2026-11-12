import { describe, expect, test } from "bun:test";
import { FooterPoller } from "./footer-poller.ts";

// The footer poll's coalescing protocol. Four properties the host
// depends on, all of which broke before:
//
// 1. A refresh requested while a pass is running is never dropped. The
//    f8 hole: dispatch's refresh vanished while a stale poll held the
//    lock, the timer died on stale-empty data, and the tail's
//    queued→done edge was never observed.
// 2. refresh() keeps its historical contract: a request made during a
//    pass resolves IMMEDIATELY, without waiting for the extra pass. The
//    extra pass still runs (property 1) — the caller just does not await
//    it. Every poll call site in the host depends on this.
// 3. refreshWithin waits for a pass that starts AFTER the request, so
//    the footer it renders comes from a snapshot taken after the ask.
//    The deadline is what makes awaiting safe: the daemon is optional,
//    so a stalled pass must not hold up agent completion.
// 4. reset() (session shutdown) must not leave the poller wedged: the
//    next session's refresh starts its own pass instead of queueing
//    behind a stale pass that may sit on the daemon's whole CLI timeout.

/** A pass body whose completion the test controls. Several passes can
 * be in flight at once, so each gets its own release handle. */
function controllablePass() {
	const releases: Array<() => void> = [];
	let started = 0;
	const pass = async () => {
		started += 1;
		await new Promise<void>((resolve) => {
			releases.push(resolve);
		});
	};
	return {
		pass,
		get started() {
			return started;
		},
		/** Let the current pass finish. */
		complete() {
			releases.shift()?.();
		},
	};
}

/** Let queued microtasks run, so a resolved promise is observable. */
const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("FooterPoller", () => {
	test("a refresh that starts a pass waits for that pass", async () => {
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const pending = poller.refresh();
		expect(p.started).toBe(1);

		// The promise must still be pending: the caller (catchUpTransitions
		// and friends) depends on refresh() resolving only once the pass
		// it started has finished.
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await settleMicrotasks();
		expect(settled).toBe(false);

		p.complete();
		await pending;
		expect(settled).toBe(true);
		expect(p.started).toBe(1);
	});

	test("a refresh requested during a pass is not dropped — one more pass runs", async () => {
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const first = poller.refresh();
		expect(p.started).toBe(1);

		await poller.refresh();
		expect(p.started).toBe(1);

		p.complete();
		await first;
		// The queued request produced a second pass.
		expect(p.started).toBe(2);
		p.complete();
	});

	test("refresh() resolves immediately for a request made during a pass", async () => {
		// The historical contract every poll call site relies on: a
		// mid-pass request does not wait for the extra pass.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const first = poller.refresh();

		await poller.refresh();
		// The pass that was running did not change.
		expect(p.started).toBe(1);

		p.complete();
		await first;
		// The extra pass still happened.
		expect(p.started).toBe(2);
		p.complete();
	});

	test("refreshWithin waits for a pass that starts AFTER the request", async () => {
		// The settle hook's requirement: the footer it renders must come
		// from a snapshot taken after the hook asked for it.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const first = poller.refresh();
		expect(p.started).toBe(1);

		let settled = false;
		const bounded = poller.refreshWithin(10_000).then(() => {
			settled = true;
		});
		await settleMicrotasks();
		expect(settled).toBe(false);

		p.complete();
		await first;
		// The extra pass started, on a snapshot taken after the request.
		expect(p.started).toBe(2);
		p.complete();
		await bounded;
		expect(settled).toBe(true);
	});

	test("refreshWithin gives up at the deadline instead of waiting for a stalled pass", async () => {
		// A stalled `pueue status` would hold up agent completion for its
		// whole CLI timeout. The deadline is what makes the await safe.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		await poller.refreshWithin(20);
		// The pass is still running — the deadline released the waiter, it
		// did not cancel the work.
		expect(p.started).toBe(1);
		p.complete();
	});

	test("refreshWithin gives up at the deadline while PARKED on a running pass", async () => {
		// The other branch: the request arrives while a pass is running,
		// so it waits for the NEXT pass. That next pass never comes
		// (the daemon is stalled), so the deadline must release the
		// waiter — otherwise the settle hook hangs on the stalled pass
		// for the daemon's whole CLI timeout.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const first = poller.refresh();
		expect(p.started).toBe(1);

		let settled = false;
		const bounded = poller.refreshWithin(20).then(() => {
			settled = true;
		});
		await settleMicrotasks();
		expect(settled).toBe(false);

		await bounded;
		expect(settled).toBe(true);
		// No second pass started — the stalled pass is still the only one.
		expect(p.started).toBe(1);

		p.complete();
		await first;
	});

	test("refreshWithin resolves within the deadline when no pass is running", async () => {
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const bounded = poller.refreshWithin(10_000);
		expect(p.started).toBe(1);
		p.complete();
		await bounded;
	});

	test("reset releases a waiter parked on the queue", async () => {
		// Session shutdown: a hook awaiting a pass that will never run
		// must not hang.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const first = poller.refresh();
		const waiter = poller.refreshWithin(10_000);
		poller.reset();
		await waiter;
		// The pass itself was not cancelled by reset.
		expect(p.started).toBe(1);
		p.complete();
		await first;
	});

	test("a refresh after reset is not wedged behind the stale pass", async () => {
		// The stale pass may sit on the daemon's whole CLI timeout. The
		// next session's refresh must start its own pass, not queue
		// behind it.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const stale = poller.refresh();
		expect(p.started).toBe(1);

		poller.reset();

		const fresh = poller.refresh();
		expect(p.started).toBe(2);

		p.complete();
		await stale;
		p.complete();
		await fresh;
	});

	test("an orphaned pass does not clear the lock of a newer pass", async () => {
		// reset() orphans the in-flight pass. When it finally settles it
		// must not clear `running` — a pass started after the reset owns
		// the lock by then, and clearing it would let two passes run at
		// once.
		const p = controllablePass();
		const poller = new FooterPoller(p.pass);
		const stale = poller.refresh();
		poller.reset();

		const newer = poller.refresh();
		expect(p.started).toBe(2);

		// The stale pass settles while the newer one is still running.
		p.complete();
		await stale;

		// The lock still belongs to the newer pass: a third request
		// queues instead of starting a concurrent pass.
		const queued = poller.refresh();
		expect(p.started).toBe(2);

		p.complete();
		await newer;
		await queued;
	});

	test("a failing pass does not wedge the poller", async () => {
		// The pass body owns its own error handling, but the poller must
		// still release its lock: a wedged poller would drop every later
		// refresh.
		let attempts = 0;
		const poller = new FooterPoller(async () => {
			attempts += 1;
			if (attempts === 1) throw new Error("daemon unavailable");
		});
		await poller.refresh();
		await poller.refresh();
		expect(attempts).toBe(2);
	});

	test("no pass runs at all when the poller may not run any more", async () => {
		// Session shutdown: the daemon is going away, and a pass would
		// spawn a `pueue status` against a daemon nobody will read. The
		// guard covers the INITIAL pass too, not just the coalesced one.
		const p = controllablePass();
		let allowed = false;
		const poller = new FooterPoller(p.pass, () => allowed);
		await poller.refresh();
		expect(p.started).toBe(0);
	});

	test("no extra pass runs when the poller may not run any more", async () => {
		// Session shutdown: the daemon is going away, and a pass would
		// spawn a `pueue status` against a daemon nobody will read.
		const p = controllablePass();
		let allowed = true;
		const poller = new FooterPoller(p.pass, () => allowed);
		const first = poller.refresh();
		await poller.refresh();
		allowed = false;
		p.complete();
		await first;
		await settleMicrotasks();
		expect(p.started).toBe(1);
	});

	test("a waiter is released when no further pass can run", async () => {
		// Otherwise a hook awaiting a pass that will never run hangs.
		const p = controllablePass();
		let allowed = true;
		const poller = new FooterPoller(p.pass, () => allowed);
		const first = poller.refresh();
		const waiter = poller.refreshWithin(10_000);
		allowed = false;
		p.complete();
		await first;
		await waiter;
	});
});
