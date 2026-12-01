import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FakeTaskBackend } from "../backend/task-backend.ts";
import { TaskInspector } from "./background-task-inspector.ts";
import type { PeerInbox, PeerInboundRecord } from "../peer/service.ts";
import type { PeerOutboundRow } from "../peer/peer-outbox.ts";
import { messageBodyRows, messagePaneRows, messageRows, messageSectionLines, messageStamp, MESSAGE_OUTBOX_ROW_CAP, type PeerMessages } from "./message-section.ts";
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

function renderList(messages: () => PeerMessages, height = 40, empty = false): string {
	const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => height, { peerMessages: messages });
	clearInterval(inspector.timer);
	inspector.loading = false;
	inspector.tasks = empty ? [] : [task(1), task(2)];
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
		self: { name: "alpha", ref: "c3d4", phase: "idle", inbound: "accept", latched: false, shuttingDown: false },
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
			from: { name: "beta", ref: "a1b2" },
			summary: `queued ${index}`,
			text: `queued ${index}`,
			createdAt: 1_700_000_000_000 + index,
			held: false,
		})),
	}),
	outbox: [],
});

describe("message-section rows", () => {
	test("messageSectionLines is empty when there are no messages", () => {
		expect(messageSectionLines(messages(), 6, 80, theme)).toEqual([]);
	});

	test("the pending count is the queue's true length, not the capped rows", () => {
		// The service hands out at most a few pending rows for display while
		// `pending.count` can reach 50. Counting rows would report 2 of 30.
		const text = messageSectionLines(queued(30, 2), 6, 80, theme).join("\n");
		expect(text).toContain("30 pending");
		expect(text).toContain("28 more pending");
	});

	test("queued traffic is pending, not settled", () => {
		// History is settled; the admission queue is not. Mixing them up would
		// make a backed-up peer look like it had been answered.
		const text = messageSectionLines({
			inbox: inboxWith([inboundRecord()], {
				count: 4,
				rows: [{ messageId: "q-1", from: { name: "beta", ref: "a1b2" }, summary: "queued", text: "queued", createdAt: 1_700_000_000_500, held: false }],
			}),
			outbox: [],
		}, 6, 80, theme).join("\n");
		expect(text).toContain("4 pending");
		expect(text).toContain("1 settled");
	});

	test("messageSectionLines lists the pending row and counts the settled one", () => {
		const lines = messageSectionLines(messages(
			[inboundRecord()],
			[outboxRow()],
		), 6, 80, theme);
		const text = lines.join("\n");
		expect(text).toContain("Messages");
		expect(text).toContain("1 pending");
		expect(text).toContain("1 settled");
		// The pending outbound row is the one body line.
		expect(text).toContain("please rerun the suite");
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

	test("messageRows returns every inbound message so counts stay true and the pane can scroll to the oldest", () => {
		const inbound = Array.from({ length: 30 }, (_, index) => inboundRecord({ messageId: `m${index}`, receivedAt: index }));
		// Nothing is capped away: the pane windows the body and the reader
		// scrolls, so all 30 rows - and the true count - survive.
		expect(messageRows(messages(inbound))).toHaveLength(30);
		expect(messageSectionLines(messages(inbound), 6, 80, theme).join("\n")).toContain("30 settled");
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
		// The count still reports the true traffic.
		// Unsettled sends count on the pending side; only 5 render, the rest are
		// trailed.
		const lines = messageSectionLines(messages([], outbound), 8, 80, theme).join("\n");
		expect(lines).toContain("80 pending");
		expect(lines).toContain("75 more pending");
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
		expect(messageSectionLines(messages(inbound, outbound), 8, 80, theme).join("\n")).toContain("1 pending · 25 settled");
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
		const pane = messagePaneRows(messages([inboundRecord()]), "in:inst-alpha:msg-1", 40, ansiTheme);
		for (const row of pane) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
		const section = messageSectionLines(messages([inboundRecord()]), 6, 40, ansiTheme);
		for (const line of section) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
	});
});

describe("message pane selection", () => {
	test("Enter falls through so the inspector can close the pane", () => {
		const pane = new MessagePane(() => messages([inboundRecord()]));
		// The inspector's Messages toggle listens for return/enter; the pane
		// must not swallow the key.
		expect(pane.handleKey("\r")).toEqual({ handled: false, changed: false });
	});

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

	test("move() steps from the pinned row, not from the top", () => {
		let current = messages([inboundRecord({ messageId: "first", receivedAt: 1_700_000_000_001 })]);
		const pane = new MessagePane(() => current);
		expect(pane.selected()?.id).toBe("in:inst-alpha:first");
		// Two newer arrivals push the pinned row to the bottom.
		current = messages([
			inboundRecord({ messageId: "third", receivedAt: 1_700_000_000_003 }),
			inboundRecord({ messageId: "second", receivedAt: 1_700_000_000_002 }),
			inboundRecord({ messageId: "first", receivedAt: 1_700_000_000_001 }),
		]);
		// One step up from the pinned row lands on "second" - not a jump to
		// the newest row, which is what an undefined selection would do.
		expect(pane.move(-1)).toBe(true);
		expect(pane.selected()?.id).toBe("in:inst-alpha:second");
	});
});

describe("inspector integration", () => {
	test("the list shows a single Messages row, not per-message rows", () => {
		const output = renderList(() => messages([inboundRecord()], [outboxRow()]));
		expect(output).toContain("1 pending");
		expect(output).toContain("1 settled");
		// The old design rendered "waiting (n)" / "outbox (n)" buckets.
		expect(output).not.toContain("waiting (");
		expect(output).not.toContain("outbox (");
		// The Messages row renders below the task list, so it comes last.
		expect(output.indexOf("1 pending")).toBeGreaterThan(output.indexOf("#2"));
		const contentLines = output.split("\n").map((line) => line.replace(/^[╭╮│╰╯]/, "").replace(/[╭╮│╰╯]$/, ""));
		const messagesIndex = contentLines.findIndex((line) => line.includes("1 pending"));
		expect(contentLines[messagesIndex - 1]?.trim()).toBe("");
	});

	test("the empty list keeps Messages visible without a separator on a short budget", () => {
		const output = renderList(() => messages([inboundRecord()], [outboxRow()]), 6, true);
		expect(output).toContain("No tasks in the current session.");
		expect(output).not.toContain("pending");
	});

	test("the Messages section survives a budget that leaves exactly the reserve", () => {
		// The separator above the section costs a row. Counting it inside the
		// section budget left the section one row short, and a section with
		// fewer than two rows renders nothing at all.
		const output = renderList(() => messages([inboundRecord()], [outboxRow()]), 13);
		expect(output).toContain("Messages");
		expect(output).toContain("1 pending");
	});

	test("Enter on the Messages row opens the pane with the message body", () => {
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 40, {
			peerMessages: () => messages([inboundRecord()], [outboxRow()]),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task(1), task(2)];
		inspector.selected = 0;
		// The Messages row renders below the task list, so it is the last
		// row in selection order: down past both tasks lands on it.
		inspector.handleInput("s");
		inspector.handleInput("s");
		inspector.handleInput("\r");
		const output = (inspector.render(100) as string[]).join("\n");
		expect(output).toContain("1 pending");
		expect(output).toContain("beta [a1b2]");
		expect(output).toContain("full body here");
	});

	test("page keys scroll the message pane instead of being swallowed", () => {
		const records = Array.from({ length: 40 }, (_, index) => inboundRecord({ messageId: `msg-${index}`, text: `body ${index}` }));
		const inspector: any = new TaskInspector(theme, () => {}, new FakeTaskBackend([]), () => {}, undefined, () => 20, {
			peerMessages: () => messages(records, []),
		});
		clearInterval(inspector.timer);
		inspector.loading = false;
		inspector.tasks = [task(1)];
		inspector.selected = 0;
		inspector.render(100);
		// One task, so a single down lands on the Messages row; Enter opens
		// the pane, then pageDown must move the scroll instead of being eaten.
		// handleInput takes raw terminal bytes: pageDown is ESC[6~, home ESC[H.
		inspector.handleInput("s");
		inspector.handleInput("\r");
		inspector.render(100);
		inspector.handleInput("\x1b[6~");
		inspector.render(100);
		expect(inspector.messages.scroll).toBeGreaterThan(0);
		inspector.handleInput("\x1b[H");
		inspector.render(100);
		expect(inspector.messages.scroll).toBe(0);
	});
});
