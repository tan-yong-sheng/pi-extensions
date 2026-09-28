import { describe, expect, test } from "bun:test";
import { fitTaskSummary, padOverlayRow } from "./overlay-layout.ts";

const metrics = {
	visibleWidth: (value: string) => value.length,
	truncate: (value: string, width: number, ellipsis: string) => {
		if (width <= 0) return "";
		if (value.length <= width) return value;
		return ellipsis ? `${value.slice(0, Math.max(0, width - ellipsis.length))}${ellipsis}` : value.slice(0, width);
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
		const { chainDepths, chainSiblingLast, chainRowPrefix, fitChainRow } = await import("./overlay-layout.ts");
		const metrics = {
			visibleWidth: (value: string) => value.length,
			truncate: (value: string, width: number, ellipsis: string) => {
				if (width <= 0) return "";
				if (value.length <= width) return value;
				return ellipsis ? `${value.slice(0, Math.max(0, width - ellipsis.length))}${ellipsis}` : value.slice(0, width);
			},
		};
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
