// peer-latch-hold.test.ts
//
// The latch hold's TTL anchors at the moment the latch engages, not at a
// row's arrival: a busy row that already waited on a turn for hours must
// not have that wait charged against the latch's day.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATCH_HOLD_TTL_MS } from "./protocol.ts";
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

describe("peer latch hold", () => {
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

	test("a busy row's wait before the latch does not count against the latch's day", async () => {
		const dir = tempDir("peer-e2e-latch-anchor-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		// The row arrived 23 hours ago and already waited on a turn: its
		// busy wait is nearly a day old when the latch engages.
		b.setPhase("busy");
		const receipt = await a.send({ target: "beta", text: "old busy mail" });
		expect(receipt.status).toBe("queued");
		await b.stop();
		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { createdAt: number; releaseAt?: number; hold?: string }[] };
		stored.rows[0]!.createdAt = Date.now() - 23 * 60 * 60 * 1000;
		stored.rows[0]!.hold = "busy";
		writeFileSync(pendingPath, JSON.stringify(stored));

		const realNow = Date.now;
		try {
			const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: host("beta", received) });
			cleanups.push(async () => {
				await b2.stop();
			});
			await b2.start();
			b2.setPhase("busy");
			b2.latch();
			// Two hours into the latch the row is 25 hours old. Anchored at
			// arrival it would be past the 24 h latch TTL and dropped; the
			// latch's clock started when it engaged, so it survives.
			Date.now = () => realNow() + 2 * 60 * 60 * 1000;
			expect(b2.inbox().pending.count).toBe(1);
			// A day into the latch it is past its TTL and goes.
			Date.now = () => realNow() + LATCH_HOLD_TTL_MS + 1000;
			expect(b2.inbox().pending.count).toBe(0);
		} finally {
			Date.now = realNow;
		}
	});

	test("a restored busy row keeps its service-start deadline instead of a turn-end stamp", async () => {
		const dir = tempDir("peer-e2e-busy-restored-nostamp-");
		const received: IncomingDetails[] = [];
		let canSubmit = false;
		const gatedHost: PeerServiceHost = {
			name: "beta",
			submit(details) {
				received.push(details);
			},
			canSubmit: () => canSubmit,
			authority: (details) => `authority:${details.from.name}`,
			notify: () => {},
		};
		const a = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sa", name: "alpha", cwd: "/tmp" }, host: host("alpha", []) });
		const b = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: gatedHost });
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

		// The row is restored without a turn-end stamp: it anchors at the
		// service start, not at a turn it never saw.
		const b2 = createPeerService({ agentDir: dir, tmpRoot: dir, session: { id: "sb", name: "beta", cwd: "/tmp" }, host: gatedHost });
		cleanups.push(async () => {
			await b2.stop();
		});
		await b2.start();
		expect(b2.inbox().pending.count).toBe(1);

		// A busy -> idle transition must not stamp it: the stamp would move
		// its deadline from the service start to this turn's end and hand
		// it a second full busy TTL.
		b2.setPhase("busy");
		b2.setPhase("idle");
		const pendingPath = join(
			dir,
			"peer-pending",
			`sb-${createHash("sha256").update("sb").digest("hex").slice(0, 12)}.json`,
		);
		const stored = JSON.parse(readFileSync(pendingPath, "utf8")) as { rows: { releaseAt?: number }[] };
		expect(stored.rows[0]!.releaseAt).toBeUndefined();

		canSubmit = true;
		await b2.flushPending();
		expect(received).toHaveLength(1);
	});
});
