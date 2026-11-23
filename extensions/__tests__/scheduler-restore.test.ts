import { describe, expect, test } from "bun:test";
import { WAKEUP_ENTRY, lastWakeupEntry, restorePlans, type EntryLike, type SchedulerEntry } from "../lib/scheduler-restore.ts";
import { MAX_LOOP_S } from "../lib/scheduler-loop.ts";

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
