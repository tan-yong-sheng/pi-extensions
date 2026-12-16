import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createInboundPeerDelivery,
	PEER_AUTHORITY,
	peerMessageCustom,
	type InboundCustomMessage,
	type PeerMessageDetails,
} from "./inbound-peer.ts";
import { inboundLedgerPath, createInboundLedger } from "./inbound-ledger.ts";

const dirs: string[] = [];
function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "inbound-peer-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function details(messageId: string, over: Partial<PeerMessageDetails> = {}): PeerMessageDetails {
	return {
		from: { name: "peer-a", id: "id-a", ref: "ref-a" },
		text: `hello ${messageId}`,
		summary: "hi",
		messageId,
		sentAt: 1000,
		...over,
	};
}

function transcriptEntry(messageId: string) {
	return {
		type: "custom_message",
		customType: "peer-message",
		details: { messageId },
	};
}

function sentLog() {
	const sent: { message: InboundCustomMessage; options: unknown }[] = [];
	return {
		sent,
		send: async (message: InboundCustomMessage, options: { triggerTurn: boolean; deliverAs: "followUp" }) => {
			sent.push({ message, options });
		},
	};
}

function delivery(agentDirPath: string, sessionId: string | null, send: ReturnType<typeof sentLog>["send"], extra = {}) {
	return createInboundPeerDelivery({
		agentDir: agentDirPath,
		sessionId,
		authority: "AUTHORITY",
		send,
		// Batching off by default, so the per-frame tests keep asserting the
		// per-frame behaviour. The batch tests ask for it explicitly.
		batchWindowMs: 0,
		...extra,
	});
}

describe("peerMessageCustom", () => {
	test("builds the peer message with authority and details", () => {
		const message = peerMessageCustom(details("m1"), "AUTHORITY");
		expect(message.customType).toBe("peer-message");
		expect(message.display).toBe(true);
		expect(message.content).toContain('Message from another Pi session "peer-a" (id-a, runtime ref-a)');
		expect(message.content).toContain("hello m1");
		expect(message.content).toContain("AUTHORITY");
		expect(message.details).toMatchObject({ messageId: "m1", text: "hello m1", summary: "hi" });
	});
});

describe("PEER_AUTHORITY", () => {
	test("says a message may be stale and must be checked against current state", () => {
		expect(PEER_AUTHORITY).toContain("may be stale");
		expect(PEER_AUTHORITY).toContain("check it against current state");
	});
	test("keeps the permission-laundering warning in the same paragraph", () => {
		expect(PEER_AUTHORITY).toContain("permission laundering");
		expect(PEER_AUTHORITY).toContain("Never edit permission settings");
		// One paragraph: no blank line or heading splits the two warnings.
		expect(PEER_AUTHORITY).not.toContain("\n");
	});
	test("peerMessageCustom appends it exactly once", () => {
		const message = peerMessageCustom(details("m1"), PEER_AUTHORITY);
		expect(message.content.split(PEER_AUTHORITY).length - 1).toBe(1);
	});
});

describe("submit", () => {
	test("sends with followUp+triggerTurn and records the message", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		await delivery(dir, "s1", send).submit(details("m1"));
		expect(sent).toHaveLength(1);
		expect(sent[0]!.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
		// A reload keeps the record: a fresh delivery over the same dir sees it.
		const { sent: sent2, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent2).toHaveLength(1);
		expect(sent2[0]!.message.details).toMatchObject({ messageId: "m1" });
	});

	test("does not record when send rejects", async () => {
		const dir = agentDir();
		const failing = async () => {
			throw new Error("boom");
		};
		await expect(delivery(dir, "s1", failing).submit(details("m1"))).rejects.toThrow("boom");
		const { sent, send } = sentLog();
		await delivery(dir, "s1", send).reconcile(() => []);
		expect(sent).toHaveLength(0);
	});

	test("a failed duplicate submit keeps the record stored by the first submit", async () => {
		const dir = agentDir();
		const { send: ok } = sentLog();
		await delivery(dir, "s1", ok).submit(details("m1"));
		const failing = async () => {
			throw new Error("boom");
		};
		// Same message id: the sender retried while the first copy is
		// still queued. The failure must not delete the durable record.
		await expect(delivery(dir, "s1", failing).submit(details("m1"))).rejects.toThrow("boom");
		const { sent, send } = sentLog();
		await delivery(dir, "s1", send).reconcile(() => []);
		expect(sent.map((s) => s.message.details)).toMatchObject([{ messageId: "m1" }]);
	});

	test("records the message before the send, so a crash after the queue accepted it is recoverable", async () => {
		const dir = agentDir();
		const path = inboundLedgerPath(dir, "s1");
		let recordedDuringSend = false;
		const send = async () => {
			// The queue accepted the message; the record must already exist.
			recordedDuringSend = existsSync(path);
		};
		await delivery(dir, "s1", send).submit(details("m1"));
		expect(recordedDuringSend).toBe(true);
		// A reload finds the record and can re-inject it.
		const { sent, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.message.details).toMatchObject({ messageId: "m1" });
	});

	test("null sessionId sends without recording", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		await delivery(dir, null, send).submit(details("m1"));
		expect(sent).toHaveLength(1);
		await delivery(dir, null, send).reconcile(() => []);
		expect(sent).toHaveLength(1);
	});

	test("a failed concurrent duplicate submit keeps the record while another send is running", async () => {
		const dir = agentDir();
		let calls = 0;
		const send = async () => {
			calls += 1;
			// First send rejects, second succeeds. Both submissions are
			// pending before either settles, so the failed one must not
			// delete the record the successful one relies on.
			if (calls === 1) throw new Error("boom");
		};
		const d = delivery(dir, "s1", send);
		const results = await Promise.allSettled([
			d.submit(details("m1")),
			d.submit(details("m1")),
		]);
		expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		const { sent, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent.map((s) => s.message.details)).toMatchObject([{ messageId: "m1" }]);
	});

	test("a ledger write failure rejects the submit instead of losing the message", async () => {
		const dir = agentDir();
		// A file where a directory is expected: the write cannot succeed.
		const blocked = join(dir, "blocked");
		writeFileSync(blocked, "x");
		const notes: string[] = [];
		const { sent, send } = sentLog();
		// The message must not be sent: the sender has to be able to retry.
		await expect(
			delivery(dir, "s1", send, {
				ledgerPath: join(blocked, "ledger.json"),
				notify: (t: string) => notes.push(t),
			}).submit(details("m1")),
		).rejects.toThrow();
		expect(sent).toHaveLength(0);
		expect(notes.filter((n) => n.includes("ledger write failed")).length).toBeGreaterThan(0);
	});

});

describe("ledger housekeeping", () => {
	test("a terminal ledger of an old session is removed at startup", async () => {
		const dir = agentDir();
		const { send } = sentLog();
		// An old session leaves a record behind that was given up on.
		await delivery(dir, "old-session", send).submit(details("m1"));
		const oldPath = inboundLedgerPath(dir, "old-session");
		expect(existsSync(oldPath)).toBe(true);
		const oldLedger = createInboundLedger({ path: oldPath, sessionId: "old-session" });
		oldLedger.markDropped("m1", "attempts_exhausted");
		// A new session starts long after the old record was noted.
		const later = Date.now() + 25 * 60 * 60 * 1000;
		delivery(dir, "new-session", send, { now: () => later });
		expect(existsSync(oldPath)).toBe(false);
	});

	test("a fresh ledger of another session survives the startup sweep", async () => {
		const dir = agentDir();
		const { send } = sentLog();
		await delivery(dir, "old-session", send).submit(details("m1"));
		const oldPath = inboundLedgerPath(dir, "old-session");
		delivery(dir, "new-session", send);
		// The sweep removes a file only when its newest record is older
		// than the retention age; a record submitted moments ago is safe
		// however late the sweep runs.
		expect(existsSync(oldPath)).toBe(true);
	});

	test("the current session ledger is never swept at startup", async () => {
		const dir = agentDir();
		const { send } = sentLog();
		await delivery(dir, "s1", send).submit(details("m1"));
		const path = inboundLedgerPath(dir, "s1");
		// The record is terminal and aged past the retention age, so only
		// the exclusion of the current session can keep the file alive.
		const ledger = createInboundLedger({ path, sessionId: "s1" });
		ledger.markDropped("m1", "attempts_exhausted");
		const later = Date.now() + 25 * 60 * 60 * 1000;
		delivery(dir, "s1", send, { now: () => later });
		expect(existsSync(path)).toBe(true);
	});

	test("a custom ledger path is excluded from the startup sweep", async () => {
		const dir = agentDir();
		const { send } = sentLog();
		const customPath = join(dir, "peer-inbound", "custom.json");
		await delivery(dir, "s1", send, { ledgerPath: customPath }).submit(details("m1"));
		const ledger = createInboundLedger({ path: customPath, sessionId: "s1" });
		ledger.markDropped("m1", "attempts_exhausted");
		const later = Date.now() + 25 * 60 * 60 * 1000;
		delivery(dir, "s1", send, { ledgerPath: customPath, now: () => later });
		expect(existsSync(customPath)).toBe(true);
	});
});

describe("reconcile", () => {
	test("confirms a message present in the transcript and never re-injects it", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send);
		await d.submit(details("m1"));
		sent.length = 0;
		await d.reconcile(() => [transcriptEntry("m1")]);
		expect(sent).toHaveLength(0);
		// Reload: nothing inflight, so a settle is a no-op.
		await delivery(dir, "s1", send).reconcile(() => []);
		expect(sent).toHaveLength(0);
	});

	test("a settle with no transcript entry does not re-inject a record this process queued", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send);
		await d.submit(details("m1"));
		sent.length = 0;
		await d.reconcile(() => []);
		expect(sent).toHaveLength(0);
	});

	test("a record loaded from disk is re-injected on a normal settle", async () => {
		const dir = agentDir();
		const { send } = sentLog();
		await delivery(dir, "s1", send).submit(details("m1"));
		// A reload: a fresh delivery instance over the same ledger. This
		// process never queued the message, so a normal settle must send it
		// again — the queue copy died with the previous process.
		const { sent, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent.map((s) => s.message.details)).toMatchObject([{ messageId: "m1" }]);
	});

	test("a record whose send is still pending is not re-injected", async () => {
		const dir = agentDir();
		const sent: InboundCustomMessage[] = [];
		let release!: () => void;
		const send = (message: InboundCustomMessage) => {
			sent.push(message);
			return new Promise<void>((resolve) => {
				release = resolve;
			});
		};
		const d = delivery(dir, "s1", send);
		const pending = d.submit(details("m1"));
		// The original queue operation is still in flight: reconcile must
		// not race it with a second send, on any settle.
		await d.reconcile(() => []);
		expect(sent).toHaveLength(1);
		release();
		await pending;
	});

	test("an aborted settle does not re-inject a record this process queued", async () => {
		const dir = agentDir();
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send);
		const original = details("m1");
		await d.submit(original);
		sent.length = 0;
		// The queue copy may have survived the abort — the extension cannot
		// see it — so reconcile must not send a second copy. Only a fresh
		// process (a /reload) has no queue copy and may re-inject.
		await d.reconcile(() => []);
		expect(sent).toHaveLength(0);
		const { sent: sent2, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent2).toHaveLength(1);
		expect(sent2[0]!.message).toEqual(peerMessageCustom(original, "AUTHORITY"));
		expect(sent2[0]!.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	});

	test("re-injection is capped at INBOUND_MAX_ATTEMPTS then dropped with a notify", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		const { sent, send } = sentLog();
		const notify = (t: string) => notes.push(t);
		await delivery(dir, "s1", send, { notify }).submit(details("m1"));
		sent.length = 0;
		// Each settle below runs in a fresh process (a /reload): the record
		// has no queue copy there, so it is re-injected once per settle
		// until the attempt cap drops it.
		for (let i = 0; i < 3; i++) {
			await delivery(dir, "s1", send, { notify }).reconcile(() => []);
		}
		expect(sent).toHaveLength(3);
		await delivery(dir, "s1", send, { notify }).reconcile(() => []);
		expect(sent).toHaveLength(3);
		expect(notes.some((n) => n.includes("dropped"))).toBe(true);
	});

	test("failed re-injection notifies and keeps the record for the next settle", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		let fail = true;
		const sent: InboundCustomMessage[] = [];
		const send = async (message: InboundCustomMessage, _options: unknown) => {
			if (fail) throw new Error("queue busy");
			sent.push(message);
		};
		const ok = sentLog();
		await delivery(dir, "s1", ok.send).submit(details("m1"));
		const d = delivery(dir, "s1", send, { notify: (t: string) => notes.push(t) });
		await d.reconcile(() => []);
		expect(sent).toHaveLength(0);
		expect(notes.some((n) => n.includes("re-injection failed"))).toBe(true);
		// The record survives the failed attempt: the next settle retries.
		fail = false;
		await d.reconcile(() => []);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.details).toMatchObject({ messageId: "m1" });
	});

	test("a permanently failing re-injection reaches the cap and is dropped", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		const ok = sentLog();
		await delivery(dir, "s1", ok.send).submit(details("m1"));
		const failing = async () => {
			throw new Error("queue busy");
		};
		const d = delivery(dir, "s1", failing, { notify: (t: string) => notes.push(t) });
		// Failed attempts count: the cap is reached instead of retrying forever.
		for (let i = 0; i < 3; i++) await d.reconcile(() => []);
		expect(notes.filter((n) => n.includes("re-injection failed")).length).toBe(3);
		await d.reconcile(() => []);
		expect(notes.filter((n) => n.includes("re-injection failed")).length).toBe(3);
		expect(notes.some((n) => n.includes("dropped"))).toBe(true);
	});

	test("an expired inflight message is reported as dropped, not lost", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		let t = 1_000_000;
		const ok = sentLog();
		const d = delivery(dir, "s1", ok.send, { notify: (t2: string) => notes.push(t2), now: () => t });
		await d.submit(details("m1"));
		t += 25 * 60 * 60 * 1000;
		await d.reconcile(() => []);
		expect(notes.some((n) => n.includes("expired"))).toBe(true);
		// The expired message is not re-injected.
		const sent = sentLog();
		await delivery(dir, "s1", sent.send).reconcile(() => []);
		expect(sent.sent).toHaveLength(0);
	});

	test("a sender retry of an exhausted message is delivered again", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		const { sent, send } = sentLog();
		const notify = (t: string) => notes.push(t);
		const d = delivery(dir, "s1", send, { notify });
		await d.submit(details("m1"));
		// Burn the attempt cap from a fresh process whose re-injections all
		// fail; the settle after the cap drops the message.
		const failing = async () => {
			throw new Error("queue busy");
		};
		const dDrop = delivery(dir, "s1", failing, { notify });
		for (let i = 0; i < 4; i++) await dDrop.reconcile(() => []);
		expect(notes.some((n) => n.includes("dropped"))).toBe(true);
		// The sender retries the same message id: submit delivers it again.
		const before = sent.length;
		await d.submit(details("m1"));
		expect(sent.length).toBe(before + 1);
		expect(sent.at(-1)?.message.details).toMatchObject({ messageId: "m1" });
	});

	test("a message that reached the transcript is confirmed, not expired", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		let t = 1_000_000;
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { notify: (t2: string) => notes.push(t2), now: () => t });
		await d.submit(details("m1"));
		// The process died before settling: the message is in the transcript
		// but the ledger still holds it.
		t += 25 * 60 * 60 * 1000;
		await d.reconcile(() => [transcriptEntry("m1")]);
		expect(notes.some((n) => n.includes("expired"))).toBe(false);
		// And it is not re-injected on the next settle.
		await d.reconcile(() => [transcriptEntry("m1")]);
		expect(sent).toHaveLength(1);
	});

	test("a reclaim failure during reconcile notifies and does not reject", async () => {
		const dir = agentDir();
		const { send } = sentLog();
		const d1 = delivery(dir, "s1", send);
		await d1.submit(details("m1"));
		// Drive the record to dropped: a fresh process whose re-injections
		// all fail burns the attempt cap.
		const failing = async () => {
			throw new Error("queue busy");
		};
		const dDrop = delivery(dir, "s1", failing);
		for (let i = 0; i < 4; i++) await dDrop.reconcile(() => []);
		// Age the dropped record past the retention window.
		const path = inboundLedgerPath(dir, "s1");
		const file = JSON.parse(readFileSync(path, "utf8")) as {
			records: { droppedAt?: number; notedAt: number; lastAttemptAt: number; sentAt: number }[];
		};
		for (const row of file.records) {
			row.droppedAt = 1;
			row.notedAt = 1;
			row.lastAttemptAt = 1;
			row.sentAt = 1;
		}
		writeFileSync(path, JSON.stringify(file));
		// A fresh delivery loads the aged dropped record; make the ledger
		// path a directory so the reclaim's persist fails for any uid.
		const notes: string[] = [];
		const d2 = delivery(dir, "s1", send, { notify: (t: string) => notes.push(t) });
		rmSync(path);
		mkdirSync(path);
		await d2.reconcile(() => []);
		expect(notes.some((t) => t.includes("reclaim failed"))).toBe(true);
	});

	test("a failing transcript read keeps the record and notifies", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { notify: (t: string) => notes.push(t) });
		await d.submit(details("m1"));
		sent.length = 0;
		// The transcript cannot be read: nothing may be confirmed or expired,
		// and the record has to survive for the next settle.
		await d.reconcile(() => {
			throw new Error("session file unreadable");
		});
		expect(notes.some((n) => n.includes("reconcile failed"))).toBe(true);
		expect(sent).toHaveLength(0);
		// The record survives: a fresh process (a /reload) re-injects it.
		const { sent: sent2, send: send2 } = sentLog();
		await delivery(dir, "s1", send2).reconcile(() => []);
		expect(sent2).toHaveLength(1);
	});

	test("ignores transcript entries that are not peer messages", async () => {
		const dir = agentDir();
		const ok = sentLog();
		await delivery(dir, "s1", ok.send).submit(details("m1"));
		// A fresh process re-injects the record only if the transcript scan
		// did not confirm it: noise entries must not count as delivery.
		const { sent, send } = sentLog();
		await delivery(dir, "s1", send).reconcile(
			() => [
				{ type: "message", role: "user" },
				{ type: "custom_message", customType: "peer-presence", details: { messageId: "m1" } },
				{ type: "custom_message", customType: "peer-message", details: {} },
				"garbage",
			],
		);
		expect(sent).toHaveLength(1);
	});

	test("a ledger write failure during reconcile notifies and keeps the settle operational", async () => {
		const dir = agentDir();
		const notes: string[] = [];
		const { sent, send } = sentLog();
		const d = delivery(dir, "s1", send, { notify: (text: string) => notes.push(text) });
		await d.submit(details("m1"));
		sent.length = 0;
		// Make the ledger unwritable: the confirmation cannot be stored.
		// A directory where the ledger file is expected fails the rename for
		// any user — chmod does not stop root, and CI runs as root.
		const ledgerFile = inboundLedgerPath(dir, "s1");
		rmSync(ledgerFile, { force: true });
		mkdirSync(ledgerFile);
		await d.reconcile(() => [transcriptEntry("m1")]);
		expect(notes.some((n) => n.includes("confirm failed"))).toBe(true);
		// The record is still inflight, so nothing was re-injected blind.
		expect(sent).toHaveLength(0);
	});
});
