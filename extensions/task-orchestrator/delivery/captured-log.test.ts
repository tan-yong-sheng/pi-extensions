import { describe, expect, test } from "bun:test";
import { Delivery, memoryPendingStore, type PendingEntry } from "./delivery.ts";
import { GROUP, type PueueTask } from "../model/task-state.ts";

const SID = "test-session";

function shellTask(id: number, state: string, result?: string, label = `pi-session:${SID};completion:follow-up`): PueueTask {
	const status = result === undefined ? { [state]: {} } : { [state]: { result } };
	return { id, group: GROUP, status, label, command: `echo T${id}`, created_at: "2026-09-24T00:00:00Z" } as unknown as PueueTask;
}

function blob(id: number): PendingEntry {
	return { id, sessionId: SID, group: GROUP, onCompletion: "follow-up", command: `echo T${id}`, queuedAt: 1 };
}

describe("the captured-log callback", () => {
	test("reports the captured log for the task", async () => {
		const task = shellTask(21, "Done", "success", `pi-session:${SID};completion:follow-up;subagent:scout`);
		const seen: Array<{ id: number; output: string }> = [];
		const d = new Delivery({
			store: memoryPendingStore([blob(21)]),
			readLog: async () => "CHILD_LOG",
			onLogCaptured: (t, output) => { seen.push({ id: t.id, output }); },
		});
		d.enqueueFollowUp(task, SID);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(seen).toEqual([{ id: 21, output: "CHILD_LOG" }]);
	});

	test("a failed log read does not fire it", async () => {
		const task = shellTask(22, "Done", "success", `pi-session:${SID};completion:follow-up`);
		const seen: number[] = [];
		const d = new Delivery({
			store: memoryPendingStore([blob(22)]),
			readLog: async () => { throw new Error("log gone"); },
			onLogCaptured: (t) => { seen.push(t.id); },
		});
		d.enqueueFollowUp(task, SID);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(seen).toEqual([]);
	});

	test("a throwing consumer does not strand the completion", async () => {
		const task = shellTask(23, "Done", "success", `pi-session:${SID};completion:follow-up`);
		const delivered: number[] = [];
		let consumerCalls = 0;
		const d = new Delivery({
			store: memoryPendingStore([blob(23)]),
			readLog: async () => "CHILD_LOG",
			onLogCaptured: () => {
				consumerCalls++;
				throw new Error("consumer broke");
			},
		});
		d.enqueueFollowUp(task, SID);
		await new Promise((resolve) => setTimeout(resolve, 0));
		// The consumer really ran (and really threw) before the flush gate
		// opened — otherwise this test would pass on a capture that never
		// fired the callback at all.
		expect(consumerCalls).toBe(1);
		// The capture still settled: the entry is flushable, so the
		// completion goes out despite the consumer throwing.
		const flushable = d.flushable();
		for (const entry of flushable) {
			if (entry.sessionId === SID && entry.numericId === 23) delivered.push(entry.numericId);
		}
		expect(delivered).toEqual([23]);
	});
});
