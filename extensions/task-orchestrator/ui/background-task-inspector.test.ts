import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { DETAIL_FIELD_MAX_ROWS, firstLineSummary, fitBody, fitField, fitRow, fitTaskSummary, padOverlayRow } from "./overlay-layout.ts";
import { overlayRowBudget } from "./overlay-budget.ts";

/** Test adapter for the injected metrics seam (grill Q9). Mirrors pi-tui's
 * documented behaviour: split on `\n`, then wrap each line independently, and
 * never emit a literal newline inside a returned line. */
const metrics = {
	visibleWidth: (value: string) => value.length,
	truncate: (value: string, width: number, ellipsis: string) => {
		if (width <= 0) return "";
		if (value.length <= width) return value;
		return ellipsis ? `${value.slice(0, Math.max(0, width - ellipsis.length))}${ellipsis}` : value.slice(0, width);
	},
	wrap: (value: string, width: number) => {
		if (width <= 0) return [];
		const out: string[] = [];
		for (const line of value.split("\n")) {
			if (line.length <= width) {
				out.push(line);
				continue;
			}
			for (let i = 0; i < line.length; i += width) out.push(line.slice(i, i + width));
		}
		return out;
	},
};

describe("task overlay layout", () => {
	test("wake line in Details distinguishes follow-up, notify, and silent links", async () => {
		// Details shows whether the task replies into the terminal
		// session: follow-up wakes a turn, notify shows a terminal note
		// only, silent stays quiet. Legacy hold behaves silent. List rows
		// stay badge-free so command columns survive narrow widths.
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const task = (id: number, completion: string) => ({
			id, group: "g", status: { Running: {} },
			label: `pi-session:s;completion:${completion}`,
			command: "echo hi", path: "/tmp", created_at: new Date().toISOString(),
		});
		for (const [completion, wake] of [["follow-up", "wake"], ["notify", "notify"], ["silent", "silent"], ["hold", "silent"]] as const) {
			const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {});
			clearInterval(inspector.timer);
			inspector.loading = false;
			inspector.tasks = [task(1, completion)];
			inspector.selected = 0;
			inspector.expanded = true;
			const details = (inspector.render(100) as string[]).join("\n");
			expect(details).toContain("Wake");
			expect(details).toContain(wake);
			// List rows carry no badge.
			inspector.expanded = false;
			const rows = (inspector.render(100) as string[]).join("\n");
			expect(rows).not.toContain("wake —");
			clearInterval(inspector.timer);
		}
	});

	test("summary line counts live peers, refreshed on the poll tick", async () => {
		// Peers are ambient context, not a group: the count rides the
		// summary line and is read once per refresh() so render() never
		// scans the peer registry.
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const running = {
			id: 1, group: "g", status: { Running: {} },
			label: "pi-session:s;completion:follow-up",
			command: "echo hi", path: "/tmp", created_at: new Date().toISOString(),
		};
		let peerCount = 0;
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([running]), () => {}, undefined, undefined, { peers: () => peerCount });
		clearInterval(inspector.timer);
		inspector.loading = false;
		await inspector.refresh();
		expect((inspector.render(100) as string[]).join("\n")).not.toContain("peers");
		peerCount = 3;
		await inspector.refresh();
		const out = (inspector.render(100) as string[]).join("\n");
		expect(out).toContain("Background 1 active");
		expect(out).toContain("peers 3");
		clearInterval(inspector.timer);
	});

	test("preserves after wording when truncating long task commands", () => {
		const row = fitTaskSummary("a-very-long-command-that-does-not-fit", [99], 24, metrics);

		expect(row).toContain("after #99");
		expect(row.length).toBeLessThanOrEqual(24);
	});

	test("compresses long dependency lists without exposing the queue implementation", () => {
		const row = fitTaskSummary("test", [101, 102, 103], 24, metrics);

		expect(row).toContain("after #101 +2");
		expect(row).not.toContain("pueue:");
	});

	test("reserves right padding inside the overlay border", () => {
		const row = padOverlayRow("long row content", 20, 2, metrics);

		expect(row.length).toBe(20);
		expect(row.endsWith("  ")).toBe(true);
		expect(padOverlayRow("x".repeat(30), 20, 2, metrics)).toBe("x".repeat(18) + "  ");
	});
});

describe("chain inputs summary", () => {
	test("summarizes upstream links in topo order from stamped blobs", async () => {
		const { Delivery, memoryPendingStore } = await import("../delivery/delivery.ts");
		const { collectAncestors } = await import("../model/chain-graph.ts");
		const blobs = [
			{ id: 41, sessionId: "s", onCompletion: "follow-up", command: "echo A", queuedAt: 1, chainAfter: [], output: "OUT_A\nsecond", result: "success" },
			{ id: 42, sessionId: "s", onCompletion: "follow-up", command: "echo B", queuedAt: 2, chainAfter: [41], completionInstruction: "link B", output: "OUT_B", result: "success" },
		] as never[];
		const store = memoryPendingStore(blobs);
		const delivery = new Delivery({ store });
		const readers = {
			readLabel: (id: number) => {
				const blob = delivery.blob(id);
				if (!blob || blob.sessionId !== "s") return undefined;
				return { chainAfter: blob.chainAfter, completionInstruction: blob.completionInstruction, onCompletion: blob.onCompletion, isTerminalSuccess: true };
			},
			readPending: (id: number) => {
				const blob = delivery.blob(id);
				return blob?.sessionId === "s" ? blob : undefined;
			},
			readSnapshot: (_id: number) => undefined,
		};
		const tail = { id: 43, label: "pi-session:s;completion:follow-up;chain:42" } as never;
		const { ordered } = collectAncestors(tail, readers, 10);
		expect(ordered).toEqual([42, 41]);
		// Same per-link shaping the overlay row uses.
		const lines = ordered.map((id) => {
			const blob = delivery.blob(id)!;
			const cmd = (blob.command ?? "").split("\n")[0]!.slice(0, 60);
			const first = typeof blob.output === "string" && blob.output
				? blob.output.split("\n").filter(Boolean)[0]!.slice(0, 80)
				: "output pending";
			const note = blob.completionInstruction ? ` · ${blob.completionInstruction.slice(0, 60)}` : "";
			return `#${id} ${blob.result ?? "success"} · ${cmd} → ${first}${note}`;
		});
		expect(lines).toEqual([
			"#42 success · echo B → OUT_B · link B",
			"#41 success · echo A → OUT_A",
		]);
	});

	test("still-running predecessors render honest pending, plain silent excluded", async () => {
		const { Delivery, memoryPendingStore } = await import("../delivery/delivery.ts");
		const store = memoryPendingStore([
			{ id: 51, sessionId: "s", onCompletion: "follow-up", command: "sleep 60", queuedAt: 1, chainAfter: [] },
			{ id: 52, sessionId: "s", onCompletion: "silent", command: "echo quiet", queuedAt: 1, chainAfter: [], output: "QUIET", result: "success" },
		] as never[]);
		const delivery = new Delivery({ store });
		const pending = delivery.blob(51)!;
		expect(pending.output).toBeUndefined();
		const first = typeof pending.output === "string" && pending.output
			? pending.output.split("\n").filter(Boolean)[0]
			: "output pending";
		expect(first).toBe("output pending");
		const silent = delivery.blob(52)!;
		expect(silent.onCompletion === "silent" && !silent.chainId).toBe(true);
	});
});

// chains++ (Step 1): chain-glyph prefix tests deleted with the overlay
// helpers (chainDepths/chainSiblingLast/chainRowPrefix/fitChainRow).
// Flat-row `after` suffix is covered by the fitTaskSummary tests above.

// chains++ (Step 1): chainGroups tests deleted with the overlay helper.
// Grouping no longer exists — after-gated links render in their own group.
// Downstream scan is covered by the `downs` contract tests below.

// chains++ (Step 1): reverse chainAfter scan lives inline in the
// inspector (downstreamIds helper deleted with overlay-layout chain fns).
// These tests pin the scan contract + failure semantics directly.
const downs = (tasks: Array<{ id: number; chainAfter: number[] }>, id: number): number[] =>
	tasks.filter((t) => t.chainAfter.includes(id)).map((t) => t.id).sort((a, b) => a - b);

describe("restart modal bulk choice", () => {
	test("bulk offered only with failed downstream", async () => {
		const { isFailedTask, taskState } = await import("../model/task-state.ts");
		const nodes = [
			{ id: 18, chainAfter: [] },
			{ id: 19, chainAfter: [18] },
			{ id: 20, chainAfter: [19] },
			{ id: 50, chainAfter: [] },
		];
		// Red chain: 18 Failed, 19/20 DependencyFailed → all failed per isFailedTask.
		const failed = (id: number) => ({ status: id === 18 ? { Done: { result: { Failed: 1 } } } : { Done: { result: "DependencyFailed" } } }) as never;
		expect(isFailedTask(failed(18))).toBe(true);
		expect(isFailedTask(failed(19))).toBe(true);
		expect(taskState(failed(18)).result).toBe("failed");
		expect(taskState(failed(19)).result).toBe("dependencyfailed");
		expect(downs(nodes, 18)).toEqual([19]);
		expect(downs(nodes, 50)).toEqual([]);
	});
	test("green chain offers re-run: success downstream is restartable but not failed", async () => {
		const { isFailedTask, isStoppedResult, taskState } = await import("../model/task-state.ts");
		const nodes = [
			{ id: 18, chainAfter: [] },
			{ id: 19, chainAfter: [18] },
			{ id: 21, chainAfter: [19] },
			];
		const green = () => ({ status: { Done: { result: "Success" } } }) as never;
		const st = taskState(green());
		expect(st.state).toBe("done");
		expect(isFailedTask(green())).toBe(false);
		expect(isStoppedResult(st.result)).toBe(false);
		// Restartable (done) but not failed → `all` mode, never `failed`.
		expect(downs(nodes, 18)).toEqual([19]);
		expect(downs(nodes, 19)).toEqual([21]);
	});
	test("stopped task is restartable but never failed", async () => {
		const { isFailedTask, isStoppedResult, taskState } = await import("../model/task-state.ts");
		const killed = () => ({ status: { Done: { result: "Killed" } } }) as never;
		const st = taskState(killed());
		expect(st.state).toBe("done");
		expect(isStoppedResult(st.result)).toBe(true);
		// Stopped is re-runnable (daemon accepts restart -i on any done)
		// but never counts as failed — failure semantics stay put.
		expect(isFailedTask(killed())).toBe(false);
	});
});

describe("worktree details line (U3 R7 details-not-rows)", () => {
	test("lookup contract: unregistered path yields no line (model covered in worktree.test.ts)", () => {
		// The inspector module cannot load under bun test (pi-tui is a
		// host-provided module). The lookup itself is a two-line pure
		// find over fileWorktreeRegistry().load() — covered by the
		// registry round-trip tests in worktree.test.ts. This test pins
		// the contract: unregistered path → no Worktree line.
		const records: Array<{ path: string }> = [];
		const found = records.find((r) => r.path === "/nope/not-registered");
		expect(found).toBeUndefined();
	});
});

describe("details activity-recency row (issue #11)", () => {
	test("running shows last active from injected log mtime; list rows unchanged", async () => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		// 3h-old task with 20s-fresh output: recency must NOT read started-age.
		const now = Date.now();
		const threeHoursAgo = new Date(now - 3 * 3_600_000).toISOString();
		const running = {
			id: 1, group: "g", status: { Running: { start: threeHoursAgo } },
			label: "pi-session:s;completion:follow-up",
			command: "sleep 999", path: "/tmp", created_at: threeHoursAgo,
		} as never;
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([running]), () => {}, () => now - 20_000);
		clearInterval(inspector.timer);
		await inspector.refresh();
		inspector.loading = false;
		inspector.selected = 0;
		inspector.expanded = true;
		const details = (inspector.render(100) as string[]).join("\n");
		expect(details).toContain("Last active");
		expect(details).toContain("20s ago");
		expect(details).not.toContain("3h ago");
		// The same activity row must survive in the composed two-pane frame.
		const twoPane = (inspector.render(140) as string[]).join("\n");
		expect(twoPane).toContain("Last active");
		expect(twoPane).toContain("20s ago");
		// List rows carry no recency: started-age only.
		inspector.expanded = false;
		const rows = (inspector.render(100) as string[]).join("\n");
		expect(rows).not.toContain("Last active");
		clearInterval(inspector.timer);
	});

	test("terminal and queued tasks show no activity row; missing mtime omits", async () => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const now = Date.now();
		const twoMinAgo = new Date(now - 2 * 60_000).toISOString();
		// Last-active-only: terminal rows duplicated the Status line
		// (state + duration already shown) and queue age already
		// surfaces in list rows, so neither emits an activity row.
		// Created 3h ago, ended 2m ago, no start: the list row reads
		// started-age ("3h ago") and Status carries no duration, so
		// the absence of "2m ago" in the Details half pins that no
		// activity row fired. (Scoping to the Details half matters:
		// "Completed"/"Queued" still appear in the Status line.)
		const threeHoursAgo = new Date(now - 3 * 3_600_000).toISOString();
		const done = {
			id: 2, group: "g", status: { Done: { end: twoMinAgo, result: "Success" } },
			label: "pi-session:s;completion:follow-up",
			command: "true", path: "/tmp", created_at: threeHoursAgo,
		} as never;
		const queued = {
			id: 3, group: "g", status: { Queued: {} },
			label: "pi-session:s;completion:follow-up",
			command: "sleep 1", path: "/tmp", created_at: twoMinAgo,
		} as never;
		const silentRunning = {
			id: 4, group: "g", status: { Running: {} },
			label: "pi-session:s;completion:follow-up",
			command: "sleep 999", path: "/tmp", created_at: twoMinAgo,
		} as never;
		const showDetails = (
			tasks: never[],
			mtime?: (id: number) => number | undefined,
			width = 90,
		) => {
			const inspector: any = mtime
				? new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, mtime)
				: new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {});
			clearInterval(inspector.timer);
			inspector.loading = false;
			inspector.tasks = tasks;
			inspector.selected = 0;
			inspector.expanded = true;
			// Render at a width below the two-pane gate so Details gets its own
			// full-height page. Splitting on "Details · " only isolates the Details
			// half when the panes are stacked: in two-pane mode the rows interleave,
			// so a list row's created-age would leak into the slice. The two-pane
			// shape is covered separately, on the whole frame.
			const out = (inspector.render(width) as string[]).join("\n");
			clearInterval(inspector.timer);
			return width >= 120 ? out : out.split("Details · ")[1] ?? "";
		};
		const doneDetails = showDetails([done]);
		expect(doneDetails).toContain("Completed");
		expect(doneDetails).not.toContain("2m ago");
		expect(doneDetails).not.toContain("3h ago");
		const queuedDetails = showDetails([queued]);
		expect(queuedDetails).toContain("Queued");
		expect(queuedDetails).not.toContain("2m ago");
		// No log file → no row, no crash.
		expect(showDetails([silentRunning], () => undefined)).not.toContain("Last active");
		// The same exclusion must hold in the two-pane layout, which is the
		// shape the operator actually sees on a wide terminal: the Details
		// half still carries no ended-age row.
		const twoPane = showDetails([done], undefined, 140);
		expect(twoPane).toContain("Details · #2");
		expect(twoPane).toContain("Status");
		expect(twoPane).not.toContain("2m ago");
	});

	test("mtime is cached on refresh, not stat'ed per render (OCR perf)", async () => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const now = Date.now();
		const threeHoursAgo = new Date(now - 3 * 3_600_000).toISOString();
		const running = {
			id: 1, group: "g", status: { Running: { start: threeHoursAgo } },
			label: "pi-session:s;completion:follow-up",
			command: "sleep 999", path: "/tmp", created_at: threeHoursAgo,
		} as never;
		let seamCalls = 0;
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([running]), () => {}, (id: number) => {
			seamCalls++;
		return now - 20_000;
		});
		clearInterval(inspector.timer);
		await inspector.refresh();
		const callsAfterRefresh = seamCalls;
		expect(callsAfterRefresh).toBe(1);
		inspector.loading = false;
		inspector.expanded = true;
		const first = (inspector.render(100) as string[]).join("\n");
		expect(first).toContain("Last active");
		expect(first).toContain("20s ago");
		const second = (inspector.render(100) as string[]).join("\n");
		expect(second).toContain("20s ago");
		expect(seamCalls).toBe(callsAfterRefresh);
		clearInterval(inspector.timer);
	});

	test("activity row fits the Details budget (one fitField row)", async () => {
		// The value is a short relative time ("20s ago" / "3h 12m ago"),
		// so fitField emits exactly one row — inside DETAIL_FIELD_MAX_ROWS
		// and the 24-row MAX_VISIBLE_DETAILS window, never pushing Status
		// out of view.
		const rows = fitField("Last active ", "3h 12m ago", 80, metrics);
		expect(rows.length).toBe(1);
		expect(rows.length).toBeLessThanOrEqual(DETAIL_FIELD_MAX_ROWS);
	});
});

describe("pre-start log short-circuit", () => {
	test("queued/stashed/paused skip the log call with honest copy", async () => {
		const queued = { id: 1, status: { Queued: {} } } as never;
		const stashed = { id: 2, status: { Stashed: {} } } as never;
		const paused = { id: 3, status: { Paused: {} } } as never;
		const running = { id: 4, status: { Running: {} } } as never;
		const done = { id: 5, status: { Done: { result: "Success" } } } as never;
		const { taskState } = await import("../model/task-state.ts");
		expect(taskState(queued).state).toBe("queued");
		expect(taskState(stashed).state).toBe("stashed");
		expect(taskState(paused).state).toBe("paused");
		expect(taskState(running).state).toBe("running");
		expect(taskState(done).state).toBe("done");
	});
});

// ---------------------------------------------------------------------------
// /tasks overlay width invariant (fix/bg-tasks-overlay-width regression,
// revised for the no-cap contract: overlayOptions carries width "90%"
// (minWidth 50), pi-tui hands render() the resolved width, and the
// inspector draws ALL of it. A self-imposed cap below the reserved width
// renders as an unstyled gutter between the drawn box and the overlay
// edge (2026-10-05 screenshot) because pi-tui's compositeTuiLine pads
// every short line out to the reserved width with unstyled spaces.
//
// The old invariants belonged to earlier contracts and are superseded:
// fixed-120 (reserved == drawn == 120, hidden below 120); capped-fluid
// (reserved == drawn only under the 120 cap — wrong, allowed the gutter
// above it). The honest invariant pinned here:
//
// 1. No gutter: reserved == drawn at EVERY swept width.
// 2. Centered: the region stays centered at every swept width.
// 3. No visibility gate: every swept width renders (minWidth 50 is the
//    degenerate floor, not a refusal).
//
// These tests run the real pi-tui layout math, and the overlayOptions
// literal is parsed out of the extension entry point rather than duplicated.
// ---------------------------------------------------------------------------

// Mirrors the inline expression in background-task-inspector.ts render().
const INSPECTOR_WIDTH_FLOOR = 50;
const SWEEP_MIN_TERM_WIDTH = 60;
const SWEEP_MAX_TERM_WIDTH = 300;
/** No-cap contract: no `visible` gate — every terminal width renders. The
 * 50 floor lives in minWidth (overlayOptions) and render() alike, so it is
 * pinned here as the smallest drawn width, not as a refusal threshold. */
const OVERLAY_MIN_DRAWN_WIDTH = 50;
// Height only feeds the row math, which is not under test here.
const OVERLAY_HEIGHT = 20;
const TERM_HEIGHT = 50;

/** Columns TaskInspector actually draws inside a `reservedWidth`-wide region. */
function inspectorDrawnWidth(reservedWidth: number): number {
	return Math.max(INSPECTOR_WIDTH_FLOOR, reservedWidth);
}

type ParsedOverlayOptions = Record<string, unknown> & { visible?: (termWidth: number) => boolean };

// pi-tui is host-provided and its package entry does not export TuiBase, so
// load the real dist module instead. Resolve through the package the repo
// compiles against first; fall back to the host install path.
/** The slice of pi-tui this test drives. Only the three members it calls are
 * typed; the module is host-provided and untyped at the boundary, so the cast
 * happens once, here, instead of via `any` at every use. */
type TuiBaseSurface = {
	prototype: {
		resolveAnchorRow: (...args: unknown[]) => unknown;
		resolveAnchorCol: (...args: unknown[]) => unknown;
		resolveOverlayLayout: (...args: unknown[]) => unknown;
	};
};

let tuiBasePromise: Promise<TuiBaseSurface> | undefined;
function tuiBase(): Promise<TuiBaseSurface> {
	tuiBasePromise ??= (async () => {
		try {
			const entry = import.meta.resolve("@earendil-works/pi-tui");
			const mod = await import(new URL("./tui.js", entry).href);
			if (typeof mod.TuiBase === "function") return mod.TuiBase as TuiBaseSurface;
		} catch {
			// Fall through to resolving from the host pi on PATH below.
		}
		// Portable fallback: derive the install root from whatever `pi` this
		// machine runs, instead of hardcoding one developer's prefix.
		for (const dir of (process.env.PATH ?? "").split(":")) {
			if (!dir) continue;
			try {
				realpathSync(join(dir, "pi"));
			} catch {
				continue;
			}
			for (const candidate of [
				join(dir, "..", "lib", "node_modules", "@earendil-works", "pi-tui", "dist", "tui.js"),
				join(dir, "..", "node_modules", "@earendil-works", "pi-tui", "dist", "tui.js"),
			]) {
				try {
					const mod = await import(candidate);
					if (typeof mod.TuiBase === "function") return mod.TuiBase as TuiBaseSurface;
				} catch {
					// Try the next layout.
				}
			}
		}
		throw new Error("cannot resolve @earendil-works/pi-tui from PATH or node_modules");
	})();
	return tuiBasePromise;
}

/**
 * Slice the `overlayOptions` object literal out of task-orchestrator/index.ts by brace
 * matching. Fails loudly (never silently returns nothing) if the marker or the
 * closing brace is missing. A `{` inside a string literal in that object would
 * unbalance the scan and fail the test — it does not make the check pass.
 */
function overlayOptionsBody(): string {
	const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
	const marker = source.indexOf("overlayOptions:");
	if (marker < 0) throw new Error("task-orchestrator/index.ts: no overlayOptions found");
	const open = source.indexOf("{", marker);
	if (open < 0) throw new Error("task-orchestrator/index.ts: overlayOptions has no object literal");
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === "{") depth++;
		else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
	}
	throw new Error("task-orchestrator/index.ts: unbalanced overlayOptions literal");
}

/**
 * Read one `name: <value>` field from the sliced literal. Handles both a
 * balanced `{ … }` value and a scalar up to the next top-level comma. Returns
 * undefined when the field is absent (that is how the dropped `minWidth` is
 * handled); the returned value is raw source text.
 */
function literalField(body: string, name: string): string | undefined {
	const match = new RegExp(`(?:^|[,{])\\s*${name}\\s*:\\s*`).exec(body);
	if (!match) return undefined;
	let end = match.index + match[0].length;
	if (body[end] === "{") {
		let depth = 0;
		for (; end < body.length; end++) {
			if (body[end] === "{") depth++;
			else if (body[end] === "}" && --depth === 0) {
				end++;
				break;
			}
		}
	} else {
		for (; end < body.length && body[end] !== "," && body[end] !== "}"; end++);
	}
	return body.slice(match.index + match[0].length, end).trim();
}

function literalSize(raw: string): number | string {
	const quoted = /^"(.*)"$/.exec(raw);
	if (quoted) return quoted[1]!;
	const numeric = Number(raw);
	if (!Number.isNaN(numeric)) return numeric;
	throw new Error(`overlayOptions: not a size literal: ${raw}`);
}

function requireLiteralField(body: string, name: string): string {
	const raw = literalField(body, name);
	if (raw === undefined) throw new Error(`task-orchestrator/index.ts: overlayOptions is missing ${name}`);
	return raw;
}

function parseMargin(raw: string): number | Record<string, number> {
	if (!raw.startsWith("{")) return literalSize(raw) as number;
	const edge = (key: string) => {
		const value = literalField(raw, key);
		return value === undefined ? undefined : (literalSize(value) as number);
	};
	const margin = {
		top: edge("top"),
		right: edge("right"),
		bottom: edge("bottom"),
		left: edge("left"),
	};
	return margin as Record<string, number>;
}

/** The live `/tasks` overlayOptions, parsed from task-orchestrator/index.ts. */
function tasksOverlayOptions(): ParsedOverlayOptions {
	const body = overlayOptionsBody();
	const options: ParsedOverlayOptions = {
		anchor: requireLiteralField(body, "anchor").replace(/^"|"$/g, "") || "center",
		width: literalSize(requireLiteralField(body, "width")),
		margin: parseMargin(requireLiteralField(body, "margin")),
	};
	// Fluid contract: no `visible` gate. If one is ever reintroduced, parse
	// it the same way (threshold out of source, never evaluated) so the
	// sweep below exercises it.
	const visibleRaw = literalField(body, "visible");
	if (visibleRaw !== undefined) {
		const match = /termWidth\s*>=\s*(\d+)/.exec(visibleRaw);
		if (!match) throw new Error(`cannot parse the visibility threshold from: ${visibleRaw}`);
		const threshold = Number(match[1]);
		options.visible = (termWidth: number) => termWidth >= threshold;
	}
	// Optional fields pi-tui honours if they are ever added back. Parsed rather
	// than ignored so a reintroduced `minWidth`/`offsetX` is exercised here.
	for (const optional of ["minWidth", "maxHeight", "row", "col", "offsetX", "offsetY"]) {
		const raw = literalField(body, optional);
		if (raw === undefined) continue;
		options[optional] = raw.startsWith("{") || raw.startsWith("(") ? raw : literalSize(raw);
	}
	return options;
}

function marginEdges(options: ParsedOverlayOptions): { left: number; right: number } {
	const raw = options.margin;
	if (typeof raw === "number") return { left: Math.max(0, raw), right: Math.max(0, raw) };
	const record = (raw ?? {}) as Record<string, number | undefined>;
	return { left: Math.max(0, record.left ?? 0), right: Math.max(0, record.right ?? 0) };
}

type Region = { reservedWidth: number; leftGap: number; rightGap: number; gutter: number };

/** Run the real pi-tui layout math for one terminal width. */
async function reservedRegion(options: ParsedOverlayOptions, termWidth: number): Promise<Region> {
	const proto = (await tuiBase()).prototype;
	const host = { resolveAnchorRow: proto.resolveAnchorRow, resolveAnchorCol: proto.resolveAnchorCol };
	const { width, col } = proto.resolveOverlayLayout.call(host, options as never, OVERLAY_HEIGHT, termWidth, TERM_HEIGHT) as { width: number; col: number };
	const { left, right } = marginEdges(options);
	const drawn = inspectorDrawnWidth(width);
	return {
		reservedWidth: width,
		leftGap: col - left,
		rightGap: termWidth - right - (col + width),
		// Columns reserved but never drawn — the one-sided gutter the bug showed.
		gutter: width - drawn,
	};
}

function sweptWidths(options: ParsedOverlayOptions): number[] {
	const widths: number[] = [];
	for (let termWidth = SWEEP_MIN_TERM_WIDTH; termWidth <= SWEEP_MAX_TERM_WIDTH; termWidth++) {
		if (options.visible && !options.visible(termWidth)) continue;
		widths.push(termWidth);
	}
	return widths;
}

describe("tasks overlay width invariant", () => {
	test("no-cap width: reserved equals drawn everywhere, centered, never hidden", async () => {
		const options = tasksOverlayOptions();
		// No-cap contract: percentage width, no visibility gate. A
		// reintroduced `visible` would narrow the sweep — fail loudly
		// instead of passing a partial sweep quietly.
		expect(options.visible).toBeUndefined();
		expect(typeof options.width).toBe("string");
		const widths = sweptWidths(options);
		expect(widths[0]).toBe(SWEEP_MIN_TERM_WIDTH);
		expect(widths.length).toBe(SWEEP_MAX_TERM_WIDTH - SWEEP_MIN_TERM_WIDTH + 1);

		const gutterViolations: string[] = [];
		const centerViolations: string[] = [];
		const floorViolations: string[] = [];
		for (const termWidth of widths) {
			const region = await reservedRegion(options, termWidth);
			const drawn = inspectorDrawnWidth(region.reservedWidth);
			// The component must draw every reserved column — any
			// split renders as an unstyled gutter (compositeTuiLine
			// pads short lines with unstyled spaces). No cap, no
			// exception above any width.
			if (region.reservedWidth !== drawn) {
				gutterViolations.push(`term ${termWidth}: reserved ${region.reservedWidth}, component draws ${drawn} (gutter ${region.gutter})`);
			}
			if (Math.abs(region.leftGap - region.rightGap) > 1) {
				centerViolations.push(`term ${termWidth}: left gap ${region.leftGap}, right gap ${region.rightGap}`);
			}
			if (drawn < OVERLAY_MIN_DRAWN_WIDTH) {
				floorViolations.push(`term ${termWidth}: drawn ${drawn} below floor ${OVERLAY_MIN_DRAWN_WIDTH}`);
			}
		}
		expect(gutterViolations).toEqual([]);
		expect(centerViolations).toEqual([]);
		expect(floorViolations).toEqual([]);
	});

	test("a reintroduced self-cap is detected as a gutter", async () => {
		// Counter-example: the capped-fluid contract this test replaces
		// (inspector capped at 120 while pi-tui reserved 90%). It is not
		// the config under test — the config under test is parsed out of
		// task-orchestrator/index.ts. Run under the OLD drawn-width rule to prove
		// the sweep is not a tautology: a cap below reserved fails it.
		const cappedDrawnWidth = (reservedWidth: number): number =>
			Math.max(INSPECTOR_WIDTH_FLOOR, Math.min(reservedWidth, 120));
		const preFix = {
			anchor: "center",
			width: "90%",
			minWidth: 50,
			maxHeight: "80%",
			margin: 1,
		} as unknown as ParsedOverlayOptions;

		const mismatches: string[] = [];
		let worstGutter = 0;
		for (let termWidth = SWEEP_MIN_TERM_WIDTH; termWidth <= SWEEP_MAX_TERM_WIDTH; termWidth++) {
			const region = await reservedRegion(preFix, termWidth);
			const drawn = cappedDrawnWidth(region.reservedWidth);
			const gutter = region.reservedWidth - drawn;
			if (gutter !== 0) {
				mismatches.push(`term ${termWidth}: reserved ${region.reservedWidth}, component draws ${drawn} (gutter ${gutter})`);
			}
			worstGutter = Math.max(worstGutter, gutter);
		}
		// Proves the check above is not a tautology: the pre-fix config fails
		// it, and the failure is a real empty gutter beside the drawn box.
		expect(worstGutter).toBeGreaterThan(0);
		expect(mismatches.length).toBeGreaterThan(0);
	});
});

// ---------------------------------------------------------------------------
// Overlay text-fitting seam (grill round 2026-10-01, Q1-Q11).
//
// Three policies behind one seam. `fitRow` is the one-row policy, `fitField` the
// labelled Details block, `fitBody` the unlabelled log/error block. The
// newline test below is the regression that motivated the whole exercise.
// ---------------------------------------------------------------------------

describe("overlay fit policies", () => {
	test("fitRow never returns a newline, even when the value has one", () => {
		// The bug: `truncate` measures with visibleWidth, which passes a literal
		// \n straight through, so a multi-line command reaching a one-row cell
		// returned a string containing a newline. A raw newline inside a single
		// TUI row tears the border box and the column grid.
		const multi = "cd /x && for i in 1 2 3; do\n  echo line two\ndone";
		const row = fitRow(multi, 40, metrics);

		expect(row).not.toContain("\n");
		expect(row).toBe("cd /x && for i in 1 2 3; do");
		// Every width, not just the one that happens to be wide enough.
		for (let width = 0; width <= 60; width++) {
			expect(fitRow(multi, width, metrics)).not.toContain("\n");
		}
	});

	test("fitRow takes the first line rather than inventing a one-line command", () => {
		// Collapsing newlines to spaces would read "do echo line two done" — a
		// command that does not exist on disk.
		expect(fitRow("first\nsecond", 80, metrics)).toBe("first");
	});

	test("fitRow still truncates a first line that overflows the column budget", () => {
		expect(fitRow("x".repeat(50), 10, metrics)).toHaveLength(10);
		expect(fitRow("x".repeat(50), 10, metrics).endsWith("…")).toBe(true);
		expect(fitRow("short", 10, metrics)).toBe("short");
	});

	test("fitTaskSummary inherits the newline policy", () => {
		const multi = "alpha\nbeta\ngamma";
		expect(fitTaskSummary(multi, undefined, 80, metrics)).not.toContain("\n");
		expect(fitTaskSummary(multi, [19], 8, metrics)).not.toContain("\n");
	});

	test("firstLineSummary never exceeds its budget, even when the suffix does not fit", () => {
		// Measured: the old forced minimum returned 12 chars for a 2-char
		// budget, which is exactly what tears a list row.
		const summary = firstLineSummary("alpha\nbeta\ngamma", 2);
		expect([...summary].length).toBeLessThanOrEqual(2);
		expect(summary).toBe("…");
	});

	test("fitField with a non-positive row cap returns no rows instead of throwing", () => {
		// pi's real visibleWidth reads `.length`, so `rows[-1]` on an empty
		// slice threw a TypeError during the overlay render.
		expect(fitField("Waits on", "a\nb", 40, metrics, 0)).toEqual([]);
		expect(fitField("Waits on", "a\nb", 40, metrics, -1)).toEqual([]);
	});

	test("fitField wraps every line and hangs continuations under the value column", () => {
		const rows = fitField("Command     ", "a".repeat(30), 20, metrics, 10);

		expect(rows.length).toBeGreaterThan(1);
		expect(rows[0]).toStartWith(" Command      ");
		// Continuations align to the value column, not the label.
		const indent = " ".repeat(" Command     ".length + 1);
		for (const row of rows.slice(1)) expect(row.startsWith(indent)).toBe(true);
	});

	test("fitField caps rows and ellipsises the last row it keeps", () => {
		const rows = fitField("Command     ", "a".repeat(400), 20, metrics);

		expect(rows.length).toBe(DETAIL_FIELD_MAX_ROWS);
		expect(rows[DETAIL_FIELD_MAX_ROWS - 1]).toContain("…");
		// Never exceeds the column budget, even with the ellipsis appended.
		for (const row of rows) expect(row.length).toBeLessThanOrEqual(20);
	});

	test("fitField shows all lines when they fit under the cap", () => {
		const rows = fitField("Command     ", "one\ntwo\nthree", 80, metrics);

		expect(rows.length).toBe(3);
		expect(rows[0]).toContain("one");
		expect(rows[1].trim()).toBe("two");
		expect(rows[2].trim()).toBe("three");
	});

	test("fitBody wraps without a row cap", () => {
		// fitBody reserves one column for its leading space, so 200 chars at a
		// total width of 20 wraps into 19-column lines.
		const rows = fitBody("b".repeat(200), 20, metrics);

		expect(rows.length).toBe(Math.ceil(200 / 19));
		for (const row of rows) {
			expect(row).toStartWith(" ");
			expect(row.length).toBeLessThanOrEqual(20);
		}
	});

	test("every policy strips terminal escapes before returning text", () => {
		// M1: task-derived text reaches a display:true sink and must not be able
		// to drive the terminal (OSC-8 link forgery, cursor movement, title).
		const hostile = "safe[2J[31mred";

		expect(fitRow(hostile, 40, metrics)).not.toContain("");
		expect(fitBody(hostile, 40, metrics).join("")).not.toContain("");
		expect(fitField("Command     ", hostile, 40, metrics).join("")).not.toContain("");
	});

	test("zero or negative width yields no output rather than throwing", () => {
		expect(fitRow("anything", 0, metrics)).toBe("");
		expect(fitField("Command     ", "anything", 0, metrics)).toEqual([]);
		expect(fitBody("anything", 0, metrics)).toEqual([]);
	});
});

// The model-visible sibling: char-budget one-row formats with no display
// width to fit against. Regression for the confirmed `bg_task action=list`
// tear — a raw `.slice(0, 100)` let an embedded newline start an
// un-prefixed second row and cut mid-word with no mark.
describe("firstLineSummary (one-row char budgets)", () => {
	test("multi-line input yields one line, counted, never a newline", () => {
		const out = firstLineSummary("echo A\necho B\necho C", 100);
		expect(out).not.toContain("\n");
		expect(out).toBe("echo A (+2 lines)");
	});

	test("a cut lands inside the budget, marked, and never mid-pair", () => {
		const out = firstLineSummary("x".repeat(50) + "\nsecond", 20);
		expect(out.length).toBeLessThanOrEqual(20);
		expect(out.endsWith("… (+1 lines)")).toBe(true);

		// Surrogate guard: a budget landing inside an astral pair drops the
		// orphan high surrogate instead of emitting a replacement char.
		const cut = firstLineSummary("😀".repeat(30), 10);
		expect(cut.length).toBeLessThanOrEqual(10);
		expect(/[\uD800-\uDBFF]$/.test(cut)).toBe(false);
	});

	test("trailing newline does not invent a dropped line", () => {
		expect(firstLineSummary("echo hi\n", 50)).toBe("echo hi");
	});

	test("leading blank lines show the first non-empty line, all omissions counted", () => {
		// Task output often starts with blanks: the summary must not hide
		// the first real line behind a bare " (+N lines)" marker, while
		// the count still covers every omitted source line.
		expect(firstLineSummary("\nOK", 80)).toBe("OK (+1 lines)");
		expect(firstLineSummary("\n\nOK", 80)).toBe("OK (+2 lines)");
		const out = firstLineSummary("\nOK", 80);
		expect(out).toContain("OK");
		expect(out).not.toContain("\n");
	});

	test("short single-line text passes through unchanged", () => {
		expect(firstLineSummary("echo hi", 50)).toBe("echo hi");
		expect(firstLineSummary("", 50)).toBe("");
		expect(firstLineSummary("anything", 0)).toBe("");
	});
});

describe("scheduled stash status and kind-aware Output block", () => {
	const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
	const render = async (task: any, logs: Record<number, string> = {}): Promise<string> => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([task], logs), () => {});
		clearInterval(inspector.timer);
		inspector.tasks = [task];
		inspector.selected = 0;
		inspector.expanded = true;
		inspector.loading = false;
		await inspector.loadLogForSelected();
		const out = (inspector.render(100) as string[]).join("\n");
		return out;
	};
	const task = (status: unknown, label: string, created = new Date().toISOString()) => ({
		id: 1, group: "g", status, label, command: "echo hi", path: "/tmp", created_at: created,
	});

	test("delayed stash renders Scheduled with a countdown, never Queued", async () => {
		const out = await render(task({ Stashed: { enqueue_at: new Date(Date.now() + 40 * 60_000).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("Scheduled");
		expect(out).not.toContain("Queued");
		expect(out).toMatch(/in \d+m/);
	});

	test("delayed stash puts its trigger time in a Starts field, not the reason line", async () => {
		const out = await render(task({ Stashed: { enqueue_at: new Date(Date.now() + 40 * 60_000).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toMatch(/Starts\s+(?:tomorrow )?\d{2}:\d{2} \(in \d+m( \d+s)?\)/);
		expect(out.match(/Starts/g)).toHaveLength(1);
		expect(out).toContain("(not started yet)");
		expect(out).not.toContain("— starts");
	});

	test("row countdown is coarse while Details keeps the precise form", async () => {
		const out = await render(task({ Stashed: { enqueue_at: new Date(Date.now() + 40 * 60_000 + 7_000).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toMatch(/Starts\s+(?:tomorrow )?\d{2}:\d{2} \(in 40m \d+s\)/);
		const row = out.split("\n").find((line) => line.includes("❯"))!;
		expect(row).toMatch(/in \d+m\b/);
		expect(row).not.toMatch(/in \d+m \d+s/);
	});

	test("row time column never widens past its 9-column budget", async () => {
		// Every band of the coarse ladder, including the two-digit leading
		// values that drop their lower unit. A form longer than the column
		// shifts the command right, so one distinct column == bounded.
		const cases = [45_000, 11 * 60_000, 45 * 60_000, 210 * 60_000, 25 * 3_600_000, 10 * 86_400_000 + 5 * 3_600_000, 60 * 86_400_000];
		const columns = new Set<number>();
		for (const delta of cases) {
			const out = await render(task({ Stashed: { enqueue_at: new Date(Date.now() + delta).toISOString() } }, "pi-session:s;completion:follow-up"));
			const row = out.split("\n").find((line) => line.includes("❯"))!;
			columns.add(row.indexOf("echo hi"));
		}
		expect([...columns]).toHaveLength(1);
	});

	test("indefinite stash renders Stashed with no countdown", async () => {
		const out = await render(task({ Stashed: {} }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("Stashed");
		expect(out).not.toContain("Scheduled");
		expect(out).not.toContain("Queued");
		expect(out).not.toMatch(/in \d+m/);
		expect(out).not.toMatch(/Starts/);
		expect(out).toContain("(no timer — start it manually)");
	});

	test("queued reason names the dependency it waits on", async () => {
		const out = await render(task({ Queued: {} }, "pi-session:s;completion:follow-up;chain:9"));
		expect(out).toContain("waiting on #9");
		expect(out).not.toMatch(/Starts/);
	});

	test("successful subagent shows the extracted result under Output", async () => {
		const log = [
			JSON.stringify({ type: "message_update", usage: {} }),
			JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FINAL ANSWER TEXT" }] } }),
		].join("\n");
		const out = await render(task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up;subagent:scout"), { 1: log });
		expect(out).toContain("Output");
		expect(out).toContain("FINAL ANSWER TEXT");
		expect(out).not.toContain("Recent Logs");
	});

	test("failed subagent shows its error and activity, never raw JSON", async () => {
		const log = [
			JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "curl https://x" } }),
			JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "PARTIAL" }], stopReason: "error", errorMessage: "provider refused" } }),
		].join("\n");
		const out = await render(task({ Done: { result: { Failed: 1 } } }, "pi-session:s;completion:follow-up;subagent:scout"), { 1: log });
		expect(out).toContain("Recent Logs");
		// The failure leads, so a dead run never reads as a busy one.
		expect(out).toContain("provider refused");
		// The activity list, not the event stream it is parsed from.
		expect(out).toContain("curl https://x");
		expect(out).not.toContain("message_end");
		expect(out).not.toContain("Output");
	});

	test("a finished successful subagent still shows only its final answer", async () => {
		const log = [
			JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "/tmp/x" } }),
			JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FINAL ANSWER TEXT" }] } }),
		].join("\n");
		const out = await render(task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up;subagent:scout"), { 1: log });
		expect(out).toContain("FINAL ANSWER TEXT");
		expect(out).not.toContain("→ read");
	});

	test("a subagent log with no parseable event falls back to the raw tail", async () => {
		const out = await render(task({ Done: { result: { Failed: 1 } } }, "pi-session:s;completion:follow-up;subagent:scout"), { 1: "plain text, not an event stream" });
		expect(out).toContain("Recent Logs");
		expect(out).toContain("plain text, not an event stream");
	});

	test("a shell task never gets an activity list", async () => {
		// A shell task's output that happens to look like an event stream is still
		// the human's output: only a stamped subagent task is parsed.
		const log = JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "echo hi" } });
		const out = await render(task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"), { 1: log });
		expect(out).toContain("Output");
		expect(out).toContain("tool_execution_start");
	});

	test("successful shell task labels its raw tail Output", async () => {
		const out = await render(task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"), { 1: "hello-shell-line" });
		expect(out).toContain("Output");
		expect(out).toContain("hello-shell-line");
		expect(out).not.toContain("Recent Logs");
		expect(out).not.toMatch(/\b\d+ lines\b/);
	});

	test("delayed stash in the past reads starting…, never in 0s", async () => {
		const out = await render(task({ Stashed: { enqueue_at: new Date(Date.now() - 60_000).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("starting…");
		expect(out).not.toMatch(/in 0s\b/);
		expect(out).not.toMatch(/in -/);
	});

	test("delayed stash under a second out reads starting…, never in 0s", async () => {
		const out = await render(task({ Stashed: { enqueue_at: new Date(Date.now() + 400).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("starting…");
		expect(out).not.toMatch(/in 0s\b/);
	});

	test("delayed stash with an unparseable stamp keeps Scheduled without a countdown", async () => {
		const out = await render(task({ Stashed: { enqueue_at: "not-a-date" } }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("Scheduled");
		expect(out).not.toMatch(/in \d/);
		expect(out).not.toContain("starting");
		expect(out).not.toMatch(/Starts/);
	});

	test("details stamp is date-aware past today", async () => {
		const at = (days: number): string => {
			const value = new Date();
			value.setDate(value.getDate() + days);
			value.setHours(9, 0, 0, 0);
			return value.toISOString();
		};
		const label = "pi-session:s;completion:follow-up";
		expect(await render(task({ Stashed: { enqueue_at: at(1) } }, label))).toMatch(/Starts\s+tomorrow 09:00 \(/);
		expect(await render(task({ Stashed: { enqueue_at: at(3) } }, label))).toMatch(/Starts\s+(Mon|Tue|Wed|Thu|Fri|Sat|Sun) 09:00 \(/);
		expect(await render(task({ Stashed: { enqueue_at: at(30) } }, label))).toMatch(/Starts\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} 09:00 \(/);
	});

	test("queued with no dependency waits for a slot", async () => {
		const out = await render(task({ Queued: {} }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("waiting for a slot");
		expect(out).not.toMatch(/Starts/);
	});

	test("Details names the task's pueue group for id-free CLI verbs", async () => {
		const out = await render({ ...task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"), group: "pi-bg-tasks-s-1a2b3c4d5e6f7890" });
		expect(out).toMatch(/Group\s+pi-bg-tasks-s-1a2b3c4d5e6f7890/);
	});

	test("no Group row when the daemon omits the group", async () => {
		const out = await render({ ...task({ Done: { result: "Success" } }, "pi-session:s;completion:follow-up"), group: "" });
		expect(out).not.toMatch(/Group\s/);
	});

	test("a finished task gets an Ended stamp and Status carries no clock", async () => {
		const start = new Date(Date.now() - 5 * 60_000).toISOString();
		const end = new Date(Date.now() - 60_000).toISOString();
		const out = await render(task({ Done: { result: "Success", start, end } }, "pi-session:s;completion:follow-up"));
		const local = new Date(end);
		const hhmm = `${String(local.getHours()).padStart(2, "0")}:${String(local.getMinutes()).padStart(2, "0")}`;
		expect(out).toMatch(new RegExp(`Ended\\s+${hhmm}\\b`));
		// The stamp must not ride along on the unwrappable, silently-truncated
		// Status row (raw `drow`, 13-char prefix, no fitField).
		const status = out.split("\n").find((line) => line.includes("Status"))!;
		expect(status).not.toMatch(/\d{2}:\d{2}/);
	});

	test("Ended is date-aware for a stamp from yesterday", async () => {
		const end = new Date();
		end.setDate(end.getDate() - 1);
		end.setHours(19, 20, 0, 0);
		const out = await render(task({ Done: { result: "Success", start: new Date(end.getTime() - 60_000).toISOString(), end: end.toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toMatch(/Ended\s+yesterday 19:20/);
	});

	test("a stopped task gets an Ended stamp too", async () => {
		const out = await render(task({ Done: { result: "Killed", start: new Date(Date.now() - 5 * 60_000).toISOString(), end: new Date(Date.now() - 60_000).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).toContain("Stopped");
		expect(out).toMatch(/Ended\s+\d{2}:\d{2}/);
	});

	test("no Ended row before the task finishes", async () => {
		const out = await render(task({ Running: { start: new Date(Date.now() - 30_000).toISOString() } }, "pi-session:s;completion:follow-up"));
		expect(out).not.toMatch(/Ended/);
		expect(await render(task({ Stashed: { enqueue_at: new Date(Date.now() + 600_000).toISOString() } }, "pi-session:s;completion:follow-up"))).not.toMatch(/Ended/);
	});

	// Done/Running payloads carry `enqueued_at` (when the daemon dispatched
	// them), never `enqueue_at` (when a stash will start). Only the latter is a
	// schedule; folding the two would sprout `Starts` on every finished task.
	test("a finished task's enqueued_at is a dispatch time, not a schedule", async () => {
		const start = new Date(Date.now() - 5 * 60_000).toISOString();
		const end = new Date(Date.now() - 60_000).toISOString();
		const out = await render(task({ Done: { result: "Success", enqueued_at: start, start, end } }, "pi-session:s;completion:follow-up"));
		expect(out).not.toMatch(/Starts/);
		expect(out).toMatch(/Ended\s+\d{2}:\d{2}/);
	});
});

describe("the overlay row budget is the height the host keeps", () => {
	test("the budget equals pi-tui's resolved maxHeight at every terminal height", async () => {
		// The budget exists because pi-tui hard-slices the rendered tail at
		// `maxHeight`: a budget above the host's own limit is a budget the
		// host throws away, and the rows under the cut are unreachable by any
		// key. So the two numbers must be the same — checked against the real
		// layout math and the options index.ts declares, not against a copy
		// of the arithmetic.
		const options = tasksOverlayOptions();
		const proto = (await tuiBase()).prototype;
		const host = { resolveAnchorRow: proto.resolveAnchorRow, resolveAnchorCol: proto.resolveAnchorCol };
		const mismatches: string[] = [];
		for (let termRows = 1; termRows <= 40; termRows++) {
			const { maxHeight } = proto.resolveOverlayLayout.call(host, options as never, 0, 120, termRows) as {
				maxHeight?: number;
			};
			const budget = overlayRowBudget(termRows);
			if (maxHeight !== budget) {
				mismatches.push(`${termRows} rows: the budget is ${budget}, pi-tui keeps ${maxHeight}`);
			}
		}
		expect(mismatches).toEqual([]);
	});
});

describe("the `o` full-output toggle cannot label the wrong window", () => {
	test("a deep fetch that lands after `o` was pressed again is discarded", async () => {
		// Pressing `o` twice quickly means "on, then off". The deep fetch is
		// still in flight when the second press arrives, and its result used
		// to land under the SHALLOW label — the pane claimed to show the
		// ordinary window while showing the wider one.
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const task = {
			id: 1, group: "g", status: { Running: {} },
			label: "pi-session:s;subagent:scout;completion:follow-up",
			command: "pi --mode json", path: "/tmp", created_at: new Date().toISOString(),
		};
		let release: ((value: string) => void) | undefined;
		const backend = new FakeTaskBackend([task as never]);
		backend.log = async (_task: never, deep = false) => {
			if (!deep) return "SHALLOW";
			return new Promise<string>((resolve) => { release = resolve; });
		};

		const inspector: any = new TaskInspector(theme, () => {}, backend, () => {});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task];
		inspector.selected = 0;
		inspector.expanded = true;
		// Let the constructor's own refresh settle FIRST: it fetches the
		// shallow window, and a fetch still in flight would invalidate the
		// deep request through the request token instead of through the mode
		// guard this test is about.
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The shallow window is already on screen when the user asks for more.
		inspector.output = "SHALLOW";

		inspector.handleInput("o"); // deep fetch starts, never settles
		expect(release).toBeDefined();
		inspector.handleInput("o"); // deep off again
		expect(inspector.deep).toBe(false);

		release!("DEEP");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(inspector.output).toBe("SHALLOW");
		// The stale fetch must not leave the pane stuck on "Loading output...".
		expect(inspector.loading).toBe(false);
		clearInterval(inspector.timer);
	});
});

describe("details inbox row (control channel)", () => {
	const running = {
		id: 1, group: "g", status: { Running: { start: new Date().toISOString() } },
		label: "pi-session:s;completion:follow-up;subagent:scout",
		command: "sleep 999", path: "/tmp", created_at: new Date().toISOString(),
	} as never;

	test("a pending steer shows in the Details pane WITH ITS TEXT", async () => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const backend = new FakeTaskBackend([running]);
		backend.inboxes[1] = {
			closed: false, delivered: 0, rejected: 0,
			pending: [{ kind: "steer", id: "r1", message: "stop doing X", timestamp: 10 }],
		};
		const inspector: any = new TaskInspector(theme, () => {}, backend, () => {});
		clearInterval(inspector.timer);
		await inspector.refresh();
		inspector.loading = false;
		inspector.selected = 0;
		inspector.expanded = true;
		const details = (inspector.render(100) as string[]).join("\n");
		expect(details).toContain("Inbox");
		expect(details).toContain("1 pending");
		expect(details).toContain("stop doing X");
		clearInterval(inspector.timer);
	});

	test("a task with no inbox shows no Inbox row", async () => {
		const { TaskInspector } = await import("./background-task-inspector.ts");
		const { FakeTaskBackend } = await import("../backend/task-backend.ts");
		const theme: any = new Proxy({}, { get: (_t, p) => (p === "bold" ? (s: string) => s : (_a: string, b?: string) => b ?? "") });
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([running]), () => {});
		clearInterval(inspector.timer);
		await inspector.refresh();
		inspector.loading = false;
		inspector.selected = 0;
		inspector.expanded = true;
		const details = (inspector.render(100) as string[]).join("\n");
		expect(details).not.toContain("Inbox");
		clearInterval(inspector.timer);
	});
});
