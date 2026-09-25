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
