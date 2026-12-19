import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PeerOutboundRow } from "./peer-outbox.ts";
import type { PublicPeer } from "./protocol.ts";
import type { PeerInbox } from "./service.ts";
import {
	formatInboxRows,
	formatOutboxRows,
	outboxRows,
	peerInboxRows,
	peerInboxText,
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
				{ messageId: "m-1", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "hello from beta", text: "hello from beta", createdAt: 1_700_000_000_000, held: false, busy: false },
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

function peer(overrides: Partial<PublicPeer> = {}): PublicPeer {
	return {
		version: 2,
		protocol: 2,
		id: "peer-1",
		instanceId: "inst-beta",
		name: "beta",
		cwd: "/work",
		pid: 4242,
		startedAt: 1,
		updatedAt: 2,
		status: "idle",
		inbound: "accept",
		socketPath: "/tmp/peer.sock",
		ref: "def456",
		...overrides,
	};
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

	test("a peer working inside my directory is marked relevant", () => {
		const rows = peerInboxRows(
			snapshot(),
			[peer({ intent: { label: "editing", paths: ["/work/app.ts"], at: 1 } })],
			"/work",
		);
		expect(rows[0].relevance).toBe("relevant");
	});

	test("a peer working elsewhere is marked unrelated", () => {
		const rows = peerInboxRows(
			snapshot(),
			[peer({ intent: { label: "editing", paths: ["/other/app.ts"], at: 1 } })],
			"/work",
		);
		expect(rows[0].relevance).toBe("unrelated");
	});

	test("a peer on one of my files is marked direct, ahead of relevant", () => {
		// Both senders are inside /work, so the directory comparison alone
		// could not tell them apart. My own paths can.
		const sender = (paths: string[]) => [peer({ intent: { label: "editing", paths, at: 1 } })];
		expect(peerInboxRows(snapshot(), sender(["/work/app.ts"]), "/work", ["/work/app.ts"])[0].relevance).toBe(
			"direct",
		);
		expect(peerInboxRows(snapshot(), sender(["/work/other.ts"]), "/work", ["/work/app.ts"])[0].relevance).toBe(
			"relevant",
		);
	});

	test("without my own paths the mark falls back to the directory comparison", () => {
		expect(peerInboxRows(snapshot(), [peer({ intent: { label: "editing", paths: ["/work/app.ts"], at: 1 } })], "/work", [])[0].relevance).toBe(
			"relevant",
		);
	});

	test("a peer that published nothing gets no marker, because nothing is known", () => {
		const rows = peerInboxRows(snapshot(), [peer()], "/work");
		expect(rows[0].relevance).toBeUndefined();
	});

	test("a peer that published only a label gets no marker", () => {
		// A label says what the peer is doing, not where. Without a path
		// there is nothing to compare, and "unrelated" would be a guess.
		const rows = peerInboxRows(
			snapshot(),
			[peer({ intent: { label: "thinking about it", at: 1 } })],
			"/work",
		);
		expect(rows[0].relevance).toBeUndefined();
	});

	test("a sender that is not a live peer gets no marker", () => {
		const rows = peerInboxRows(snapshot(), [peer({ instanceId: "someone-else" })], "/work");
		expect(rows[0].relevance).toBeUndefined();
	});

	test("the marker never reorders the inbox: the queue is still newest first", () => {
		const older: UnifiedInboxRow = {
			transport: "peer",
			id: "p-old",
			from: "beta",
			text: "older but relevant",
			at: Date.UTC(2024, 0, 1, 10, 0, 0),
			relevance: "relevant",
		};
		const newer: UnifiedInboxRow = {
			transport: "peer",
			id: "p-new",
			from: "gamma",
			text: "newer but unrelated",
			at: Date.UTC(2024, 0, 1, 11, 0, 0),
			relevance: "unrelated",
		};
		const lines = formatInboxRows([older, newer]).split("\n");
		expect(lines[0]).toContain("newer but unrelated");
		expect(lines[1]).toContain("older but relevant");
	});

	test("the marker rides on the row as a tag, and an unmarked row has none", () => {
		const lines = formatInboxRows([
			{ transport: "peer", id: "p", from: "beta", text: "hi", at: 1, relevance: "relevant" },
			{ transport: "peer", id: "q", from: "gamma", text: "ho", at: 2 },
		]).split("\n");
		expect(lines[0]).toBe("peer      00:00:00  from gamma  ho");
		expect(lines[1]).toBe("peer      00:00:00  from beta [relevant]  hi");
	});

	test("the peer-only inbox text carries the marker too", () => {
		const text = peerInboxText(
			snapshot(),
			[peer({ intent: { label: "editing", paths: ["/work/app.ts"], at: 1 } })],
			"/work",
		);
		expect(text).toContain("[relevant]");
	});

	test("a busy-held pending row says it waits for the turn to end", () => {
		const text = peerInboxText(
			snapshot({
				rows: [
					{ messageId: "m-busy", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "busy note", text: "busy note body", createdAt: 1_700_000_000_000, held: false, busy: true },
					{ messageId: "m-held", from: { name: "gamma", ref: "fedcba", instanceId: "inst-gamma" }, summary: "held note", text: "held note body", createdAt: 1_700_000_000_001, held: true, busy: false },
				],
				count: 2,
			}),
			[],
			"/work",
		);
		expect(text).toContain("(queued: receiver busy, delivers when its turn ends)");
		expect(text).toContain("(held: latched, delivers on next turn or peer action=resume)");
		// Each explanation is attached to its own row, not just present
		// somewhere in the output.
		const lines = text.split("\n");
		const busyLine = lines.find((line) => line.includes("busy note"));
		const heldLine = lines.find((line) => line.includes("held note"));
		expect(busyLine).toContain("(queued: receiver busy, delivers when its turn ends)");
		expect(heldLine).toContain("(held: latched, delivers on next turn or peer action=resume)");
		// A held or busy row shows its full text under the summary line.
		expect(text).toContain("busy note body");
		expect(text).toContain("held note body");
	});

	test("a long busy body is bounded so the rows after it stay readable", () => {
		const long = "x".repeat(50_000);
		const text = peerInboxText(
			snapshot({
				rows: [
					{ messageId: "m-long", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "long note", text: long, createdAt: 1_700_000_000_000, held: false, busy: true },
					{ messageId: "m-after", from: { name: "gamma", ref: "fedcba", instanceId: "inst-gamma" }, summary: "after note", text: "after body", createdAt: 1_700_000_000_001, held: false, busy: true },
				],
				count: 2,
			}),
			[],
			"/work",
		);
		// The first body is cut, with a marker that says so.
		expect(text).toContain("pending body truncated");
		// The cut is real: no run of body characters past the 2000-char
		// bound survives, so the marker is not printed next to the whole
		// 50k body.
		expect(text).not.toContain("x".repeat(2001));
		// The row after the long one is still printed.
		expect(text).toContain("after body");
	});

	test("the line cap and the character cap report separately", () => {
		// 25 lines of 200 chars: over both the 20-line cap and the 2000-char
		// cap. The character-truncation marker must not be counted as a
		// message line, and the line notice must still print.
		const body = Array.from({ length: 25 }, () => "y".repeat(200)).join("\n");
		const text = peerInboxText(
			snapshot({
				rows: [
					{ messageId: "m-both", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "both caps", text: body, createdAt: 1_700_000_000_000, held: false, busy: true },
				],
				count: 1,
			}),
			[],
			"/work",
		);
		expect(text).toContain("pending body truncated");
		expect(text).toContain("[5 more lines]");
	});

	test("a held or busy row's text is stripped of terminal escapes", () => {
		const text = peerInboxText(
			snapshot({
				rows: [
					{ messageId: "m-ansi", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "ansi note", text: "\u001b[31mred\u001b[0m\u001b]8;;http://evil\u001b\\click\u001b]8;;\u001b\\", createdAt: 1_700_000_000_000, held: false, busy: true },
				],
				count: 1,
			}),
			[],
			"/work",
		);
		expect(text).toContain("redclick");
		expect(text).not.toContain("\u001b");
	});

	test("a row's summary is stripped of terminal escapes too", () => {
		const text = peerInboxText(
			snapshot({
				rows: [
					{ messageId: "m-sum", from: { name: "beta", ref: "def456", instanceId: "inst-beta" }, summary: "\u001b[31mred\u001b[0m summary", text: "body", createdAt: 1_700_000_000_000, held: false, busy: true },
				],
				count: 1,
			}),
			[],
			"/work",
		);
		expect(text).toContain("red summary");
		expect(text).not.toContain("\u001b");
	});

	test("formatOutboxRows carries target, status, attempts and last error", () => {
		expect(formatOutboxRows(outboxRows([row()]))).toBe("peer  beta  pending  attempts=2  busy: peer is running");
	});
});
