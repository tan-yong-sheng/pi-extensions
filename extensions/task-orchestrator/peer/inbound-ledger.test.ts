// peer/inbound-ledger.test.ts
//
// The ledger is the receiver-side half of at-least-once peer delivery: it
// must survive a reload, never reset an attempt count on a duplicate note,
// and only drop a record the host explicitly declares undeliverable.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
	INBOUND_MAX_AGE_MS,
	INBOUND_MAX_ATTEMPTS,
	createInboundLedger,
	inboundLedgerPath,
	sweepExpiredLedgers,
	type NewInboundRecord,
} from "./inbound-ledger.ts";

const dirs: string[] = [];

function tmpDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "inbound-ledger-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function record(messageId: string, overrides: Partial<NewInboundRecord> = {}): NewInboundRecord {
	return {
		messageId,
		customType: "peer-message",
		content: `content-${messageId}`,
		display: true,
		details: { messageId },
		sentAt: 1000,
		...overrides,
	};
}

function ledgerIn(dir: string, sessionId = "session-1", now?: () => number) {
	return createInboundLedger({ path: inboundLedgerPath(dir, sessionId), sessionId, now });
}

// Quarantine backups are uniquely named (<path>.corrupt-<pid>-<uuid>).
function corruptBackups(path: string): string[] {
	const dir = dirname(path);
	const prefix = `${path.split("/").pop()}.corrupt-`;
	return readdirSync(dir)
		.filter((name) => name.startsWith(prefix))
		.map((name) => join(dir, name));
}

describe("inboundLedgerPath", () => {
	test("is stable per session and distinct across sessions", () => {
		const dir = tmpDir();
		const a = inboundLedgerPath(dir, "session-1");
		expect(inboundLedgerPath(dir, "session-1")).toBe(a);
		expect(inboundLedgerPath(dir, "session-2")).not.toBe(a);
		// The session id is sanitized and hashed, so the file name carries
		// neither raw session text nor a collision between similar ids.
		expect(a).toContain(join("peer-inbound"));
		expect(inboundLedgerPath(dir, "session/../x")).not.toBe(a);
	});
});

describe("note and inflight", () => {
	test("lists noted records oldest first", () => {
		let t = 1000;
		const ledger = ledgerIn(tmpDir(), "session-1", () => t);
		ledger.note(record("b"));
		t += 10;
		ledger.note(record("a"));
		expect(ledger.inflight().map((r) => r.messageId)).toEqual(["b", "a"]);
	});

	test("a duplicate note keeps the attempt count", () => {
		const ledger = ledgerIn(tmpDir());
		expect(ledger.note(record("m1"))).toBe(true);
		ledger.recordAttempt("m1");
		ledger.recordAttempt("m1");
		expect(ledger.note(record("m1"))).toBe(false);
		const [only] = ledger.inflight();
		expect(only.attempts).toBe(2);
	});

	test("a note after a drop reopens the record", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		expect(ledger.inflight()).toEqual([]);
		expect(ledger.note(record("m1"))).toBe(false);
		expect(ledger.inflight().map((r) => r.messageId)).toEqual(["m1"]);
	});

	test("a note after an exhausted drop restarts the retry budget", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		for (let i = 0; i < INBOUND_MAX_ATTEMPTS; i++) ledger.recordAttempt("m1");
		ledger.markDropped("m1", "attempts_exhausted");
		// A sender retry of the same message id must be deliverable again.
		expect(ledger.note(record("m1"))).toBe(false);
		const [only] = ledger.inflight();
		expect(only.attempts).toBe(0);
	});

	test("a note after a drop refreshes the stored payload", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1", { content: "stale" }));
		ledger.markDropped("m1", "attempts_exhausted");
		// The retry carries the sender's current payload.
		ledger.note(record("m1", { content: "fresh" }));
		const [only] = ledger.inflight();
		expect(only.content).toBe("fresh");
	});

	test("remove deletes a stored record", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		ledger.remove("m1");
		expect(ledger.inflight()).toEqual([]);
		expect(ledger.dropped()).toEqual([]);
	});

	test("a note with details that lack the messageId is rejected", () => {
		const ledger = ledgerIn(tmpDir());
		expect(() =>
			ledger.note(record("m1", { details: { other: "x" } })),
		).toThrow(/matching messageId/);
		expect(ledger.inflight()).toEqual([]);
	});

	test("a duplicate note refreshes the stored payload", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1", { content: "stale" }));
		ledger.note(record("m1", { content: "fresh" }));
		const [only] = ledger.inflight();
		expect(only.content).toBe("fresh");
	});
});

describe("confirm", () => {
	test("removes only the confirmed ids and returns them", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		ledger.note(record("m2"));
		const removed = ledger.confirm(new Set(["m1", "unknown"]));
		expect(removed).toEqual(["m1"]);
		expect(ledger.inflight().map((r) => r.messageId)).toEqual(["m2"]);
	});

	test("never removes a dropped record", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		expect(ledger.confirm(new Set(["m1"]))).toEqual([]);
		expect(ledger.dropped().map((r) => r.messageId)).toEqual(["m1"]);
	});
});

describe("attempts and drop", () => {
	test("recordAttempt counts up to the cap the host enforces", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		for (let i = 0; i < INBOUND_MAX_ATTEMPTS; i++) ledger.recordAttempt("m1");
		expect(ledger.inflight()[0].attempts).toBe(INBOUND_MAX_ATTEMPTS);
	});

	test("markDropped records the reason", () => {
		const ledger = ledgerIn(tmpDir());
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		const [dropped] = ledger.dropped();
		expect(dropped.state).toBe("dropped");
		expect(dropped.dropReason).toBe("attempts_exhausted");
	});
});

describe("persistence", () => {
	test("survives a reload with attempts intact", () => {
		const dir = tmpDir();
		const first = ledgerIn(dir);
		first.note(record("m1"));
		first.recordAttempt("m1");

		const second = ledgerIn(dir);
		const [only] = second.inflight();
		expect(only.messageId).toBe("m1");
		expect(only.attempts).toBe(1);
		expect(only.content).toBe("content-m1");
	});

	test("a different session id does not see the records", () => {
		const dir = tmpDir();
		ledgerIn(dir, "session-1").note(record("m1"));
		expect(ledgerIn(dir, "session-2").inflight()).toEqual([]);
	});

	test("a corrupt file is moved aside instead of being overwritten", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "not json");
		const errors: string[] = [];
		const ledger = createInboundLedger({
			path,
			sessionId: "session-1",
			onPersistError: (error) => errors.push(error.message),
		});
		expect(ledger.inflight()).toEqual([]);
		expect(errors.some((m) => m.includes("unreadable"))).toBe(true);
		// The unreadable content is preserved for inspection.
		expect(corruptBackups(path)).toHaveLength(1);
		expect(readFileSync(corruptBackups(path)[0]!, "utf8")).toBe("not json");
		// The original is gone, so a reload does not quarantine it again.
		expect(existsSync(path)).toBe(false);
	});

	test("a file with an invalid record is moved aside, not silently dropped", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				sessionId: "session-1",
				records: [{ messageId: "m1" }],
			}),
		);
		const errors: string[] = [];
		const ledger = createInboundLedger({
			path,
			sessionId: "session-1",
			onPersistError: (error) => errors.push(error.message),
		});
		expect(ledger.inflight()).toEqual([]);
		expect(errors.some((m) => m.includes("unreadable"))).toBe(true);
		// The row that failed validation is preserved for inspection, and
		// the original is gone so the next write cannot erase it silently.
		expect(corruptBackups(path)).toHaveLength(1);
		expect(existsSync(path)).toBe(false);
	});

	test("an unreadable ledger file blocks writes instead of being overwritten", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		mkdirSync(dirname(path), { recursive: true });
		// A directory where the file is expected: readFileSync fails with
		// EISDIR for any uid, so this holds under root in CI too.
		mkdirSync(path);
		const errors: string[] = [];
		const ledger = createInboundLedger({
			path,
			sessionId: "session-1",
			onPersistError: (error) => errors.push(error.message),
		});
		expect(errors.length).toBeGreaterThan(0);
		expect(() => ledger.note(record("m1"))).toThrow();
		// The unreadable path is left untouched: no rename over it.
		expect(existsSync(path)).toBe(true);
	});

	test("a failed write leaves no record behind", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		// A plain file where the ledger directory is expected: the write fails.
		writeFileSync(dirname(path), "x");
		const ledger = createInboundLedger({ path, sessionId: "session-1" });
		expect(() => ledger.note(record("m1"))).toThrow();
		// The in-memory state was rolled back, so a retry persists it again
		// instead of taking the early return for an existing record.
		expect(ledger.inflight()).toEqual([]);
	});

	test("a retry after a failed write persists the record", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		writeFileSync(dirname(path), "x");
		const ledger = createInboundLedger({ path, sessionId: "session-1" });
		expect(() => ledger.note(record("m1"))).toThrow();
		// The way out of the blocked path is a fresh instance (a /reload
		// creates one): the instance that saw an unreadable file keeps
		// refusing to write so it cannot overwrite records it never read.
		rmSync(dirname(path), { force: true });
		expect(() => ledger.note(record("m1"))).toThrow();
		ledgerIn(dir).note(record("m1"));
		expect(ledgerIn(dir).inflight().map((r) => r.messageId)).toEqual(["m1"]);
	});

	test("a dropped record missing its terminal fields is not loaded", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				sessionId: "session-1",
				records: [
					{
						messageId: "m1",
						customType: "peer-message",
						content: "content-m1",
						display: true,
						sentAt: 1000,
						attempts: 3,
						lastAttemptAt: 1000,
						notedAt: 1000,
						state: "dropped",
						// droppedAt and dropReason missing: the row is malformed.
					},
				],
			}),
		);
		const ledger = ledgerIn(dir, "session-1");
		expect(ledger.inflight()).toEqual([]);
		expect(ledger.dropped()).toEqual([]);
	});

	test("the file is removed once nothing is left", () => {
		const dir = tmpDir();
		const path = inboundLedgerPath(dir, "session-1");
		const ledger = ledgerIn(dir);
		ledger.note(record("m1"));
		ledger.confirm(new Set(["m1"]));
		expect(() => readFileSync(path)).toThrow();
	});
});

describe("expire and reclaim", () => {
	test("expires an inflight record as a visible terminal outcome", () => {
		let t = 1_000_000;
		const ledger = ledgerIn(tmpDir(), "session-1", () => t);
		ledger.note(record("old"));
		t += INBOUND_MAX_AGE_MS + 1;
		ledger.note(record("new"));
		const result = ledger.expireInflight();
		expect(result.expired).toEqual(["old"]);
		// The expired message is not deleted: it is a terminal state the host
		// can report, so an undelivered peer message is never silently lost.
		expect(ledger.inflight().map((r) => r.messageId)).toEqual(["new"]);
		expect(ledger.dropped().map((r) => r.messageId)).toEqual(["old"]);
		expect(ledger.dropped()[0]!.dropReason).toBe("expired");
	});

	test("keeps an inflight record that reached the transcript", () => {
		let t = 1_000_000;
		const ledger = ledgerIn(tmpDir(), "session-1", () => t);
		ledger.note(record("m1"));
		t += INBOUND_MAX_AGE_MS + 1;
		const result = ledger.expireInflight(INBOUND_MAX_AGE_MS, undefined, new Set(["m1"]));
		expect(result.expired).toEqual([]);
		expect(ledger.inflight().map((r) => r.messageId)).toEqual(["m1"]);
	});

	test("removes a dropped record once it has been dropped for the max age", () => {
		let t = 1_000_000;
		const dir = tmpDir();
		const ledger = ledgerIn(dir, "session-1", () => t);
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		t += INBOUND_MAX_AGE_MS + 1;
		expect(ledger.reclaimDropped()).toBe(1);
		expect(ledger.dropped()).toEqual([]);
	});

	test("a retry of a dropped message restarts its age clock", () => {
		let t = 1_000_000;
		const ledger = ledgerIn(tmpDir(), "session-1", () => t);
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		t += INBOUND_MAX_AGE_MS + 1;
		// The sender retries the same message: it is inflight again.
		ledger.note(record("m1"));
		const result = ledger.expireInflight();
		expect(result.expired).toEqual([]);
		expect(ledger.inflight().map((r) => r.messageId)).toEqual(["m1"]);
	});
});

describe("sweepExpiredLedgers", () => {
	test("keeps a file with an inflight record however old it is", () => {
		const dir = tmpDir();
		const ledger = ledgerIn(dir, "session-1", () => 1_000_000);
		// An inflight record is the only copy of an undelivered message:
		// the owner's reconcile is the only place that can turn it into a
		// visible expired-undelivered outcome, so a startup sweep must not
		// delete it before that happens.
		ledger.note(record("m1"));
		const later = 1_000_000 + INBOUND_MAX_AGE_MS + 1;
		const removed = sweepExpiredLedgers(dir, INBOUND_MAX_AGE_MS, later);
		expect(removed).toEqual([]);
		expect(existsSync(inboundLedgerPath(dir, "session-1"))).toBe(true);
	});

	test("keeps a file mixing terminal and inflight records", () => {
		const dir = tmpDir();
		const ledger = ledgerIn(dir, "session-1", () => 1_000_000);
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		ledger.note(record("m2"));
		const later = 1_000_000 + INBOUND_MAX_AGE_MS + 1;
		const removed = sweepExpiredLedgers(dir, INBOUND_MAX_AGE_MS, later);
		expect(removed).toEqual([]);
		expect(existsSync(inboundLedgerPath(dir, "session-1"))).toBe(true);
	});

	test("keeps a file whose newest record is within the retention age", () => {
		const dir = tmpDir();
		const ledger = ledgerIn(dir, "session-1", () => 1_000_000);
		ledger.note(record("m1"));
		const later = 1_000_000 + INBOUND_MAX_AGE_MS - 1;
		const removed = sweepExpiredLedgers(dir, INBOUND_MAX_AGE_MS, later);
		expect(removed).toEqual([]);
		expect(existsSync(inboundLedgerPath(dir, "session-1"))).toBe(true);
	});

	test("removes a file whose records are all terminal and aged", () => {
		const dir = tmpDir();
		const ledger = ledgerIn(dir, "session-1", () => 1_000_000);
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		const later = 1_000_000 + INBOUND_MAX_AGE_MS + 1;
		const removed = sweepExpiredLedgers(dir, INBOUND_MAX_AGE_MS, later);
		expect(removed).toHaveLength(1);
		expect(existsSync(inboundLedgerPath(dir, "session-1"))).toBe(false);
	});

	test("never removes the excluded path", () => {
		const dir = tmpDir();
		const ledger = ledgerIn(dir, "session-1", () => 1_000_000);
		ledger.note(record("m1"));
		ledger.markDropped("m1", "attempts_exhausted");
		const later = 1_000_000 + INBOUND_MAX_AGE_MS + 1;
		const removed = sweepExpiredLedgers(
			dir,
			INBOUND_MAX_AGE_MS,
			later,
			inboundLedgerPath(dir, "session-1"),
		);
		expect(removed).toEqual([]);
		expect(existsSync(inboundLedgerPath(dir, "session-1"))).toBe(true);
	});
});
