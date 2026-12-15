// collision-hook.test.ts
//
// The hook owns the guard's lifecycle, not the detection: the guard is
// created lazily (the peer registry only exists once a session started),
// rebuilt when the peer service instance changes, and dropped on shutdown.
// These tests pin that lifecycle and the wiring contract with `index.ts`:
// the hook takes plain callbacks and never touches the SDK itself
// (CODING_STANDARDS.md §2).

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCollisionHook, toolPath } from "./collision-hook.ts";
import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
import type { Peer } from "./protocol.ts";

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
	return {
		name,
		submit() {},
		canSubmit: () => true,
		authority: (details) => `authority:${details.from.name}`,
		notify: () => {},
	};
}

async function oneSession(prefix: string, cwd: string) {
	const dir = tempDir(prefix);
	const service = createPeerService({
		agentDir: dir,
		tmpRoot: dir,
		session: { id: "session-a", name: "alpha", cwd },
		host: host("alpha"),
	});
	cleanups.push(async () => {
		await service.stop();
	});
	await service.start();
	return { dir, service };
}

describe("collision hook", () => {
	test("reads the path out of a tool input", () => {
		expect(toolPath({ path: "/tmp/x.ts" })).toBe("/tmp/x.ts");
		expect(toolPath({ path: 42 })).toBeUndefined();
		expect(toolPath(null)).toBeUndefined();
		expect(toolPath("nope")).toBeUndefined();
	});

	test("reads the file_path spelling too", () => {
		// The SDK's built-in file tools name their parameter `path`, but
		// the SDK's own renderers and this repository's parsers also
		// accept `file_path`. Both callers of this function - the
		// collision guard and the peer's intent - read the same key, so a
		// custom or MCP tool that uses `file_path` is seen by both.
		expect(toolPath({ file_path: "/tmp/x.ts" })).toBe("/tmp/x.ts");
		expect(toolPath({ file_path: 42 })).toBeUndefined();
		expect(toolPath({ file_path: "/tmp/x.ts", path: "/tmp/y.ts" })).toBe("/tmp/y.ts");
	});

	test("does nothing before a peer service exists", () => {
		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => null,
			deliver: (message) => warnings.push(message),
		});

		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });
		hook.onToolExecutionEnd("write", "c1", false);

		expect(warnings).toEqual([]);
	});

	test("a disabled hook writes no log and warns nobody", async () => {
		const { service } = await oneSession("collision-hook-off-", "/tmp");
		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => service,
			deliver: (message) => warnings.push(message),
			enabled: false,
		});

		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });
		hook.onToolExecutionEnd("write", "c1", false);

		expect(warnings).toEqual([]);
		const logPath = service.registry.paths.writeLogPathFor(service.registry.self.instanceId);
		expect(existsSync(logPath)).toBe(false);
	});

	test("warns when a live peer wrote the same path", async () => {
		const dir = tempDir("collision-hook-warn-");
		const alpha = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha"),
		});
		const beta = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta"),
		});
		cleanups.push(async () => {
			await alpha.stop();
			await beta.stop();
		});
		await alpha.start();
		await beta.start();

		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => beta,
			deliver: (message) => warnings.push(message),
		});

		// Alpha writes the file, the way the guard publishes a write.
		const logPath = alpha.registry.paths.writeLogPathFor(alpha.registry.self.instanceId);
		writeFileSync(
			logPath,
			JSON.stringify({
				v: 1,
				writes: [{ path: "/tmp/x.ts", ts: Date.now() }],
				stats: { warned: 0, reread: 0, overwritten: 0 },
			}),
		);

		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("peer-collision:");
		expect(warnings[0]).toContain('session "alpha"');
	});

	test("a rename reaches the running guard", async () => {
		// The guard qualifies peers against this session's own name, so a
		// guard that kept the old one prints the collision bare: the name
		// no longer resolves.
		const dir = tempDir("collision-hook-rename-");
		const alpha = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha"),
		});
		const beta = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta"),
		});
		cleanups.push(async () => {
			await alpha.stop();
			await beta.stop();
		});
		await alpha.start();
		await beta.start();

		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => beta,
			deliver: (message) => warnings.push(message),
		});

		// Alpha writes the file, the way the guard publishes a write.
		const logPath = alpha.registry.paths.writeLogPathFor(alpha.registry.self.instanceId);
		writeFileSync(
			logPath,
			JSON.stringify({
				v: 1,
				writes: [{ path: "/tmp/x.ts", ts: Date.now() }],
				stats: { warned: 0, reread: 0, overwritten: 0 },
			}),
		);

		// A read builds the guard, with the name beta holds at that moment.
		hook.onToolCall("read", "c0", { path: "/tmp/y.ts" });

		// Beta takes the name alpha already holds, so the names collide.
		beta.rename("alpha", true);
		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });
		expect(warnings).toHaveLength(1);
		// The collided name carries its ref, so it is still a target.
		expect(warnings[0]).toMatch(/session "alpha \[.+\]"/);

		// The per-pair cap survived the rename: the pair is warned three
		// times, and the fourth write after another rename stays silent.
		hook.onToolCall("write", "c2", { path: "/tmp/x.ts" });
		hook.onToolCall("write", "c3", { path: "/tmp/x.ts" });
		beta.rename("gamma", true);
		hook.onToolCall("write", "c4", { path: "/tmp/x.ts" });
		expect(warnings).toHaveLength(3);
	});

	test("the guard qualifies with the name this session published", async () => {
		// Two sessions start from the same derived name, so the second one
		// publishes a name with a discriminator while its requested name
		// stays the base. The guard must use the published one: the base
		// resolves to the first session alone, so a name shared with it is
		// not ambiguous.
		const dir = tempDir("collision-hook-derived-");
		const alpha = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd"),
		});
		const beta = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd"),
		});
		cleanups.push(async () => {
			await alpha.stop();
			await beta.stop();
		});
		await alpha.start();
		await beta.start();

		// The published name is the discriminated one, and it is not the
		// requested name the guard used to qualify with.
		const published = beta.registration?.name;
		expect(published).toBeDefined();
		expect(published).not.toBe(beta.registry.self.name);

		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => beta,
			deliver: (message) => warnings.push(message),
		});

		const logPath = alpha.registry.paths.writeLogPathFor(alpha.registry.self.instanceId);
		writeFileSync(
			logPath,
			JSON.stringify({
				v: 1,
				writes: [{ path: "/tmp/x.ts", ts: Date.now() }],
				stats: { warned: 0, reread: 0, overwritten: 0 },
			}),
		);

		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });

		expect(warnings).toHaveLength(1);
		// The name resolves to the first session alone, so it carries no ref.
		expect(warnings[0]).toContain('session "0192abcd"');
		expect(warnings[0]).not.toContain("0192abcd [");
	});

	test("the guard keeps the name peers can still read", async () => {
		// A write can half-fail: the peers still read the older name while
		// the session believes it published the new one. The guard has to
		// qualify with the name on disk, because that is the one the peers
		// can address.
		const dir = tempDir("collision-hook-readback-");
		const alpha = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "alpha", cwd: "/tmp" },
			host: host("alpha"),
		});
		const beta = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "beta", cwd: "/tmp" },
			host: host("beta"),
		});
		cleanups.push(async () => {
			await alpha.stop();
			await beta.stop();
		});
		await alpha.start();
		await beta.start();

		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => beta,
			deliver: (message) => warnings.push(message),
		});

		const logPath = alpha.registry.paths.writeLogPathFor(alpha.registry.self.instanceId);
		writeFileSync(
			logPath,
			JSON.stringify({
				v: 1,
				writes: [{ path: "/tmp/x.ts", ts: Date.now() }],
				stats: { warned: 0, reread: 0, overwritten: 0 },
			}),
		);

		// Beta takes the name alpha holds, so the names collide.
		beta.rename("alpha", true);
		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });
		expect(warnings).toHaveLength(1);
		// The collided name carries its ref, so it is still a target.
		expect(warnings[0]).toMatch(/session "alpha \[.+\]"/);
		warnings.length = 0;

		// The write that carried the new name did not reach the disk, so
		// the peers still read the old one.
		const path = beta.registry.paths.registrationPathFor(beta.registry.self.instanceId);
		const onDisk = JSON.parse(readFileSync(path, "utf8")) as { name: string };
		onDisk.name = "beta";
		writeFileSync(path, JSON.stringify(onDisk));

		// The session still believes it published "alpha", but the peers
		// read "beta". Alpha's name is not shared with anybody then, so the
		// warning needs no ref.
		hook.onToolCall("write", "c2", { path: "/tmp/x.ts" });
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('session "alpha"');
		expect(warnings[0]).not.toContain("alpha [");
	});

	test("a shutdown drops the guard", async () => {
		const { service } = await oneSession("collision-hook-down-", "/tmp");
		const warnings: string[] = [];
		let live: PeerService | null = service;
		const hook = createCollisionHook({
			getPeerService: () => live,
			deliver: (message) => warnings.push(message),
		});

		hook.onShutdown();
		live = null;
		hook.onToolCall("write", "c1", { path: "/tmp/x.ts" });

		expect(warnings).toEqual([]);
	});

	test("reads the registration only when a write needs the name", async () => {
		// The published name is read back from disk. That read is a file
		// access, and the hook sees every tool event, so it must not happen
		// for a tool the guard ignores or for a read that records a path
		// only.
		const { service } = await oneSession("collision-hook-reads-", "/tmp");
		const original = service.registry.readPeer.bind(service.registry);
		const originalRegistered = service.registry.registeredPeers.bind(service.registry);
		const selfId = service.registry.self.instanceId;
		let reads = 0;
		// The peer scan reads every registration, this session's included,
		// so a read made inside it is not the hook's extra read.
		let scanning = false;
		service.registry.registeredPeers = (): Peer[] => {
			scanning = true;
			try {
				return originalRegistered();
			} finally {
				scanning = false;
			}
		};
		service.registry.readPeer = (instanceId: string) => {
			// Only this session's own registration is the extra read the
			// hook makes; the guard reads the other peers' registrations on
			// its own.
			if (instanceId === selfId && !scanning) reads += 1;
			return original(instanceId);
		};

		const hook = createCollisionHook({
			getPeerService: () => service,
			deliver: () => {},
		});

		// A tool the guard ignores: no path, no read.
		hook.onToolCall("bash", "c1", { command: "ls" });
		expect(reads).toBe(0);

		// A read records the path but does not qualify a peer, so it does
		// not need the name.
		hook.onToolCall("read", "c2", { path: "/tmp/x.ts" });
		expect(reads).toBe(0);

		// A write can collide, so it needs the name.
		hook.onToolCall("write", "c3", { path: "/tmp/x.ts" });
		const afterWrite = reads;
		expect(afterWrite).toBeGreaterThan(0);

		// The end of that call does not read again.
		hook.onToolExecutionEnd("write", "c3", false);
		expect(reads).toBe(afterWrite);
	});

	test("names a write against the session's directory, not the registration's", async () => {
		// The peer intent and the collision guard both name the files a
		// session touches. If they resolve against different directories,
		// the same write has two names, and a real collision is not seen.
		const { service } = await oneSession("collision-hook-session-cwd-", "/tmp");
		const warnings: string[] = [];
		const hook = createCollisionHook({
			getPeerService: () => service,
			deliver: (message) => warnings.push(message),
			// The session runs somewhere else than the process.
			sessionCwd: () => "/tmp/session-dir",
		});

		hook.onToolCall("write", "c1", { path: "app.ts" });
		hook.onToolExecutionEnd("write", "c1", false);

		const logPath = service.registry.paths.writeLogPathFor(service.registry.self.instanceId);
		const log = JSON.parse(readFileSync(logPath, "utf8")) as { writes: { path: string }[] };
		// The write is named against the session's directory, so it is the
		// same name the intent gives it.
		expect(log.writes[0]?.path).toBe("/tmp/session-dir/app.ts");
	});

	test("a session directory that arrives later still wins", async () => {
		// The guard is built on the first write, which can be before the
		// session reports its directory. The two must not drift apart.
		const { service } = await oneSession("collision-hook-late-cwd-", "/tmp");
		let sessionCwd: string | undefined;
		const hook = createCollisionHook({
			getPeerService: () => service,
			deliver: () => {},
			sessionCwd: () => sessionCwd,
		});

		// The first write happens before the session reports its directory.
		hook.onToolCall("write", "c1", { path: "first.ts" });
		hook.onToolExecutionEnd("write", "c1", false);

		// The session reports its directory.
		sessionCwd = "/tmp/session-dir";
		hook.onToolCall("write", "c2", { path: "second.ts" });
		hook.onToolExecutionEnd("write", "c2", false);

		const logPath = service.registry.paths.writeLogPathFor(service.registry.self.instanceId);
		const log = JSON.parse(readFileSync(logPath, "utf8")) as { writes: { path: string }[] };
		const paths = log.writes.map((entry) => entry.path);
		// The later write is named against the session's directory.
		expect(paths).toContain("/tmp/session-dir/second.ts");
	});
});
