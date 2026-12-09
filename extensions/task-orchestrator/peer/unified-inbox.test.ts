import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PeerOutboundRow } from "./peer-outbox.ts";
import type { PeerInbox } from "./service.ts";
import {
	formatInboxRows,
	formatOutboxRows,
	outboxRows,
	peerInboxRows,
	selectTransport,
	subagentInboxRows,
	type UnifiedInboxRow,
} from "./unified-inbox.ts";

function snapshot(overrides: Partial<PeerInbox["pending"]> = {}): PeerInbox {
	return {
		self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "abc123", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
		pending: {
			count: 1,
			rows: [
				{ messageId: "m-1", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "hello from beta", text: "hello from beta", createdAt: 1_700_000_000_000, held: false },
			],
			...overrides,
		},
		admission: { senders: 1, seen: 1, outboundBudget: 10 },
		recent: [],
		notifies: [],
		history: [],
	};
}

function row(overrides: Partial<PeerOutboundRow> = {}): PeerOutboundRow {
	return {
		id: "row-1",
		target: "beta",
		message: "the message body",
		state: "pending",
		attempts: 2,
		auto: true,
		lastError: "busy: peer is running",
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function inboxDir(requests: Array<{ kind: "steer" | "follow-up"; id: string; message: string }>): string {
	const dir = mkdtempSync(join(tmpdir(), "unified-inbox-"));
	for (const request of requests) {
		const lane = join(dir, request.kind);
		mkdirSync(lane, { recursive: true });
		// Same payload the subagent tool writes: the lane name and the payload's
		// own `kind` must agree or the reader rejects the file.
		writeFileSync(
			join(lane, `0-${request.id}.json`),
			JSON.stringify({ kind: request.kind, id: request.id, message: request.message, timestamp: 1_700_000_000_000 }),
		);
	}
	return dir;
}

describe("unified inbox facade", () => {
	test("peer pending rows become transport-tagged inbox rows", () => {
		const rows = peerInboxRows(snapshot());
		expect(rows).toEqual([
			{ transport: "peer", id: "m-1", from: "beta", text: "hello from beta", at: 1_700_000_000_000 },
		]);
	});

	test("subagent lanes are read from each task's inbox dir and tagged", () => {
		const dir = inboxDir([{ kind: "steer", id: "s-1", message: "change direction" }]);
		const rows = subagentInboxRows([
			{ taskId: 7, label: "scout", dir },
			{ taskId: 8, dir: undefined },
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			transport: "subagent",
			id: "s-1",
			from: "task 7 (scout)",
			text: "change direction",
			taskId: 7,
			kind: "steer",
		});
	});

	test("outbox rows keep the storage values verbatim", () => {
		expect(outboxRows([row()])).toEqual([
			{
				transport: "peer",
				id: "row-1",
				target: "beta",
				status: "pending",
				attempts: 2,
				lastError: "busy: peer is running",
				createdAt: 1_700_000_000_000,
			},
		]);
	});

	test("selectTransport filters by tag and all keeps order", () => {
		const rows: UnifiedInboxRow[] = [
			{ transport: "peer", id: "p", from: "beta", text: "one", at: 1 },
			{ transport: "subagent", id: "s", from: "task 1", text: "two", at: 2 },
		];
		expect(selectTransport(rows, "peer").map((r) => r.id)).toEqual(["p"]);
		expect(selectTransport(rows, "subagent").map((r) => r.id)).toEqual(["s"]);
		expect(selectTransport(rows, "all").map((r) => r.id)).toEqual(["p", "s"]);
	});

	test("formatInboxRows names the transport and sorts newest first", () => {
		const text = formatInboxRows([
			{ transport: "peer", id: "p", from: "beta", text: "older", at: Date.UTC(2024, 0, 1, 10, 0, 0) },
			{
				transport: "subagent",
				id: "s",
				from: "task 3",
				text: "newer",
				at: Date.UTC(2024, 0, 1, 11, 0, 0),
				kind: "follow-up",
			},
		]);
		const lines = text.split("\n");
		expect(lines[0]).toBe("subagent  11:00:00  from task 3  follow-up  newer");
		expect(lines[1]).toBe("peer      10:00:00  from beta  older");
	});

	test("an empty inbox says so instead of rendering nothing", () => {
		expect(formatInboxRows([])).toBe("Inbox is empty.");
		expect(formatOutboxRows([])).toBe("Outbox is empty.");
	});

	test("formatOutboxRows carries target, status, attempts and last error", () => {
		expect(formatOutboxRows(outboxRows([row()]))).toBe("peer  beta  pending  attempts=2  busy: peer is running");
	});
});
