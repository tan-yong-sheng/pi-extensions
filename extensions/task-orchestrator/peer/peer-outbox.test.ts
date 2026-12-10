// peer-outbox.test.ts
//
// Fixture replay of the upstream transport outcome shapes, using the
// exact error strings the upstream `send_pi_message` tool produces
// (npm/node_modules/pi-cross-session/extensions/cross-session.ts).
//
// The point of these tests: a refusal must never lose the message body,
// only an uncertain receipt may block an automatic retry, and two Pi
// sessions sharing one file must not erase each other's rows.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	PEER_BACKOFF_BASE_MS,
	PEER_BACKOFF_MAX_MS,
	PEER_CLAIM_LEASE_MS,
	PEER_ROW_MAX_AGE_MS,
	PeerOutbox,
	classifyOutcome,
	filePeerStore,
	isLatchedRefusal,
	memoryPeerStore,
	peerBackoffMs,
	peerErrorCode,
	pruneRows,
	type PeerSendResult,
} from "./peer-outbox.ts";
import { createNativePeerTransport } from "./peer-transport.ts";
import { DeliveryError } from "./protocol.ts";
import type { PeerService } from "./service.ts";

const LATCHED = "stopped: Observed cancellation; receiver must run peer action=resume (dropped messages never replay)";

function ok(status: string, messageId = "msg-1"): PeerSendResult {
	return { status, messageId, retryable: false };
}

function refused(code: string, message: string): PeerSendResult {
	return { status: "refused", error: `${code}: ${message}`, retryable: false };
}

function acceptedTo(instanceId: string, peerId = "peer-1"): PeerSendResult {
	return { status: "accepted", messageId: "msg-1", retryable: false, resolvedInstanceId: instanceId, resolvedPeerId: peerId };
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

	test("a thrown transport error is uncertain, not a refusal", () => {
		const outcome = classifyOutcome(
			{ status: "transport_error", error: "transport_error: socket closed", retryable: false },
			1,
			1000,
		);
		expect(outcome.state).toBe("pending");
		expect(outcome.auto).toBe(false);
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

	test("cancel withdraws a queued row and leaves terminal rows alone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const outbox = new PeerOutbox(filePeerStore(path), {
				async send() { return ok("accepted", "msg-1"); },
			});
			const row = outbox.submit("peer-a", "withdraw me");

			const cancelled = outbox.cancel(row.id);
			expect(cancelled?.state).toBe("dropped");
			expect(cancelled?.auto).toBe(false);
			expect(cancelled?.lastError).toContain("cancelled");

			// A cancelled row is never sent, even after a reload.
			const reloaded = new PeerOutbox(filePeerStore(path), {
				async send() { throw new Error("must not be called"); },
			});
			expect(reloaded.status(row.id)?.state).toBe("dropped");
			expect(await reloaded.flush()).toHaveLength(0);

			// A confirmed row is not rewritten.
			const sent = outbox.submit("peer-a", "keep me");
			await outbox.attempt(sent.id);
			const after = outbox.cancel(sent.id);
			expect(after?.state).toBe("confirmed");

			expect(outbox.cancel("missing")).toBeUndefined();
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

	test("a thrown transport error stays pending and is not auto-retried", async () => {
		const outbox = new PeerOutbox(memoryPeerStore(), {
			async send() {
				throw new Error("socket closed");
			},
		});
		const row = outbox.submit("peer-e", "unknown fate");
		const result = await outbox.attempt(row.id);
		expect(result?.outcome.state).toBe("pending");
		expect(result?.row.auto).toBe(false);
		expect(result?.row.lastError).toContain("socket closed");
		expect(await outbox.flush()).toHaveLength(0);
	});

	test("a successful attempt records the instance id the target resolved to", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const outbox = new PeerOutbox(filePeerStore(path), {
				async send() {
					return acceptedTo("a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
				},
			});
			const row = outbox.submit("worker", "the finding");
			const result = await outbox.attempt(row.id);
			expect(result?.outcome.state).toBe("confirmed");
			expect(result?.row.resolvedInstanceId).toBe("a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
			expect(result?.row.resolvedPeerId).toBe("peer-1");

			// The identity survives a reload: it is the durable record of who
			// the send reached, not a rendering detail.
			const reloaded = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const stored = reloaded.status(row.id);
			expect(stored?.resolvedInstanceId).toBe("a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6");
			expect(stored?.resolvedPeerId).toBe("peer-1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a refused attempt records no resolved identity, even if the transport reports one", async () => {
		const outbox = new PeerOutbox(memoryPeerStore(), {
			async send() {
				// A transport that names a peer on a refusal must not get that
				// identity recorded: the send reached nobody.
				return {
					status: "refused",
					error: "not_found: No live peer matches \"ghost\"",
					retryable: false,
					resolvedInstanceId: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6",
					resolvedPeerId: "peer-1",
				};
			},
		});
		const row = outbox.submit("ghost", "never delivered");
		const result = await outbox.attempt(row.id);
		expect(result?.outcome.state).not.toBe("sent");
		expect(result?.outcome.state).not.toBe("confirmed");
		expect(result?.row.resolvedInstanceId).toBeUndefined();
		expect(result?.row.resolvedPeerId).toBeUndefined();
	});

	test("a submitted attempt records the resolved identity too", async () => {
		const outbox = new PeerOutbox(memoryPeerStore(), {
			async send() {
				return { status: "submitted", messageId: "msg-1", retryable: false, resolvedInstanceId: "inst-x", resolvedPeerId: "peer-x" };
			},
		});
		// `submitted` means the receiver holds it, so it names a peer just
		// as `accepted` does.
		const row = outbox.submit("peer-x", "queued for delivery");
		const result = await outbox.attempt(row.id);
		expect(result?.outcome.state).toBe("sent");
		expect(result?.row.resolvedPeerId).toBe("peer-x");
		expect(result?.row.resolvedInstanceId).toBe("inst-x");
	});
});

describe("pruning", () => {
	test("terminal rows are pruned by age, pending rows are not", () => {
		const old = 0;
		const store = memoryPeerStore({
			outbound: [
				{ id: "old-confirmed", target: "peer-d", message: "confirmed long ago", state: "confirmed", attempts: 1, auto: false, createdAt: old, updatedAt: old },
				{ id: "old-dropped", target: "peer-d", message: "dropped long ago", state: "dropped", attempts: 1, auto: false, createdAt: old, updatedAt: old },
				{ id: "pending-row", target: "peer-d", message: "pending forever", state: "pending", attempts: 1, auto: true, createdAt: old, updatedAt: old },
			],
		});
		// A later write triggers the prune with a timestamp past the age.
		const outbox = new PeerOutbox(store, { async send() { return ok("accepted"); } }, () => PEER_ROW_MAX_AGE_MS + 1);
		outbox.submit("peer-d", "a new row");
		const messages = outbox.list().map((row) => row.message);
		expect(messages).toContain("pending forever");
		expect(messages).not.toContain("confirmed long ago");
		expect(messages).not.toContain("dropped long ago");
	});

	test("pruneRows keeps pending rows and drops old terminal rows", () => {
		const now = 10_000;
		const state = {
			outbound: [
				{ id: "a", target: "t", message: "m", state: "pending" as const, attempts: 1, auto: true, createdAt: 0, updatedAt: 0 },
				{ id: "b", target: "t", message: "m", state: "confirmed" as const, attempts: 1, auto: false, createdAt: 0, updatedAt: 0 },
			],
		};
		pruneRows(state, PEER_ROW_MAX_AGE_MS + 1);
		expect(state.outbound.map((row) => row.id)).toEqual(["a"]);
	});
});

describe("shared-file safety", () => {
	test("an update from one session keeps another session's row", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const sessionA = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const sessionB = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const rowA = sessionA.submit("peer-a", "from A");
			const rowB = sessionB.submit("peer-b", "from B");
			expect(sessionA.status(rowB.id)?.message).toBe("from B");
			expect(sessionB.status(rowA.id)?.message).toBe("from A");
			expect(sessionA.list()).toHaveLength(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a claimed row is not sent by a second session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			let sends = 0;
			const transport = {
				async send() {
					sends += 1;
					return ok("accepted");
				},
			};
			const sessionA = new PeerOutbox(filePeerStore(path), transport);
			const sessionB = new PeerOutbox(filePeerStore(path), transport);
			const row = sessionA.submit("peer-a", "one send only");
			await sessionA.attempt(row.id);
			// The row is confirmed, so nothing is due; and a second flush
			// must not send it again.
			expect(await sessionB.flush()).toHaveLength(0);
			expect(sends).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a live claim lease blocks a second attempt", async () => {
		let now = 1_000;
		const store = memoryPeerStore();
		const outbox = new PeerOutbox(store, { async send() { return ok("accepted"); } }, () => now);
		const row = outbox.submit("peer-a", "claimed");
		// Simulate another session holding the claim.
		store.update((state) => {
			const target = state.outbound.find((r) => r.id === row.id);
			if (target) target.claimedAt = now;
		});
		expect(await outbox.attempt(row.id)).toBeUndefined();
		// The claim is still recorded, so no other session sends it either.
		expect(outbox.list()[0]?.claimedAt).toBe(1_000);
		// Once the lease expires the row may be claimed again.
		now += PEER_CLAIM_LEASE_MS + 1;
		expect(await outbox.attempt(row.id)).toBeDefined();
	});

	test("an interrupted send leaves the row pending but not auto-retryable", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const outbox = new PeerOutbox(filePeerStore(path), {
				async send() {
					throw new Error("connection_closed");
				},
			});
			const row = outbox.submit("peer-a", "interrupted");
			await outbox.attempt(row.id);
			const stored = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } }).status(row.id);
			expect(stored?.state).toBe("pending");
			expect(stored?.auto).toBe(false);
			expect(stored?.claimedAt).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("ownership scoping", () => {
	test("a session's view shows only the rows it queued", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const sessionA = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const sessionB = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const rowA = sessionA.submit("peer-a", "from A", undefined, "session-a");
			const rowB = sessionB.submit("peer-b", "from B", undefined, "session-b");
			expect(sessionA.list({ owner: "session-a" }).map((row) => row.id)).toEqual([rowA.id]);
			expect(sessionB.list({ owner: "session-b" }).map((row) => row.id)).toEqual([rowB.id]);
			// The flush pass reads every row: a pending row must replay after
			// its owning session exited.
			expect(sessionA.list().map((row) => row.id).sort()).toEqual([rowA.id, rowB.id].sort());
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a row written before owners existed is shown to nobody", () => {
		const store = memoryPeerStore();
		const outbox = new PeerOutbox(store, { async send() { return ok("accepted"); } });
		const legacy = outbox.submit("peer-a", "no owner");
		const owned = outbox.submit("peer-b", "owned", undefined, "session-a");
		expect(outbox.list({ owner: "session-a" }).map((row) => row.id)).toEqual([owned.id]);
		expect(outbox.list({ owner: "session-b" })).toEqual([]);
		// Still in the file, so it is not lost.
		expect(outbox.status(legacy.id)?.message).toBe("no owner");
	});

	test("the owner survives a reload of the file", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const first = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			const row = first.submit("peer-a", "durable owner", undefined, "session-a");
			const reopened = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			expect(reopened.status(row.id)?.owner).toBe("session-a");
			expect(reopened.list({ owner: "session-a" }).map((r) => r.id)).toEqual([row.id]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an explicit id does not reach another session's row", () => {
		const store = memoryPeerStore();
		const outbox = new PeerOutbox(store, { async send() { return ok("accepted"); } });
		const mine = outbox.submit("peer-a", "mine", undefined, "session-a");
		const theirs = outbox.submit("peer-b", "theirs", undefined, "session-b");
		const legacy = outbox.submit("peer-c", "legacy");
		// The id is not a way around the owner filter.
		expect(outbox.status(theirs.id, "session-a")).toBeUndefined();
		expect(outbox.status(theirs.id, "session-b")?.message).toBe("theirs");
		expect(outbox.status(mine.id, "session-a")?.message).toBe("mine");
		// A row from before owners existed belongs to nobody.
		expect(outbox.status(legacy.id, "session-a")).toBeUndefined();
		expect(outbox.status(legacy.id, "session-b")).toBeUndefined();
		// Without an owner the lookup stays whole, for the flush pass.
		expect(outbox.status(legacy.id)?.message).toBe("legacy");
	});

	test("another session cannot cancel or re-arm the row", () => {
		const store = memoryPeerStore();
		const outbox = new PeerOutbox(store, { async send() { return ok("accepted"); } });
		const theirs = outbox.submit("peer-b", "theirs", undefined, "session-b");
		expect(outbox.cancel(theirs.id, "session-a")).toBeUndefined();
		expect(outbox.retry(theirs.id, "session-a")).toBeUndefined();
		expect(outbox.status(theirs.id)?.state).toBe("pending");
		expect(outbox.cancel(theirs.id, "session-b")?.state).toBe("dropped");
	});
});

describe("durability of the file store", () => {
	test("a write failure is reported instead of being swallowed", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const store = filePeerStore(path);
			// Make the target path a directory: the rename over it fails with
			// EISDIR for every user, including root. A permission-based
			// failure would be skipped by root, which is how the CI
			// container runs.
			mkdirSync(path, { recursive: true });
			let threw = false;
			try {
				store.update((state) => {
					state.outbound.push({
						id: "x",
						target: "t",
						message: "m",
						state: "pending",
						attempts: 0,
						auto: true,
						createdAt: 0,
						updatedAt: 0,
					});
				});
			} catch {
				threw = true;
			}
			expect(threw).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the file stays valid JSON when rows are written", () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-outbox-"));
		try {
			const path = join(dir, "peer-outbox.json");
			const outbox = new PeerOutbox(filePeerStore(path), { async send() { return ok("accepted"); } });
			outbox.submit("peer-a", "one");
			outbox.submit("peer-b", "two");
			const parsed = JSON.parse(readFileSync(path, "utf8"));
			expect(parsed.outbound).toHaveLength(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("transport adapter", () => {
	function fakeService(send: PeerService["send"]): () => Pick<PeerService, "send"> {
		return () => ({ send });
	}
	const row = {
		id: "row-1",
		target: "peer-a",
		message: "hello",
		state: "pending" as const,
		attempts: 0,
		auto: true,
		createdAt: 1,
		updatedAt: 1,
	};

	test("maps a native send receipt onto the transport result", async () => {
		const transport = createNativePeerTransport(
			fakeService(async () => ({ status: "accepted", messageId: "m-7", retryable: false })),
		);
		const result = await transport.send(row);
		expect(result.status).toBe("accepted");
		expect(result.messageId).toBe("m-7");
		expect(result.error).toBeUndefined();
	});

	test("maps a DeliveryError onto a refusal with the code prefix", async () => {
		const transport = createNativePeerTransport(
			fakeService(async () => {
				throw new DeliveryError("busy", "Peer is busy");
			}),
		);
		const result = await transport.send(row);
		expect(result.status).toBe("busy");
		expect(peerErrorCode(result.error)).toBe("busy");
		expect(result.retryable).toBe(true);
	});

	test("maps the latched refusal onto the marker the outbox replays", async () => {
		const transport = createNativePeerTransport(
			fakeService(async () => {
				throw new DeliveryError("dropped_cancelled", "dropped_cancelled");
			}),
		);
		const result = await transport.send(row);
		expect(result.status).toBe("dropped_cancelled");
		expect(isLatchedRefusal(result.error)).toBe(true);
		expect(result.error).toContain("peer action=resume");
	});

	test("maps an unexpected throw onto an uncertain transport error", async () => {
		const transport = createNativePeerTransport(
			fakeService(async () => {
				throw new Error("socket exploded");
			}),
		);
		const result = await transport.send(row);
		expect(result.status).toBe("transport_error");
		expect(result.retryable).toBe(true);
	});
});
