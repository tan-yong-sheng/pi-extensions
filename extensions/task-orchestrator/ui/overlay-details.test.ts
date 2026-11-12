import { describe, expect, test } from "bun:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildDetailsRows, type DetailsInput } from "./overlay-details.ts";

/**
 * The Details builder was previously reachable only through `render()` with an
 * inspector attached. Now it is a pure function of a snapshot, so the
 * conditional fields can be asserted without constructing anything.
 */

// Identity theme: assert wording and layout, not colour.
const theme = { fg: (_c: string, v: string) => v, bold: (v: string) => v } as unknown as Theme;
const metrics = {
	visibleWidth,
	truncate: (v: string, w: number, e: string) => (w <= 0 ? "" : v.length <= w ? v : v.slice(0, Math.max(0, w - e.length)) + e),
	// Real wrapping, so width assertions exercise the same path pi-tui uses.
	wrap: (v: string, w: number) => {
		if (w <= 0) return [];
		const out: string[] = [];
		for (const line of v.split("\n")) {
			if (line.length <= w) { out.push(line); continue; }
			for (let i = 0; i < line.length; i += w) out.push(line.slice(i, i + w));
		}
		return out;
	},
};

const NOW = "2026-10-22T00:00:00.000Z";
const task = (status: unknown, label = "pi-session:s;completion:follow-up", extra: Record<string, unknown> = {}) =>
	({ id: 7, group: "g", status, label, command: "echo hi", path: "/tmp", created_at: NOW, ...extra }) as never;

const input = (over: Partial<DetailsInput> = {}): DetailsInput => ({
	task: task({ Running: {} }),
	siblings: [],
	theme,
	metrics,
	width: 80,
	output: "",
	pendingReason: null,
	loading: false,
	activityMtime: undefined,
	...over,
});

const text = (rows: string[]) => rows.join("\n");

describe("buildDetailsRows: header and status", () => {
	test("the pinned header names the task", () => {
		expect(buildDetailsRows(input())[0]).toContain("Details · #7");
	});

	test("Status carries the state and the runtime", () => {
		const start = new Date(Date.now() - 90_000).toISOString();
		const rows = text(buildDetailsRows(input({ task: task({ Running: { start } }) })));

		expect(rows).toContain("Running");
		expect(rows).toMatch(/Running · \d+m/);
	});

	test("a pre-start task has no runtime", () => {
		const rows = text(buildDetailsRows(input({ task: task({ Queued: {} }) })));

		expect(rows).toContain("Queued");
		expect(rows).not.toMatch(/Queued · \d/);
	});
});

describe("buildDetailsRows: state stamps", () => {
	test("the injected clock drives scheduled starts", () => {
		const at = new Date(Date.parse(NOW) + 40 * 60_000).toISOString();
		const rows = text(buildDetailsRows(input({
			task: task({ Stashed: { enqueue_at: at } }),
			nowIso: NOW,
		})));

		expect(rows).toContain("(in 40m)");
	});

	test("the injected clock drives last-active age", () => {
		const activity = new Date(Date.parse(NOW) - 20_000).toISOString();
		const rows = text(buildDetailsRows(input({
			task: task({ Running: { start: NOW } }),
			activityMtime: Date.parse(activity),
			nowIso: NOW,
		})));

		expect(rows).toContain("Last active");
		expect(rows).toContain("20s ago");
	});

	test("a delayed stash gets a Starts field with an absolute time and countdown", () => {
		// The clock is INJECTED, not read twice: the old form took `Date.now()`
		// here and again inside the renderer, so the countdown lost a
		// millisecond between them and read "39m 59s" instead of "40m" — a
		// race that passed only when both calls landed in the same
		// millisecond.
		const at = new Date(Date.parse(NOW) + 40 * 60_000).toISOString();
		const rows = text(buildDetailsRows(input({
			task: task({ Stashed: { enqueue_at: at } }),
			nowIso: NOW,
		})));

		// The stamp is date-aware, so a run near midnight legitimately says
		// "tomorrow HH:MM" or even a weekday. Pin the shape, not the hour.
		expect(rows).toMatch(/Starts\s+((tomorrow|yesterday) )?((Mon|Tue|Wed|Thu|Fri|Sat|Sun) )?\d{2}:\d{2}/);
		expect(rows).toMatch(/\(in \d+m\)/);
	});

	test("a finished task gets an Ended field", () => {
		const start = new Date(Date.now() - 120_000).toISOString();
		const end = new Date(Date.now() - 60_000).toISOString();
		const rows = text(buildDetailsRows(input({ task: task({ Done: { result: "Success", start, end } }) })));

		expect(rows).toMatch(/Ended\s+\d{2}:\d{2}/);
	});

	test("a running task gets neither Starts nor Ended", () => {
		const rows = text(buildDetailsRows(input({ task: task({ Running: { start: NOW } }) })));

		expect(rows).not.toContain("Starts");
		expect(rows).not.toContain("Ended");
	});
});

describe("buildDetailsRows: dependency edges", () => {
	test("Waits on labels each upstream dependency with its state", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Queued: {} }, "pi-session:s;completion:follow-up;chain:5"),
			siblings: [task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up", { id: 5 })],
		})));

		expect(rows).toMatch(/Waits on\s+#5 \(✓ Completed\)/);
	});

	test("Needed by finds downstream tasks waiting on me", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Running: {} }, "pi-session:s;completion:follow-up", { id: 5 }),
			siblings: [task({ Queued: {} }, "pi-session:s;completion:follow-up;chain:5", { id: 9 })],
		})));

		expect(rows).toMatch(/Needed by\s+#9/);
	});

	test("an unknown dependency is labelled, never silently dropped", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Queued: {} }, "pi-session:s;completion:follow-up;chain:404"),
		})));

		expect(rows).toContain("#404 (unknown)");
	});

	test("a failed dependency reads Failed, not Completed", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Queued: {} }, "pi-session:s;completion:follow-up;chain:3"),
			siblings: [task({ Done: { result: "Failed" } }, "pi-session:s;completion:follow-up", { id: 3 })],
		})));

		expect(rows).toContain("✗ Failed");
	});
});

describe("buildDetailsRows: subagent fields", () => {
	const agentTask = (extra: Record<string, unknown> = {}) =>
		task({ Running: {} }, "pi-session:s;subagent:reviewer;model:bansos/x;completion:follow-up", extra);

	test("Agent shows the model; Command shows the raw pueue command", () => {
		const rows = text(buildDetailsRows(input({ task: agentTask({ original_command: "pi --subagent reviewer" }) })));

		expect(rows).toMatch(/Agent\s+reviewer · bansos\/x/);
		expect(rows).toContain("pi --subagent reviewer");
	});

	test("a shell task has no Agent row", () => {
		const rows = text(buildDetailsRows(input()));

		expect(rows).not.toMatch(/^\s*Agent\s/m);
	});

	test("a task preview becomes a Task row", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Running: {} }, "pi-session:s;subagent:r;task:judge the delta;completion:follow-up"),
		})));

		expect(rows).toMatch(/Task\s+judge the delta/);
	});
});

describe("buildDetailsRows: output block", () => {
	test("a finished success labels it Output", () => {
		const start = new Date(Date.now() - 60_000).toISOString();
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Success", start, end: new Date().toISOString() } }),
			output: "all good",
		})));

		expect(rows).toContain("Output");
		expect(rows).toContain("all good");
	});

	test("a failed task labels it Recent Logs and keeps the raw tail", () => {
		const rows = text(buildDetailsRows(input({
			task: task({ Done: { result: "Failed" } }),
			output: "boom",
		})));

		expect(rows).toContain("Recent Logs");
		expect(rows).toContain("boom");
	});

	test("no output says so explicitly rather than rendering nothing", () => {
		expect(text(buildDetailsRows(input()))).toContain("No output yet");
	});

	test("a pending reason replaces the no-output line", () => {
		const rows = text(buildDetailsRows(input({ pendingReason: "Queued — waiting for a slot" })));

		expect(rows).toContain("Queued — waiting for a slot");
		expect(rows).not.toContain("No output yet");
	});

	test("loading says so instead of no-output", () => {
		const rows = text(buildDetailsRows(input({ loading: true })));

		expect(rows).toContain("Loading output...");
		expect(rows).not.toContain("No output yet");
	});

	test("an empty log with a pending reason never claims there is no output", () => {
		// Pre-start tasks have no log at all, so "No output yet" would be a lie.
		const rows = text(buildDetailsRows(input({ pendingReason: "not started yet", output: "" })));

		expect(rows).toContain("not started yet");
		expect(rows).not.toContain("No output yet");
	});
});

describe("buildDetailsRows: completion and wake", () => {
	test("each completion mode is spelled out", () => {
		expect(text(buildDetailsRows(input({ task: task({ Running: {} }, "pi-session:s;completion:silent") })))).toContain("No notification");
		expect(text(buildDetailsRows(input({ task: task({ Running: {} }, "pi-session:s;completion:notify") })))).toContain("Notify me");
		expect(text(buildDetailsRows(input({ task: task({ Running: {} }, "pi-session:s;completion:follow-up") })))).toContain("Continue automatically");
	});

	test("the Wake row distinguishes waking from silent", () => {
		expect(text(buildDetailsRows(input({ task: task({ Running: {} }, "pi-session:s;completion:follow-up") })))).toContain("wake");
		expect(text(buildDetailsRows(input({ task: task({ Running: {} }, "pi-session:s;completion:silent") })))).toContain("silent");
	});
});

describe("buildDetailsRows: width discipline", () => {
	test("a long exit code stays inside the pane width", () => {
		const rows = buildDetailsRows(input({
			task: task({
				Done: {
					result: { Failed: { exit_code: 9_007_199_254_740_991 } },
				},
			}),
			width: 24,
		}));

		for (const row of rows) {
			expect(metrics.visibleWidth(row)).toBeLessThanOrEqual(24);
		}
		expect(text(rows)).toContain("Exit code");
	});

	test("every row fits the pane width", () => {
		const rows = buildDetailsRows(input({
			width: 40,
			task: task({ Running: {} }, "pi-session:s;subagent:reviewer;model:some-rather-long-model-name;completion:follow-up"),
		}));

		for (const row of rows) expect(metrics.visibleWidth(row)).toBeLessThanOrEqual(40);
	});

	test("a long log line is wrapped, not truncated away", () => {
		const rows = buildDetailsRows(input({ width: 30, output: "x".repeat(120) }));

		// Wrapped means the content survives across rows.
		expect(rows.filter((r) => r.includes("xxx")).length).toBeGreaterThan(1);
	});
});

describe("buildDetailsRows: the Inbox section", () => {
	test("a task with no inbox gets no Inbox section", () => {
		const rows = text(buildDetailsRows(input()));
		expect(rows).not.toContain("Inbox");
	});

	test("an idle inbox gets no section — a section that says nothing happened is noise", () => {
		const rows = text(
			buildDetailsRows(input({ inbox: { closed: false, delivered: 0, rejected: 0, pending: [] } })),
		);
		expect(rows).not.toContain("Inbox");
	});

	test("the section is a section, not a field row", () => {
		const rows = buildDetailsRows(
			input({
				inbox: {
					closed: false,
					delivered: 0,
					rejected: 0,
					pending: [{ kind: "steer", id: "r1", message: "stop doing X", timestamp: 10 }],
				},
			}),
		);
		// A field row would be "Inbox        1 pending"; the section names
		// itself on its own line and carries the counts beneath it.
		const label = rows.findIndex((r) => r.trim() === "Inbox");
		expect(label).toBeGreaterThan(0);
		expect(rows[label + 1]).toContain("1 pending");
	});

	test("a pending message is shown WITH ITS TEXT, not just a count", () => {
		const rows = text(
			buildDetailsRows(
				input({
					inbox: {
						closed: false,
						delivered: 0,
						rejected: 0,
						pending: [{ kind: "steer", id: "r1", message: "stop doing X", timestamp: 10 }],
					},
				}),
			),
		);
		expect(rows).toContain("Inbox");
		expect(rows).toContain("1 pending");
		expect(rows).toContain("stop doing X");
	});

	test("the lane is on the message row, so the reader knows when it lands", () => {
		const rows = text(
			buildDetailsRows(
				input({
					inbox: {
						closed: false,
						delivered: 0,
						rejected: 0,
						pending: [{ kind: "follow-up", id: "r1", message: "then do Y", timestamp: 10 }],
					},
				}),
			),
		);
		expect(rows).toContain("follow-up");
		expect(rows).toContain("then do Y");
	});

	test("the delivered count is shown, so 'never arrived' is distinguishable", () => {
		const rows = text(
			buildDetailsRows(
				input({
					inbox: { closed: true, delivered: 2, rejected: 0, pending: [] },
				}),
			),
		);
		expect(rows).toContain("2 delivered");
		expect(rows).toContain("closed");
	});

	test("the Inbox section sits ABOVE the log, so a pending instruction explains it", () => {
		const rows = buildDetailsRows(
			input({
				output: "log line",
				inbox: {
					closed: false,
					delivered: 0,
					rejected: 0,
					pending: [{ kind: "steer", id: "r1", message: "stop doing X", timestamp: 10 }],
				},
			}),
		);
		const inboxAt = rows.findIndex((r) => r.trim() === "Inbox");
		const logsAt = rows.findIndex((r) => r.trim() === "Recent Logs");
		expect(inboxAt).toBeGreaterThan(0);
		expect(logsAt).toBeGreaterThan(inboxAt);
	});

	test("a message cut off by the row cap says so — the cut is never silent", () => {
		const pending = Array.from({ length: 7 }, (_, i) => ({
			kind: "steer" as const,
			id: `r${i}`,
			message: `message ${i}`,
			timestamp: 10 + i,
		}));
		const rows = text(
			buildDetailsRows(input({ inbox: { closed: false, delivered: 0, rejected: 0, pending } })),
		);
		expect(rows).toContain("3 more pending");
		expect(rows).toContain("message 0");
		expect(rows).not.toContain("message 6");
	});

	test("every Inbox row fits the pane width", () => {
		const rows = buildDetailsRows(
			input({
				width: 40,
				inbox: {
					closed: false,
					delivered: 0,
					rejected: 0,
					pending: [{ kind: "steer", id: "r1", message: "x".repeat(120), timestamp: 10 }],
				},
			}),
		);
		for (const row of rows) expect(metrics.visibleWidth(row)).toBeLessThanOrEqual(40);
	});
});
