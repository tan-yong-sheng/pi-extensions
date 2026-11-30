import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Scheduler } from "../lib/scheduler.ts";
import { WAKEUP_ENTRY, lastWakeupEntry, restorePlans, type EntryLike, type SchedulerEntry } from "../lib/scheduler-restore.ts";
import { MAX_LOOP_S } from "../lib/scheduler-loop.ts";
import { fakeCtx, fakeHost, tick } from "./scheduler-helpers.ts";

// The durable half of the scheduler: what a session entry records and what a
// reload re-arms from it. Session entries are untrusted persisted data, so
// the restore path validates every field before it reaches a timer.


/** An entry as the session file stores it. */
const entry = (data: unknown): EntryLike => ({ type: "custom", customType: WAKEUP_ENTRY, data });

/** A wakeup entry as written by scheduleWakeup(). */
const wakeup = (prompt: string, fireAt: number): SchedulerEntry => ({ prompt, fireAt });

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

describe("restorePlans — what a reload re-arms", () => {
	const now = 1_000_000;

	test("nothing pending restores nothing", () => {
		expect(restorePlans(undefined, now)).toEqual([]);
		expect(restorePlans({ cleared: true }, now)).toEqual([]);
	});

	test("a wakeup still in the future restores with the remaining delay", () => {
		expect(restorePlans(wakeup("later", now + 90_000), now)).toEqual([
			{ kind: "wakeup", prompt: "later", delayMs: 90_000 },
		]);
	});

	test("an overdue wakeup is dropped, not fired late", () => {
		// The process may have been down when it came due; firing an arbitrary
		// old prompt on startup is worse than dropping it.
		expect(restorePlans(wakeup("missed", now - 1), now)).toEqual([]);
		expect(restorePlans(wakeup("exactly-now", now), now)).toEqual([]);
	});

	test("a fixed loop restores its interval", () => {
		expect(restorePlans({ prompt: "/loop 5m check", loopSeconds: 300 }, now)).toEqual([
			{ kind: "loop", prompt: "/loop 5m check", seconds: 300 },
		]);
	});

	test("a wakeup and a loop both restore — the entry holds the whole armed set", () => {
		expect(
			restorePlans({ version: 2, wakeup: { prompt: "later", fireAt: now + 90_000 }, loop: { prompt: "ping", loopSeconds: 300 } }, now),
		).toEqual([
			{ kind: "wakeup", prompt: "later", delayMs: 90_000 },
			{ kind: "loop", prompt: "ping", seconds: 300 },
		]);
	});

	test("a due wakeup that was never delivered restores to fire at once", () => {
		expect(restorePlans({ version: 2, wakeup: { prompt: "queued", fireAt: now - 1, pending: true } }, now)).toEqual([
			{ kind: "wakeup", prompt: "queued", delayMs: 0 },
		]);
	});

	test("a self-paced loop restores with the prompt it was started with", () => {
		expect(restorePlans({ version: 2, selfPaced: { prompt: "keep going" } }, now)).toEqual([{ kind: "self-paced", prompt: "keep going" }]);
	});

	test("malformed fields are dropped, not armed", () => {
		// Session entries are untrusted persisted data: a bad loopSeconds must
		// not reach setInterval, and a bad wakeup/self-paced must not fire.
		expect(restorePlans({ version: 2, loop: { prompt: "ping", loopSeconds: "bad" as unknown as number } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, loop: { prompt: "ping", loopSeconds: 0 } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, loop: { prompt: "ping", loopSeconds: -5 } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, loop: { prompt: "ping" } as unknown as { prompt: string; loopSeconds: number } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, wakeup: { prompt: "later", fireAt: "soon" as unknown as number } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, wakeup: { prompt: 42 as unknown as string, fireAt: now + 1 } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, selfPaced: { prompt: 7 as unknown as string } }, now)).toEqual([]);
		// Legacy single-slot shapes go through the same validation.
		expect(restorePlans({ prompt: "/loop 5m check", loopSeconds: "bad" as unknown as number }, now)).toEqual([]);
		expect(restorePlans({ prompt: "/loop 5m check", loopSeconds: 0 }, now)).toEqual([]);
		expect(restorePlans({ prompt: 9 as unknown as string, fireAt: now + 1 }, now)).toEqual([]);
	});

	test("a loop interval above the maximum is dropped, not clamped into a hot loop", () => {
		// Node clamps an oversized setInterval to 1ms: a restored loopSeconds
		// past MAX_LOOP_S would spin. parseLoop never writes such a value, so
		// one in the entry is corrupt data.
		expect(restorePlans({ version: 2, loop: { prompt: "ping", loopSeconds: MAX_LOOP_S + 1 } }, now)).toEqual([]);
		expect(restorePlans({ version: 2, loop: { prompt: "ping", loopSeconds: MAX_LOOP_S } }, now)).toEqual([
			{ kind: "loop", prompt: "ping", seconds: MAX_LOOP_S },
		]);
	});

	test("a non-object entry restores nothing", () => {
		// The entry comes from the session file: null or a primitive must not
		// reach the shape checks.
		expect(restorePlans(null as unknown as SchedulerEntry, now)).toEqual([]);
		expect(restorePlans("garbage" as unknown as SchedulerEntry, now)).toEqual([]);
		expect(restorePlans(42 as unknown as SchedulerEntry, now)).toEqual([]);
	});
});
describe("Scheduler — entries are written for restore", () => {
	test("scheduling records the absolute deadline, not the delay", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		const before = Date.now();
		scheduler.scheduleWakeup(30, "wake", fakeCtx({ idle: true }));

		expect(appended).toHaveLength(1);
		const written = appended[0] as { version: 2; wakeup: { prompt: string; fireAt: number } };
		expect(written.version).toBe(2);
		expect(written.wakeup.prompt).toBe("wake");
		expect(written.wakeup.fireAt).toBeGreaterThanOrEqual(before + 30_000);
		expect(written.wakeup.fireAt).toBeLessThanOrEqual(Date.now() + 30_000);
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

	test("restoring a loop re-arms it and writes the armed set once", async () => {
		const { pi, appended, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.restoreLoop(0.02, "again", fakeCtx({ idle: true }));

		await tick(70);
		expect(sent.length).toBeGreaterThanOrEqual(2);
		// The restore writes the set once; loop iterations must not stack entries.
		expect(appended).toHaveLength(1);
		expect(appended[0]).toMatchObject({ version: 2, loop: { prompt: "again", loopSeconds: 0.02 } });
		scheduler.stopAll();
	});

	test("restoring a self-paced loop re-arms a wakeup and records the set", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.restoreSelfPaced("keep checking", fakeCtx({ idle: true }));

		// The marker alone would die at the first settle: the restore arms one
		// wakeup so the model gets a turn to re-arm, and the armed set is
		// written so a second reload restores the same shape.
		expect(scheduler.status().map((item) => item.kind)).toEqual(["wakeup", "self-paced"]);
		const written = appended.at(-1) as { version: 2; wakeup: { prompt: string; fireAt: number }; selfPaced: { prompt: string } };
		expect(written.version).toBe(2);
		expect(written.selfPaced).toEqual({ prompt: "keep checking" });
		expect(written.wakeup.fireAt).toBeGreaterThan(Date.now());
		scheduler.stopAll();
	});

	test("restoring a self-paced loop keeps a wakeup that is already armed", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.scheduleWakeup(30, "check build", fakeCtx({ idle: true }));
		scheduler.restoreSelfPaced("keep checking", fakeCtx({ idle: true }));

		// The existing wakeup is the loop's restart turn; restoreSelfPaced must
		// not replace it with its own.
		expect(scheduler.status()[0]).toMatchObject({ kind: "wakeup", prompt: "check build" });
		expect(scheduler.status().map((item) => item.kind)).toEqual(["wakeup", "self-paced"]);
		const written = appended.at(-1) as { version: 2; wakeup: { prompt: string }; selfPaced: { prompt: string } };
		expect(written.wakeup.prompt).toBe("check build");
		expect(written.selfPaced).toEqual({ prompt: "keep checking" });
		scheduler.stopAll();
	});

	test("stopping a self-paced loop cancels its continuation wakeup", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.startSelfPaced("keep checking");
		// The loop re-arms with `/loop <prompt>`, the shape dynamicPrompt()
		// instructs the model to use.
		scheduler.scheduleWakeup(30, "/loop keep checking", ctx);

		// The wakeup is what keeps a self-paced loop alive: leaving it armed
		// would fire dynamicPrompt() and resurrect the loop after /loop stop.
		expect(scheduler.stopLoops()).toBe(true);
		expect(scheduler.status()).toEqual([]);
		const written = appended.at(-1) as { version: 2; wakeup?: unknown; selfPaced?: unknown };
		expect(written.version).toBe(2);
		expect(written.wakeup).toBeUndefined();
		expect(written.selfPaced).toBeUndefined();
		scheduler.stopAll();
	});

	test("stopping a self-paced loop leaves a separately armed reminder alone", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.scheduleWakeup(30, "remind me to call Sam", ctx);
		scheduler.startSelfPaced("keep checking");

		// The reminder is not the loop's continuation, so /loop stop must not
		// drop it or persist its removal.
		expect(scheduler.stopLoops()).toBe(true);
		expect(scheduler.status().map((item) => item.kind)).toEqual(["wakeup"]);
		const written = appended.at(-1) as { version: 2; wakeup?: { prompt: string }; selfPaced?: unknown };
		expect(written.wakeup?.prompt).toBe("remind me to call Sam");
		expect(written.selfPaced).toBeUndefined();
		scheduler.stopAll();
	});

	test("a wakeup restored for a self-paced loop is still the loop's own", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		// Restoring arms dynamicPrompt() itself, which carries the
		// [/loop, self-paced] marker rather than the `/loop ` prefix.
		scheduler.restoreSelfPaced("keep checking", fakeCtx({ idle: true }));

		expect(scheduler.stopLoops()).toBe(true);
		expect(scheduler.status()).toEqual([]);
		const written = appended.at(-1) as { version: 2; wakeup?: unknown; selfPaced?: unknown };
		expect(written.wakeup).toBeUndefined();
		expect(written.selfPaced).toBeUndefined();
		scheduler.stopAll();
	});

	test("stopping a fixed loop leaves a separately armed wakeup alone", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.startLoop(60, "ping", ctx);
		scheduler.scheduleWakeup(30, "check build", ctx);

		expect(scheduler.stopLoops()).toBe(true);
		expect(scheduler.status().map((item) => item.kind)).toEqual(["wakeup"]);
		scheduler.stopAll();
	});

	test("restoring a loop after a wakeup keeps both in the entry", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		// session_start restores the wakeup plan first, then the loop plan: the
		// second restore must rewrite the entry with the whole armed set, or a
		// second reload loses the loop the first one restored.
		scheduler.scheduleWakeup(30, "check build", ctx);
		scheduler.restoreLoop(60, "ping", ctx);

		const written = appended.at(-1) as {
			version: 2;
			wakeup?: { prompt: string };
			loop?: { prompt: string; loopSeconds: number };
		};
		expect(written.version).toBe(2);
		expect(written.wakeup?.prompt).toBe("check build");
		expect(written.loop).toEqual({ prompt: "ping", loopSeconds: 60 });
		scheduler.stopAll();
	});

	test("a loop start queued mid-run leaves a pending wakeup armed", () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.scheduleWakeup(30, "check build", ctx);
		scheduler.queueFire("start the loop");

		// The run is still in flight: nothing fires and the wakeup stays armed.
		scheduler.flushDue(fakeCtx({ idle: false }));
		expect(sent).toEqual([]);
		expect(scheduler.status().map((item) => item.kind)).toEqual(["wakeup"]);

		// Settled: the queued start fires, the wakeup keeps counting down.
		scheduler.flushDue(ctx);
		expect(sent).toEqual(["start the loop"]);
		expect(scheduler.status().map((item) => item.kind)).toEqual(["wakeup"]);
		scheduler.stopAll();
	});

	test("a flush for a queued prompt keeps the wakeup's deadline", () => {
		const { pi, appended } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.scheduleWakeup(30, "check build", ctx);
		const written = appended.at(-1) as { wakeup?: { fireAt: number } };
		scheduler.queueFire("start the loop");

		scheduler.flushDue(ctx);
		// The queued prompt fired without consuming the armed wakeup: status and
		// the durable entry must still carry its prompt and deadline.
		const armed = scheduler.status();
		expect(armed.map((item) => item.kind)).toEqual(["wakeup"]);
		expect(armed[0].fireAt).toBe(written.wakeup?.fireAt);
		expect(armed[0].prompt).toBe("check build");
		const saved = appended.at(-1) as { wakeup?: { fireAt: number } };
		expect(saved.wakeup?.fireAt).toBe(written.wakeup?.fireAt);
		scheduler.stopAll();
	});

	test("stopping a loop drops its queued first iteration", () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.startLoop(60, "ping", ctx);
		scheduler.queueFire("ping");

		expect(scheduler.stopLoops()).toBe(true);
		scheduler.flushDue(ctx);
		expect(sent).toEqual([]);
		scheduler.stopAll();
	});

	test("a second fixed loop replaces the first instead of stacking timers", async () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.startLoop(0.02, "first", ctx);
		scheduler.startLoop(0.02, "second", ctx);

		// Without the replacement the first interval would still fire "first".
		// The tick carries the provenance header, so only the prompt line is
		// compared.
		await tick(30);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("second");
		expect(sent[0]).not.toContain("first");
		scheduler.stopAll();
		await tick(50);
		expect(sent).toHaveLength(1);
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

