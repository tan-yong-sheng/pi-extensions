import { describe, expect, test } from "bun:test";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { PeerInbox } from "../peer/service.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import type { PeerMessages } from "./message-section.ts";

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

function inboxWith(rows: PeerInbox["pending"]["rows"]): PeerInbox {
	return {
		self: { name: "alpha", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
		pending: { count: rows.length, rows },
		admission: { senders: 0, seen: 0, outboundBudget: 0 },
		recent: [],
		notifies: [],
		history: [],
	};
}

function waitingRow(id: string, summary = "please rerun the suite") {
	return { messageId: id, from: { name: "beta", ref: "a1b2" }, summary, createdAt: 1_700_000_000_000 };
}

describe("session-level Messages section", () => {
	test("lists waiting inbound and outbound rows beside the task list", () => {
		const text = renderList(() => ({
			inbox: inboxWith([waitingRow("msg-1"), waitingRow("msg-2", "second message")]),
			outbox: [
				outboxRow(),
				outboxRow({ id: "row-2", target: "gamma", state: "dropped", attempts: 0, lastError: "not_found: no live peer" }),
			],
		}));
		expect(text).toContain("Messages");
		expect(text).toContain("waiting (2)");
		expect(text).toContain("outbox (2)");
		expect(text).toContain("beta");
		expect(text).toContain("please rerun the suite");
		expect(text).toContain("2 attempts");
		expect(text).toContain("not_found: no live peer");
		expect(text).toContain("gamma");
	});

	test("caps each bucket at two rows", () => {
		const text = renderList(() => ({
			inbox: inboxWith([waitingRow("m1"), waitingRow("m2"), waitingRow("m3")]),
			outbox: [outboxRow({ id: "r1" }), outboxRow({ id: "r2", target: "gamma" }), outboxRow({ id: "r3", target: "delta" })],
		}));
		expect(text).toContain("waiting (3)");
		expect(text).toContain("outbox (3)");
		expect(text.match(/attempts/g)?.length ?? 0).toBeLessThanOrEqual(3);
	});

	test("an empty inbox and outbox renders nothing at all", () => {
		const text = renderList(() => ({}));
		expect(text).not.toContain("Messages");
		expect(text).toContain("#1");
	});

	test("the section renders with no tasks in the session", () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, {
			peerMessages: () => ({ outbox: [outboxRow()] }),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [];
		const text = (inspector.render(100) as string[]).join("\n");
		expect(text).toContain("Messages");
		expect(text).toContain("outbox (1)");
		expect(text).toContain("No tasks in the current session.");
	});
});
