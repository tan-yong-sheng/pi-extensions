// peer-status.test.ts
//
// Covers the two ADR-0011 additions on their own, so peer-native.test.ts
// stays untouched: the one-line status an idle notify carries, and the
// branch/cwd detail an ambiguous target names. The end-to-end exchange path
// is already covered by peer-native.test.ts.

import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
import type { GitContext, IncomingDetails } from "./protocol.ts";
import { assistantStatus } from "./assistant-status.ts";
import { notifyStatus, notifySuffix, oneLine, peerCandidate } from "./notify-status.ts";
import { isNotify } from "./protocol.ts";
import type { Peer } from "./protocol.ts";

function tempDir(prefix: string): string {
	return join(tmpdir(), `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
}

function host(name: string, received: IncomingDetails[], gitContext?: PeerServiceHost["gitContext"]): PeerServiceHost {
	return {
		name,
		submit(details) {
			received.push(details);
		},
		canSubmit: () => true,
		authority: () => "authority",
		notify: () => {},
		gitContext,
	};
}

function peer(overrides: Partial<Peer> = {}): Peer {
	return {
		version: 1,
		protocol: 2,
		id: "alpha",
		instanceId: "0123456789abcdef0123456789abcdef",
		name: "alpha",
		cwd: "/tmp/alpha",
		pid: 1,
		startedAt: 1,
		updatedAt: 1,
		status: "idle",
		inbound: "accept",
		notify: true,
		socketPath: "/tmp/s.sock",
		token: "0".repeat(64),
		...overrides,
	} as Peer;
}

describe("assistantStatus", () => {
	test("takes the first line of the last assistant text part", () => {
		expect(
			assistantStatus({
				role: "assistant",
				content: [
					{ type: "text", text: "first" },
					{ type: "toolCall", name: "bash" },
					{ type: "text", text: "Shipped the idle status line\nwith more detail" },
				],
			}),
		).toBe("Shipped the idle status line");
	});

	test("returns undefined for a non-assistant or textless message", () => {
		expect(assistantStatus({ role: "user", content: [{ type: "text", text: "hi" }] })).toBeUndefined();
		expect(assistantStatus({ role: "assistant", content: [{ type: "toolCall" }] })).toBeUndefined();
		expect(assistantStatus(null)).toBeUndefined();
	});

	test("skips an empty last text part and uses the previous one", () => {
		expect(
			assistantStatus({
				role: "assistant",
				content: [
					{ type: "text", text: "Real status" },
					{ type: "text", text: "   \n" },
				],
			}),
		).toBe("Real status");
	});
});

describe("notifyStatus", () => {
	test("normalizes to one bounded line and rejects junk", () => {
		expect(notifyStatus("  hello\nworld  ")).toBe("hello world");
		expect(notifyStatus("hello\nworld")).toBe("hello world");
		expect(notifyStatus("")).toBeUndefined();
		expect(notifyStatus("   ")).toBeUndefined();
		expect(notifyStatus(undefined)).toBeUndefined();
		expect(notifyStatus("x".repeat(500))).toHaveLength(200);
	});

	test("oneLine keeps the first line only", () => {
		expect(oneLine("first\nsecond")).toBe("first");
		expect(oneLine("\nsecond")).toBeUndefined();
	});
});

describe("notify frame", () => {
	test("a frame with a status still validates as a notify", () => {
		expect(isNotify({ v: 2, type: "notify", requestId: "r1", kind: "idle", at: 1, status: "done" })).toBe(true);
		expect(isNotify({ v: 2, type: "notify", requestId: "r1", kind: "idle", at: 1 })).toBe(true);
	});

	test("a frame with an over-long or non-string status is rejected", () => {
		expect(isNotify({ v: 2, type: "notify", requestId: "r1", kind: "idle", at: 1, status: "x".repeat(201) })).toBe(false);
		expect(isNotify({ v: 2, type: "notify", requestId: "r1", kind: "idle", at: 1, status: 42 })).toBe(false);
	});
});

describe("notifySuffix", () => {
	test("shows the status after the stamp", () => {
		expect(notifySuffix({ ref: "01234567", kind: "idle", at: 0, status: "Shipped it" })).toBe(
			' lastNotify=idle@1970-01-01T00:00:00.000Z "Shipped it"',
		);
	});

	test("a bad timestamp reads invalid instead of throwing", () => {
		expect(notifySuffix({ ref: "01234567", kind: "idle", at: Number.NaN })).toContain("@invalid");
	});
});

describe("peerCandidate", () => {
	const git: GitContext = { worktree: "/repo", branch: "main", head: "cccccccccccccccc" };

	test("names branch and cwd when git context is known", () => {
		expect(peerCandidate(peer(), git)).toBe("alpha [01234567] main@cccccccc cwd=/tmp/alpha");
	});

	test("names cwd only when git context is unknown", () => {
		expect(peerCandidate(peer(), null)).toBe("alpha [01234567] cwd=/tmp/alpha");
	});

	test("a detached head says detached", () => {
		expect(peerCandidate(peer(), { worktree: "/repo", branch: null, head: "dddddddddddddddd" })).toBe(
			"alpha [01234567] detached@dddddddd cwd=/tmp/alpha",
		);
	});
});

describe("peer service idle status", () => {
	test("an idle transition carries the settled turn's one-line status", async () => {
		const dir = tempDir("peer-status-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", received),
		});
		const b = createPeerService({
			agentDir: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta", []),
		});
		try {
			await a.start();
			await b.start();
			a.setPhase("busy");
			a.setPhase("idle", "Shipped the idle status line");
			await Bun.sleep(150);
			const notes = b.inbox().notifies;
			expect(notes).toHaveLength(1);
			expect(notes[0].kind).toBe("idle");
			expect(notes[0].status).toBe("Shipped the idle status line");
			expect(b.status()).toContain('lastNotify=idle@');
			expect(b.status()).toContain('"Shipped the idle status line"');
		} finally {
			await a.stop();
			await b.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an idle transition without a status stays valid and shows no status", async () => {
		const dir = tempDir("peer-status-");
		const a = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", []),
		});
		const b = createPeerService({
			agentDir: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta", []),
		});
		try {
			await a.start();
			await b.start();
			a.setPhase("busy");
			a.setPhase("idle");
			await Bun.sleep(150);
			const notes = b.inbox().notifies;
			expect(notes).toHaveLength(1);
			expect(notes[0].status).toBeUndefined();
		} finally {
			await a.stop();
			await b.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("peer service listing annotations", () => {
	test("an annotation map marks only the matching peer's row", async () => {
		const dir = tempDir("peer-annot-");
		const a = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", []),
		});
		const b = createPeerService({
			agentDir: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta", []),
		});
		try {
			await a.start();
			await b.start();
			const peers = a.list();
			const marks = new Map([[b.instanceId, " subagent=pueue:7"]]);
			const text = a.status(peers, marks);
			expect(text).toMatch(/beta \[[0-9a-f]+\][^\n]*subagent=pueue:7/);
			// The same snapshot without annotations stays byte-identical to
			// before: no mark leaks onto the row.
			expect(a.status(peers)).not.toContain("subagent=pueue:7");
		} finally {
			await a.stop();
			await b.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a peer awaiting its first prompt is marked in the listing", async () => {
		const dir = tempDir("peer-annot-");
		const a = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha", []),
		});
		const b = createPeerService({
			agentDir: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta", []),
		});
		try {
			await a.start();
			await b.start();
			b.setAwaitingFirstPrompt(true);
			expect(a.status()).toMatch(/beta \[[^\]]+\] idle awaiting-prompt inbound=/);
			// The marker clears once the first prompt lands.
			b.setAwaitingFirstPrompt(false);
			expect(a.status()).not.toContain("awaiting-prompt");
		} finally {
			await a.stop();
			await b.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
