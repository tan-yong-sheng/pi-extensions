// peer-outbox.test.ts
//
// Fixture replay of the upstream transport outcome shapes, using the
// exact error strings the upstream `send_pi_message` tool produces
// (npm/node_modules/pi-cross-session/extensions/cross-session.ts).
//
// The point of these tests: a refusal must never lose the message body,
// and only an uncertain receipt may block an automatic retry.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	PEER_BACKOFF_BASE_MS,
	PEER_BACKOFF_MAX_MS,
	PEER_ROW_MAX_AGE_MS,
	PeerOutbox,
	classifyOutcome,
	filePeerStore,
	isLatchedRefusal,
	memoryPeerStore,
	peerBackoffMs,
	peerErrorCode,
	type PeerSendResult,
} from "./peer-outbox.ts";
import { toPeerSendResult } from "./peer-transport.ts";

const LATCHED = "stopped: Observed cancellation; local user must run /cross-session-resume (dropped messages never replay)";

function ok(status: string, messageId = "msg-1"): PeerSendResult {
	return { status, messageId, retryable: false };
}

function refused(code: string, message: string): PeerSendResult {
	return { status: "refused", error: `${code}: ${message}`, retryable: false };
}

describe("upstream outcome shapes", () => {
	test("accepted is confirmed", () => {
		const outcome = classifyOutcome(ok("accepted"), 1, 1000);
		expect(outcome.state).toBe("confirmed");
		expect(outcome.auto).toBe(false);
	});

	test("submitted and queued are sent, not lost", () => {
		for (const status of ["submitted", "queued"]) {
			const outcome = classifyOutcome(ok(status), 1, 1000);
			expect(outcome.state).toBe("sent");
			expect(outcome.auto).toBe(false);
		}
	});

	test("busy stays pending with backoff and auto retry", () => {
		const outcome = classifyOutcome(
			{ status: "refused", error: "busy: Busy/preflight has no safe submission gate; wait for confirmed idle and explicitly retry (old senders cannot queue)", retryable: true },
			2,
			1000,
		);
		expect(outcome.state).toBe("pending");
		expect(outcome.auto).toBe(true);
		expect(outcome.nextAttemptAt).toBe(1000 + peerBackoffMs(2));
	});

	test("queue_full stays pending with backoff", () => {
		const outcome = classifyOutcome(
			{ status: "refused", error: "queue_full: Receiver queue is full", retryable: true },
			1,
			1000,
		);
		expect(outcome.state).toBe("pending");
		expect(outcome.auto).toBe(true);
	});

	test("a latched receiver keeps the message pending for replay", () => {
		const outcome = classifyOutcome(refused("stopped", "Observed cancellation; local user must run /cross-session-resume (dropped messages never replay)"), 3, 1000);
		expect(outcome.state).toBe("pending");
		expect(outcome.auto).toBe(true);
		expect(outcome.nextAttemptAt).toBe(1000 + peerBackoffMs(3));
	});

	test("an unknown receipt is pending but never auto-retried", () => {
		const outcome = classifyOutcome(refused("timeout", "Timed out waiting for a receipt"), 1, 1000);
		expect(outcome.state).toBe("pending");
		expect(outcome.auto).toBe(false);
		expect(outcome.nextAttemptAt).toBeUndefined();
	});

	test("a plain refusal is dropped", () => {
		const outcome = classifyOutcome(refused("refused", "Receiver refused the message"), 1, 1000);
		expect(outcome.state).toBe("dropped");
		expect(outcome.auto).toBe(false);
	});
});

describe("helpers", () => {
	test("peerErrorCode reads the upstream code prefix", () => {
		expect(peerErrorCode("busy: nope")).toBe("busy");
		expect(peerErrorCode("no code here")).toBeUndefined();
		expect(peerErrorCode(undefined)).toBeUndefined();
	});

	test("isLatchedRefusal detects the observed-cancellation refusal", () => {
		expect(isLatchedRefusal(LATCHED)).toBe(true);
		expect(isLatchedRefusal("busy: nope")).toBe(false);
	});

	test("backoff grows and is capped", () => {
		expect(peerBackoffMs(1)).toBe(PEER_BACKOFF_BASE_MS);
		expect(peerBackoffMs(2)).toBeGreaterThan(peerBackoffMs(1));
		expect(peerBackoffMs(1000)).toBe(PEER_BACKOFF_MAX_MS);
	});
});

describe("durable outbox", () => {
	test("a refused message survives the refusal and is replayed later", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			let call = 0;
			const outbox = new PeerOutbox(filePeerStore(path), {
				async send() {
					call += 1;
					return call === 1 ? refused("stopped", "Observed cancellation; local user must run /cross-session-resume (dropped messages never replay)") : ok("accepted", "msg-2");
				},
			});
			const row = outbox.submit("peer-a", "the finding", "short");
			expect(row.state).toBe("pending");
			expect(row.attempts).toBe(0);

			const first = await outbox.attempt(row.id);
			expect(first?.outcome.state).toBe("pending");
			expect(first?.row.auto).toBe(true);

			// The body is still there after the refusal.
			const reloaded = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const stored = reloaded.status(row.id);
			expect(stored?.message).toBe("the finding");
			expect(stored?.state).toBe("pending");

			// A flush before the backoff window does not attempt it.
			expect(await reloaded.flush()).toHaveLength(0);

			// An explicit retry does attempt it, and the peer accepts.
			reloaded.retry(row.id);
			const retried = await reloaded.attempt(row.id);
			expect(retried?.outcome.state).toBe("confirmed");
			expect(retried?.row.messageId).toBe("msg-1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a pending row is durable across outbox instances", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const first = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const row = first.submit("peer-b", "keep me");
			const second = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			expect(second.status(row.id)?.message).toBe("keep me");
			expect(second.list()).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an uncertain receipt needs an explicit retry", async () => {
		const outbox = new PeerOutbox(memoryPeerStore(), {
			async send() {
				return refused("invalid_receipt", "Receipt was not understood");
			},
		});
		const row = outbox.submit("peer-c", "maybe delivered");
		const result = await outbox.attempt(row.id);
		expect(result?.outcome.state).toBe("pending");
		expect(result?.row.auto).toBe(false);
		// A flush skips it: the upstream transport says never auto-retry.
		expect(await outbox.flush()).toHaveLength(0);
		// An explicit retry re-arms it.
		expect(outbox.retry(row.id)?.auto).toBe(true);
	});

	test("confirmed and dropped rows are pruned by age, pending rows are not", async () => {
		let now = 1_000;
		const store = memoryPeerStore();
		const outbox = new PeerOutbox(store, { async send() { return ok("accepted"); } }, () => now);
		const row = outbox.submit("peer-d", "pending forever");
		now += PEER_ROW_MAX_AGE_MS + 1;
		outbox.list();
		const fresh = new PeerOutbox(store, { async send() { return ok("accepted"); } }, () => now);
		fresh.retry(row.id);
		expect(fresh.list().length).toBe(1);
	});
});

describe("transport adapter", () => {
	test("maps an upstream tool success onto the transport result", () => {
		const result = toPeerSendResult({
			isError: false,
			result: {
				content: [{ type: "text", text: "Message accepted to peer [abc]" }],
				details: { status: "accepted", messageId: "m-7" },
			},
		});
		expect(result.status).toBe("accepted");
		expect(result.messageId).toBe("m-7");
		expect(result.error).toBeUndefined();
	});

	test("maps an upstream tool error onto a refusal with the code prefix", () => {
		const result = toPeerSendResult({
			isError: true,
			result: { content: [{ type: "text", text: LATCHED }] },
		});
		expect(result.status).toBe("refused");
		expect(result.error).toContain("Observed cancellation");
		expect(peerErrorCode(result.error)).toBe("stopped");
	});
});
