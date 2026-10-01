import { describe, expect, test } from "bun:test";
import { collectChainInput, chainInputSummaries, type ChainInputsBackend } from "./chain-inputs.ts";
import type { PendingEntry } from "./delivery.ts";
import { escapeXml } from "./xml-escape.ts";

const SID = "test-session";

function blob(id: number, extra: Partial<PendingEntry> = {}): PendingEntry {
	return { id, sessionId: SID, group: "g", onCompletion: "follow-up", command: `echo T${id}`, queuedAt: 1, ...extra };
}

function backend(blobs: PendingEntry[], logs: Record<number, string> = {}): ChainInputsBackend {
	const byId = new Map(blobs.map((b) => [b.id, b]));
	return {
		blob: (id) => byId.get(id),
		readLog: async (id) => logs[id],
		// The real escaper, not a hand-rolled subset: a fixture that escapes
		// less than production would let these tests pass while the shipped
		// behaviour differs on quotes and apostrophes.
		escapeXml,
	};
}

function tailTask(after: number[]) {
	return { id: -1, group: "g", label: `pi-session:${SID};completion:follow-up;chain:${after.join(",")}` } as never;
}

describe("chainInputSummaries", () => {
	test("blob-only summaries in topo order, pending honest", () => {
		const b = backend([
			blob(6, { result: "success", output: "OUT6\nsecond" }),
			blob(7, { chainAfter: [6] }),
		]);
		const out = chainInputSummaries(tailTask([7]), SID, b);
		// collectAncestors walks tail-first: direct dep 7, then its dep 6.
		expect(out.map((r) => r.id)).toEqual([7, 6]);
		expect(out[0]!.line).toContain("pending");
		expect(out[0]!.line).toContain("output pending");
		expect(out[1]!.line).toContain("success");
		expect(out[1]!.line).toContain("OUT6");
	});

	test("multi-line command and output are summarized, marked, never torn", () => {
		const b = backend([
			blob(6, {
				result: "success",
				command: "cd /app\ndeploy.sh --env prod",
				output: "OK\nwarn: deprecated\nand more",
			}),
		]);
		const line = chainInputSummaries(tailTask([6]), SID, b)[0]!.line;
		expect(line).not.toContain("\n");
		// Command: first line only, dropped line counted.
		expect(line).toContain("cd /app (+1 lines)");
		expect(line).not.toContain("deploy.sh");
		// Output: first non-empty line + count of the rest, cut never silent.
		expect(line).toContain("OK (+2 lines)");
	});

	test("plain silent excluded, chainId non-tail included", () => {
		const b = backend([
			blob(6, { onCompletion: "silent", result: "success", output: "S" }),
			blob(7, { onCompletion: "silent", chainId: "c1", result: "success", output: "C" }),
		]);
		const out = chainInputSummaries({ id: -1, label: `pi-session:${SID};completion:follow-up;chain:6,7` } as never, SID, b);
		expect(out.map((r) => r.id)).toEqual([7]);
	});

	test("other sessions invisible", () => {
		const b = backend([blob(6, { sessionId: "other", result: "success", output: "X" })]);
		expect(chainInputSummaries(tailTask([6]), SID, b)).toEqual([]);
		expect(chainInputSummaries(tailTask([6]), undefined, b)).toEqual([]);
	});
});

describe("collectChainInput", () => {
	test("stamped blob wins over daemon read; failed excluded", async () => {
		const b = backend(
			[
				blob(6, { result: "success", output: "STAMPED" }),
				blob(7, { chainAfter: [6], result: "success" }),
				blob(8, { chainAfter: [7], result: "fail" }),
			],
			{ 7: "LIVE7" },
		);
		const blocks = await collectChainInput(SID, [7], undefined, b);
		const text = blocks.join("\n");
		expect(text).toContain("<task-6>");
		expect(text).toContain("STAMPED");
		expect(text).toContain("<task-7>");
		expect(text).toContain("LIVE7");
		expect(text).not.toContain("<task-8>");
	});

	test("one failing log read degrades to absent context, never aborts dispatch", async () => {
		const b = backend([blob(6, { result: "success" }), blob(7, { chainAfter: [6], result: "success" })], { 7: "LIVE7" });
		const flaky: ChainInputsBackend = {
			...b,
			readLog: async (id) => {
				if (id === 6) throw new Error("transient daemon hiccup");
				return b.readLog(id);
			},
		};
		const blocks = await collectChainInput(SID, [7], undefined, flaky);
		const text = blocks.join("\n");
		expect(text).toContain("<task-7>");
		expect(text).toContain("LIVE7");
	});

	test("non-terminal predecessors skipped, empty after returns []", async () => {
		const b = backend([blob(6, {})]);
		expect(await collectChainInput(SID, [], undefined, b)).toEqual([]);
		expect(await collectChainInput(undefined, [6], undefined, b)).toEqual([]);
		const blocks = await collectChainInput(SID, [6], undefined, b, { maxTasks: 10 });
		expect(blocks.join("\n")).not.toContain("<task-6>");
	});
});
