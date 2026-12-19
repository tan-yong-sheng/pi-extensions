// peer-native.test.ts
//
// Tests for the native peer transport that replaces npm:pi-cross-session.
// The end-to-end cases run two real services in one process against a temp
// agent dir - the same layout two Pi sessions share in production.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CAPABILITY,
	DeliveryError,
	MAX_FRAME_BYTES,
	MAX_PENDING_BYTES,
	MAX_MESSAGE_CHARS,
	MAX_PENDING,
	MAX_PENDING_PER_SENDER,
	BUSY_HOLD_TTL_MS,
	QUEUE_TTL_MS,
	codePointLength,
	encodeFrame,
	frameReader,
	isHello,
	isMessage,
	isNotify,
	isResponse,
	messageSummary,
	publicPeer,
} from "./protocol.ts";
import { createPeerRegistry, peerPaths, processAlive } from "./registry.ts";
import { createAdmissionPolicy, createStatusLedger } from "./inbox.ts";
import { createPeerService, pendingRowBytes, type PeerService, type PeerServiceHost } from "./service.ts";
import type { IncomingDetails, Peer, PublicPeer } from "./protocol.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("protocol", () => {
	test("encodeFrame appends LF and rejects oversized frames", () => {
		const line = encodeFrame({ v: 1, type: "hello" });
		expect(line.endsWith("\n")).toBe(true);
		expect(() => encodeFrame({ v: 1, type: "message", pad: "x".repeat(MAX_FRAME_BYTES) })).toThrow(DeliveryError);
	});

	test("frameReader enforces the byte cap and delivers complete lines", () => {
		const lines: string[] = [];
		const errors: string[] = [];
		const reader = frameReader(
			(line) => {
				lines.push(line);
				return true;
			},
			(code) => errors.push(code),
		);
		reader(Buffer.from('{"a":1}\n{"b":2}\n'));
		expect(lines).toEqual(['{"a":1}', '{"b":2}']);
		expect(errors).toEqual([]);

		const capped: string[] = [];
		const cappedErrors: string[] = [];
		const cappedReader = frameReader(
			(line) => {
				capped.push(line);
				return true;
			},
			(code) => cappedErrors.push(code),
		);
		cappedReader(Buffer.alloc(MAX_FRAME_BYTES + 1, 65));
		expect(cappedErrors).toEqual(["message_too_large"]);
		expect(capped).toEqual([]);
	});

	test("validators reject malformed frames", () => {
		expect(isHello({ v: 1, type: "hello", requestId: "r1", token: "0".repeat(64), target: { id: "s", instanceId: "a".repeat(32) } })).toBe(true);
		expect(isHello({ v: 2, type: "hello" })).toBe(false);
		expect(
			isMessage({
				v: 1,
				type: "message",
				requestId: "r1",
				messageId: "m1",
				text: "hi",
				summary: "hi",
				sentAt: 1,
			}),
		).toBe(true);
		expect(isMessage({ v: 1, type: "message", requestId: "r1", messageId: "m1", text: "", summary: "", sentAt: 1 })).toBe(false);
		expect(isResponse({ v: 1, type: "response", requestId: "r1", ok: true, status: "accepted" })).toBe(true);
		expect(isResponse({ v: 1, type: "response", requestId: "r1", ok: "yes", status: "accepted" })).toBe(false);
	});

	test("the summary cap is counted in code points, not UTF-16 units", () => {
		const frame = (summary: string) => ({
			v: 1,
			type: "message",
			requestId: "r1",
			messageId: "m1",
			text: "hi",
			summary,
			sentAt: 1,
		});
		// 200 astral characters are 200 code points but 400 UTF-16 units.
		expect(isMessage(frame("😀".repeat(200)))).toBe(true);
		expect(isMessage(frame("😀".repeat(201)))).toBe(false);
		// A requested summary over the cap is clamped by code point, so an
		// astral pair is never cut in half.
		expect(messageSummary("body", "😀".repeat(250))).toHaveLength(400);
		expect(codePointLength(messageSummary("body", "😀".repeat(250)))).toBe(200);
	});

	test("wire v2: hello accepts v1 and v2, notify is v2-only", () => {
		const hello = {
			type: "hello",
			requestId: "r1",
			token: "0".repeat(64),
			target: { id: "s", instanceId: "a".repeat(32) },
		};
		expect(isHello({ ...hello, v: 1 })).toBe(true);
		expect(isHello({ ...hello, v: 2 })).toBe(true);
		expect(isNotify({ v: 2, type: "notify", requestId: "n1", kind: "idle", at: 1 })).toBe(true);
		expect(isNotify({ v: 2, type: "notify", requestId: "n1", kind: "busy", at: 1 })).toBe(true);
		// Notify is the only v2-only frame: a v1 peer never sees one.
		expect(isNotify({ v: 1, type: "notify", requestId: "n1", kind: "idle", at: 1 })).toBe(false);
		expect(isNotify({ v: 2, type: "notify", requestId: "n1", kind: "away", at: 1 })).toBe(false);
		// Past the Date range, toISOString() throws: reject at the validator so
		// a peer cannot take the listing down.
		expect(isNotify({ v: 2, type: "notify", requestId: "n1", kind: "idle", at: 9_007_199_254_740_991 })).toBe(false);
	});

	test("DeliveryError classifies retryable and receipt-unknown codes", () => {
		const busy = new DeliveryError("busy", "peer is busy");
		expect(busy.retryable).toBe(true);
		expect(busy.state).toBe("refused");
		const timeout = new DeliveryError("timeout", "no answer");
		expect(timeout.retryable).toBe(true);
		expect(timeout.state).toBe("receipt_unknown");
		const refused = new DeliveryError("refused", "not accepting");
		expect(refused.retryable).toBe(false);
		expect(refused.describe("m1", "peer-b")).toContain("messageId=m1");
		expect(refused.describe("m1", "peer-b")).toContain("recipient=peer-b");
	});

	test("messageSummary and publicPeer shapes", () => {
		expect(messageSummary("first line\nsecond", "custom")).toBe("custom");
		expect(messageSummary("first line\nsecond")).toBe("first line");
		const peer: Peer = {
			version: 2,
			protocol: 1,
			id: "s1",
			instanceId: "0123456789abcdef0123456789abcdef",
			name: "alpha",
			cwd: "/tmp",
			pid: 1,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: "/tmp/x.sock",
			token: "0".repeat(64),
		};
		const pub = publicPeer(peer, { worktree: "/tmp", branch: "main", head: "abcdef1234567890" });
		expect(pub.ref).toBe("01234567");
		expect(pub.git?.branch).toBe("main");
		expect("token" in pub).toBe(false);
	});
});

describe("registry", () => {
	test("writes and reads a registration, and refuses unsafe files", () => {
		const dir = tempDir("peer-registry-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "s1", name: "alpha", cwd: "/tmp", pid: process.pid },
		});
		const peer: Peer = {
			version: 2,
			protocol: 1,
			id: "s1",
			instanceId: registry.self.instanceId,
			name: "alpha",
			cwd: "/tmp",
			pid: process.pid,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: registry.paths.socketPathFor(registry.self.instanceId),
			token: registry.newToken(),
		};
		registry.writeRegistration(peer);
		const read = registry.readPeer(peer.instanceId);
		expect(read?.name).toBe("alpha");
		expect(registry.registeredPeers()).toHaveLength(1);

		// The registration is written to both locations (ADR-0012): the new
		// one under the tmp root, the legacy one under <agentDir>/peers, so a
		// build from the previous release still discovers this session.
		expect(existsSync(registry.paths.registrationPathFor(peer.instanceId))).toBe(true);
		expect(existsSync(registry.paths.legacyRegistrationPathFor(peer.instanceId))).toBe(true);

		// A world-readable registration must be ignored. Both copies are
		// corrupted, because either one alone still answers the read.
		for (const path of [
			registry.paths.registrationPathFor(peer.instanceId),
			registry.paths.legacyRegistrationPathFor(peer.instanceId),
		]) {
			chmodSync(path, 0o644);
		}
		expect(registry.readPeer(peer.instanceId)).toBeNull();
		for (const path of [
			registry.paths.registrationPathFor(peer.instanceId),
			registry.paths.legacyRegistrationPathFor(peer.instanceId),
		]) {
			chmodSync(path, 0o600);
		}

		// A symlink must be ignored.
		for (const path of [
			registry.paths.registrationPathFor(peer.instanceId),
			registry.paths.legacyRegistrationPathFor(peer.instanceId),
		]) {
			rmSync(path);
			symlinkSync(join(dir, "elsewhere.json"), path);
		}
		expect(registry.readPeer(peer.instanceId)).toBeNull();
	});

	test("a registration written by an older build is still discovered", () => {
		const dir = tempDir("peer-registry-legacy-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "s1", name: "alpha", cwd: "/tmp", pid: process.pid },
		});
		const peer: Peer = {
			version: 2,
			protocol: 1,
			id: "s1",
			instanceId: registry.self.instanceId,
			name: "legacy",
			cwd: "/tmp",
			pid: process.pid,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: registry.paths.socketPathFor(registry.self.instanceId),
			token: registry.newToken(),
		};
		// Only the legacy location holds the registration: this is what an
		// older build's disk looks like to a new build.
		mkdirSync(join(dir, "peers"), { recursive: true, mode: 0o700 });
		writeFileSync(
			registry.paths.legacyRegistrationPathFor(peer.instanceId),
			JSON.stringify(peer),
			{ mode: 0o600 },
		);
		expect(registry.readPeer(peer.instanceId)?.name).toBe("legacy");
		expect(registry.registeredPeers()).toHaveLength(1);
	});

	test("a registration that cannot be written anywhere throws", () => {
		const dir = tempDir("peer-registry-unwritable-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "s1", name: "alpha", cwd: "/tmp", pid: process.pid },
		});
		const peer: Peer = {
			version: 2,
			protocol: 1,
			id: "s1",
			instanceId: registry.self.instanceId,
			name: "alpha",
			cwd: "/tmp",
			pid: process.pid,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: registry.paths.socketPathFor(registry.self.instanceId),
			token: registry.newToken(),
		};
		// Both destinations live under a path that is a file, so neither
		// directory can be created.
		writeFileSync(join(dir, "peers"), "not a directory");
		// A total failure must surface: a session nobody can discover sends
		// messages that fail with unknown_sender.
		expect(() => registry.writeRegistration(peer)).toThrow();
	});

	test("socket path is namespaced per agent dir", () => {
		const a = peerPaths("/home/u/.pi/agent", "linux", 1000);
		const b = peerPaths("/home/u/.pi/agent-other", "linux", 1000);
		expect(a.namespace).not.toBe(b.namespace);
		expect(a.socketPathFor("a".repeat(32))).toContain(a.namespace);
		expect(a.socketPathFor("a".repeat(32))).not.toBe(b.socketPathFor("a".repeat(32)));
	});

	test("processAlive reports live and dead pids", () => {
		expect(processAlive(process.pid)).toBe(true);
		expect(processAlive(99999999)).toBe(false);
		expect(processAlive(0)).toBe(false);
	});
});

describe("inbox", () => {
	const sender = {
		version: 2 as const,
		protocol: 1 as const,
		id: "s1",
		instanceId: "a".repeat(32),
		name: "alpha",
		cwd: "/tmp",
		pid: 1,
		startedAt: 1,
		updatedAt: 1,
		status: "idle" as const,
		inbound: "accept" as const,
		socketPath: "/tmp/x.sock",
		ref: "aaaaaaaa",
	};
	const frame = (messageId: string, text = "hello") => ({
		v: 1 as const,
		type: "message" as const,
		requestId: "r1",
		messageId,
		text,
		summary: "hello",
		sentAt: 1,
	});

	test("duplicate messageId is refused until the window expires", () => {
		const policy = createAdmissionPolicy();
		const first = policy.admit(sender, frame("m1"), 1000);
		expect(first.admitted).toBe(true);
		if (first.admitted) first.commit();
		const second = policy.admit(sender, frame("m1"), 2000);
		expect(second.admitted).toBe(false);
		if (!second.admitted) expect(second.reason).toBe("duplicate");
		const later = policy.admit(sender, frame("m1"), 1000 + 31_000);
		expect(later.admitted).toBe(true);
	});

	test("same text under a different messageId is a duplicate", () => {
		const policy = createAdmissionPolicy();
		const first = policy.admit(sender, frame("m1", "same body"), 1000);
		if (first.admitted) first.commit();
		const second = policy.admit(sender, frame("m2", "same body"), 2000);
		expect(second.admitted).toBe(false);
	});

	test("rate limit engages after the burst capacity", () => {
		const policy = createAdmissionPolicy();
		for (let index = 0; index < 30; index += 1) {
			const admission = policy.admit(sender, frame(`m${index}`, `body ${index}`), 1000);
			expect(admission.admitted).toBe(true);
			if (admission.admitted) admission.commit();
		}
		const limited = policy.admit(sender, frame("m30", "body 30"), 1000);
		expect(limited.admitted).toBe(false);
		if (!limited.admitted) expect(limited.reason).toBe("rate_limited");
		// Half a token per second: 2 seconds later one message fits.
		const later = policy.admit(sender, frame("m31", "body 31"), 3000);
		expect(later.admitted).toBe(true);
	});

	test("rollback refunds the rate token without recording the message", () => {
		const policy = createAdmissionPolicy();
		const admission = policy.admit(sender, frame("m1"), 1000);
		expect(admission.admitted).toBe(true);
		if (admission.admitted) admission.rollback();
		const again = policy.admit(sender, frame("m1"), 1000);
		expect(again.admitted).toBe(true);
	});

	test("release clears the dedup record but does not refund the rate token", () => {
		const policy = createAdmissionPolicy();
		// Spend 29 of the 30 burst tokens, committing each message.
		for (let index = 0; index < 29; index += 1) {
			const admission = policy.admit(sender, frame(`m${index}`, `body ${index}`), 1000);
			expect(admission.admitted).toBe(true);
			if (admission.admitted) admission.commit();
		}
		// The next frame spends the last token, then is released because the
		// receiver refused it retryably (a full queue). Its dedup record goes
		// away, but the token it cost stays spent.
		const refused = policy.admit(sender, frame("retry", "retry body"), 1000);
		expect(refused.admitted).toBe(true);
		if (refused.admitted) {
			refused.commit();
			refused.release?.();
		}
		const retry = policy.admit(sender, frame("retry", "retry body"), 1000);
		expect(retry.admitted).toBe(false);
		if (!retry.admitted) expect(retry.reason).toBe("rate_limited");
	});

	test("status ledger keeps queued rows and evicts settled ones", () => {
		const ledger = createStatusLedger();
		ledger.set("s:m1", "queued", 1000);
		ledger.set("s:m2", "accepted", 1000);
		expect(ledger.get("s:m1")).toBe("queued");
		expect(ledger.get("s:m2")).toBe("accepted");
		ledger.evict();
		expect(ledger.has("s:m2")).toBe(true);
	});
});

describe("peer service end to end", () => {
	function host(name: string, received: IncomingDetails[]): PeerServiceHost {
		return {
			name,
			submit(details) {
				received.push(details);
			},
			canSubmit: () => true,
			authority: (details) => `authority:${details.from.name}`,
			notify: () => {},
		};
	}

	test("two services in one agent dir exchange a message", async () => {
		const dir = tempDir("peer-e2e-");
		const receivedA: IncomingDetails[] = [];
		const receivedB: IncomingDetails[] = [];
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", receivedA),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta", receivedB),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		expect(a.list().map((peer) => peer.name)).toEqual(["beta"]);
		expect(b.list().map((peer) => peer.name)).toEqual(["alpha"]);

		const receipt = await a.send({ target: "beta", text: "hello from alpha" });
		expect(["accepted", "submitted", "queued"]).toContain(receipt.status);
		expect(receipt.messageId).toBeTruthy();

		await Bun.sleep(50);
		expect(receivedB).toHaveLength(1);
		expect(receivedB[0].text).toBe("hello from alpha");
		expect(receivedB[0].from.name).toBe("alpha");
		expect(receivedB[0].summary).toBe("hello from alpha");
		expect(receivedA).toHaveLength(0);
	});

	test("an idle transition notifies live peers once", async () => {
		const dir = tempDir("peer-e2e-notify-");
		const receivedA: IncomingDetails[] = [];
		const receivedB: IncomingDetails[] = [];
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", receivedA),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta", receivedB),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		a.setPhase("busy");
		a.setPhase("idle");
		await Bun.sleep(150);
		const first = b.inbox().notifies[0];
		expect(first.kind).toBe("idle");
		expect(first.ref).toBeTruthy();
		expect(first.at).toBeGreaterThan(0);

		// A repeated idle is not a transition, and a busy transition never
		// notifies; the per-peer resend throttle covers a fast flap. The
		// receiver keeps one row per sender, so a second frame would replace
		// the timestamp: proving it did not change proves nothing was sent.
		a.setPhase("idle");
		a.setPhase("busy");
		a.setPhase("idle");
		await Bun.sleep(150);
		const notes = b.inbox().notifies;
		expect(notes).toHaveLength(1);
		expect(notes[0].at).toBe(first.at);
		// Presence is not a message: nothing was delivered or queued.
		expect(receivedB).toHaveLength(0);
		expect(b.inbox().pending.count).toBe(0);
	});

	test("registration stays readable by the previous release", async () => {
		const dir = tempDir("peer-e2e-registration-");
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", []),
		});
		cleanups.push(async () => {
			await a.stop();
		});
		await a.start();

		const written = JSON.parse(readFileSync(peerPaths(dir, process.platform, process.getuid?.() ?? 0, dir).registrationPathFor(a.instanceId), "utf8"));
		// The previous release only reads protocol === 1 registrations, and it
		// must keep discovering this session during a rolling upgrade; notify
		// support is advertised by its own field, which old readers ignore.
		expect(written.protocol).toBe(1);
		expect(written.notify).toBe(true);
	});

	test("status names this session first and prints each peer's cwd", async () => {
		const dir = tempDir("peer-e2e-status-");
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "sa", name: "alpha", cwd: "/tmp/alpha-dir" },
			host: host("alpha", []),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "sb", name: "beta", cwd: "/tmp/beta-dir" },
			host: host("beta", []),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const text = a.status();
		expect(text).toContain("This session:");
		expect(text).toContain("alpha");
		expect(text).toContain("cwd=/tmp/alpha-dir");
		expect(text).toContain("beta");
		expect(text).toContain("cwd=/tmp/beta-dir");
		// The self line comes first, so a reader knows which row is "me".
		expect(text.indexOf("This session:")).toBeLessThan(text.indexOf("beta"));
	});

	test("a directory name with a newline stays on one row", async () => {
		const dir = mkdtempSync(join(tmpdir(), "peer-status-"));
		cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "sa", name: "alpha", cwd: "/tmp/alpha\ndir" },
			host: host("alpha", []),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "sb", name: "beta", cwd: "/tmp/beta\tdir" },
			host: host("beta", []),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const text = a.status();
		// One row per session: a control character in the path must not
		// split a row into two.
		expect(text.split("\n").filter((line) => line.includes("cwd=")).length).toBe(2);
		expect(text).toContain("cwd=/tmp/alpha dir");
		expect(text).toContain("cwd=/tmp/beta dir");
	});

	test("a duplicate messageId is refused by the receiver", async () => {
		const dir = tempDir("peer-e2e-dup-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		await a.send({ target: "beta", text: "first", messageId: "dup-1" });
		await expect(a.send({ target: "beta", text: "second", messageId: "dup-1" })).rejects.toThrow(DeliveryError);
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("first");
	});

	test("a message sent while latched is held and delivered on resume", async () => {
		const dir = tempDir("peer-e2e-latch-retry-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		b.latch();
		// The latched receiver holds the message instead of dropping it:
		// the sender gets a "queued" receipt (its durable row settles as
		// sent) and the body survives in the receiver's pending queue.
		const receipt = await a.send({ target: "beta", text: "retry me" });
		expect(receipt.status).toBe("queued");
		expect(b.inbox().pending.count).toBe(1);
		expect(b.inbox().pending.rows[0]?.held).toBe(true);
		expect(received).toHaveLength(0);

		b.resume();
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("retry me");
		expect(b.inbox().pending.count).toBe(0);
	});

	test("concurrent flushes submit a held row only once", async () => {
		const dir = tempDir("peer-e2e-latch-double-flush-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		b.latch();
		await a.send({ target: "beta", text: "only once" });
		expect(b.inbox().pending.count).toBe(1);

		// Two flushes at once (agent_start's resume and agent_settled's
		// flush) must not submit the same row twice.
		b.resume();
		await b.flushPending();
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("only once");
		expect(b.inbox().pending.count).toBe(0);
	});

	test("queued inbound survives a receiver restart", async () => {
		const dir = tempDir("peer-e2e-pending-");
		const received: IncomingDetails[] = [];
		let canSubmit = false;
		const busyHost: PeerServiceHost = {
			name: "beta",
			submit(details) {
				received.push(details);
			},
			canSubmit: () => canSubmit,
			authority: (details) => `authority:${details.from.name}`,
			notify: () => {},
		};
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: busyHost });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// Pin the umask the mode assertions were written against, so the
		// 0o600 check cannot pass or fail because of the caller's umask.
		const previousUmask = process.umask(0o022);
		try {
			const receipt = await a.send({ target: "beta", text: "x".repeat(200_000) });
			expect(receipt.status).toBe("queued");
			expect(b.inbox().pending.count).toBe(1);
			const pendingDir = join(dir, "peer-pending");
			const pendingFiles = readdirSync(pendingDir).filter((name) => name.endsWith(".json"));
			expect(pendingFiles).toHaveLength(1);
			expect(statSync(pendingDir).mode & 0o777).toBe(0o700);
			expect(statSync(join(pendingDir, pendingFiles[0]!)).mode & 0o777).toBe(0o600);
		} finally {
			process.umask(previousUmask);
		}

		await b.stop();
		canSubmit = true;
		const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: busyHost });
		cleanups.push(async () => {
			await b2.stop();
		});
		await b2.start();
		expect(b2.inbox().pending.count).toBe(1);
		expect(b2.inbox().pending.rows[0]?.text).toBe("x".repeat(200_000));
		await b2.flushPending();
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("x".repeat(200_000));
	});

	test("a symlinked pending file is ignored and its target is left alone", async () => {
		const dir = tempDir("peer-e2e-pending-link-");
		const pendingDir = join(dir, "peer-pending");
		mkdirSync(pendingDir, { recursive: true });
		// The pending filename is derived from the session id the same way
		// service.ts derives it.
		const sessionId = "sb";
		const pendingName = `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}.json`;
		const target = join(dir, "elsewhere.json");
		const sender = {
			version: 1,
			protocol: 1,
			id: "alpha",
			instanceId: "ia1",
			name: "alpha",
			cwd: "/tmp",
			pid: 1,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			status: "idle",
			inbound: "accept",
			socketPath: join(dir, "a.sock"),
			ref: "alpha [deadbeef]",
		};
		writeFileSync(
			target,
			JSON.stringify({
				sessionId,
				rows: [
					{
						key: "k1",
						sender,
						frame: { v: 1, type: "message", requestId: "r1", messageId: "m1", text: "planted", summary: "planted", sentAt: Date.now() },
						details: { from: sender, text: "planted", summary: "planted", messageId: "m1", sentAt: Date.now() },
						createdAt: Date.now(),
						attempts: 0,
					},
				],
			}),
		);
		chmodSync(target, 0o644);
		symlinkSync(target, join(pendingDir, pendingName));

		const received: IncomingDetails[] = [];
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b.stop();
		});
		await b.start();
		// The link is never followed: no rows replay, and the target keeps
		// its mode (a followed chmod would have tightened it to 0o600).
		expect(b.inbox().pending.count).toBe(0);
		expect(statSync(target).mode & 0o777).toBe(0o644);
	});

	test.skipIf(process.getuid?.() === 0)("a mode-000 pending file is tightened and its rows still load", async () => {
		const dir = tempDir("peer-e2e-pending-mode-");
		const pendingDir = join(dir, "peer-pending");
		mkdirSync(pendingDir, { recursive: true });
		const sessionId = "sb";
		const pendingName = `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}.json`;
		const sender = {
			version: 1,
			protocol: 1,
			id: "alpha",
			instanceId: "ia1",
			name: "alpha",
			cwd: "/tmp",
			pid: 1,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			status: "idle",
			inbound: "accept",
			socketPath: join(dir, "a.sock"),
			ref: "alpha [deadbeef]",
		};
		const pendingPath = join(pendingDir, pendingName);
		writeFileSync(
			pendingPath,
			JSON.stringify({
				sessionId,
				rows: [
					{
						key: "k1",
						sender,
						frame: { v: 1, type: "message", requestId: "r1", messageId: "m1", text: "queued", summary: "queued", sentAt: Date.now() },
						details: { from: sender, text: "queued", summary: "queued", messageId: "m1", sentAt: Date.now() },
						createdAt: Date.now(),
						attempts: 0,
					},
				],
			}),
		);
		chmodSync(pendingPath, 0o000);

		const received: IncomingDetails[] = [];
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b.stop();
		});
		await b.start();
		expect(b.inbox().pending.count).toBe(1);
		expect(statSync(pendingPath).mode & 0o777).toBe(0o600);
	});

	test("pending rows past the wire limits are dropped on load", async () => {
		const dir = tempDir("peer-e2e-pending-oversize-");
		const pendingDir = join(dir, "peer-pending");
		mkdirSync(pendingDir, { recursive: true });
		const sessionId = "sb";
		const pendingName = `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}.json`;
		const sender = {
			version: 1,
			protocol: 1,
			id: "alpha",
			instanceId: "ia1",
			name: "alpha",
			cwd: "/tmp",
			pid: 1,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			status: "idle",
			inbound: "accept",
			socketPath: join(dir, "a.sock"),
			ref: "alpha [deadbeef]",
		};
		const row = (messageId: string, text: string) => ({
			key: messageId,
			sender,
			frame: { v: 1, type: "message", requestId: `r-${messageId}`, messageId, text, summary: text.slice(0, 80), sentAt: Date.now() },
			details: { from: sender, text, summary: text.slice(0, 80), messageId, sentAt: Date.now() },
			createdAt: Date.now(),
			attempts: 0,
		});
		writeFileSync(
			join(pendingDir, pendingName),
			JSON.stringify({
				sessionId,
				rows: [
					// A live send would have refused this text; a hand-edited or
					// corrupt file must not smuggle it back in on restart.
					row("m-big", "x".repeat(MAX_MESSAGE_CHARS + 1)),
					// Under the char limit but over the frame byte limit: 400k
					// euro signs are 400k code points yet ~1.2 MB on the wire.
					row("m-frame", "€".repeat(400_000)),
					// Malformed rows the wire path's isMessage would refuse:
					// a lone surrogate and a missing summary.
					row("m-surrogate", "\ud800"),
					{ ...row("m-nosummary", "no summary"), details: { from: sender, text: "no summary", messageId: "m-nosummary", sentAt: Date.now() } },
					{ ...row("m-longsummary", "x"), details: { from: sender, text: "x", summary: "s".repeat(201), messageId: "m-longsummary", sentAt: Date.now() } },
					row("m-ok", "still valid"),
				],
			}),
		);

		const received: IncomingDetails[] = [];
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b.stop();
		});
		await b.start();
		expect(b.inbox().pending.count).toBe(1);
		expect(b.inbox().pending.rows[0]?.text).toBe("still valid");
	});

	test("pending load stops at MAX_PENDING rows", async () => {
		const dir = tempDir("peer-e2e-pending-cap-");
		const pendingDir = join(dir, "peer-pending");
		mkdirSync(pendingDir, { recursive: true });
		const sessionId = "sb";
		const pendingName = `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}.json`;
		const sender = {
			version: 1,
			protocol: 1,
			id: "alpha",
			instanceId: "ia1",
			name: "alpha",
			cwd: "/tmp",
			pid: 1,
			startedAt: Date.now(),
			updatedAt: Date.now(),
			status: "idle",
			inbound: "accept",
			socketPath: join(dir, "a.sock"),
			ref: "alpha [deadbeef]",
		};
		const row = (n: number) => ({
			key: `m-${n}`,
			sender: { ...sender, instanceId: `ia-${n}` },
			frame: { v: 1, type: "message", requestId: `r-${n}`, messageId: `m-${n}`, text: `msg ${n}`, summary: `msg ${n}`, sentAt: Date.now() },
			details: { from: { ...sender, instanceId: `ia-${n}` }, text: `msg ${n}`, summary: `msg ${n}`, messageId: `m-${n}`, sentAt: Date.now() },
			createdAt: Date.now(),
			attempts: 0,
		});
		writeFileSync(
			join(pendingDir, pendingName),
			JSON.stringify({
				sessionId,
				rows: Array.from({ length: MAX_PENDING + 5 }, (_, n) => row(n)),
			}),
		);

		const received: IncomingDetails[] = [];
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b.stop();
		});
		await b.start();
		expect(b.inbox().pending.count).toBe(MAX_PENDING);
	});

	test("a hex session name resolves as a target, not as an instanceId prefix", async () => {
		// Production names are session-id prefixes (8 hex chars) and ids are
		// full uuids, so a bare name must not be read as an instanceId prefix.
		const dir = tempDir("peer-e2e-hexname-");
		const received: IncomingDetails[] = [];
		const sessionId = "01a22246-fd9d-7328-af1a-3b4d2e0a8a70";
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "01a22246", cwd: "/tmp" }, host: host("01a22246", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const receipt = await a.send({ target: "01a22246", text: "hello by name" });
		expect(["accepted", "submitted", "queued"]).toContain(receipt.status);
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("hello by name");
	});

	test("an instanceId prefix still resolves when no peer carries that name", async () => {
		const dir = tempDir("peer-e2e-prefix-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const target = a.list().find((peer) => peer.name === "beta")!.instanceId.slice(0, 8);
		const receipt = await a.send({ target, text: "hello by ref" });
		expect(["accepted", "submitted", "queued"]).toContain(receipt.status);
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("hello by ref");
	});

	test("an exact name wins over a competing instanceId prefix", async () => {
		// The two ways to match overlap: a peer's NAME can be the same hex
		// string another peer's instanceId starts with. The name is what
		// the listing shows, so the exact name must win.
		const dir = tempDir("peer-e2e-competing-");
		const byName: IncomingDetails[] = [];
		const byPrefix: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const named = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "01a22246-fd9d-7328-af1a-3b4d2e0a8a70", name: "01a22246", cwd: "/tmp" }, host: host("01a22246", byName) });
		const prefixed = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sc", instanceId: `01a22246${"c".repeat(24)}`, name: "charlie", cwd: "/tmp" }, host: host("charlie", byPrefix) });
		cleanups.push(async () => {
			await a.stop();
			await named.stop();
			await prefixed.stop();
		});
		await a.start();
		await named.start();
		await prefixed.start();

		// charlie's instanceId starts with the hex string that is also
		// 01a22246's name, so both branches match and the winner matters.

		const receipt = await a.send({ target: "01a22246", text: "hello by exact name" });
		expect(["accepted", "submitted", "queued"]).toContain(receipt.status);
		await Bun.sleep(50);
		expect(byName).toHaveLength(1);
		expect(byName[0].text).toBe("hello by exact name");
		expect(byPrefix).toHaveLength(0);
	});

	test("unknown target is refused before any socket work", async () => {
		const dir = tempDir("peer-e2e-unknown-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		cleanups.push(async () => {
			await a.stop();
		});
		await a.start();
		const attempt = a.send({ target: "nobody", text: "hi" });
		await expect(attempt).rejects.toThrow(/No live peer matches/);
		// #223: the refusal teaches the accepted target forms.
		await expect(attempt).rejects.toThrow(/Valid targets/);
	});

	test("a peer named pueue:42 is not reachable by the bare reserved target", async () => {
		const dir = tempDir("peer-e2e-reserved-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const named = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "pueue:42", cwd: "/tmp" }, host: host("pueue:42", received) });
		cleanups.push(async () => {
			await a.stop();
			await named.stop();
		});
		await a.start();
		await named.start();

		// The bare form is reserved for a subagent run, so the delivery
		// service refuses it as a peer name (spec story 50).
		await expect(a.send({ target: "pueue:42", text: "hi" })).rejects.toThrow(/No live peer matches/);
		expect(received).toHaveLength(0);

		// The qualified form still reaches the peer.
		const peer = a.list().find((candidate) => candidate.name === "pueue:42")!;
		const receipt = await a.send({ target: `pueue:42 [${peer.instanceId.slice(0, 8)}]`, text: "hello by ref" });
		expect(["accepted", "submitted", "queued"]).toContain(receipt.status);
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("hello by ref");
	});

	test("inbound refuse drops messages with a receipt", async () => {
		const dir = tempDir("peer-e2e-refuse-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();
		b.setInbound("refuse");
		await Bun.sleep(20);
		await expect(a.send({ target: "beta", text: "hello" })).rejects.toThrow(DeliveryError);
		await Bun.sleep(20);
		expect(received).toHaveLength(0);
	});

	test("inbox reports latch state and recent inbound statuses", async () => {
		const dir = tempDir("peer-e2e-inbox-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();
		expect(b.inbox().self.latched).toBe(false);

		await a.send({ target: "beta", text: "hello" });
		await Bun.sleep(50);
		const inbox = b.inbox();
		expect(inbox.recent[0]?.status).toBe("accepted");
		expect(inbox.pending.count).toBe(0);
		expect(inbox.admission.senders).toBeGreaterThan(0);

		b.latch();
		expect(b.inbox().self.latched).toBe(true);
		b.resume();
		expect(b.inbox().self.latched).toBe(false);
	});

	test("inbox history keeps the inbound body and delivery state", async () => {
		const dir = tempDir("peer-e2e-history-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		await a.send({ target: "beta", text: "history body check" });
		await Bun.sleep(50);
		const history = b.inbox().history;
		expect(history).toHaveLength(1);
		expect(history[0]?.text).toBe("history body check");
		expect(history[0]?.state).toBe("accepted");
		expect(history[0]?.from.name).toBe("alpha");
	});

	test("history records a refused message with its body", async () => {
		const dir = tempDir("peer-e2e-history-refused-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();
		b.setInbound("refuse");
		await Bun.sleep(20);
		await expect(a.send({ target: "beta", text: "turned away" })).rejects.toThrow(DeliveryError);
		await Bun.sleep(20);
		const history = b.inbox().history;
		expect(history).toHaveLength(1);
		expect(history[0]?.text).toBe("turned away");
		expect(history[0]?.state).toBe("refused");
	});

	test("history keeps the newest 100 messages", async () => {
		const dir = tempDir("peer-e2e-history-cap-");
		// Five senders, 21 messages each: one sender alone would hit the
		// per-sender rate limit (30 tokens, refilled at 0.5/s) long before
		// the 100-row cap is reached.
		const senders = ["alpha", "beta", "gamma", "delta", "epsilon"].map((name, index) =>
			createPeerService({
				agentDir: dir,
				tmpRoot: dir,
				session: { id: `s${index}`, name, cwd: "/tmp" },
				host: host(name, []),
			}),
		);
		const receiver = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "receiver", name: "receiver", cwd: "/tmp" },
			host: host("receiver", []),
		});
		cleanups.push(async () => {
			for (const sender of senders) await sender.stop();
			await receiver.stop();
		});
		for (const sender of senders) await sender.start();
		await receiver.start();
		for (let round = 0; round < 21; round += 1) {
			for (const [index, sender] of senders.entries()) {
				await sender.send({ target: "receiver", text: `s${index}-m${round}` });
			}
		}
		await Bun.sleep(50);
		const history = receiver.inbox().history;
		expect(history).toHaveLength(100);
		// The five oldest arrivals are evicted; the newest is kept.
		expect(history.some((row) => row.text === "s0-m0")).toBe(false);
		expect(history.some((row) => row.text === "s4-m20")).toBe(true);
	});

	test("history trims a long body and keeps two senders' ids apart", async () => {
		const dir = tempDir("peer-e2e-history-trim-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const c = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sc", name: "gamma", cwd: "/tmp" }, host: host("gamma", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await a.stop();
			await c.stop();
			await b.stop();
		});
		await a.start();
		await c.start();
		await b.start();
		const long = "x".repeat(2500);
		await a.send({ target: "beta", text: long, messageId: "shared-1" });
		await c.send({ target: "beta", text: "from gamma", messageId: "shared-1" });
		await Bun.sleep(50);
		const history = b.inbox().history;
		expect(history).toHaveLength(2);
		expect(history.find((row) => row.from.name === "alpha")?.text).toHaveLength(2000);
		expect(history.find((row) => row.from.name === "gamma")?.text).toBe("from gamma");
	});

	test("a message sent while the receiver is busy is queued and delivered when its turn ends", async () => {
		const dir = tempDir("peer-e2e-busy-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// The receiver is mid-turn: a steer would interrupt it, so the
		// message waits for the turn to end. Every assertion below follows
		// an awaited call, so no sleep is needed: send() resolves after the
		// receiver's deliver() queued the row, and flushPending() resolves
		// after every submission settled.
		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "after your turn" });
		expect(receipt.status).toBe("queued");
		expect(received).toHaveLength(0);
		expect(b.inbox().pending.count).toBe(1);
		expect(b.inbox().pending.rows[0]?.busy).toBe(true);
		expect(b.inbox().pending.rows[0]?.held).toBe(false);

		// A flush while the turn is still running must not deliver.
		await b.flushPending();
		expect(received).toHaveLength(0);
		expect(b.inbox().pending.count).toBe(1);

		// The turn ends: the queued message lands.
		b.setPhase("idle");
		await b.flushPending();
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("after your turn");
		expect(b.inbox().pending.count).toBe(0);
	});

	test("a sender cannot fill the shared pending queue while the receiver is busy", async () => {
		const dir = tempDir("peer-e2e-busy-per-sender-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// The receiver is mid-turn, so every message waits in the shared
		// queue. One sender must not be able to occupy all of it.
		b.setPhase("busy");
		const statuses: string[] = [];
		for (let i = 0; i < MAX_PENDING_PER_SENDER + 2; i += 1) {
			try {
				statuses.push((await a.send({ target: "beta", text: `mail ${i}` })).status);
			} catch (error) {
				// A refused receipt is an error on the sender side.
				statuses.push(error instanceof DeliveryError ? error.code : "error");
			}
		}
		expect(statuses.filter((status) => status === "queued")).toHaveLength(MAX_PENDING_PER_SENDER);
		expect(statuses.filter((status) => status === "queue_full")).toHaveLength(2);
		expect(b.inbox().pending.count).toBe(MAX_PENDING_PER_SENDER);
	});

	test("a queue_full refusal stays admissible so the sender's retry is not refused as a duplicate", async () => {
		const dir = tempDir("peer-e2e-queue-full-retry-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// Fill the per-sender quota, then send one more message with a
		// fixed messageId. The refusal is retryable, so the same messageId
		// must be admissible again: a dedup record would refuse the retry
		// as a duplicate and the message would be lost.
		b.setPhase("busy");
		const fixed = "fixed-message-id";
		for (let i = 0; i < MAX_PENDING_PER_SENDER; i += 1) {
			await a.send({ target: "beta", text: `mail ${i}` });
		}
		let refused = "";
		try {
			await a.send({ target: "beta", text: "retry me", messageId: fixed });
		} catch (error) {
			refused = error instanceof DeliveryError ? error.code : "error";
		}
		expect(refused).toBe("queue_full");

		// The retry carries the same messageId and text. It must not be
		// refused as a duplicate; the queue is still full, so the retry is
		// refused the same way, with a retryable code.
		let retryCode = "";
		try {
			await a.send({ target: "beta", text: "retry me", messageId: fixed });
			retryCode = "accepted";
		} catch (error) {
			retryCode = error instanceof DeliveryError ? error.code : "error";
		}
		expect(retryCode).toBe("queue_full");
	});

	test("the charged bytes of a row cover the turn-end stamp it gets later", () => {
		const sender: PublicPeer = {
			version: 2,
			protocol: 1,
			id: "alpha",
			instanceId: "alpha-1",
			name: "alpha",
			cwd: "/tmp",
			pid: 1,
			startedAt: 1,
			updatedAt: 1,
			status: "idle",
			inbound: "accept",
			socketPath: "/tmp/alpha.sock",
			ref: "alpha",
		};
		const row = {
			key: "sb:m0",
			sender,
			frame: {
				v: 1 as const,
				type: "message" as const,
				requestId: "r0",
				messageId: "m0",
				text: "mail",
				summary: "mail",
				sentAt: 1,
			},
			details: {
				from: sender,
				text: "mail",
				summary: "mail",
				messageId: "m0",
				sentAt: 1,
			},
			createdAt: 1,
			attempts: 0,
		};
		const charged = pendingRowBytes(row);
		// The stamp is written after admission, so the charged count has to
		// cover the row once the stamp is on it. Measure the row as it will
		// actually be stored: a real 13-digit stamp, serialized with every
		// other field, must fit in the charged budget. Comparing two
		// `pendingRowBytes` calls would be vacuous, because both use the
		// same placeholder.
		const storedBytes = Buffer.byteLength(JSON.stringify({ ...row, releaseAt: Date.now() })) + 1;
		expect(storedBytes).toBeLessThanOrEqual(charged);
		// And the reserve is real: the unstamped row alone is smaller than
		// the charged count, so the difference is the stamp's room.
		expect(charged).toBeGreaterThan(Buffer.byteLength(JSON.stringify(row)) + 1);
	});

	test("a restored queue keeps a row the sender was already told was queued", async () => {
		const dir = tempDir("peer-e2e-restore-keeps-confirmed-");
		const pendingDir = join(dir, "peer-pending");
		mkdirSync(pendingDir, { recursive: true });
		// A queue written before the byte cap existed: two confirmed rows
		// whose total size is over the byte cap. The restore path must keep
		// both: the sender was told "queued" and settles that receipt as
		// sent, so dropping a row would lose the message for good.
		const sessionId = "sb";
		const fileName = `${sessionId}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}.json`;
		const big = "y".repeat(MAX_MESSAGE_CHARS);
		const rows = [0, 1, 2, 3, 4].map((index) => ({
			key: `sb:m${index}`,
			sender: {
				id: "alpha",
				instanceId: "alpha-1",
				name: "alpha",
				ref: "alpha",
				cwd: "/tmp",
				gitContext: null,
			},
			frame: {
				v: 1,
				type: "message",
				requestId: `r${index}`,
				messageId: `m${index}`,
				text: big,
				summary: `mail ${index}`,
				sentAt: 1,
			},
			details: {
				from: {
					id: "alpha",
					instanceId: "alpha-1",
					name: "alpha",
					ref: "alpha",
					cwd: "/tmp",
					gitContext: null,
				},
				text: big,
				summary: `mail ${index}`,
				messageId: `m${index}`,
				sentAt: 1,
			},
			createdAt: Date.now(),
			attempts: 0,
		}));
		writeFileSync(join(pendingDir, fileName), JSON.stringify({ sessionId, rows }), { mode: 0o600 });

		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await b.stop();
		});
		await b.start();
		expect(b.inbox().pending.count).toBe(5);
	});

	test("a restored queue is trimmed to the per-sender cap", async () => {
		const dir = tempDir("peer-e2e-restore-per-sender-");
		const pendingDir = join(dir, "peer-pending");
		mkdirSync(pendingDir, { recursive: true });
		// A queue written before the per-sender cap existed: seven rows from
		// one sender. The restore path must keep at most the cap.
		const sessionId = "sb";
		const fileName = `${sessionId}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}.json`;
		const rows = Array.from({ length: MAX_PENDING_PER_SENDER + 2 }, (_, index) => ({
			key: `sb:m${index}`,
			sender: {
				id: "alpha",
				instanceId: "alpha-1",
				name: "alpha",
				ref: "alpha",
				cwd: "/tmp",
				gitContext: null,
			},
			frame: {
				v: 1,
				type: "message",
				requestId: `r${index}`,
				messageId: `m${index}`,
				text: `mail ${index}`,
				summary: `mail ${index}`,
				sentAt: 1,
			},
			details: {
				from: {
					id: "alpha",
					instanceId: "alpha-1",
					name: "alpha",
					ref: "alpha",
					cwd: "/tmp",
					gitContext: null,
				},
				text: `mail ${index}`,
				summary: `mail ${index}`,
				messageId: `m${index}`,
				sentAt: 1,
			},
			createdAt: Date.now(),
			attempts: 0,
		}));
		writeFileSync(join(pendingDir, fileName), JSON.stringify({ sessionId, rows }), { mode: 0o600 });

		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: sessionId, name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await b.stop();
		});
		await b.start();
		expect(b.inbox().pending.count).toBe(MAX_PENDING_PER_SENDER);
	});

	test("a busy queue refuses a row that does not fit its byte budget", async () => {
		const dir = tempDir("peer-e2e-busy-bytes-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// Each row stores the message in both `frame` and `details`, so a
		// 900k payload costs about 1.8 MB per row: only two rows fit under
		// the 4 MB budget, and the third is refused by the byte cap, well
		// before the per-sender cap of five rows would apply.
		b.setPhase("busy");
		const big = "x".repeat(900_000);
		const statuses: string[] = [];
		for (let i = 0; i < MAX_PENDING_PER_SENDER; i += 1) {
			try {
				statuses.push((await a.send({ target: "beta", text: `${i}:${big}` })).status);
			} catch (error) {
				statuses.push(error instanceof DeliveryError ? error.code : "error");
			}
		}
		// Exactly two rows fit under the 4 MB budget, so the last three
		// sends are refused and the queue holds exactly the two survivors.
		expect(statuses).toEqual(["queued", "queued", "queue_full", "queue_full", "queue_full"]);
		expect(b.inbox().pending.count).toBe(2);
	});

	test("the turn-end stamp does not push the persisted queue past the byte cap", async () => {
		const dir = tempDir("peer-e2e-stamp-bytes-");
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", []) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// Fill the queue to just under the byte cap with big rows, then end
		// the turn: every row gets a turn-end stamp, which grows the file.
		// The stamp's room has to be reserved at admission, so the file
		// stays under the cap.
		b.setPhase("busy");
		// Size the rows so four of them fit under the cap with a wide
		// margin and a fifth clearly cannot: pendingRowBytes reserves the
		// stamp's room, so the fifth row is refused. Without that
		// reservation the fifth row fits and the stamped file would land
		// past MAX_PENDING_BYTES, which is exactly the failure this test
		// exists to catch. The sizes must not sit on the cap's boundary:
		// row overhead differs a little between environments, and a row
		// that lands a few bytes under the boundary flips the outcome.
		const big = "x".repeat(450_000);
		const statuses: string[] = [];
		for (let i = 0; i < MAX_PENDING_PER_SENDER; i += 1) {
			try {
				statuses.push((await a.send({ target: "beta", text: `${i}:${big}` })).status);
			} catch (error) {
				// The byte cap refuses the fifth row; that is the point of
				// the test, so a refusal is expected here.
				statuses.push(error instanceof DeliveryError ? error.code : "error");
			}
		}
		expect(statuses).toEqual(["queued", "queued", "queued", "queued", "queue_full"]);
		b.setPhase("idle");

		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { releaseAt?: number }[] };
		expect(stored.rows).toHaveLength(4);
		expect(stored.rows.every((row) => typeof row.releaseAt === "number")).toBe(true);
		expect(statSync(pendingPath).size).toBeLessThanOrEqual(MAX_PENDING_BYTES);
	});

	test("a plain row parked through a busy turn is not expired at the turn end", async () => {
		const dir = tempDir("peer-e2e-plain-busy-");
		const received: IncomingDetails[] = [];
		// The receiver cannot take rows right now, so a message that
		// arrives while idle waits as a plain queued row with the short
		// queue TTL.
		let canSubmit = false;
		const plainHost: PeerServiceHost = {
			name: "beta",
			submit(details) {
				received.push(details);
			},
			canSubmit: () => canSubmit,
			authority: (details) => `authority:${details.from.name}`,
			notify: () => {},
		};
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: plainHost });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const receipt = await a.send({ target: "beta", text: "plain mail" });
		expect(receipt.status).toBe("queued");
		expect(b.inbox().pending.rows[0]?.busy).toBe(false);
		expect(b.inbox().pending.rows[0]?.held).toBe(false);

		// A turn starts and runs longer than the plain queue TTL. The row
		// cannot be submitted mid-turn, so it must not expire mid-turn
		// either: expiring it would drop a message that never got a
		// delivery attempt.
		b.setPhase("busy");
		const realNow = Date.now;
		try {
			Date.now = () => realNow() + QUEUE_TTL_MS + 1000;
			await b.flushPending();
			expect(b.inbox().pending.count).toBe(1);
			// The turn ends while the clock is still advanced: the turn-end
			// stamp has to be the real turn end, so the stamp is taken
			// inside the advanced clock. A stamp taken later would start
			// the row's TTL at a moment the row never saw.
			b.setPhase("idle");
		} finally {
			Date.now = realNow;
		}

		// The turn ends: the row's TTL restarts from the turn end, and it
		// delivers once the host can submit again.
		canSubmit = true;
		await b.flushPending();
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("plain mail");
		expect(b.inbox().pending.count).toBe(0);
	});

	test("a busy-held row survives a receiver restart with its hold and TTL anchor intact", async () => {
		const dir = tempDir("peer-e2e-busy-restart-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "busy mail" });
		expect(receipt.status).toBe("queued");
		expect(b.inbox().pending.rows[0]?.busy).toBe(true);
		await b.stop();

		// Age the persisted row past the busy TTL. A restart re-anchors the
		// TTL to the new service's start, so a clock anchored to createdAt
		// would drop the row here; the row must survive.
		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { createdAt: number }[] };
		stored.rows[0]!.createdAt = Date.now() - BUSY_HOLD_TTL_MS - 1000;
		writeFileSync(pendingPath, JSON.stringify(stored));

		// A restart mid-turn reloads the row from disk. Its busy TTL
		// anchors to the new service's start, so the wait during the
		// restart does not count against it.
		const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b2.stop();
		});
		await b2.start();
		expect(b2.inbox().pending.count).toBe(1);
		expect(b2.inbox().pending.rows[0]?.busy).toBe(true);
		expect(b2.inbox().pending.rows[0]?.held).toBe(false);

		// Still mid-turn after the restart: a flush must not deliver.
		b2.setPhase("busy");
		await b2.flushPending();
		expect(received).toHaveLength(0);

		b2.setPhase("idle");
		await b2.flushPending();
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("busy mail");
	});

	test("a later turn does not restart a busy row's TTL clock", async () => {
		const dir = tempDir("peer-e2e-busy-release-once-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "wait for me" });
		expect(receipt.status).toBe("queued");
		b.setPhase("idle");

		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const first = (JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { releaseAt?: number }[] }).rows[0]?.releaseAt;
		expect(typeof first).toBe("number");

		// A later turn must leave the stamp alone, so the row expires one
		// hour after the turn it actually waited on.
		b.setPhase("busy");
		b.setPhase("idle");
		const second = (JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { releaseAt?: number }[] }).rows[0]?.releaseAt;
		expect(second).toBe(first);
	});

	test("a plain row parked through a busy turn keeps its turn-end anchor across a restart", async () => {
		const dir = tempDir("peer-e2e-plain-restart-");
		const received: IncomingDetails[] = [];
		// The receiver cannot take rows right now, so the message arrives as
		// a plain queued row, not a busy-held one. A busy row carries a
		// one-hour TTL, so a test that only saw a busy row could not tell a
		// plain-row restore that ignores the turn-end stamp from one that
		// honors it.
		let canSubmit = false;
		const plainHost: PeerServiceHost = {
			name: "beta",
			submit(details) {
				received.push(details);
			},
			canSubmit: () => canSubmit,
			authority: (details) => `authority:${details.from.name}`,
			notify: () => {},
		};
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: plainHost });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// The row arrives while the receiver is idle but cannot submit, so
		// it waits as a plain queued row with the short queue TTL.
		const receipt = await a.send({ target: "beta", text: "plain mail" });
		expect(receipt.status).toBe("queued");
		expect(b.inbox().pending.rows[0]?.busy).toBe(false);
		expect(b.inbox().pending.rows[0]?.held).toBe(false);

		// A turn starts and runs past the plain queue TTL. The row must not
		// expire mid-turn, and the turn end stamps its anchor.
		b.setPhase("busy");
		const realNow = Date.now;
		try {
			Date.now = () => realNow() + QUEUE_TTL_MS + 1000;
			await b.flushPending();
			expect(b.inbox().pending.count).toBe(1);
			b.setPhase("idle");
		} finally {
			Date.now = realNow;
		}

		// Age the persisted row past the plain queue TTL, but keep the
		// stamped turn end inside it: the row must survive the restart,
		// because its TTL runs from the turn end, not from its arrival.
		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { createdAt: number; releaseAt?: number }[] };
		stored.rows[0]!.createdAt = Date.now() - QUEUE_TTL_MS - 1000;
		writeFileSync(pendingPath, JSON.stringify(stored));

		const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b2.stop();
		});
		await b2.start();
		expect(b2.inbox().pending.count).toBe(1);
	});

	test("a busy row restored from disk expires mid-turn once its busy TTL is up", async () => {
		const dir = tempDir("peer-e2e-busy-restored-expire-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "busy mail" });
		expect(receipt.status).toBe("queued");
		await b.stop();

		// Age the row past the busy TTL without a recorded turn end: a
		// restored row anchors at the service start, so it is dropped.
		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { createdAt: number; releaseAt?: number }[] };
		stored.rows[0]!.createdAt = Date.now() - BUSY_HOLD_TTL_MS - 1000;
		delete stored.rows[0]!.releaseAt;
		writeFileSync(pendingPath, JSON.stringify(stored));

		const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b2.stop();
		});
		await b2.start();
		// The row is loaded (the restart re-anchors its TTL), and then the
		// busy TTL expires it while the turn is still running.
		expect(b2.inbox().pending.count).toBe(1);
		b2.setPhase("busy");
		const realNow = Date.now;
		try {
			Date.now = () => realNow() + BUSY_HOLD_TTL_MS + 1000;
			await b2.flushPending();
			expect(b2.inbox().pending.count).toBe(0);
			expect(received).toHaveLength(0);
		} finally {
			Date.now = realNow;
		}
	});

	test("a busy row whose recorded turn end is past the TTL is dropped at load", async () => {
		const dir = tempDir("peer-e2e-busy-expired-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "stale busy mail" });
		expect(receipt.status).toBe("queued");
		await b.stop();

		// The turn the row waited on ended, and the wait ran past the busy
		// TTL before this restart: the row must not be reloaded.
		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { createdAt: number; releaseAt?: number }[] };
		const stale = Date.now() - BUSY_HOLD_TTL_MS - 1000;
		stored.rows[0]!.createdAt = stale - 1000;
		stored.rows[0]!.releaseAt = stale;
		writeFileSync(pendingPath, JSON.stringify(stored));

		const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await b2.stop();
		});
		await b2.start();
		expect(b2.inbox().pending.count).toBe(0);
	});
});