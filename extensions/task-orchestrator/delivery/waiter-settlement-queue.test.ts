import { describe, expect, test } from "bun:test";
import { createWaiterSettlementQueue } from "./waiter-settlement-queue.ts";

function recorder(): { calls: { sessionId: string; ids: number[] }[]; flush: (sessionId: string, ids: ReadonlySet<number>) => void } {
	const calls: { sessionId: string; ids: number[] }[] = [];
	return {
		calls,
		flush: (sessionId, ids) => calls.push({ sessionId, ids: [...ids] }),
	};
}

describe("waiter settlement queue", () => {
	test("coalesces ids added in the same tick into one flush per session", () => {
		const { calls, flush } = recorder();
		const queue = createWaiterSettlementQueue({ flush, delayMs: 0 });
		queue.add("s1", 10);
		queue.add("s1", 11);
		queue.add("s1", 12);
		expect(calls).toEqual([]);
		queue.drain();
		expect(calls).toEqual([{ sessionId: "s1", ids: [10, 11, 12] }]);
		expect(queue.size()).toBe(0);
		queue.stop();
	});

	test("keeps sessions separate", () => {
		const { calls, flush } = recorder();
		const queue = createWaiterSettlementQueue({ flush, delayMs: 0 });
		queue.add("s1", 1);
		queue.add("s2", 2);
		queue.drain();
		expect(calls).toEqual([
			{ sessionId: "s1", ids: [1] },
			{ sessionId: "s2", ids: [2] },
		]);
		queue.stop();
	});

	test("deduplicates a repeated id", () => {
		const { calls, flush } = recorder();
		const queue = createWaiterSettlementQueue({ flush, delayMs: 0 });
		queue.add("s1", 7);
		queue.add("s1", 7);
		queue.drain();
		expect(calls).toEqual([{ sessionId: "s1", ids: [7] }]);
		queue.stop();
	});

	test("drain on an empty queue flushes nothing", () => {
		const { calls, flush } = recorder();
		const queue = createWaiterSettlementQueue({ flush, delayMs: 0 });
		queue.drain();
		expect(calls).toEqual([]);
		expect(queue.size()).toBe(0);
	});

	test("a flush failure does not drop the other buffered sessions", () => {
		const calls: string[] = [];
		const queue = createWaiterSettlementQueue({
			delayMs: 0,
			flush: (sessionId) => {
				calls.push(sessionId);
				if (sessionId === "boom") throw new Error("flush failed");
			},
		});
		queue.add("boom", 1);
		queue.add("ok", 2);
		queue.drain();
		expect(calls).toEqual(["boom", "ok"]);
		queue.stop();
	});

	test("stop drops buffered ids and prevents the timer from firing", async () => {
		const { calls, flush } = recorder();
		const queue = createWaiterSettlementQueue({ flush, delayMs: 0 });
		queue.add("s1", 1);
		queue.stop();
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(calls).toEqual([]);
	});

	test("the timer drains without an explicit drain call", async () => {
		const { calls, flush } = recorder();
		const queue = createWaiterSettlementQueue({ flush, delayMs: 0 });
		queue.add("s1", 1);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(calls).toEqual([{ sessionId: "s1", ids: [1] }]);
		queue.stop();
	});
});