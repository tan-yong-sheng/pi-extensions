import { describe, expect, test } from "bun:test";
import { FooterPoller } from "./footer-poller.ts";

// The footer poll's coalescing protocol. Three properties the host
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

/** A pass body whose completion the test controls. */
function controllablePass() {
	const calls: number[] = [];
	let release: (() => void) | null = null;
	let started = 0;
	const pass = async () => {
		started += 1;
		calls.push(started);
		await new Promise<void>((resolve) => {
			release = resolve;
		});
	};
	return {
		pass,
		calls,
		get started() {
			return started;
		},
		/** Let the current pass finish. */
		complete() {
			const r = release;
			release = null;
			r?.();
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
		p.complete();
		await pending;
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

		let secondResolved = false;
		const second = poller.refresh().then(() => {
			secondResolved = true;
		});
		await second;
		expect(secondResolved).toBe(true);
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
