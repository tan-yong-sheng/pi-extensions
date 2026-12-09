// peer-replay.test.ts
//
// The outbox replay note and the best-effort flush that produces it.

import { describe, expect, test } from "bun:test";

import { flushPeerOutboxBestEffort, replayedPeerNote } from "./peer-replay.ts";

describe("replayedPeerNote", () => {
	test("no replayed rows gives no note", () => {
		expect(replayedPeerNote([])).toBe("");
	});

	test("replayed rows are listed with their state", () => {
		const note = replayedPeerNote([
			{ row: { id: "row-1", state: "delivered" } },
			{ row: { id: "row-2", state: "refused" } },
		]);
		expect(note).toBe("Replayed 2 pending peer message(s): row-1 delivered, row-2 refused. ");
	});
});

describe("flushPeerOutboxBestEffort", () => {
	test("a refused call still replays due rows and reports them", async () => {
		const seen: (string | undefined)[] = [];
		const note = await flushPeerOutboxBestEffort(async (id) => {
			seen.push(id);
			return [{ row: { id: "row-1", state: "delivered" } }];
		}, "row-9");
		expect(seen).toEqual(["row-9"]);
		expect(note).toBe("Replayed 1 pending peer message(s): row-1 delivered. ");
	});

	test("a blank id flushes everything", async () => {
		const seen: (string | undefined)[] = [];
		await flushPeerOutboxBestEffort(async (id) => {
			seen.push(id);
			return [];
		}, "   ");
		expect(seen).toEqual([undefined]);
	});

	test("a flush failure is reported in one line, not thrown", async () => {
		const note = await flushPeerOutboxBestEffort(async () => {
			throw new Error("outbox not\n running");
		}, "");
		expect(note).toBe("Peer outbox replay failed (outbox not running). ");
	});

	test("a non-Error throw still names something", async () => {
		const note = await flushPeerOutboxBestEffort(async () => {
			throw "boom";
		}, "");
		expect(note).toBe("Peer outbox replay failed (boom). ");
	});
});
