// run-identity-publisher.test.ts
//
// When the run identity is published into the parent control inbox
// (ADR-0016).

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Peer } from "./protocol.ts";
import { createRunIdentityPublisher } from "./run-identity-publisher.ts";

function tempDir(prefix: string): string {
	const dir = join(tmpdir(), `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const INSTANCE = "0123456789abcdef0123456789abcdef";

function peer(name: string, instanceId = INSTANCE, sessionId = "session-a"): Peer {
	return {
		version: 2,
		protocol: 1,
		id: sessionId,
		instanceId,
		name,
		cwd: "/tmp",
		pid: process.pid,
		startedAt: 1,
		updatedAt: 2,
		status: "idle",
		inbound: "accept",
		socketPath: "/tmp/peer.sock",
		token: "t",
	};
}

/** The identity the inbox holds, or null when nothing was published. */
function readIdentity(inbox: string): { name?: string; instanceId?: string; sessionId?: string } | null {
	const path = join(inbox, "identity.json");
	if (!existsSync(path)) return null;
	return JSON.parse(readFileSync(path, "utf8")) as { name?: string; instanceId?: string; sessionId?: string };
}

describe("the run identity publisher", () => {
	test("a registration the peers can read is published", () => {
		const inbox = tempDir("run-identity-");
		const notes: string[] = [];
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => peer("alpha"),
			notify: (text) => notes.push(text),
		});
		try {
			publisher.publish();
			expect(readIdentity(inbox)?.name).toBe("alpha");
			expect(notes).toEqual([]);
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a registration that does not read back is not published", () => {
		// The peers read the file, so a failed write leaves them on the
		// previous name: publishing the intended one names a peer nobody
		// can resolve.
		const inbox = tempDir("run-identity-");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => null,
			notify: () => {},
		});
		try {
			publisher.publish();
			expect(readIdentity(inbox)).toBeNull();
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("an unchanged identity is not written again", () => {
		const inbox = tempDir("run-identity-");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => peer("alpha"),
			notify: () => {},
		});
		try {
			publisher.publish();
			// The write is atomic (temp file plus rename), so a rewrite
			// leaves a different file behind. The inode tells the two
			// apart where the payload does not.
			const first = statSync(join(inbox, "identity.json")).ino;
			publisher.publish();
			expect(statSync(join(inbox, "identity.json")).ino).toBe(first);
			expect(readIdentity(inbox)?.name).toBe("alpha");
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a registration that disappears forgets the published identity", () => {
		// The published address pointed at a registration that is gone.
		// The identity is forgotten, so the next readable registration
		// is published again instead of being taken for a no-op.
		const inbox = tempDir("run-identity-");
		let current: Peer | null = peer("alpha");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => current,
			notify: () => {},
		});
		try {
			publisher.publish();
			expect(readIdentity(inbox)?.name).toBe("alpha");

			current = null;
			publisher.publish();
			expect(readIdentity(inbox)).toBeNull();

			current = peer("alpha");
			publisher.publish();
			expect(readIdentity(inbox)?.name).toBe("alpha");
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a new instance id under the same name is published again", () => {
		// The parent's named address follows the instance id, so a
		// name-only cache would keep the old one published and the
		// parent's address would stop resolving.
		const inbox = tempDir("run-identity-");
		let current = peer("alpha");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => current,
			notify: () => {},
		});
		try {
			publisher.publish();
			expect(readIdentity(inbox)?.instanceId).toBe(INSTANCE);

			const next = "fedcba9876543210fedcba9876543210";
			current = peer("alpha", next);
			publisher.publish();
			expect(readIdentity(inbox)?.instanceId).toBe(next);
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a renamed peer is published under the new name", () => {
		const inbox = tempDir("run-identity-");
		let current = peer("alpha");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => current,
			notify: () => {},
		});
		try {
			publisher.publish();
			current = peer("refactor");
			publisher.publish();
			expect(readIdentity(inbox)?.name).toBe("refactor");
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a new session id under the same name is published again", () => {
		// The identity carries the session id, so a cache that left it
		// out would keep the old session published and the parent would
		// resolve a stale run.
		const inbox = tempDir("run-identity-");
		let current = peer("alpha");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => current,
			notify: () => {},
		});
		try {
			publisher.publish();
			expect(readIdentity(inbox)?.sessionId).toBe("session-a");

			current = peer("alpha", INSTANCE, "session-b");
			publisher.publish();
			expect(readIdentity(inbox)?.sessionId).toBe("session-b");
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a new inbox is published again", () => {
		// The inbox is part of the identity, so the same peer in another
		// control inbox is a different publication.
		const first = tempDir("run-identity-");
		const second = tempDir("run-identity-");
		let inbox = first;
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => peer("alpha"),
			notify: () => {},
		});
		try {
			publisher.publish();
			expect(readIdentity(first)?.name).toBe("alpha");

			inbox = second;
			publisher.publish();
			expect(readIdentity(second)?.name).toBe("alpha");
		} finally {
			rmSync(first, { recursive: true, force: true });
			rmSync(second, { recursive: true, force: true });
		}
	});

	test("a registration that disappears removes the published identity", () => {
		// The parent resolves the address in the file, so a leftover
		// identity keeps the parent sending to a peer that is gone.
		const inbox = tempDir("run-identity-");
		let current: Peer | null = peer("alpha");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => current,
			notify: () => {},
		});
		try {
			publisher.publish();
			expect(readIdentity(inbox)?.name).toBe("alpha");

			current = null;
			publisher.publish();
			expect(readIdentity(inbox)).toBeNull();
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a missing inbox is not an error", () => {
		const notes: string[] = [];
		const publisher = createRunIdentityPublisher({
			inboxDir: () => undefined,
			readable: () => peer("alpha"),
			notify: (text) => notes.push(text),
		});
		publisher.publish();
		expect(notes).toEqual([]);
	});

	test("a failed publication is reported once per reason", () => {
		// The status event retries the publication on every heartbeat, so
		// a permanent fault would otherwise repeat the same warning every
		// 30 seconds.
		const inbox = tempDir("run-identity-");
		const notes: string[] = [];
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => peer("alpha"),
			notify: (text) => notes.push(text),
		});
		try {
			// The inbox is gone, so the publication fails.
			rmSync(inbox, { recursive: true, force: true });
			publisher.publish();
			publisher.publish();
			expect(notes.length).toBe(1);
			expect(notes[0]).toContain("Peer identity not published");
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});

	test("a publication that succeeds after a failure reports again", () => {
		const inbox = tempDir("run-identity-");
		const notes: string[] = [];
		let current = peer("alpha");
		const publisher = createRunIdentityPublisher({
			inboxDir: () => inbox,
			readable: () => current,
			notify: (text) => notes.push(text),
		});
		try {
			rmSync(inbox, { recursive: true, force: true });
			publisher.publish();
			expect(notes.length).toBe(1);

			mkdirSync(inbox, { recursive: true });
			publisher.publish();
			expect(readIdentity(inbox)?.name).toBe("alpha");

			// The failure is forgotten, so a later one is reported even
			// though it carries the same reason.
			current = peer("refactor");
			rmSync(inbox, { recursive: true, force: true });
			publisher.publish();
			expect(notes.length).toBe(2);
		} finally {
			rmSync(inbox, { recursive: true, force: true });
		}
	});
});
