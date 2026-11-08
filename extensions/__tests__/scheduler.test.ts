import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Scheduler, WAKEUP_ENTRY, lastWakeupEntry, restorePlan, type EntryLike, type WakeupEntry } from "../scheduler.ts";

// Two failure classes are pinned here, both observed live:
//   1. A timer that outlives its runtime. `/reload` emits session_shutdown and
//      then invalidates the runner, so a captured ctx throws from
//      `assertActive()` inside the callback — and a throw from a timer reaches
//      the host's uncaughtException handler, which exits the process.
//   2. A wakeup lost across reload. In-memory timers do not survive a module
//      reload, so the pending work has to come back from the session file.

const entry = (data: unknown): EntryLike => ({ type: "custom", customType: WAKEUP_ENTRY, data });

/** A wakeup entry as written by scheduleWakeup(). */
const wakeup = (prompt: string, fireAt: number): WakeupEntry => ({ prompt, fireAt });

describe("lastWakeupEntry — newest entry wins", () => {
	test("returns undefined when the session never scheduled anything", () => {
		expect(lastWakeupEntry([])).toBeUndefined();
		expect(lastWakeupEntry([{ type: "message" }, { type: "custom", customType: "other", data: 1 }])).toBeUndefined();
	});

	test("reads the last scheduler entry, ignoring other custom types", () => {
		const entries: EntryLike[] = [
			entry(wakeup("first", 1)),
			{ type: "custom", customType: "status-card", data: { message: "noise" } },
			entry(wakeup("second", 2)),
			{ type: "message" },
		];
		expect(lastWakeupEntry(entries)).toEqual(wakeup("second", 2));
	});

	test("a cancel tombstone is the newest entry, so it wins", () => {
		const entries: EntryLike[] = [entry(wakeup("dropped", 9_000)), entry({ cleared: true })];
		expect(lastWakeupEntry(entries)).toEqual({ cleared: true });
	});
});

describe("restorePlan — what a reload re-arms", () => {
	const now = 1_000_000;

	test("nothing pending restores nothing", () => {
		expect(restorePlan(undefined, now)).toEqual({ kind: "none" });
		expect(restorePlan({ cleared: true }, now)).toEqual({ kind: "none" });
	});

	test("a wakeup still in the future restores with the remaining delay", () => {
		expect(restorePlan(wakeup("later", now + 90_000), now)).toEqual({
			kind: "wakeup",
			prompt: "later",
			delayMs: 90_000,
		});
	});

	test("an overdue wakeup is dropped, not fired late", () => {
		// The process may have been down when it came due; firing an arbitrary
		// old prompt on startup is worse than dropping it.
		expect(restorePlan(wakeup("missed", now - 1), now)).toEqual({ kind: "none" });
		expect(restorePlan(wakeup("exactly-now", now), now)).toEqual({ kind: "none" });
	});

	test("a fixed loop restores its interval", () => {
		expect(restorePlan({ prompt: "/loop 5m check", loopSeconds: 300 }, now)).toEqual({
			kind: "loop",
			prompt: "/loop 5m check",
			seconds: 300,
		});
	});
});

/** Minimal host stand-in: records sends, throws on demand to model a dead runtime. */
function fakeHost(options: { stale?: boolean } = {}) {
	const sent: string[] = [];
	const appended: WakeupEntry[] = [];
	const pi = {
		sendUserMessage: (prompt: string) => {
			if (options.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			sent.push(prompt);
		},
		appendEntry: (_type: string, data: WakeupEntry) => {
			appended.push(data);
		},
	} as unknown as ExtensionAPI;
	return { pi, sent, appended };
}

function fakeCtx(options: { idle: boolean; stale?: boolean }) {
	const ctx = {
		isIdle: () => {
			if (options.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
			return options.idle;
		},
	} as unknown as ExtensionContext;
	return ctx;
}

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Scheduler — a stale runtime must never crash the session", () => {
	test("a timer whose ctx went stale cancels instead of throwing", async () => {
		const { pi, sent } = fakeHost({ stale: true });
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(0.01, "wake", fakeCtx({ idle: true, stale: true }));

		// An escaping throw here would fail the run, so reaching the assertions
		// at all is half the proof; the other half is that nothing was sent and
		// no timer is left armed.
		await tick(60);
		expect(sent).toEqual([]);
		expect(scheduler.cancelWakeup()).toBe(false);
	});

	test("a timer whose send throws cancels instead of throwing", async () => {
		// ctx.isIdle() succeeds, then pi.sendUserMessage() throws — the second
		// half of the same crash, one line later in the old code.
		const { pi, sent } = fakeHost({ stale: true });
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(0.01, "wake", fakeCtx({ idle: true }));

		await tick(60);
		expect(sent).toEqual([]);
		expect(scheduler.cancelWakeup()).toBe(false);
	});

	test("stopAll() on shutdown leaves no timer armed", async () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(0.05, "wake", fakeCtx({ idle: true }));
		expect(scheduler.stopAll()).toBe(true);

		await tick(80);
		expect(sent).toEqual([]);
	});
});

describe("Scheduler — a wakeup due mid-run is delivered on settle", () => {
	test("parks while busy, then fires once the session settles", async () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		const busy = fakeCtx({ idle: false });

		scheduler.scheduleWakeup(0.01, "wake", busy);
		await tick(40);
		expect(sent).toEqual([]);

		// Still busy on the first settle check: the prompt stays parked.
		scheduler.flushDue(busy);
		expect(sent).toEqual([]);

		scheduler.flushDue(fakeCtx({ idle: true }));
		expect(sent).toEqual(["wake"]);

		// Delivered once only.
		scheduler.flushDue(fakeCtx({ idle: true }));
		expect(sent).toEqual(["wake"]);
	});

	test("a wakeup parked during a manual compaction still fires once it clears", async () => {
		// Manual compaction is not a run: it ends without `agent_settled`, so a
		// parked prompt needs the `session_compact` flush or it is stranded.
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(0.01, "wake", fakeCtx({ idle: false }));
		await tick(40);
		expect(sent).toEqual([]);

		scheduler.flushDue(fakeCtx({ idle: true }));
		expect(sent).toEqual(["wake"]);
	});

	test("a parked wakeup is dropped when the runtime dies before it settles", async () => {		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(0.01, "wake", fakeCtx({ idle: false }));
		await tick(40);

		scheduler.flushDue(fakeCtx({ idle: false, stale: true }));
		expect(sent).toEqual([]);
		expect(scheduler.cancelWakeup()).toBe(false);
	});
});

describe("Scheduler — entries are written for restore", () => {
	test("scheduling records the absolute deadline, not the delay", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		const before = Date.now();
		scheduler.scheduleWakeup(30, "wake", fakeCtx({ idle: true }));

		expect(appended).toHaveLength(1);
		const written = appended[0] as { prompt: string; fireAt: number };
		expect(written.prompt).toBe("wake");
		expect(written.fireAt).toBeGreaterThanOrEqual(before + 30_000);
		expect(written.fireAt).toBeLessThanOrEqual(Date.now() + 30_000);
		scheduler.stopAll();
	});

	test("a cancel writes a tombstone so a reload cannot resurrect the wakeup", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(30, "wake", fakeCtx({ idle: true }));
		scheduler.cancelWakeup();
		scheduler.persistCleared();

		expect(appended.at(-1)).toEqual({ cleared: true });
	});

	test("restoring a loop re-arms it without writing a second entry", async () => {
		const { pi, appended, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.restoreLoop(0.02, "again", fakeCtx({ idle: true }));

		await tick(70);
		expect(sent.length).toBeGreaterThanOrEqual(2);
		expect(appended).toEqual([]);
		scheduler.stopAll();
	});

	test("a stale runtime on append is swallowed, not thrown", () => {
		const pi = {
			sendUserMessage: () => {},
			appendEntry: () => {
				throw new Error("stale");
			},
		} as unknown as ExtensionAPI;
		const scheduler = new Scheduler(pi);
		expect(() => scheduler.scheduleWakeup(30, "wake", fakeCtx({ idle: true }))).not.toThrow();
		scheduler.stopAll();
	});
});
