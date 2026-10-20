import { describe, expect, test } from "bun:test";
import { buildGraph, graphMaxTasks, type GraphReaders } from "./chain-graph.ts";
import type { PendingEntry } from "../delivery/delivery.ts";
import type { PueueTask } from "./task-state.ts";

const SID = "test-session";
const GROUP = "bg-tasks";

function task(id: number, label: string, result = "success"): PueueTask {
	return {
		id,
		group: GROUP,
		status: { Done: { result } },
		label,
		command: `echo T${id}`,
		created_at: "2026-09-24T00:00:00Z",
	} as unknown as PueueTask;
}

function blob(id: number, extra: Partial<PendingEntry> = {}): PendingEntry {
	return { id, sessionId: SID, group: GROUP, onCompletion: "follow-up", command: `echo T${id}`, queuedAt: 1, output: `OUT${id}`, result: "success", ...extra };
}

function readers(opts: {
	labels?: Record<number, string>;
	blobs?: Record<number, PendingEntry>;
	snapshots?: Record<number, PueueTask>;
} = {}): GraphReaders {
	const { labels = {}, blobs = {}, snapshots = {} } = opts;
	const parseLabel = (label: string) => {
		const chain = label.match(/chain:([\d,]+)/)?.[1]?.split(",").map(Number) ?? [];
		const note = label.match(/note:([^;]+)/)?.[1];
		const completion = label.match(/completion:(\w+)/)?.[1] ?? "follow-up";
		// chains++: reader shape has no chainId/isTail (legacy segments
		// decode-tolerated elsewhere, never consulted here).
		return { chainAfter: chain, completionInstruction: note, onCompletion: completion, isTerminalSuccess: true };
	};
	return {
		readLabel: (id) => (labels[id] !== undefined ? parseLabel(labels[id]) : undefined),
		readPending: (id) => blobs[id],
		readSnapshot: (id) => snapshots[id],
	};
}

function tail(id: number, deps: number[]): PueueTask {
	return task(id, `pi-session:${SID};completion:follow-up;chain:${deps.join(",")}`);
}

describe("graphMaxTasks", () => {
	test("defaults to 10, honors valid overrides", () => {
		expect(graphMaxTasks("3")).toBe(3);
		expect(graphMaxTasks("nope")).toBe(10);
		expect(graphMaxTasks("0")).toBe(10);
	});
});

describe("fan-in dedup", () => {
	test("shared ancestors appear once in topo order with edges", () => {
		const labels = {
			2: `pi-session:${SID};completion:hold;note:B;chain:1`,
			3: `pi-session:${SID};completion:hold;note:C;chain:1`,
			1: `pi-session:${SID};completion:hold;note:A`,
		};
		const blobs = { 1: blob(1, { completionInstruction: "A" }), 2: blob(2, { completionInstruction: "B" }), 3: blob(3, { completionInstruction: "C" }) };
		const out = buildGraph(tail(4, [2, 3]), SID, readers({ labels, blobs })).join("\n");
		expect(out.match(/<task-1>/g)?.length).toBe(1);
		expect(out).toContain("<task-2>");
		expect(out).toContain("<task-3>");
		expect(out).toContain("<after>pueue:1</after>");
		// Topo order: 2, 3 before their shared dep 1.
		expect(out.indexOf("<task-2>")).toBeLessThan(out.indexOf("<task-1>"));
		expect(out.indexOf("<task-3>")).toBeLessThan(out.indexOf("<task-1>"));
	});
});

describe("truncation", () => {
	test("caps blocks and appends the truncation marker", () => {
		const labels: Record<number, string> = {};
		const blobs: Record<number, PendingEntry> = {};
		for (let i = 1; i <= 5; i++) {
			labels[i] = `pi-session:${SID};completion:hold;chain:${i - 1}`;
			blobs[i] = blob(i);
		}
		labels[0] = `pi-session:${SID};completion:hold`;
		blobs[0] = blob(0);
		const out = buildGraph(tail(6, [5]), SID, readers({ labels, blobs }), { maxTasks: 3 });
		expect(out.join("\n")).toContain("ancestry exceeds 3 tasks");
		expect(out.filter((l) => l.startsWith("  <task-")).length).toBe(3);
	});
});

describe("failed exclusion (chains++: silent links render)", () => {
	test("failed links never enter the graph; explicit-silent links render", () => {
		const labels = {
			// 7 explicit-silent with stamped output: renders (middle link).
			7: `pi-session:${SID};completion:silent;chain:1`,
			8: `pi-session:${SID};completion:hold;chain:1`,
			1: `pi-session:${SID};completion:hold`,
		};
		const blobs = {
			7: blob(7, { onCompletion: "silent" }),
			8: blob(8, { result: "failed" }),
			1: blob(1),
		};
		const out = buildGraph(tail(9, [7, 8]), SID, readers({ labels, blobs })).join("\n");
		expect(out).toContain("<task-7>");
		expect(out).not.toContain("<task-8>");
		expect(out).toContain("<task-1>");
	});
});

describe("stamped output only", () => {
	test("snapshot links render the blob's stamped output, capped to maxLines", () => {
		const snapshots = { 11: task(11, `pi-session:${SID};completion:hold`) };
		const blobs = { 11: blob(11, { output: "l1\nl2\nl3\nl4" }) };
		const out = buildGraph(tail(12, [11]), SID, readers({ blobs, snapshots }), { maxLines: 2 }).join("\n");
		expect(out).toContain("<output>l3\nl4</output>");
		expect(out).not.toContain("l1");
	});

	test("label-only fallback carries edges and notes but no output", () => {
		const labels = { 13: `pi-session:${SID};completion:hold;note:late;chain:1` };
		const blobs = { 1: blob(1) };
		const withLabels: Record<number, string> = { ...labels, 1: `pi-session:${SID};completion:hold` };
		const out = buildGraph(tail(14, [13]), SID, readers({ labels: withLabels, blobs })).join("\n");
		expect(out).toContain("<task-13>");
		expect(out).toContain("<completion-instruction>late</completion-instruction>");
		// 13 has no blob/snapshot output: its block omits <output>.
		const block13 = out.slice(out.indexOf("<task-13>"), out.indexOf("</task-13>"));
		expect(block13).not.toContain("<output>");
	});
});

describe("explicit-silent middle links (chains++)", () => {
	test("silent middles with stamped output render (walk membership implies relevance)", () => {
		// chains++: middle links are explicit silent with U3-stamped
		// output — the graph renders every successful link in the walk.
		const labels = {
			21: `pi-session:${SID};completion:silent;chain:20`,
			20: `pi-session:${SID};completion:silent`,
		};
		const blobs = {
			21: blob(21, { onCompletion: "silent", chainAfter: [20], output: "B_OUT", completionInstruction: "link B" }),
			20: blob(20, { onCompletion: "silent", output: "A_OUT", completionInstruction: "link A" }),
		};
		const tailTask = task(22, `pi-session:${SID};completion:follow-up;chain:21`);
		const out = buildGraph(tailTask, SID, readers({ labels, blobs })).join("\n");
		expect(out).toContain("<task-21>");
		expect(out).toContain("<task-20>");
		expect(out).toContain("<output>B_OUT</output>");
		expect(out).toContain("<output>A_OUT</output>");
		expect(out).toContain("<after>pueue:20</after>");
	});

	test("legacy chainid/tail segments ignored (compat, no semantics)", () => {
		const labels = { 30: `pi-session:${SID};completion:silent;chainid:abc123;chain:29` };
		const blobs = {
			30: blob(30, { onCompletion: "silent" }),
			29: blob(29),
		};
		const tailTask = task(31, `pi-session:${SID};completion:follow-up;chain:30;chainid:abc123;tail:1`);
		const out = buildGraph(tailTask, SID, readers({ labels, blobs })).join("\n");
		expect(out).toContain("<task-30>");
		expect(out).toContain("<task-29>");
	});
});

describe("collectAncestors", () => {
	test("walks edges without rendering: topo order, fan-in dedup, cap", async () => {
		const { collectAncestors } = await import("./chain-graph.ts");
		const labels = {
			2: `pi-session:${SID};completion:follow-up;chain:1`,
			3: `pi-session:${SID};completion:follow-up;chain:1`,
			1: `pi-session:${SID};completion:follow-up`,
		};
		const blobs = { 1: blob(1), 2: blob(2), 3: blob(3) };
		const walk = collectAncestors(tail(4, [2, 3]), readers({ labels, blobs }), 10);
		expect(walk.ordered).toEqual([2, 3, 1]);
		expect(walk.truncated).toBe(false);
		const capped = collectAncestors(tail(4, [2, 3]), readers({ labels, blobs }), 2);
		expect(capped.ordered).toEqual([2, 3]);
		expect(capped.truncated).toBe(true);
	});

	test("vetoed links still expand: failed link's ancestors stay reachable", async () => {
		const { collectAncestors } = await import("./chain-graph.ts");
		const labels = {
			8: `pi-session:${SID};completion:follow-up;chain:1`,
			1: `pi-session:${SID};completion:follow-up`,
		};
		const blobs = { 8: blob(8, { result: "failed" }), 1: blob(1) };
		const walk = collectAncestors(tail(9, [8]), readers({ labels, blobs }), 10);
		expect(walk.ordered).toEqual([8, 1]);
	});

	test("exact-fit diamond does not report truncation for already-seen deps", async () => {
		const { collectAncestors } = await import("./chain-graph.ts");
		// Diamond 4 -> [2, 3], both -> 1. Cap 3 fits all three, but both
		// links re-queue dep 1, leaving only already-seen ids in the
		// frontier: not truncation, just fan-in convergence.
		const labels = {
			2: `pi-session:${SID};completion:follow-up;chain:1`,
			3: `pi-session:${SID};completion:follow-up;chain:1`,
			1: `pi-session:${SID};completion:follow-up`,
		};
		const blobs = { 1: blob(1), 2: blob(2), 3: blob(3) };
		const walk = collectAncestors(tail(4, [2, 3]), readers({ labels, blobs }), 3);
		expect(walk.ordered).toEqual([2, 3, 1]);
		expect(walk.truncated).toBe(false);
	});
});

describe("collectDescendants", () => {
	test("walks forward from root in topo order, fan-in once", async () => {
		const { collectDescendants } = await import("./chain-graph.ts");
		// Diamond A(1) → B(2),C(3) → D(4): deps keyed by id.
		const deps: Record<number, number[]> = { 1: [], 2: [1], 3: [1], 4: [2, 3] };
		const readers = {
			scanSession: () => [1, 2, 3, 4],
			readDeps: (id: number) => deps[id],
		};
		const { ordered } = collectDescendants(1, readers, 10);
		// Upstream-first: B,C before D; each id once despite fan-in.
		expect(ordered[0]).toBe(2);
		expect(ordered[1]).toBe(3);
		expect(ordered[2]).toBe(4);
		expect(ordered.length).toBe(3);
	});

	test("caps at maxTasks with truncation marker", async () => {
		const { collectDescendants } = await import("./chain-graph.ts");
		const deps: Record<number, number[]> = { 1: [], 2: [1], 3: [2], 4: [3] };
		const readers = {
			scanSession: () => [1, 2, 3, 4],
			readDeps: (id: number) => deps[id],
		};
		const { ordered, truncated } = collectDescendants(1, readers, 2);
		expect(ordered).toEqual([2, 3]);
		expect(truncated).toBe(true);
	});
});
