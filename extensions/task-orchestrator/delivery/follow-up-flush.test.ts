import { describe, expect, test } from "bun:test";
import {
	FOLLOW_UP_BATCH_MAX_ENTRIES,
	flushFollowUpBatches,
	planFollowUpBatches,
	type FollowUpPrepared,
} from "./follow-up-flush.ts";

type Entry = { id: number };

function prepare(entry: Entry): FollowUpPrepared<Entry> {
	return { entry, content: `body-${entry.id}`, details: { id: entry.id } };
}

function ids(batch: { items: FollowUpPrepared<Entry>[] }): number[] {
	return batch.items.map((item) => item.entry.id);
}

describe("settled follow-up flush (batched)", () => {
	test("sends concurrent completions as one batched message and confirms each", () => {
		const batches: number[][] = [];
		const confirmed: number[] = [];
		const receiptIds: (string | undefined)[] = [];
		const sent = flushFollowUpBatches(
			[{ id: 1 }, { id: 2 }, { id: 3 }],
			prepare,
			(batch) => {
				batches.push(ids(batch));
				const batchReceiptIds = batch.items.map((_, index) => `r${index}`);
				receiptIds.push(...batchReceiptIds);
				return batchReceiptIds;
			},
			(item) => confirmed.push(item.entry.id),
			() => {},
		);

		expect(sent).toBe(3);
		expect(batches).toEqual([[1, 2, 3]]);
		expect(confirmed).toEqual([1, 2, 3]);
		expect(receiptIds).toEqual(["r0", "r1", "r2"]);
	});

	test("a single-entry batch body is the entry body unchanged", () => {
		let content = "";
		flushFollowUpBatches(
			[{ id: 1 }],
			prepare,
			(batch) => {
				content = batch.content;
				return ["r0"];
			},
			() => {},
			() => {},
		);
		expect(content).toBe("body-1");
	});

	test("applies the compose function to the batch body", () => {
		let content = "";
		flushFollowUpBatches(
			[{ id: 1 }, { id: 2 }],
			prepare,
			(batch) => {
				content = batch.content;
				return ["r0", "r1"];
			},
			() => {},
			() => {},
			(bodies) => `<batch count="${bodies.length}">${bodies.join("|")}</batch>`,
		);
		expect(content).toBe('<batch count="2">body-1|body-2</batch>');
	});

	test("the first batch starts a turn while idle; later batches queue behind it", () => {
		let busy = false;
		const started: number[] = [];
		const queued: number[] = [];
		const total = FOLLOW_UP_BATCH_MAX_ENTRIES + 2;
		flushFollowUpBatches(
			Array.from({ length: total }, (_, index) => ({ id: index + 1 })),
			prepare,
			(batch) => {
				if (busy) queued.push(...ids(batch));
				else {
					started.push(...ids(batch));
					busy = true;
				}
				return batch.items.map(() => "r");
			},
			() => {},
			() => {},
		);
		expect(started).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(queued).toEqual([9, 10]);
	});

	test("a failed batch leaves that batch and later batches unconfirmed", () => {
		const confirmed: number[] = [];
		const failures: number[] = [];
		let calls = 0;
		const total = FOLLOW_UP_BATCH_MAX_ENTRIES + 2;
		const sent = flushFollowUpBatches(
			Array.from({ length: total }, (_, index) => ({ id: index + 1 })),
			prepare,
			(batch) => {
				calls++;
				if (calls === 1) throw new Error("boom");
				return batch.items.map(() => "r");
			},
			(item) => confirmed.push(item.entry.id),
			(item) => failures.push(item.entry.id),
		);
		expect(sent).toBe(0);
		expect(confirmed).toEqual([]);
		// Only the first batch's items report the failure; the second batch is
		// never attempted.
		expect(failures).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(calls).toBe(1);
	});

	test("a prepare failure stops before the failing entry and leaves the rest pending", () => {
		const sentIds: number[] = [];
		const failed: number[] = [];
		const sent = flushFollowUpBatches(
			[{ id: 1 }, { id: 2 }, { id: 3 }],
			(entry) => {
				if (entry.id === 2) throw new Error("prepare boom");
				return prepare(entry);
			},
			(batch) => {
				sentIds.push(...ids(batch));
				return batch.items.map(() => "r");
			},
			() => {},
			(item) => failed.push(item.entry.id),
		);
		expect(sent).toBe(1);
		expect(sentIds).toEqual([1]);
		expect(failed).toEqual([2]);
	});

	test("an unbound send path drops the whole batch without confirming", () => {
		const confirmed: number[] = [];
		const failed: number[] = [];
		const sent = flushFollowUpBatches(
			[{ id: 1 }, { id: 2 }],
			prepare,
			() => undefined,
			(item) => confirmed.push(item.entry.id),
			(item) => failed.push(item.entry.id),
		);
		expect(sent).toBe(0);
		expect(confirmed).toEqual([]);
		expect(failed).toEqual([1, 2]);
	});
});

describe("planFollowUpBatches", () => {
	test("groups by entry count and byte size", () => {
		const prepared = [1, 2, 3, 4].map((id) => ({
			entry: { id },
			content: "x".repeat(10),
			details: id,
		}));
		const batches = planFollowUpBatches(prepared, 8, 25);
		expect(batches.map((batch) => batch.items.length)).toEqual([2, 2]);
		expect(batches[0].content).toBe("xxxxxxxxxx\nxxxxxxxxxx");
		expect(batches[0].details).toEqual([1, 2]);
	});

	test("applies the compose function to each batch body", () => {
		const prepared = [1, 2, 3, 4].map((id) => ({
			entry: { id },
			content: "x".repeat(10),
			details: id,
		}));
		const batches = planFollowUpBatches(prepared, 8, 1000, (bodies) => `<b>${bodies.length}</b>`);
		expect(batches).toHaveLength(1);
		expect(batches[0].content).toBe("<b>4</b>");
	});

	test("returns no batches for no prepared entries", () => {
		expect(planFollowUpBatches([])).toEqual([]);
	});
});
