import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { inboxSummary, readInboxState } from "./inbox-state.ts";

// The Details pane's Inbox row. These tests pin the two things a reader
// depends on: that PENDING messages carry their TEXT (a count cannot say
// whether the queued correction is the one they sent), and that a missing
// or empty inbox produces NO row rather than a misleading one.

function makeInbox(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-state-"));
	fs.mkdirSync(path.join(dir, "steer"), { recursive: true });
	fs.mkdirSync(path.join(dir, "follow-up"), { recursive: true });
	fs.mkdirSync(path.join(dir, "consumed", "steer"), { recursive: true });
	fs.mkdirSync(path.join(dir, "consumed", "follow-up"), { recursive: true });
	return dir;
}

function writeRequest(dir: string, lane: string, name: string, body: unknown): void {
	fs.writeFileSync(path.join(dir, lane, name), JSON.stringify(body), "utf8");
}

describe("readInboxState", () => {
	test("an undefined inbox path means no inbox at all", () => {
		expect(readInboxState(undefined)).toBeUndefined();
	});

	test("a missing directory means no inbox, not a crash", () => {
		expect(readInboxState(path.join(os.tmpdir(), "does-not-exist-xyz"))).toBeUndefined();
	});

	test("pending steer and follow-up messages are read with their text", () => {
		const dir = makeInbox();
		writeRequest(dir, "steer", "a.json", { kind: "steer", id: "r1", timestamp: 10, message: "stop doing X" });
		writeRequest(dir, "follow-up", "b.json", { kind: "follow-up", id: "r2", timestamp: 20, message: "then do Y" });

		const state = readInboxState(dir)!;
		expect(state.pending.length).toBe(2);
		expect(state.pending[0]!.kind).toBe("steer");
		expect(state.pending[0]!.message).toBe("stop doing X");
		expect(state.pending[1]!.kind).toBe("follow-up");
		expect(state.pending[1]!.message).toBe("then do Y");
	});

	test("pending messages are ordered oldest first", () => {
		const dir = makeInbox();
		writeRequest(dir, "steer", "later.json", { kind: "steer", id: "r2", timestamp: 200, message: "later" });
		writeRequest(dir, "steer", "earlier.json", { kind: "steer", id: "r1", timestamp: 100, message: "earlier" });

		const state = readInboxState(dir)!;
		expect(state.pending.map((m) => m.message)).toEqual(["earlier", "later"]);
	});

	test("consumed requests count as delivered, not as pending", () => {
		const dir = makeInbox();
		writeRequest(dir, "steer", "a.json", { kind: "steer", id: "r1", timestamp: 10, message: "old" });
		fs.renameSync(
			path.join(dir, "steer", "a.json"),
			path.join(dir, "consumed", "steer", "a.json"),
		);

		const state = readInboxState(dir)!;
		expect(state.pending.length).toBe(0);
		expect(state.delivered).toBe(1);
	});

	test("a CLOSED marker is reported", () => {
		const dir = makeInbox();
		expect(readInboxState(dir)!.closed).toBe(false);
		fs.writeFileSync(path.join(dir, "CLOSED"), "", "utf8");
		expect(readInboxState(dir)!.closed).toBe(true);
	});

	test("a malformed request file does not crash the read", () => {
		const dir = makeInbox();
		fs.writeFileSync(path.join(dir, "steer", "bad.json"), "{not json", "utf8");
		expect(() => readInboxState(dir)).not.toThrow();
	});
});

describe("inboxSummary", () => {
	test("an idle inbox produces no summary, so no row is rendered", () => {
		const dir = makeInbox();
		expect(inboxSummary(readInboxState(dir))).toBeUndefined();
	});

	test("an undefined state produces no summary", () => {
		expect(inboxSummary(undefined)).toBeUndefined();
	});

	test("a pending message is summarized WITH ITS TEXT", () => {
		const dir = makeInbox();
		writeRequest(dir, "steer", "a.json", { kind: "steer", id: "r1", timestamp: 10, message: "stop doing X" });
		const summary = inboxSummary(readInboxState(dir))!;
		expect(summary).toContain("1 pending");
		expect(summary).toContain("stop doing X");
		expect(summary).toContain("steer");
	});

	test("the delivered count is reported so 'never arrived' is distinguishable", () => {
		const dir = makeInbox();
		fs.writeFileSync(path.join(dir, "consumed", "steer", "a.json"), "{}", "utf8");
		const summary = inboxSummary(readInboxState(dir))!;
		expect(summary).toContain("1 delivered");
	});

	test("whitespace in a message is collapsed so the row stays one line", () => {
		const dir = makeInbox();
		writeRequest(dir, "steer", "a.json", { kind: "steer", id: "r1", timestamp: 10, message: "a\n\n  b" });
		const summary = inboxSummary(readInboxState(dir))!;
		expect(summary).toContain('"a b"');
	});

	test("a long message is previewed, not shown in full", () => {
		// The Details pane shares its vertical budget with the log, so a
		// full-length message must not eat the rows the reader came for.
		const dir = makeInbox();
		const long = "x".repeat(400);
		writeRequest(dir, "steer", "a.json", { kind: "steer", id: "r1", timestamp: 10, message: long });
		const summary = inboxSummary(readInboxState(dir))!;
		expect(summary).toContain("…");
		expect(summary).not.toContain(long);
		expect(summary.length).toBeLessThan(200);
	});

	test("a short message is shown in full, with no ellipsis", () => {
		const dir = makeInbox();
		writeRequest(dir, "steer", "a.json", { kind: "steer", id: "r1", timestamp: 10, message: "short one" });
		const summary = inboxSummary(readInboxState(dir))!;
		expect(summary).toContain('"short one"');
		expect(summary).not.toContain("…");
	});
});
