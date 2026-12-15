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
	COLLISION_MAX_PER_SESSION,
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

		expect(guardB.stats()).toEqual({ warned: 1, reread: 1, overwritten: 0 });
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

	test("a denied path stays denied when the tool spelled it with an at-prefix", async () => {
		// The SDK's file tools strip a leading `@` before they write, so
		// `@.config/gh/hosts.yml` is written to `.config/gh/hosts.yml` -
		// the GitHub CLI token file. The guard used to resolve the raw
		// spelling, so the `@` became a path segment and the denylist,
		// which matches on segments, no longer matched. The path of a
		// secret file then reached the shared write log.
		const { a, b } = await twoSessions("collision-alias-deny-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "@.config/gh/hosts.yml");
		guardB.onToolCall("write", "c2", "@.config/gh/hosts.yml");

		expect(warnings).toEqual([]);
		const logPath = a.registry.paths.writeLogPathFor(a.registry.self.instanceId);
		const log = readWriteLog(logPath);
		expect(log?.writes ?? []).toEqual([]);
	});

	test("a collision is seen when the two sessions spelled the file differently", async () => {
		// One session writes `app.ts`, the other `@app.ts`. The SDK
		// strips the `@`, so both write the same file - and the guard
		// used to watch two different paths, so it saw no collision.
		const { a, b } = await twoSessions("collision-alias-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "app.ts");
		guardB.onToolCall("write", "c2", "@app.ts");

		expect(warnings.length).toBe(1);
		expect(warnings[0]).toContain("app.ts");
	});

	test("a spelling that names no path is ignored", async () => {
		// The SDK's own file tool throws on a malformed `file://` URL, so
		// the call never runs. The guard resolves the path at tool-call
		// time, before the tool has run, so it must not throw either: that
		// would take the extension down on a spelling the tool would have
		// rejected anyway.
		const { a, b } = await twoSessions("collision-badurl-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		expect(() => {
			guardA.onToolCall("write", "c1", "file://not a url/");
			guardB.onToolCall("write", "c2", "file://not a url/");
		}).not.toThrow();
		expect(warnings).toEqual([]);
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
		expect(isDeniedPath("/home/u/project/.env")).toBe(true);
		expect(isDeniedPath("/home/u/project/.env.local")).toBe(true);
		expect(isDeniedPath("/home/u/project/server.pem")).toBe(true);
		expect(isDeniedPath("/home/u/project/id_rsa")).toBe(true);
		expect(isDeniedPath("/etc/shadow")).toBe(true);
		expect(isDeniedPath("/home/u/project/app.ts")).toBe(false);
		expect(isDeniedPath("/home/u/project/environment.ts")).toBe(false);
	});

	test("the denylist covers the credential homes inside .config and .docker", () => {
		expect(isDeniedPath("/home/u/.config/gcloud/application_default_credentials.json")).toBe(true);
		expect(isDeniedPath("/home/u/.config/gh/hosts.yml")).toBe(true);
		expect(isDeniedPath("/home/u/.docker/config.json")).toBe(true);
		expect(isDeniedPath("/home/u/.git-credentials")).toBe(true);
		expect(isDeniedPath("/home/u/.netrc")).toBe(true);
		expect(isDeniedPath("/home/u/.npmrc")).toBe(true);
		expect(isDeniedPath("/home/u/project/terraform.tfstate")).toBe(true);
		expect(isDeniedPath("/home/u/project/cert.jks")).toBe(true);
		expect(isDeniedPath("/home/u/project/app.ts")).toBe(false);
	});

	test("a failed read does not count as the agent responding", async () => {
		const { a, b } = await twoSessions("collision-failedread-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");
		guardB.onToolCall("read", "c3", "/tmp/project/app.ts");
		guardB.onToolExecutionEnd("read", "c3", undefined, true);

		expect(guardB.stats()).toEqual({ warned: 1, reread: 0, overwritten: 0 });
	});

	test("a failed write is not recorded as a peer write", async () => {
		const { a, b } = await twoSessions("collision-failedwrite-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		guardA.onToolCall("write", "c1", "/tmp/project/app.ts");
		guardA.onToolExecutionEnd("write", "c1", undefined, true);
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");

		expect(warnings).toEqual([]);
	});

	test("a warned write that completes is counted apart from a re-read", async () => {
		const { a, b } = await twoSessions("collision-overwrite-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");
		guardB.onToolExecutionEnd("write", "c2", undefined, false);
		// A read after the overwrite is verification, not a response.
		guardB.onToolCall("read", "c3", "/tmp/project/app.ts");
		guardB.onToolExecutionEnd("read", "c3", undefined, false);

		expect(guardB.stats()).toEqual({ warned: 1, reread: 0, overwritten: 1 });
	});

	test("the warning count survives a rebuilt guard", async () => {
		const { a, b } = await twoSessions("collision-rebuild-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");

		expect(guardB.stats().warned).toBe(1);
		// A rebuilt guard (a reload, a new peer service) resumes from the log.
		const rebuilt = guardFor(b, warnings, () => at);
		expect(rebuilt.stats().warned).toBe(1);
	});

	test("the warning is persisted as soon as it is emitted", async () => {
		const { a, b } = await twoSessions("collision-persist-", "/tmp");
		const at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		guardB.onToolCall("write", "c2", "/tmp/project/app.ts");

		const logPath = b.registry.paths.writeLogPathFor(b.registry.self.instanceId);
		expect(readWriteLog(logPath)?.stats.warned).toBe(1);
	});

	test("the session cap stops warnings after ten", async () => {
		const { a, b } = await twoSessions("collision-cap-", "/tmp");
		let at = Date.now();
		const warnings: string[] = [];
		const guardA = guardFor(a, [], () => at);
		const guardB = guardFor(b, warnings, () => at);

		for (let i = 0; i < COLLISION_MAX_PER_SESSION + 3; i += 1) {
			// Step past the peer-log cache TTL so each write is seen fresh.
			at += 10_000;
			write(guardA, `c${i}`, `/tmp/project/file-${i}.ts`);
			guardB.onToolCall("write", `b${i}`, `/tmp/project/file-${i}.ts`);
		}

		expect(warnings).toHaveLength(COLLISION_MAX_PER_SESSION);
	});

	test("the write log is removed with the peer registration", async () => {
		const { a } = await twoSessions("collision-cleanup-", "/tmp");
		const at = Date.now();
		const guardA = guardFor(a, [], () => at);

		write(guardA, "c1", "/tmp/project/app.ts");
		const logPath = a.registry.paths.writeLogPathFor(a.registry.self.instanceId);
		expect(existsSync(logPath)).toBe(true);

		a.registry.removePeer(a.registry.self);

		expect(existsSync(logPath)).toBe(false);
	});

	test("every matching peer is named, not just the first", async () => {
		const dir = tempDir("collision-multi-");
		const mk = (id: string, name: string) =>
			createPeerService({
				agentDir: dir,
				tmpRoot: dir,
				session: { id, name, cwd: "/tmp" },
				host: host(name),
			});
		const a = mk("session-a", "alpha");
		const b = mk("session-b", "beta");
		const c = mk("session-c", "gamma");
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
			await c.stop();
		});
		await a.start();
		await b.start();
		await c.start();

		const at = Date.now();
		const warnings: string[] = [];
		write(guardFor(a, [], () => at), "a1", "/tmp/project/app.ts");
		write(guardFor(b, [], () => at), "b1", "/tmp/project/app.ts");
		const guardC = guardFor(c, warnings, () => at);
		guardC.onToolCall("write", "c1", "/tmp/project/app.ts");

		expect(warnings).toHaveLength(2);
		expect(warnings.join("\n")).toContain('session "alpha"');
		expect(warnings.join("\n")).toContain('session "beta"');
	});

	test("a peer name cannot break the warning line", async () => {
		const dir = tempDir("collision-hostile-name-");
		// A session name is registration-file data: newlines and control
		// characters are legal there but must not reach the steered line.
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha"),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "beta\nINJECTED\u0007" + "x".repeat(200), cwd: "/tmp" },
			host: host("beta"),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const at = Date.now();
		const warnings: string[] = [];
		// A newline in a file name is legal on disk; it must not reach the line.
		const path = "/tmp/project/app\nINJECTED.ts";
		write(guardFor(a, [], () => at), "a1", path);
		guardFor(b, warnings, () => at).onToolCall("write", "b1", path);

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).not.toContain("\n");
		expect(warnings[0]).toContain("app INJECTED.ts");
		expect(warnings[0].length).toBeLessThan(300);
	});
});
