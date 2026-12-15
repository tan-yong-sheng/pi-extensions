// peer-busy-queue.test.ts
//
// A peer message that arrives while the receiver is mid-turn must not be
// handed to the receiver as a steer. It waits in the pending queue and
// lands at the turn boundary.
//
// The cases run two real services in one process against a temp agent dir -
// the same layout two Pi sessions share in production.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerService, type PeerServiceHost } from "./service.ts";
import type { IncomingDetails } from "./protocol.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

function tempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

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

describe("peer service busy phase", () => {
	test("a message sent while the receiver is busy is queued and delivered when its turn ends", async () => {
		const dir = tempDir("peer-e2e-busy-queue-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "sa", name: "alpha", cwd: "/tmp" },
			host: host("alpha", []),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "sb", name: "beta", cwd: "/tmp" },
			host: host("beta", received),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// The receiver is mid-turn: a steer would interrupt it, so the
		// message waits for the turn to end.
		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "after your turn" });
		expect(receipt.status).toBe("queued");
		await Bun.sleep(50);
		expect(received).toHaveLength(0);
		expect(b.inbox().pending.count).toBe(1);
		expect(b.inbox().pending.rows[0]?.busy).toBe(true);
		expect(b.inbox().pending.rows[0]?.held).toBe(false);

		// A flush while the turn is still running must not deliver.
		await b.flushPending();
		await Bun.sleep(50);
		expect(received).toHaveLength(0);
		expect(b.inbox().pending.count).toBe(1);

		// The turn ends: the queued message lands.
		b.setPhase("idle");
		await b.flushPending();
		await Bun.sleep(50);
		expect(received).toHaveLength(1);
		expect(received[0].text).toBe("after your turn");
		expect(b.inbox().pending.count).toBe(0);
	});
});
