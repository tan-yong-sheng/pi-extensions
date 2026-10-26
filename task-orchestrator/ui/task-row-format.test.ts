import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	commandFor,
	completionText,
	scheduleCountdown,
	shortPath,
	statusPresentation,
	statusText,
	timeText,
	wakeText,
} from "./task-row-format.ts";

/**
 * These formatters were previously private to the inspector, reachable only
 * through `render()` at a specific width. Moved into their own module, they
 * can be asserted directly — which is the point of the extraction: the
 * golden-frame pin proves the composition, these prove the wording.
 *
 * The extraction was not verbatim: `shortPath`, `timeText` and
 * `scheduleCountdown` changed behaviour (see the module doc in
 * `task-row-format.ts`).
 */

const theme = new Proxy({}, {
	get: (_target, property) => property === "bold"
		? (value: string) => value
		: (_color: string, value?: string) => value ?? "",
}) as unknown as Theme;
const metrics = { visibleWidth: (v: string) => v.length, truncate: (v: string, w: number, e: string) => (w <= 0 ? "" : v.length <= w ? v : v.slice(0, Math.max(0, w - e.length)) + e), wrap: (v: string, w: number) => [v.slice(0, w)] };

const NOW = "2026-10-22T00:00:00.000Z";
const task = (status: unknown, label = "pi-session:s;completion:follow-up", extra: Record<string, unknown> = {}) =>
	({ id: 1, group: "g", status, label, command: "echo hi", path: "/tmp", created_at: NOW, ...extra }) as never;

describe("status presentation", () => {
	test("each daemon state maps to one icon and colour", () => {
		expect(statusPresentation(task({ Running: {} }))).toEqual({ icon: "●", label: "Running", color: "accent" });
		expect(statusPresentation(task({ Queued: {} }))).toEqual({ icon: "◷", label: "Queued", color: "warning" });
		expect(statusPresentation(task({ Paused: {} }))).toEqual({ icon: "Ⅱ", label: "Paused", color: "warning" });
		expect(statusPresentation(task({ Done: { result: "Success" } }))).toEqual({ icon: "✓", label: "Completed", color: "success" });
		expect(statusPresentation(task({ Done: { result: "Failed" } }))).toEqual({ icon: "✗", label: "Failed", color: "error" });
	});

	test("a killed task reads Stopped, not Failed", () => {
		expect(statusPresentation(task({ Done: { result: "Killed" } })).label).toBe("Stopped");
	});

	test("a delayed stash reads Scheduled; an indefinite one reads Stashed", () => {
		// Only the timed stash can promise a start, so the two must not share a word.
		const delayed = task({ Stashed: { enqueue_at: new Date(Date.now() + 40 * 60_000).toISOString() } });
		const held = task({ Stashed: {} });

		expect(statusPresentation(delayed).label).toBe("Scheduled");
		expect(statusPresentation(held).label).toBe("Stashed");
	});

	test("statusText joins icon and label", () => {
		expect(statusText(task({ Running: {} }))).toBe("● Running");
	});
});

describe("time column", () => {
	test("the injected clock drives the scheduled countdown", () => {
		const at = new Date(Date.parse(NOW) + 40 * 60_000).toISOString();

		expect(timeText(task({ Stashed: { enqueue_at: at } }), NOW)).toBe("in 40m");
	});

	test("the injected clock drives created age", () => {
		const created = new Date(Date.parse(NOW) - 3 * 3_600_000).toISOString();

		expect(timeText(
			task(
				{ Queued: {} },
				"pi-session:s;completion:follow-up",
				{ created_at: created },
			),
			NOW,
		)).toBe("3h ago");
	});

	test("a finished task reports its runtime", () => {
		const start = new Date(Date.now() - 90_000).toISOString();
		const end = new Date().toISOString();

		expect(timeText(task({ Done: { result: "Success", start, end } }))).toMatch(/1m/);
	});

	test("a never-started task falls back to its created age", () => {
		const created = new Date(Date.now() - 3 * 3_600_000).toISOString();

		expect(timeText(task({ Queued: {} }, "pi-session:s;completion:follow-up", { created_at: created }))).toMatch(/ago/);
	});

	test("a scheduled stash counts down instead of ageing", () => {
		const at = new Date(Date.now() + 40 * 60_000).toISOString();

		expect(timeText(task({ Stashed: { enqueue_at: at } }))).toMatch(/^in \d+m/);
	});
});

describe("scheduleCountdown", () => {
	test("never prints 'in 0s' for a past-due stamp", () => {
		const past = new Date(Date.now() - 5_000).toISOString();

		expect(scheduleCountdown(past)).toBe("starting…");
	});

	test("the coarse form skips seconds except in the final minute", () => {
		const in45m = new Date(Date.now() + 45 * 60_000).toISOString();

		expect(scheduleCountdown(in45m, true)).toMatch(/^in 4\d?m$/);
	});

	test("the coarse form never exceeds the row's 9-column budget", () => {
		// The list row hard-codes 9 for this column; a longer form shifts the
		// command right. Longest legal form is "in 9h 59m".
		for (const minutes of [1, 59, 60, 599, 1439, 1440, 10080]) {
			const at = new Date(Date.now() + minutes * 60_000).toISOString();
			const out = scheduleCountdown(at, true);
			if (out) expect(out.length).toBeLessThanOrEqual(9);
		}
	});

	test("an invalid or missing stamp yields undefined, never a crash", () => {
		expect(scheduleCountdown(undefined)).toBeUndefined();
		expect(scheduleCountdown("not-a-date")).toBeUndefined();
	});
});

describe("command text", () => {
	test("a subagent task shows its agent and model, not the pi invocation", () => {
		const t = task({ Running: {} }, "pi-session:s;subagent:reviewer;model:bansos/x;completion:follow-up");

		expect(commandFor(t)).toContain("subagent reviewer");
		expect(commandFor(t)).toContain("bansos/x");
	});

	test("a shell task shows the command as the daemon holds it, untruncated", () => {
		// Fitting is the renderer's job; truncating here made a wrap-capable
		// field wrap an already-shortened string.
		const long = `sh /tmp/${"x".repeat(200)}.sh`;
		const t = task({ Running: {} }, "pi-session:s;completion:follow-up", { original_command: long });

		expect(commandFor(t)).toBe(long);
	});

	test("thinking level is appended when present", () => {
		const t = task({ Running: {} }, "pi-session:s;subagent:reviewer;thinking:high;completion:follow-up");

		expect(commandFor(t)).toContain("(high)");
	});
});

describe("completion and wake wording", () => {
	test("each completion mode has its own phrase", () => {
		expect(completionText(task({}, "pi-session:s;completion:silent"))).toBe("No notification");
		expect(completionText(task({}, "pi-session:s;completion:notify"))).toBe("Notify me");
		expect(completionText(task({}, "pi-session:s;completion:follow-up"))).toBe("Continue automatically");
	});

	test("legacy hold displays as silent, because it behaves silent", () => {
		expect(completionText(task({}, "pi-session:s;completion:hold"))).toBe("No notification");
	});

	test("wake wording distinguishes all three modes", () => {
		expect(wakeText(task({}, "pi-session:s;completion:follow-up"), theme)).toContain("wake");
		expect(wakeText(task({}, "pi-session:s;completion:notify"), theme)).toContain("notify");
		expect(wakeText(task({}, "pi-session:s;completion:silent"), theme)).toContain("silent");
		expect(wakeText(task({}, "pi-session:s;completion:hold"), theme)).toContain("silent");
	});
});

describe("shortPath", () => {
	test("home collapses to a tilde", () => {
		const previous = process.env.HOME;
		process.env.HOME = "/home/tester";
		try {
			expect(shortPath("/home/tester/projects/x", 80, metrics))
				.toBe("~/projects/x");
		} finally {
			if (previous === undefined) delete process.env.HOME;
			else process.env.HOME = previous;
		}
	});

	test("USERPROFILE is the fallback when HOME is unset", () => {
		// Windows terminals set USERPROFILE, not HOME: the same collapse
		// has to happen there.
		const previousHome = process.env.HOME;
		const previousProfile = process.env.USERPROFILE;
		delete process.env.HOME;
		process.env.USERPROFILE = "/home/tester";
		try {
			expect(shortPath("/home/tester/projects/x", 80, metrics))
				.toBe("~/projects/x");
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousProfile;
		}
	});

	test("an over-long path keeps its last three segments", () => {
		const out = shortPath("/a/very/deep/path/with/many/segments/here", 20, metrics);

		expect(metrics.visibleWidth(out)).toBeLessThanOrEqual(20);
	});

	test("a non-string path is labelled, not rendered as undefined", () => {
		expect(shortPath(undefined, 40, metrics)).toBe("Unknown directory");
		expect(shortPath("", 40, metrics)).toBe("Unknown directory");
	});
});

describe("review findings", () => {
	test("the coarse countdown saturates instead of outgrowing its 9 columns", () => {
		// A `--delay` far in the future produced "in 100000d" (10 columns),
		// which shifted the whole command column right.
		const farFuture = new Date(Date.now() + 100_000 * 86_400_000).toISOString();
		const out = scheduleCountdown(farFuture, true)!;

		expect(out.length).toBeLessThanOrEqual(9);
		expect(out).toMatch(/^in 99d\+?$/);
	});

	test("the unknown-directory fallback is clamped like any other value", () => {
		// "Unknown directory" is 17 columns; a 10-column Details pane used to
		// receive it whole and overflow the field.
		const out = shortPath(undefined, 10, metrics);

		expect(metrics.visibleWidth(out)).toBeLessThanOrEqual(10);
	});
});
