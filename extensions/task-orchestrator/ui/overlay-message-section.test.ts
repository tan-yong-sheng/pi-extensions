import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { PeerInbox, PeerInboundRecord } from "../peer/service.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import { messageBodyRows, messageCounts, messageDocRows, messagePaneRows, messageRows, messageSectionTitle, messageStamp, MESSAGE_OUTBOX_ROW_CAP, pendingMessageRows, type PeerMessages } from "./message-section.ts";
import { MessagePane } from "./message-pane.ts";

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

function listInspector(messages: () => PeerMessages, height = 40, empty = false): any {
	const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => height, { peerMessages: messages });
	clearInterval(inspector.timer);
	inspector.loading = false;
	inspector.tasks = empty ? [] : [task(1), task(2)];
	inspector.selected = 0;
	return inspector;
}

function renderList(messages: () => PeerMessages, height = 40, empty = false): string {
	return (listInspector(messages, height, empty).render(100) as string[]).join("\n");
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
		instanceId: "inst-alpha",
		summary: "please rerun the suite",
		text: "please rerun the suite\n\nfull body here",
		receivedAt: 1_700_000_000_000,
		state: "accepted",
		...overrides,
	};
}

function inboxWith(history: PeerInboundRecord[], pending: { count: number; rows: PeerInbox["pending"]["rows"] } = { count: 0, rows: [] }): PeerInbox {
	return {
		self: { name: "alpha", instanceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
		pending,
		admission: { senders: 0, seen: 0, outboundBudget: 0 },
		recent: [],
		notifies: [],
		history,
	};
}

const messages = (inbound: PeerInboundRecord[] = [], outbound: PeerOutboundRow[] = []): PeerMessages => ({
	inbox: inboxWith(inbound),
	outbox: outbound,
});

/** A queue the service capped for display: the count is the truth, the rows
 * are only what fits. */
const queued = (count: number, rows = 2): PeerMessages => ({
	inbox: inboxWith([], {
		count,
		rows: Array.from({ length: rows }, (_, index) => ({
			messageId: `q-${index}`,
			from: { name: "beta", ref: "a1b2", instanceId: "inst-beta" },
			summary: `queued ${index}`,
			text: `queued ${index}`,
			createdAt: 1_700_000_000_000 + index,
			held: false, busy: false,
		})),
	}),
	outbox: [],
});

describe("message-section rows", () => {
	test("pending inbound rows report held, busy or plain queue state", () => {
		const pendingRow = (messageId: string, held: boolean, busy: boolean) => ({
			messageId,
			from: { name: "beta", ref: "a1b2", instanceId: "inst-beta" },
			summary: messageId,
			text: messageId,
			createdAt: 1_700_000_000_000,
			held,
			busy,
		});
		const rows = pendingMessageRows({
			inbox: inboxWith([], {
				count: 3,
				rows: [
					pendingRow("m-held", true, false),
					pendingRow("m-busy", false, true),
					pendingRow("m-plain", false, false),
				],
			}),
			outbox: [],
		});
		expect(rows.map((row) => row.state)).toEqual(["held", "busy", "queued"]);
	});

	test("messageDocRows is empty when there are no messages", () => {
		expect(messageDocRows(messageRows(messages()), 80, theme)).toEqual([]);
	});

	test("the section header reports the row count and the queue's true pending length", () => {
		// The service hands out at most a few pending rows for display while
		// `pending.count` can reach 50. Counting rows would hide the backlog.
		const title = messageSectionTitle(queued(30, 2), 80, theme);
		expect(title).toContain("Messages (2)");
		expect(title).toContain("30 pending");
	});

	test("messageDocRows draws one row per message with the cursor pointer on the named row", () => {
		const msgs = messages([inboundRecord()], [outboxRow({ createdAt: 1_700_000_100_000, updatedAt: 1_700_000_100_000 })]);
		const rows = messageDocRows(messageRows(msgs), 120, theme);
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.kind)).toEqual(["message", "message"]);
		// Newest first: the later outbound row is on top.
		expect(rows.map((row) => row.messageId)).toEqual(["out:row-1", "in:inst-alpha:msg-1"]);
		expect(rows[0]!.text).toContain("→");
		expect(rows[0]!.text).toContain("please rerun the suite");
		const cursorId = rows[1]!.id;
		const marked = messageDocRows(messageRows(msgs), 120, theme, cursorId);
		expect(marked[0]!.text).not.toContain("❯");
		expect(marked[1]!.text).toContain("❯");
	});

	test("messageRows merges inbound history and outbox newest-first", () => {
		const rows = messageRows(messages(
			[inboundRecord({ messageId: "old-in", receivedAt: 1_700_000_000_000 })],
			[outboxRow({ id: "new-out", createdAt: 1_700_000_100_000, updatedAt: 1_700_000_100_000 })],
		));
		expect(rows.map((row) => row.id)).toEqual(["out:new-out", "in:inst-alpha:old-in"]);
		expect(rows[0]!.direction).toBe("out");
		expect(rows[1]!.direction).toBe("in");
		expect(rows[1]!.peer).toBe("beta [a1b2]");
	});

	test("messageRows orders newest-first by date and time, not by time of day alone", () => {
		const day = 24 * 60 * 60 * 1000;
		const rows = messageRows(messages(
			[
				inboundRecord({ messageId: "yesterday", receivedAt: 1_700_000_000_000 }),
				inboundRecord({ messageId: "today", receivedAt: 1_700_000_000_000 + day }),
			],
			[outboxRow({ id: "tomorrow", createdAt: 1_700_000_000_000 + 2 * day })],
		));
		expect(rows.map((row) => row.id)).toEqual(["out:tomorrow", "in:inst-alpha:today", "in:inst-alpha:yesterday"]);
		// The stamp carries the date too, so a row from another day is not
		// mistaken for one that happened earlier today.
		const stamp = messageStamp(1_700_000_000_000);
		expect(stamp).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
	});

	test("messagePaneRows prints the full date and time on every row", () => {
		const rows = messagePaneRows(messages([inboundRecord({ receivedAt: 1_700_000_000_000 })]), null, 120, theme);
		expect(rows[0]).toContain(messageStamp(1_700_000_000_000));
	});

	test("messageRows returns every inbound message so counts stay true and the reader can scroll to the oldest", () => {
		const inbound = Array.from({ length: 30 }, (_, index) => inboundRecord({ messageId: `m${index}`, receivedAt: index }));
		// Nothing is capped away: the document scrolls, so all 30 rows - and
		// the true count - survive.
		expect(messageRows(messages(inbound))).toHaveLength(30);
		expect(messageSectionTitle(messages(inbound), 80, theme)).toContain("Messages (30)");
	});

	test("the durable outbox renders a bounded window, newest first, and the count still reports every row", () => {
		const outbound = Array.from({ length: 80 }, (_, index) =>
			outboxRow({ id: `row-${index}`, state: "sent", createdAt: 1_700_000_000_000 + index, updatedAt: 1_700_000_000_000 + index }),
		);
		const rows = messageRows(messages([], outbound));
		// The window is bounded, so a render never materializes the whole
		// durable outbox - that is what made rendering slow as it grew.
		expect(rows.length).toBe(MESSAGE_OUTBOX_ROW_CAP);
		expect(rows[0]!.id).toBe("out:row-79");
		expect(rows.at(-1)!.id).toBe("out:row-30");
	});

	test("a pending outbound row survives the outbox window", () => {
		const outbound = Array.from({ length: 80 }, (_, index) =>
			outboxRow({ id: `row-${index}`, state: "sent", createdAt: 1_700_000_000_000 + index, updatedAt: 1_700_000_000_000 + index }),
		);
		outbound.push(outboxRow({ id: "row-pending", state: "pending", createdAt: 1_600_000_000_000, updatedAt: 1_600_000_000_000 }));
		const rows = messageRows(messages([], outbound));
		expect(rows.some((row) => row.id === "out:row-pending")).toBe(true);
	});

	test("messageRows keeps senders apart when messageIds collide", () => {
		const rows = messageRows(messages([
			inboundRecord({ messageId: "same", instanceId: "inst-a", from: { name: "alpha", ref: "c3d4" }, receivedAt: 1_700_000_000_001 }),
			inboundRecord({ messageId: "same", instanceId: "inst-b", from: { name: "beta", ref: "a1b2" }, receivedAt: 1_700_000_000_002 }),
		]));
		expect(rows).toHaveLength(2);
		expect(new Set(rows.map((row) => row.id)).size).toBe(2);
	});

	test("a pending outbound row stays reachable behind newer inbound traffic", () => {
		const inbound = Array.from({ length: 25 }, (_, index) => inboundRecord({ messageId: `m${index}`, receivedAt: 1_700_000_100_000 + index }));
		const outbound = [outboxRow({ id: "row-old", createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 })];
		const rows = messageRows(messages(inbound, outbound));
		expect(rows.some((row) => row.id === "out:row-old")).toBe(true);
		expect(messageSectionTitle(messages(inbound, outbound), 80, theme)).toContain("1 pending");
	});

	test("messagePaneRows marks the selected row and shows peer + summary", () => {
		const rows = messagePaneRows(messages([inboundRecord()]), "in:inst-alpha:msg-1", 80, theme);
		expect(rows[0]).toContain("❯");
		expect(rows[0]).toContain("beta [a1b2]");
		expect(rows[0]).toContain("please rerun the suite");
	});

	test("messageBodyRows renders the selected message body", () => {
		const rows = messageBodyRows(messageRows(messages([inboundRecord()]))[0]!, 80, theme);
		const text = rows.join("\n");
		expect(text).toContain("full body here");
	});

	test("message body text cannot smuggle terminal escapes or control chars", () => {
		const record = inboundRecord({ text: "safe \x1b[31mred\x1b[0m \x07bell\r\nnext line" });
		const rows = messageBodyRows(messageRows(messages([record]))[0]!, 80, theme);
		const text = rows.join("\n");
		expect(text).not.toContain("\x1b");
		expect(text).not.toContain("\x07");
		expect(text).not.toContain("\r");
		expect(text).toContain("safe red");
		expect(text).toContain("next line");
	});

	test("messageBodyRows wraps long lines instead of truncating them", () => {
		const record = inboundRecord({ text: `start ${"word ".repeat(30)}end` });
		const rows = messageBodyRows(messageRows(messages([record]))[0]!, 40, theme);
		const text = rows.join("\n");
		expect(rows.length).toBeGreaterThan(3);
		expect(text).not.toContain("…");
		expect(text).toContain("start");
		expect(text).toContain("end");
	});

	test("styled rows never exceed the width once ANSI bytes are added", () => {
		// A theme that wraps every styled span in real ANSI escapes, like the
		// terminal theme does - slicing the string would cut visible text.
		const ansiTheme: any = new Proxy({}, {
			get: (_target, prop) => (prop === "bold"
				? (text: string) => `\x1b[1m${text}\x1b[0m`
				: (_color: string, text?: string) => `\x1b[31m${text ?? ""}\x1b[0m`),
		});
		const docRows = messageDocRows(messageRows(messages([inboundRecord()])), 40, ansiTheme);
		for (const row of docRows) expect(visibleWidth(row.text)).toBeLessThanOrEqual(40);
		expect(visibleWidth(messageSectionTitle(messages([inboundRecord()]), 40, ansiTheme))).toBeLessThanOrEqual(40);
	});
});

describe("message pane selection", () => {
	test("a new arrival does not replace the body the pane opened on", () => {
		let current = messages([inboundRecord({ messageId: "first", receivedAt: 1_700_000_000_001 })]);
		const pane = new MessagePane(() => current);
		const first = pane.selected();
		expect(first?.id).toBe("in:inst-alpha:first");
		// A newer message lands while the pane is open.
		current = messages([
			inboundRecord({ messageId: "newer", receivedAt: 1_700_000_000_002 }),
			inboundRecord({ messageId: "first", receivedAt: 1_700_000_000_001 }),
		]);
		expect(pane.selected()?.id).toBe(first?.id);
	});

	test("the pane shows the row the cursor selected, even when a newer one exists", () => {
		const current = messages([
			inboundRecord({ messageId: "newer", receivedAt: 1_700_000_000_002 }),
			inboundRecord({ messageId: "older", receivedAt: 1_700_000_000_001 }),
		]);
		const pane = new MessagePane(() => current);
		pane.selectedId = "in:inst-alpha:older";
		expect(pane.selected()?.id).toBe("in:inst-alpha:older");
	});
});

describe("inspector integration", () => {
	test("the list shows a Messages header followed by one row per message", () => {
		const output = renderList(() => messages([inboundRecord()], [outboxRow()]));
		expect(output).toContain("Messages (2)");
		expect(output).toContain("1 pending");
		// The old design rendered "waiting (n)" / "outbox (n)" buckets.
		expect(output).not.toContain("waiting (");
		expect(output).not.toContain("outbox (");
		// The Messages section renders below the task list, so it comes last.
		expect(output.indexOf("Messages (2)")).toBeGreaterThan(output.indexOf("#2"));
		// One blank row separates the section from the one above it.
		const contentLines = output.split("\n").map((line) => line.replace(/^[╭╮│╰╯]/, "").replace(/[╭╮│╰╯]$/, ""));
		const messagesIndex = contentLines.findIndex((line) => line.includes("Messages (2)"));
		expect(contentLines[messagesIndex - 1]?.trim()).toBe("");
	});

	test("the empty list lands the cursor on the first Messages row", () => {
		// With no tasks the message rows are the only actionable rows, so the
		// cursor starts there and Enter opens the pane. The outbound row is
		// newer, so it is the first row.
		const newer = outboxRow({ createdAt: 1_700_000_100_000, updatedAt: 1_700_000_100_000 });
		const inspector = listInspector(() => messages([inboundRecord()], [newer]), 20, true);
		inspector.render(100);
		expect(inspector.messages.focused).toBe(true);
		expect(inspector.messages.selectedId).toBe("out:row-1");
	});

	test("the Messages section is reachable by scrolling to the end", () => {
		const inspector = listInspector(() => messages([inboundRecord()], [outboxRow()]), 13);
		inspector.render(100);
		inspector.handleInput("\x1b[F");
		const output = (inspector.render(100) as string[]).join("\n");
		expect(output).toContain("Messages (2)");
		expect(output).toContain("please rerun the suite");
	});

	test("Enter on a message row opens the pane with that message's body", () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, {
			peerMessages: () => messages([inboundRecord()], [outboxRow()]),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task(1), task(2)];
		inspector.selected = 0;
		// Down past both tasks lands on the first message row (the section
		// header and the blank above it are not cursor stops).
		inspector.handleInput("s");
		inspector.handleInput("s");
		inspector.handleInput("\r");
		const output = (inspector.render(100) as string[]).join("\n");
		expect(output).toContain("please rerun the suite");
		expect(output).toContain("full body here");
	});

	test("messageCounts reports uncapped traffic while the section shows rendered rows", () => {
		// Settled outbox rows past the cap still count as traffic, even though
		// the document renders only the newest MESSAGE_OUTBOX_ROW_CAP of them.
		const outbound = Array.from({ length: MESSAGE_OUTBOX_ROW_CAP + 5 }, (_, index) =>
			outboxRow({ id: `row-${index}`, state: "sent", createdAt: 1_700_000_000_000 + index, updatedAt: 1_700_000_000_000 + index }),
		);
		const msgs = messages([inboundRecord()], outbound);
		expect(messageCounts(msgs).outbound).toBe(MESSAGE_OUTBOX_ROW_CAP + 5);
		expect(messageCounts(msgs).total).toBe(1 + MESSAGE_OUTBOX_ROW_CAP + 5);
		// The section header counts the rows on screen, not the traffic total.
		expect(messageRows(msgs).length).toBeLessThan(messageCounts(msgs).total);
		expect(messageSectionTitle(msgs, 80, theme)).toContain(`Messages (${messageRows(msgs).length})`);
	});

	test("left/right do not swap the open message pane for task details", () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, {
			peerMessages: () => messages([inboundRecord()], [outboxRow()]),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task(1), task(2)];
		inspector.selected = 0;
		inspector.render(100);
		// Two tasks, so two downs land on the first message row; Enter opens
		// the pane, then a/d must not walk the dependency chain.
		inspector.handleInput("s");
		inspector.handleInput("s");
		inspector.handleInput("\r");
		expect(inspector.messages.focused).toBe(true);
		expect(inspector.expanded).toBe(true);
		inspector.handleInput("a");
		expect(inspector.messages.focused).toBe(true);
		expect(inspector.expanded).toBe(true);
		inspector.handleInput("d");
		expect(inspector.messages.focused).toBe(true);
		expect(inspector.expanded).toBe(true);
	});

	test("page keys scroll the message body", () => {
		const long = Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n");
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 20, {
			peerMessages: () => messages([inboundRecord({ text: long })], []),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task(1)];
		inspector.selected = 0;
		inspector.render(100);
		// One task, so a single down lands on the message row; Enter opens the
		// pane, then pageDown must move the scroll instead of being eaten.
		// handleInput takes raw terminal bytes: pageDown is ESC[6~, home ESC[H.
		inspector.handleInput("s");
		inspector.handleInput("\r");
		inspector.render(100);
		inspector.handleInput("\x1b[6~");
		inspector.render(100);
		expect(inspector.detailsScroll).toBeGreaterThan(0);
		inspector.handleInput("\x1b[H");
		inspector.render(100);
		expect(inspector.detailsScroll).toBe(0);
	});
});
