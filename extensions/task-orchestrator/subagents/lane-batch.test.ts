import { describe, expect, test } from "bun:test";
import {
	composeLaneBatch,
	LANE_BATCH_MAX_ENTRIES,
	planLaneBatches,
} from "./lane-batch.ts";
import type { ControlRequest } from "./control-inbox.ts";

function request(id: string, message: string, timestamp = 1): ControlRequest {
	return { kind: "steer", id, timestamp, message };
}

describe("composeLaneBatch", () => {
	test("an empty list composes to an empty message", () => {
		expect(composeLaneBatch([])).toBe("");
	});

	test("a single request is delivered verbatim", () => {
		expect(composeLaneBatch([request("a", "focus on the parser")])).toBe("focus on the parser");
	});

	test("a group is wrapped and keeps every request's text in order", () => {
		const composed = composeLaneBatch([request("a", "first", 1), request("b", "second", 2)]);
		expect(composed).toContain('<task-orchestrator-batch count="2">');
		expect(composed).toContain("first");
		expect(composed).toContain("second");
		expect(composed.indexOf("first")).toBeLessThan(composed.indexOf("second"));
		expect(composed).toContain("</task-orchestrator-batch>");
	});
});

describe("planLaneBatches", () => {
	test("no requests means no batches", () => {
		expect(planLaneBatches([])).toEqual([]);
	});

	test("one request is one batch with the verbatim message", () => {
		const batches = planLaneBatches([request("a", "do X")]);
		expect(batches).toHaveLength(1);
		expect(batches[0]!.message).toBe("do X");
		expect(batches[0]!.requests.map((r) => r.id)).toEqual(["a"]);
	});

	test("several requests share one batch", () => {
		const batches = planLaneBatches([request("a", "one", 1), request("b", "two", 2), request("c", "three", 3)]);
		expect(batches).toHaveLength(1);
		expect(batches[0]!.requests.map((r) => r.id)).toEqual(["a", "b", "c"]);
	});

	test("the entry bound splits a burst into batches", () => {
		const many = Array.from({ length: LANE_BATCH_MAX_ENTRIES + 3 }, (_, i) => request(`r${i}`, `msg ${i}`, i));
		const batches = planLaneBatches(many);
		expect(batches).toHaveLength(2);
		expect(batches[0]!.requests).toHaveLength(LANE_BATCH_MAX_ENTRIES);
		expect(batches[1]!.requests).toHaveLength(3);
	});

	test("the byte bound splits a burst by UTF-8 size", () => {
		const big = "😀".repeat(10);
		const batches = planLaneBatches([request("a", big, 1), request("b", big, 2)], 100, 40);
		expect(batches).toHaveLength(2);
		for (const batch of batches) expect(batch.requests).toHaveLength(1);
	});

	test("a request starting with a slash is never grouped", () => {
		const batches = planLaneBatches([request("a", "plain", 1), request("b", "/review the diff", 2), request("c", "another", 3)]);
		expect(batches).toHaveLength(3);
		expect(batches[1]!.message).toBe("/review the diff");
		expect(batches[1]!.requests.map((r) => r.id)).toEqual(["b"]);
	});

	test("an oversized single request is delivered alone", () => {
		const batches = planLaneBatches([request("a", "x".repeat(500)), request("b", "small")], 100, 100);
		expect(batches).toHaveLength(2);
		expect(batches[0]!.requests.map((r) => r.id)).toEqual(["a"]);
	});

	test("batch order follows the request order", () => {
		const batches = planLaneBatches([request("a", "one", 1), request("b", "two", 2), request("c", "three", 3)], 2, 100000);
		expect(batches.map((b) => b.requests.map((r) => r.id))).toEqual([["a", "b"], ["c"]]);
	});
});
