// peer-replay.test.ts
//
// The outbox replay note and the best-effort flush that produces it.

import { describe, expect, test } from "bun:test";

import { flushPeerOutboxBestEffort, refusalWithReplay, replayedPeerNote } from "./peer-replay.ts";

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

	test("a long sweep is summarized so the answer keeps its budget", () => {
		const rows = Array.from({ length: 12 }, (_, i) => ({ row: { id: `row-${i}`, state: "delivered" } }));
		const note = replayedPeerNote(rows);
		expect(note).toBe(
			"Replayed 12 pending peer message(s): row-0 delivered, row-1 delivered, row-2 delivered, row-3 delivered, row-4 delivered, and 7 more. ",
		);
		expect(note.length).toBeLessThan(200);
	});
});

describe("refusalWithReplay", () => {
	test("the refusal comes first so truncation keeps the diagnosis", () => {
		const refusal = "send requires target. Accepted forms: ...";
		const note = replayedPeerNote(
			Array.from({ length: 12 }, (_, i) => ({ row: { id: `row-${i}`, state: "delivered" } })),
		);
		const combined = refusalWithReplay(refusal, note);
		expect(combined.startsWith(refusal)).toBe(true);
		expect(combined).toContain("send requires target");
		expect(combined).toContain("Replayed 12 pending peer message(s)");
	});

	test("no replay note leaves the refusal alone", () => {
		expect(refusalWithReplay("send requires message", "")).toBe("send requires message");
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
