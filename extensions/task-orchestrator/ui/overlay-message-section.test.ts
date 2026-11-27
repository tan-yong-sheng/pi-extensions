import { describe, expect, test } from "bun:test";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { PeerInbox, PeerInboundRecord } from "../peer/service.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import { messageBodyRows, messagePaneRows, messageRows, messageSectionRow, type PeerMessages } from "./message-section.ts";

/** Identity theme: `fg(color, text)` returns text, `bold(text)` returns text. */
const theme: any = new Proxy({}, { get: (_target, prop) => (prop === "bold" ? (text: string) => text : (_color: string, text?: string) => text ?? "") });

const task = (id: number) => ({
	id,
	group: "g",
	status: { Running: {} },
	label: "pi-session:s;completion:follow-up",
	command: "echo hi",
	path: "/tmp",
	created_at: new Date().toISOString(),
});

function renderList(messages: () => PeerMessages): string {
	const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, { peerMessages: messages });
	clearInterval(inspector.timer);
	inspector.loading = false;
	inspector.tasks = [task(1), task(2)];
	inspector.selected = 0;
	return (inspector.render(100) as string[]).join("\n");
}

function outboxRow(overrides: Partial<PeerOutboundRow> = {}): PeerOutboundRow {
	return {
		id: "row-1",
		target: "beta",
		message: "please rerun the suite",
		summary: "please rerun the suite",
		state: "pending",
		attempts: 2,
		auto: true,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...overrides,
	};
}

function inboundRecord(overrides: Partial<PeerInboundRecord> = {}): PeerInboundRecord {
	return {
		messageId: "msg-1",
		from: { name: "beta", ref: "a1b2" },
		summary: "please rerun the suite",
		text: "please rerun the suite\n\nfull body here",
		receivedAt: 1_700_000_000_000,
		state: "accepted",
		...overrides,
	};
}

function inboxWith(history: PeerInboundRecord[]): PeerInbox {
	return {
		self: { name: "alpha", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
		pending: { count: 0, rows: [] },
		admission: { senders: 0, seen: 0, outboundBudget: 0 },
		recent: [],
		history,
	};
}

const messages = (inbound: PeerInboundRecord[] = [], outbound: PeerOutboundRow[] = []): PeerMessages => ({
	inbox: inboxWith(inbound),
	outbox: outbound,
});

describe("message-section rows", () => {
	test("messageSectionRow is empty when there are no messages", () => {
		expect(messageSectionRow(messages(), 80, theme)).toBe("");
	});

	test("messageSectionRow shows counts and the newest event", () => {
		const row = messageSectionRow(messages(
			[inboundRecord()],
			[outboxRow()],
		), 80, theme);
		expect(row).toContain("Messages (2)");
		expect(row).toContain("1 in");
		expect(row).toContain("1 out");
	});

	test("messageRows merges inbound history and outbox newest-first", () => {
		const rows = messageRows(messages(
			[inboundRecord({ messageId: "old-in", receivedAt: 1_700_000_000_000 })],
			[outboxRow({ id: "new-out", createdAt: 1_700_000_100_000, updatedAt: 1_700_000_100_000 })],
		));
		expect(rows.map((row) => row.id)).toEqual(["out:new-out", "in:old-in"]);
		expect(rows[0]!.direction).toBe("out");
		expect(rows[1]!.direction).toBe("in");
		expect(rows[1]!.peer).toBe("beta [a1b2]");
	});

	test("messageRows caps the pane at MESSAGE_PANE_ROW_CAP", () => {
		const inbound = Array.from({ length: 30 }, (_, index) => inboundRecord({ messageId: `m${index}`, receivedAt: index }));
		expect(messageRows(messages(inbound))).toHaveLength(20);
	});

	test("messagePaneRows marks the selected row and shows peer + summary", () => {
		const rows = messagePaneRows(messages([inboundRecord()]), "in:msg-1", 80, theme);
		expect(rows[0]).toContain("❯");
		expect(rows[0]).toContain("beta [a1b2]");
		expect(rows[0]).toContain("please rerun the suite");
	});

	test("messageBodyRows renders the selected message body", () => {
		const rows = messageBodyRows(messageRows(messages([inboundRecord()]))[0]!, 80, theme);
		const text = rows.join("\n");
		expect(text).toContain("full body here");
	});
});

describe("inspector integration", () => {
	test("the list shows a single Messages row, not per-message rows", () => {
		const output = renderList(() => messages([inboundRecord()], [outboxRow()]));
		expect(output).toContain("Messages (2)");
		// The old design rendered "waiting (n)" / "outbox (n)" buckets.
		expect(output).not.toContain("waiting (");
		expect(output).not.toContain("outbox (");
	});

	test("Enter on the Messages row opens the pane with the message body", () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, {
			peerMessages: () => messages([inboundRecord()], [outboxRow()]),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task(1), task(2)];
		inspector.selected = 0;
		// Move up onto the Messages row (index 0 of the extended selection).
		inspector.handleInput("w");
		inspector.handleInput("\r");
		const output = (inspector.render(100) as string[]).join("\n");
		expect(output).toContain("Messages (2)");
		expect(output).toContain("beta [a1b2]");
		expect(output).toContain("full body here");
	});
});
