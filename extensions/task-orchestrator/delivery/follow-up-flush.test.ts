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
		const confirmed: { id: number; receiptId: string | undefined }[] = [];
		const sent = flushFollowUpBatches(
			[{ id: 1 }, { id: 2 }, { id: 3 }],
			prepare,
			(batch) => {
				batches.push(ids(batch));
				return batch.items.map((item) => `r${item.entry.id}`);
			},
			(item, receiptId) => confirmed.push({ id: item.entry.id, receiptId }),
			() => {},
		);

		expect(sent).toBe(3);
		expect(batches).toEqual([[1, 2, 3]]);
		expect(confirmed).toEqual([
			{ id: 1, receiptId: "r1" },
			{ id: 2, receiptId: "r2" },
			{ id: 3, receiptId: "r3" },
		]);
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

	test("a throwing confirm is reported through onError and later items still confirm", () => {
		const confirmed: number[] = [];
		const failed: { id: number; message: string }[] = [];
		const sent = flushFollowUpBatches(
			[{ id: 1 }, { id: 2 }, { id: 3 }],
			prepare,
			(batch) => batch.items.map((item) => `r${item.entry.id}`),
			(item) => {
				if (item.entry.id === 1) throw new Error("confirm boom");
				confirmed.push(item.entry.id);
			},
			(item, error) => failed.push({ id: item.entry.id, message: String(error) }),
		);
		expect(sent).toBe(2);
		expect(confirmed).toEqual([2, 3]);
		expect(failed).toEqual([{ id: 1, message: "Error: confirm boom" }]);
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

	test("measures the composed body in UTF-8 bytes, not UTF-16 units", () => {
		// Four-byte characters: 3 of them are 12 UTF-8 bytes but only 3
		// UTF-16 code units, so a code-unit cap would over-count them.
		const prepared = [1, 2, 3].map((id) => ({
			entry: { id },
			content: "😀",
			details: id,
		}));
		const batches = planFollowUpBatches(prepared, 8, 9, (bodies) => bodies.join("|"));
		expect(batches.map((batch) => batch.items.length)).toEqual([2, 1]);
	});

	test("counts the composed wrapper and separators toward the byte cap", () => {
		const prepared = [1, 2].map((id) => ({
			entry: { id },
			content: "abcde",
			details: id,
		}));
		const batches = planFollowUpBatches(prepared, 8, 12, (bodies) => `<b>${bodies.join("|")}</b>`);
		// Two bodies compose to "<b>abcde|abcde</b>" = 15 bytes > 12, so the
		// entries must not share a batch even though each body is only 5.
		expect(batches.map((batch) => batch.items.length)).toEqual([1, 1]);
	});

	test("keeps a single oversized entry in its own batch", () => {
		const prepared = [1, 2].map((id) => ({
			entry: { id },
			content: "x".repeat(50),
			details: id,
		}));
		const batches = planFollowUpBatches(prepared, 8, 10);
		expect(batches.map((batch) => batch.items.length)).toEqual([1, 1]);
	});
});
