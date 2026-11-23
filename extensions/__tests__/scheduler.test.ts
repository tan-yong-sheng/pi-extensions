import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Scheduler } from "../scheduler.ts";
import { parseLoop } from "../lib/scheduler-loop.ts";
import { footerText, formatCountdown, formatInterval, statusReport, type ArmedSchedule } from "../lib/scheduler-status.ts";
import { WAKEUP_ENTRY, lastWakeupEntry, restorePlan, type EntryLike, type WakeupEntry } from "../lib/scheduler-restore.ts";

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

	test("a second fixed loop replaces the first instead of stacking timers", async () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		const ctx = fakeCtx({ idle: true });
		scheduler.startLoop(0.02, "first", ctx);
		scheduler.startLoop(0.02, "second", ctx);

		// Without the replacement the first interval would still fire "first".
		await tick(30);
		expect(sent).toEqual(["second"]);
		scheduler.stopAll();
		await tick(50);
		expect(sent).toEqual(["second"]);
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

describe("parseLoop — /loop status is a query, not a prompt", () => {
	test("status is its own verb", () => {
		expect(parseLoop("status")).toEqual({ kind: "status" });
	});

	test("a longer prompt is still self-paced, not status", () => {
		// Regression: before the verb existed, "status" parsed as dynamic and
		// `/loop status` would have STARTED a self-paced loop.
		expect(parseLoop("status please")).toEqual({ kind: "dynamic", prompt: "status please" });
	});
});

describe("formatCountdown / formatInterval", () => {
	test("countdown stays footer-short", () => {
		expect(formatCountdown(45_000)).toBe("45s");
		expect(formatCountdown(120_000)).toBe("2m");
		expect(formatCountdown(3_660_000)).toBe("1h 1m");
		expect(formatCountdown(3_600_000)).toBe("1h");
		expect(formatCountdown(-5)).toBe("0s");
	});

	test("interval renders the common units", () => {
		expect(formatInterval(90)).toBe("90s");
		expect(formatInterval(300)).toBe("5m");
		expect(formatInterval(3600)).toBe("1h");
	});
});

describe("footerText — one short line for everything armed", () => {
	const now = 1_000_000;

	test("nothing armed means no footer", () => {
		expect(footerText([], now)).toBeUndefined();
	});

	test("a pending wakeup counts down", () => {
		expect(footerText([{ kind: "wakeup", prompt: "x", fireAt: now + 120_000 }], now)).toBe("⏱ wakeup 2m");
	});

	test("a due wakeup says now", () => {
		expect(footerText([{ kind: "wakeup", prompt: "x", fireAt: now - 1, due: true }], now)).toBe("⏱ wakeup now");
	});

	test("a loop shows its interval and next fire", () => {
		expect(footerText([{ kind: "loop", prompt: "x", intervalSeconds: 300, fireAt: now + 60_000 }], now)).toBe("⏱ loop 5m in 1m");
	});

	test("self-paced has no countdown", () => {
		expect(footerText([{ kind: "self-paced", prompt: "x" }], now)).toBe("⏱ loop self-paced");
	});

	test("several armed items join on one line, or fall back to a count", () => {
		const items: ArmedSchedule[] = [
			{ kind: "wakeup", prompt: "x", fireAt: now + 60_000 },
			{ kind: "loop", prompt: "y", intervalSeconds: 300, fireAt: now + 60_000 },
		];
		expect(footerText(items, now)).toBe("⏱ wakeup 1m · loop 5m in 1m");

		// Over the width budget the line degrades to a count instead of wrapping.
		const long: ArmedSchedule[] = Array.from({ length: 6 }, () => ({ kind: "self-paced" as const, prompt: "p" }));
		expect(footerText(long, now)).toBe("⏱ 6 scheduled");
	});
});

describe("statusReport — what /loop status prints", () => {
	const now = 1_000_000;

	test("empty state explains how to arm something", () => {
		const text = statusReport([], now);
		expect(text).toContain("Nothing scheduled");
		expect(text).toContain("/loop status");
	});

	test("a wakeup reports its countdown and first prompt line", () => {
		const text = statusReport([{ kind: "wakeup", prompt: "check the build\nwith details", fireAt: now + 120_000 }], now);
		expect(text).toContain("in 2m");
		expect(text).toContain('"check the build"');
		expect(text).not.toContain("with details");
	});

	test("a due wakeup says it waits for idle", () => {
		const text = statusReport([{ kind: "wakeup", prompt: "x", fireAt: now - 1, due: true }], now);
		expect(text).toContain("due now (delivers when idle)");
	});

	test("a loop reports interval, next fire and prompt", () => {
		const text = statusReport([{ kind: "loop", prompt: "x", intervalSeconds: 300, fireAt: now + 60_000 }], now);
		expect(text).toContain("every 5m");
		expect(text).toContain("next in 1m");
	});

	test("self-paced explains that the model re-arms it", () => {
		expect(statusReport([{ kind: "self-paced", prompt: "x" }], now)).toContain("self-paced loop");
	});
});

describe("Scheduler — status() and the footer sink", () => {
	test("arming a wakeup shows it, cancelling clears the footer", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (string | undefined)[] = [];
		scheduler.setStatusSink((text) => seen.push(text));

		scheduler.scheduleWakeup(30, "check the build", fakeCtx({ idle: true }));
		const [item] = scheduler.status();
		expect(item).toMatchObject({ kind: "wakeup", prompt: "check the build" });
		expect(item?.fireAt).toBeGreaterThan(Date.now());
		expect(seen.at(-1)).toMatch(/^⏱ wakeup /);

		scheduler.cancelWakeup();
		expect(scheduler.status()).toEqual([]);
		expect(seen.at(-1)).toBeUndefined();
		scheduler.stopAll();
	});

	test("a fixed loop reports its interval and next fire", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.startLoop(60, "again", fakeCtx({ idle: true }));
		const [item] = scheduler.status();
		expect(item).toMatchObject({ kind: "loop", prompt: "again", intervalSeconds: 60 });
		expect(item?.fireAt).toBeGreaterThan(Date.now());
		scheduler.stopAll();
	});

	test("a self-paced loop reports its prompt", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.startSelfPaced("keep checking");
		expect(scheduler.status()).toEqual([{ kind: "self-paced", prompt: "keep checking" }]);
		scheduler.stopAll();
	});

	test("the sink is only called when the footer text changes", async () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (string | undefined)[] = [];
		scheduler.setStatusSink((text) => seen.push(text));
		// 120s renders as a stable "2m" for a full minute, so the 1s ticker
		// recomputes but must not re-emit.
		scheduler.scheduleWakeup(120, "x", fakeCtx({ idle: true }));

		const afterArm = seen.length;
		await tick(1_200);
		expect(seen.length).toBe(afterArm);
		scheduler.stopAll();
	});
});

describe("Scheduler — a self-paced loop ends when the model stops re-arming", () => {
	test("settling without a re-arm clears the status and the footer", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (string | undefined)[] = [];
		scheduler.setStatusSink((text) => seen.push(text));
		scheduler.startSelfPaced("keep checking");
		expect(scheduler.status()).toEqual([{ kind: "self-paced", prompt: "keep checking" }]);

		scheduler.reapSelfPaced();
		expect(scheduler.status()).toEqual([]);
		expect(seen.at(-1)).toBeUndefined();
	});

	test("a pending re-arm keeps the loop alive across a settle", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		scheduler.startSelfPaced("keep checking");
		scheduler.scheduleWakeup(30, "next check", fakeCtx({ idle: true }));

		scheduler.reapSelfPaced();
		expect(scheduler.status().map((i) => i.kind)).toEqual(["wakeup", "self-paced"]);
		scheduler.stopAll();
	});

	test("a wakeup parked mid-run also counts as a re-arm", async () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const busy = fakeCtx({ idle: false });
		scheduler.startSelfPaced("keep checking");
		scheduler.scheduleWakeup(0.01, "next check", busy);
		await tick(40);
		expect(scheduler.status().map((i) => i.kind)).toEqual(["wakeup", "self-paced"]);

		scheduler.reapSelfPaced();
		expect(scheduler.status().map((i) => i.kind)).toEqual(["wakeup", "self-paced"]);
		scheduler.stopAll();
	});

	test("a due wakeup delivered mid-loop is reaped when its run ends without a re-arm", async () => {
		const { pi, sent } = fakeHost();
		const scheduler = new Scheduler(pi);
		const busy = fakeCtx({ idle: false });
		scheduler.startSelfPaced("keep checking");
		scheduler.scheduleWakeup(0.01, "next check", busy);
		await tick(40);
		expect(scheduler.status().map((i) => i.kind)).toEqual(["wakeup", "self-paced"]);

		// Settle while the wakeup is parked: the reaper keeps the marker, then
		// the parked prompt is delivered as the loop's continuation.
		scheduler.reapSelfPaced();
		scheduler.flushDue(fakeCtx({ idle: true }));
		expect(sent).toEqual(["next check"]);
		expect(scheduler.status().map((i) => i.kind)).toEqual(["self-paced"]);

		// The follow-up run ends without schedule_wakeup: the loop is over.
		scheduler.reapSelfPaced();
		expect(scheduler.status()).toEqual([]);
		scheduler.stopAll();
	});
});

describe("Scheduler — the dock sink", () => {
	test("arming emits the items once, disarming emits undefined", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => seen.push(items));

		// Arming runs several refreshStatus() passes internally; the dock must
		// still emit a single snapshot, not one per pass.
		scheduler.scheduleWakeup(30, "check the build", fakeCtx({ idle: true }));
		const armed = seen.filter((items) => items !== undefined);
		expect(armed).toHaveLength(1);
		expect(armed[0]?.[0]).toMatchObject({ kind: "wakeup", prompt: "check the build" });

		scheduler.stopAll();
		expect(seen.at(-1)).toBeUndefined();
	});

	test("a pending wakeup does not re-emit on the 1s footer ticker", async () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => seen.push(items));
		scheduler.scheduleWakeup(120, "x", fakeCtx({ idle: true }));

		const afterArm = seen.length;
		await tick(1_200);
		expect(seen.length).toBe(afterArm);
		scheduler.stopAll();
	});

	test("the dock re-emits when the armed set changes, not when it does not", () => {
		const { pi } = fakeHost();
		const scheduler = new Scheduler(pi);
		const seen: (readonly ArmedSchedule[] | undefined)[] = [];
		scheduler.setDockSink((items) => seen.push(items));

		scheduler.startLoop(60, "again", fakeCtx({ idle: true }));
		const afterLoop = seen.length;
		// A 60s loop cannot tick inside this test, so the only thing that can
		// move the dock is the wakeup arming beside it.
		scheduler.scheduleWakeup(30, "check the build", fakeCtx({ idle: true }));
		expect(seen.length).toBe(afterLoop + 1);
		expect(seen.at(-1)?.map((item) => item.kind)).toEqual(["wakeup", "loop"]);
		scheduler.stopAll();
	});
});
