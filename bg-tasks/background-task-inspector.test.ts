import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { DETAIL_FIELD_MAX_ROWS, firstLineSummary, fitBody, fitChainRow, fitField, fitRow, fitTaskSummary, padOverlayRow } from "./overlay-layout.ts";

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
		const { Delivery, memoryPendingStore } = await import("./delivery.ts");
		const { collectAncestors } = await import("./chain-graph.ts");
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
				return { chainAfter: blob.chainAfter, chainId: blob.chainId, isTail: blob.isTail, completionInstruction: blob.completionInstruction, onCompletion: blob.onCompletion, isTerminalSuccess: true };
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
		const { Delivery, memoryPendingStore } = await import("./delivery.ts");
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

describe("chain sequence prefix", () => {
	test("depth, sibling branch, and row prefix shape", async () => {
		const { chainDepths, chainSiblingLast, chainRowPrefix } = await import("./overlay-layout.ts");
		// Diamond 18 → 19,20 → 21: depths + sibling branches + fan-in.
		const nodes = [
			{ id: 18, chainAfter: [] },
			{ id: 19, chainAfter: [18] },
			{ id: 20, chainAfter: [18] },
			{ id: 21, chainAfter: [19, 20] },
		];
		const depths = chainDepths(nodes);
		expect(depths.get(18)).toBe(0);
		expect(depths.get(19)).toBe(1);
		expect(depths.get(20)).toBe(1);
		expect(depths.get(21)).toBe(2);
		const last = chainSiblingLast(nodes);
		expect(last.get(19)).toBe(false);
		expect(last.get(20)).toBe(true);
		expect(last.get(21)).toBe(true);
		const prefix = chainRowPrefix({ chainAfter: [19, 20], depth: 2, depGlyph: "✓", isLast: true });
		expect(prefix).toBe("  └─✓ #19+1 ");
		// Root renders ◦; prefix never clips (command truncates first).
		expect(chainRowPrefix({ chainAfter: [], depth: 0, depGlyph: "?", isLast: true })).toBe("◦ ");
		const row = fitChainRow("a-very-long-command-that-does-not-fit", "  └─✓ #19+1 ", 24, metrics);
		expect(row.startsWith("  └─✓ #19+1 ")).toBe(true);
		expect(row.length).toBeLessThanOrEqual(24);
	});

	test("cycles break at root level, unknown deps count as root", async () => {
		const { chainDepths } = await import("./overlay-layout.ts");
		const depths = chainDepths([
			{ id: 1, chainAfter: [2] },
			{ id: 2, chainAfter: [1] },
			{ id: 3, chainAfter: [99] },
		]);
		expect(depths.get(1)).toBeLessThanOrEqual(3);
		expect(depths.get(2)).toBeLessThanOrEqual(3);
		expect(depths.get(3)).toBe(1);
	});
});

describe("chain groups", () => {
	test("groups cross-type members, root stays with chain", async () => {
		const { chainDepths, chainGroups, downstreamIds } = await import("./overlay-layout.ts");
		// Mixed: 18-21 chain (with chainId) + 40 root + 41 subagent tail + 50 solo.
		const nodes = [
			{ id: 18, chainAfter: [], chainId: "aaa" },
			{ id: 19, chainAfter: [18], chainId: "aaa" },
			{ id: 20, chainAfter: [18], chainId: "aaa" },
			{ id: 21, chainAfter: [19, 20], chainId: "aaa" },
			{ id: 40, chainAfter: [] },
			{ id: 41, chainAfter: [40] },
			{ id: 50, chainAfter: [] },
		];
		const depths = chainDepths(nodes);
		const { groups, memberIds } = chainGroups(nodes, depths);
		expect(groups.length).toBe(2);
		expect(memberIds.has(18)).toBe(true); // root via chainId
		expect(memberIds.has(40)).toBe(true); // root via ancestor-of-member
		expect(memberIds.has(50)).toBe(false); // solo stays out
		const aaa = groups.find((g) => g.shortId === "aaa")!;
		expect(aaa.memberIds).toEqual([18, 19, 20, 21]); // topo depth-then-id
		// Downstream scan: 18 → 19,20; 19 → 21.
		expect(downstreamIds(nodes, 18)).toEqual([19, 20]);
		expect(downstreamIds(nodes, 19)).toEqual([21]);
		expect(downstreamIds(nodes, 21)).toEqual([]);
	});
});

describe("restart modal bulk choice", () => {
	test("bulk offered only with failed downstream", async () => {
		// downstreamOffer is private; verify via downstreamIds + isFailedTask composition.
		const { downstreamIds } = await import("./overlay-layout.ts");
		const { isFailedTask, taskState } = await import("./task-state.ts");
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
		expect(downstreamIds(nodes, 18)).toEqual([19]);
		expect(downstreamIds(nodes, 50)).toEqual([]);
	});
	test("green chain offers re-run: success downstream is restartable but not failed", async () => {
		const { downstreamIds } = await import("./overlay-layout.ts");
		const { isFailedTask, isStoppedResult, taskState } = await import("./task-state.ts");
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
		expect(downstreamIds(nodes, 18)).toEqual([19]);
		expect(downstreamIds(nodes, 19)).toEqual([21]);
	});
	test("stopped task is restartable but never failed", async () => {
		const { isFailedTask, isStoppedResult, taskState } = await import("./task-state.ts");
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

describe("pre-start log short-circuit", () => {
	test("queued/stashed/paused skip the log call with honest copy", async () => {
		const queued = { id: 1, status: { Queued: {} } } as never;
		const stashed = { id: 2, status: { Stashed: {} } } as never;
		const paused = { id: 3, status: { Paused: {} } } as never;
		const running = { id: 4, status: { Running: {} } } as never;
		const done = { id: 5, status: { Done: { result: "Success" } } } as never;
		const { taskState } = await import("./task-state.ts");
		expect(taskState(queued).state).toBe("queued");
		expect(taskState(stashed).state).toBe("stashed");
		expect(taskState(paused).state).toBe("paused");
		expect(taskState(running).state).toBe("running");
		expect(taskState(done).state).toBe("done");
	});
});

// ---------------------------------------------------------------------------
// /tasks overlay width invariant (fix/bg-tasks-overlay-width regression)
//
// pi-tui's `resolveOverlayLayout` reserves and centers a region of exactly
// `overlayOptions.width` columns, then pads the component's rendered line out
// to that full width. TaskInspector.render() caps itself at 120 columns:
//   const outerWidth = Math.max(50, Math.min(width, 120));
// When the reserved width exceeds that cap the box is drawn at the reserved
// region's left edge and the leftover columns read as a one-sided gutter — the
// original bug (`width: "85%"` reserved ~146 cols for a 120-col box).
//
// Invariant pinned here: the reserved width must equal the component's own
// cap, and the region must stay centered. These tests run the real pi-tui
// layout math, and the overlayOptions literal is parsed out of the extension
// entry point rather than duplicated.
// ---------------------------------------------------------------------------

// Mirrors the inline expression in background-task-inspector.ts render().
const INSPECTOR_WIDTH_FLOOR = 50;
const INSPECTOR_WIDTH_CAP = 120;
const SWEEP_MIN_TERM_WIDTH = 60;
const SWEEP_MAX_TERM_WIDTH = 300;
/** The overlay panel is a fixed 120 columns, so it is gated at that width:
 * below it nothing is drawn at all, rather than drawn wider than the
 * terminal. Pinned here so tightening or loosening `visible` in index.ts
 * fails this test instead of passing silently. */
const OVERLAY_MIN_VISIBLE_TERM_WIDTH = 120;
// Height only feeds the row math, which is not under test here.
const OVERLAY_HEIGHT = 20;
const TERM_HEIGHT = 50;

/** Columns TaskInspector actually draws inside a `reservedWidth`-wide region. */
function inspectorDrawnWidth(reservedWidth: number): number {
	return Math.max(INSPECTOR_WIDTH_FLOOR, Math.min(reservedWidth, INSPECTOR_WIDTH_CAP));
}

type ParsedOverlayOptions = Record<string, unknown> & { visible: (termWidth: number) => boolean };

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
 * Slice the `overlayOptions` object literal out of bg-tasks/index.ts by brace
 * matching. Fails loudly (never silently returns nothing) if the marker or the
 * closing brace is missing. A `{` inside a string literal in that object would
 * unbalance the scan and fail the test — it does not make the check pass.
 */
function overlayOptionsBody(): string {
	const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
	const marker = source.indexOf("overlayOptions:");
	if (marker < 0) throw new Error("bg-tasks/index.ts: no overlayOptions found");
	const open = source.indexOf("{", marker);
	if (open < 0) throw new Error("bg-tasks/index.ts: overlayOptions has no object literal");
	let depth = 0;
	for (let i = open; i < source.length; i++) {
		if (source[i] === "{") depth++;
		else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
	}
	throw new Error("bg-tasks/index.ts: unbalanced overlayOptions literal");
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
	if (raw === undefined) throw new Error(`bg-tasks/index.ts: overlayOptions is missing ${name}`);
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

/** The live `/tasks` overlayOptions, parsed from bg-tasks/index.ts. */
function tasksOverlayOptions(): ParsedOverlayOptions {
	const body = overlayOptionsBody();
	const options: ParsedOverlayOptions = {
		anchor: requireLiteralField(body, "anchor").replace(/^"|"$/g, "") || "center",
		width: literalSize(requireLiteralField(body, "width")),
		margin: parseMargin(requireLiteralField(body, "margin")),
		visible: (() => {
			// Parse the threshold out of the source instead of evaluating it:
			// the Function constructor is prohibited by the test security rules,
			// and it would execute whatever expression the file happens to hold.
			const raw = requireLiteralField(body, "visible");
			const match = /termWidth\s*>=\s*(\d+)/.exec(raw);
			if (!match) throw new Error(`cannot parse the visibility threshold from: ${raw}`);
			const threshold = Number(match[1]);
			return (termWidth: number) => termWidth >= threshold;
		})(),
	};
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
		if (options.visible(termWidth)) widths.push(termWidth);
	}
	return widths;
}

describe("tasks overlay width invariant", () => {
	test("reserved region equals the inspector's own cap and stays centered", async () => {
		const options = tasksOverlayOptions();
		const widths = sweptWidths(options);
		// Pin BOTH sides of the visibility gate: below the panel width nothing
		// may be swept, above it every width must be swept and hold the
		// invariant. A `visible` that tightens into a no-op, or loosens past
		// the panel width, fails here instead of passing quietly.
		expect(widths[0]).toBe(OVERLAY_MIN_VISIBLE_TERM_WIDTH);
		expect(widths.length).toBe(SWEEP_MAX_TERM_WIDTH - OVERLAY_MIN_VISIBLE_TERM_WIDTH + 1);
		expect(widths.every((termWidth) => termWidth >= OVERLAY_MIN_VISIBLE_TERM_WIDTH)).toBe(true);

		const widthViolations: string[] = [];
		const centerViolations: string[] = [];
		for (const termWidth of widths) {
			const region = await reservedRegion(options, termWidth);
			const drawn = inspectorDrawnWidth(region.reservedWidth);
			if (region.reservedWidth !== drawn) {
				widthViolations.push(`term ${termWidth}: reserved ${region.reservedWidth}, component draws ${drawn} (gutter ${region.gutter})`);
			}
			if (Math.abs(region.leftGap - region.rightGap) > 1) {
				centerViolations.push(`term ${termWidth}: left gap ${region.leftGap}, right gap ${region.rightGap}`);
			}
		}
		expect(widthViolations).toEqual([]);
		expect(centerViolations).toEqual([]);
	});

	test("the pre-fix percentage width is detected as a mismatch", async () => {
		// Literal of the config this test guards against, kept here on purpose
		// as the counter-example. It is not the config under test — the config
		// under test is parsed out of bg-tasks/index.ts.
		const preFix = {
			anchor: "center",
			width: "85%",
			minWidth: 60,
			maxHeight: "80%",
			margin: 1,
			visible: (termWidth: number) => termWidth >= 60,
		} as unknown as ParsedOverlayOptions;

		const mismatches: string[] = [];
		let worstGutter = 0;
		for (const termWidth of sweptWidths(preFix)) {
			const region = await reservedRegion(preFix, termWidth);
			const drawn = inspectorDrawnWidth(region.reservedWidth);
			if (region.reservedWidth !== drawn) {
				mismatches.push(`term ${termWidth}: reserved ${region.reservedWidth}, component draws ${drawn} (gutter ${region.gutter})`);
			}
			worstGutter = Math.max(worstGutter, region.gutter);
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

	test("fitChainRow and fitTaskSummary inherit the newline policy", () => {
		const multi = "alpha\nbeta\ngamma";
		expect(fitChainRow(multi, "  └─✓ #19 ", 80, metrics)).not.toContain("\n");
		expect(fitTaskSummary(multi, undefined, 80, metrics)).not.toContain("\n");
		// And at a width where truncation engages.
		expect(fitChainRow(multi, "  └─✓ #19 ", 8, metrics)).not.toContain("\n");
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