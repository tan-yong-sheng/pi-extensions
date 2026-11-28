// collision.test.ts
//
// The collision guard is an experiment (ADR-0013): it warns an agent that
// another live peer wrote the same file recently. These tests cover the
// cases the experiment's kill rule depends on — the warning fires, the
// warning is suppressed when it should be, and the privacy denylist keeps
// a sensitive path out of every shared log.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
import {
	COLLISION_MAX_PER_PAIR,
	createCollisionGuard,
	isDeniedPath,
	readWriteLog,
	type CollisionGuard,
} from "./collision.ts";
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

function host(name: string): PeerServiceHost {
	const received: IncomingDetails[] = [];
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

/** Two live services in one agent dir: the layout two Pi sessions share. */
async function twoSessions(prefix: string, cwd: string) {
	const dir = tempDir(prefix);
	const a = createPeerService({
		agentDir: dir,
		tmpRoot: dir,
		session: { id: "session-a", name: "alpha", cwd },
		host: host("alpha"),
	});
	const b = createPeerService({
		agentDir: dir,
		tmpRoot: dir,
		session: { id: "session-b", name: "beta", cwd },
		host: host("beta"),
	});
	cleanups.push(async () => {
		await a.stop();
		await b.stop();
	});
	await a.start();
	await b.start();
	return { dir, a, b };
}

function guardFor(
	service: PeerService,
	warnings: string[],
	now: () => number,
	enabled = true,
): CollisionGuard {
	return createCollisionGuard({
		registry: service.registry,
		session: {
			instanceId: service.registry.self.instanceId,
			name: service.registry.self.name,
			cwd: service.registry.self.cwd,
		},
		now,
		warn: (message) => warnings.push(message),
		enabled,
	});
}

/** A write that finished: call it, then let it end successfully. */
function write(guard: CollisionGuard, callId: string, path: string) {
	guard.onToolCall("write", callId, path);
	guard.onToolExecutionEnd("write", callId, undefined, false);
}

describe("collision guard", () => {
	test("warns when another live peer wrote the same file", async () => {
		const { a, b } = await twoSessions("collision-warn-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");

		expect(warnings).toEqual([]);
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("peer-collision:");
		expect(warnings[0]).toContain('session "alpha"');
		expect(warnings[0]).toContain("/tmp/project/app.ts");
		expect(warnings[0]).toContain("re-read before overwriting");
	});

	test("stays quiet for a different file", async () => {
		const { a, b } = await twoSessions("collision-other-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/other.ts");

		expect(warnings).toEqual([]);
	});

	test("a read of the warned path counts as the agent responding", async () => {
		const { a, b } = await twoSessions("collision-reread-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");
		guardB.onToolCall("read", "c3", "/tmp/project/app.ts");
		guardB.onToolExecutionEnd("read", "c3", undefined, false);

		expect(guardB.stats()).toEqual({ warned: 1, reread: 1 });
	});

	test("forgets a peer's write once the window has passed", async () => {
		const { a, b } = await twoSessions("collision-window-", "/tmp");
		let at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		at += 31 * 60 * 1000;
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");

		expect(warnings).toEqual([]);
	});

	test("suppresses repeats for the same path and peer", async () => {
		const { a, b } = await twoSessions("collision-suppress-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		for (let i = 0; i < COLLISION_MAX_PER_PAIR + 2; i += 1) {
			guardB.onToolCall("write", `c${i + 2}`, "/tmp/project/app.ts");
		}

		expect(warnings).toHaveLength(COLLISION_MAX_PER_PAIR);
	});

	test("never records or warns about a denied path", async () => {
		const { a, b } = await twoSessions("collision-deny-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/home/u/.ssh/id_rsa");
		guardB.onToolCall("write", "c2", "/home/u/.ssh/id_rsa");

		expect(warnings).toEqual([]);
		const logPath = a.registry.paths.writeLogPathFor(a.registry.self.instanceId);
		const log = readWriteLog(logPath);
		expect(log?.writes ?? []).toEqual([]);
	});

	test("a disabled guard writes no log and warns nobody", async () => {
		const { a, b } = await twoSessions("collision-off-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at, false);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");

		expect(warnings).toEqual([]);
		const logPath = a.registry.paths.writeLogPathFor(a.registry.self.instanceId);
		expect(existsSync(logPath)).toBe(false);
	});

	test("the write log records the path and stays readable", async () => {
		const { a } = await twoSessions("collision-log-", "/tmp");
		const at = Date.now();
		const guardA = guardFor(a, [], () => at);

		write(guardA, "c1", "/tmp/project/app.ts");

		const logPath = a.registry.paths.writeLogPathFor(a.registry.self.instanceId);
		expect(existsSync(logPath)).toBe(true);
		const log = readWriteLog(logPath);
		expect(log?.writes).toEqual([{ path: "/tmp/project/app.ts", ts: at }]);
		expect(JSON.parse(readFileSync(logPath, "utf8")).v).toBe(1);
	});

	test("the denylist covers secrets and system files", () => {
		expect(isDeniedPath("/home/u/.ssh/config")).toBe(true);
		expect(isDeniedPath("/home/u/.gnupg/secring.gpg")).toBe(true);
		expect(isDeniedPath("/home/u/.aws/credentials")).toBe(true);
		expect("/home/u/.aws/credentials").toBeTruthy();
		expect(isDeniedPath("/home/u/project/.env")).toBe(true);
		expect(isDeniedPath("/home/u/project/.env.local")).toBe(true);
		expect(isDeniedPath("/home/u/project/server.pem")).toBe(true);
		expect(isDeniedPath("/home/u/project/id_rsa")).toBe(true);
		expect(isDeniedPath("/etc/shadow")).toBe(true);
		expect(isDeniedPath("/home/u/project/app.ts")).toBe(false);
		expect(isDeniedPath("/home/u/project/environment.ts")).toBe(false);
	});
});
