// peer-rename.test.ts
//
// A rename after the session started reaches the other peers without
// waiting for a restart (ADR-0016).

import { describe, expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
import { createPeerRegistry } from "./registry.ts";
import { renamePeer } from "./peer-rename.ts";

function tempDir(prefix: string): string {
	return join(tmpdir(), `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
}

function host(name: string): PeerServiceHost {
	return {
		name,
		submit() {},
		canSubmit: () => true,
		authority: () => "authority",
		notify: () => {},
	};
}

/** A started peer service, and the directory it lives in.
 *
 * A start that fails leaves a registration and a directory behind, so
 * they are cleaned up rather than left for the next test. */
async function startedService(): Promise<{ service: PeerService; dir: string }> {
	const dir = tempDir("peer-rename-");
	const service = createPeerService({
		agentDir: dir,
		session: {
			id: "session-a",
			name: "0192abcd",
			cwd: "/tmp",
			nameExplicit: false,
			fallbackBase: "0192abcd",
		},
		host: host("0192abcd"),
	});
	try {
		await service.start();
	} catch (error) {
		await service.stop().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return { service, dir };
}

/** A registry over a throwaway directory, cleaned up after the check. */
function withRegistry(session: Record<string, unknown>, fn: (registry: ReturnType<typeof createPeerRegistry>) => void): void {
	const dir = tempDir("peer-registry-");
	const registry = createPeerRegistry({
		agentDir: dir,
		tmpRoot: dir,
		session: { id: "0192abcd1234", name: "alpha", cwd: "/tmp", pid: process.pid, ...session } as never,
	});
	try {
		fn(registry);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(registry.paths.runtimeDir, { recursive: true, force: true });
	}
}

async function stopped(service: PeerService, dir: string): Promise<void> {
	await service.stop();
	rmSync(dir, { recursive: true, force: true });
	// The socket directory lives outside the temp root.
	rmSync(service.registry.paths.runtimeDir, { recursive: true, force: true });
}

describe("peer rename", () => {
	test("a renamed peer republishes under the new name", async () => {
		const { service, dir } = await startedService();
		try {
			expect(service.registration?.name).toBe("0192abcd");
			// The user chose a name after the session started.
			service.rename("refactor", true);
			expect(service.registration?.name).toBe("refactor");
			// The registry read by other peers sees the new name too.
			const read = service.registry.readPeer(service.registry.self.instanceId);
			expect(read?.name).toBe("refactor");
		} finally {
			await stopped(service, dir);
		}
	});

	/** Make the registration write fail the way a full disk does: the
	 * paths accept nothing, whatever the test user's privileges. A
	 * read-only directory would fail only for a non-root user, and root
	 * would silently write through. */
	function blockRegistrations(service: PeerService): void {
		for (const path of registrationPaths(service)) {
			rmSync(path, { recursive: true, force: true });
			mkdirSync(path);
		}
	}

	function unblockRegistrations(service: PeerService): void {
		for (const path of registrationPaths(service)) rmSync(path, { recursive: true, force: true });
	}

	/** Only the primary path refuses the write; the legacy copy accepts it. */
	function blockPrimaryWrite(service: PeerService): void {
		const primary = service.registry.paths.registrationPathFor(service.instanceId);
		rmSync(primary, { recursive: true, force: true });
		mkdirSync(primary);
	}

	/**
	 * Both write paths fail, by structure rather than by mode bits: the
	 * primary path is a directory (the atomic rename onto it fails) and the
	 * legacy directory is a symlink the registry refuses to write through.
	 * The legacy copy keeps the registration it already holds.
	 */
	function blockBothWrites(service: PeerService, name: string): void {
		const paths = service.registry.paths;
		const primary = paths.registrationPathFor(service.instanceId);
		const legacy = paths.legacyRegistrationPathFor(service.instanceId);
		// Move the legacy directory aside and put a symlink in its place:
		// the registry refuses a symlinked peer directory, so its write
		// fails and the copy inside survives untouched.
		const shadow = join(paths.legacyBaseDir, "..", "legacy-shadow");
		rmSync(shadow, { recursive: true, force: true });
		renameSync(paths.legacyBaseDir, shadow);
		symlinkSync(shadow, paths.legacyBaseDir);
		// The legacy copy now carries a registration of its own.
		writeFileSync(join(shadow, `${service.instanceId}.json`), JSON.stringify({ ...service.registration, name }), {
			mode: 0o600,
		});
		// The primary path is a directory, so the atomic rename onto it
		// fails for every user, root included.
		rmSync(primary, { recursive: true, force: true });
		mkdirSync(primary);
	}

	function registrationPaths(service: PeerService): string[] {
		return [
			service.registry.paths.registrationPathFor(service.instanceId),
			service.registry.paths.legacyRegistrationPathFor(service.instanceId),
		];
	}

	test("a rename whose write failed is not what the peers can read", async () => {
		const dir = tempDir("peer-rename-");
		const service: PeerService = createPeerService({
			agentDir: dir,
			// Both registration locations live under the temp dir, so the
			// test can make the write fail without touching the real ones.
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd"),
		});
		try {
			await service.start();
			expect(service.published?.name).toBe("0192abcd");
			blockRegistrations(service);
			service.rename("refactor", true);
			// The session intends the new name, but nothing the peers can
			// read carries it, so it is not what may be published.
			expect(service.registration?.name).toBe("refactor");
			expect(service.published).toBeNull();
			// The rename is not lost either: the next write that lands
			// carries it and the published copy catches up.
			unblockRegistrations(service);
			service.setInbound("refuse");
			expect(service.published?.name).toBe("refactor");
		} finally {
			unblockRegistrations(service);
			await service.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a write that only reached the legacy copy still publishes the rename", async () => {
		const dir = tempDir("peer-rename-");
		const service: PeerService = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd"),
		});
		try {
			await service.start();
			// The primary path refuses the write, the legacy copy takes it.
			// Peers fall back to the legacy copy, so they resolve the new
			// name - and the published identity follows them, not the
			// intended record.
			blockPrimaryWrite(service);
			service.rename("refactor", true);
			expect(service.published?.name).toBe("refactor");
		} finally {
			unblockRegistrations(service);
			await service.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the readable copy wins when the newer one disappeared", async () => {
		const dir = tempDir("peer-rename-");
		const service: PeerService = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd"),
		});
		try {
			await service.start();
			expect(service.published?.name).toBe("0192abcd");
			// Both write paths fail, so the copy the peers can read is the
			// legacy one, and it carries a name of its own. The published
			// copy must follow the name the reader returns, not the name
			// this session intends.
			blockBothWrites(service, "legacy-name");
			service.setInbound("refuse");
			expect(service.published?.name).toBe("legacy-name");
		} finally {
			await service.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a cleared name falls back to the derived name", async () => {
		const { service, dir } = await startedService();
		try {
			expect(service.registration?.name).toBe("0192abcd");
			// The user chose a name, then took it away.
			service.rename("refactor", true);
			expect(service.registration?.name).toBe("refactor");
			service.clearName();
			// The name the user took away must not be published.
			expect(service.registration?.name).toBe("0192abcd");
			const read = service.registry.readPeer(service.registry.self.instanceId);
			expect(read?.name).toBe("0192abcd");
		} finally {
			await stopped(service, dir);
		}
	});

	test("the SDK clear event (name undefined) clears the published name", async () => {
		const { service, dir } = await startedService();
		try {
			service.rename("refactor", true);
			expect(service.registration?.name).toBe("refactor");
			// The SDK reports the current name; an empty name clears it, so
			// the event carries undefined.
			renamePeer(service, undefined);
			expect(service.registration?.name).toBe("0192abcd");
		} finally {
			await stopped(service, dir);
		}
	});

	test("a whitespace-only name is no name", async () => {
		// The cleaned name of a whitespace-only name is the shared
		// "unnamed-session" literal, so pinning it as an explicit name
		// would publish the same address to every such session.
		const { service, dir } = await startedService();
		try {
			renamePeer(service, "   ");
			expect(service.registration?.name).toBe("0192abcd");
			// The registry clears a blank name too, so every entry point
			// agrees: an explicit rename through the service as well.
			service.rename("\u200b", true);
			expect(service.registration?.name).toBe("0192abcd");
		} finally {
			await stopped(service, dir);
		}
	});

	test("a name of only control and format characters is no name", async () => {
		// trim() keeps these, but cleaning strips them, and the cleaned
		// name of a name that carries nothing is the shared
		// "unnamed-session" literal.
		const { service, dir } = await startedService();
		try {
			service.rename("refactor", true);
			expect(service.registration?.name).toBe("refactor");
			renamePeer(service, "\u200b\u0000");
			expect(service.registration?.name).toBe("0192abcd");
		} finally {
			await stopped(service, dir);
		}
	});

	test("a derived name gets a discriminator when a live peer holds the base", () => {
		const dir = tempDir("peer-rename-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", pid: process.pid, nameExplicit: false },
		});
		// A live peer already holds the base name.
		const other = "fedcba9876543210fedcba9876543210";
		registry.writeRegistration({
			version: 2,
			protocol: 1,
			id: "session-b",
			instanceId: other,
			name: "0192abcd",
			cwd: "/tmp",
			pid: process.pid,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: registry.paths.socketPathFor(other),
			token: registry.newToken(),
		});
		// So the base is taken, and the derived name carries a
		// discriminator.
		const derived = registry.registrationName();
		expect(derived).not.toBe("0192abcd");
		expect(derived.startsWith("0192abcd")).toBe(true);
		// A rename back to the same base re-derives, keeping the
		// discriminator rather than colliding.
		expect(registry.rename("0192abcd", false)).toBe(derived);
		// The socket directory lives outside the temp root.
		rmSync(dir, { recursive: true, force: true });
		rmSync(registry.paths.runtimeDir, { recursive: true, force: true });
	});

	test("a renamed peer stores the cleaned name", () => {
		// The peers read cleaned names off the disk, so the registry has
		// to compare like with like: an uncleaned candidate would never
		// match a live peer and two peers could publish the same name.
		withRegistry({ id: "s1" }, (registry) => {
			expect(registry.rename("work\ter", true)).toBe("work er");
			expect(registry.rename("work er", true)).toBe("work er");
		});
	});

	test("a name that is cleaned at construction is stored cleaned", () => {
		// The constructor and rename() keep the same form: the peers read
		// cleaned names off the disk, so an uncleaned requested name would
		// never match one and two peers could publish the same name.
		withRegistry({ name: "work\ter", nameExplicit: true }, (registry) => {
			expect(registry.self.name).toBe("work er");
			expect(registry.registrationName()).toBe("work er");
		});
	});

	test("an absent name clears instead of throwing", () => {
		// The policy covers undefined and null as names that carry
		// nothing, so neither entry point may throw on them: rename()
		// clears the name, and the constructor publishes the derived base.
		for (const name of [undefined, null]) {
			withRegistry({ name, nameExplicit: true }, (registry) => {
				expect(registry.rename(name as unknown as string, true)).toBe("0192abcd");
			});
			withRegistry({ name, nameExplicit: true }, (registry) => {
				expect(registry.self.name).toBe("0192abcd");
				expect(registry.registrationName()).toBe("0192abcd");
			});
		}
	});

	test("an ID-less session returns to the fallback base, not to its synthetic id", () => {
		// A session without an id gets a synthetic pi-<time> one. A base
		// derived from that id is a name the user never saw, so the
		// fallback base is passed in and the clear returns to it.
		const dir = tempDir("peer-registry-idless-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: {
				id: "pi-mfx1y2z3",
				name: "pi-mfx1y2z3",
				cwd: "/tmp",
				pid: process.pid,
				nameExplicit: false,
				fallbackBase: "pi",
			},
		});
		try {
			expect(registry.clearName()).toBe("pi");
			expect(registry.self.name).toBe("pi");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(registry.paths.runtimeDir, { recursive: true, force: true });
		}
	});

	test("a blank name at construction is no name", () => {
		// The constructor is an entry point too: an explicit blank would
		// otherwise be stored as chosen and publish the shared
		// "unnamed-session" address that every such session would hold.
		for (const name of ["   ", "\u200b", "\u200b\u0000"]) {
			withRegistry({ name, nameExplicit: true }, (registry) => {
				expect(registry.registrationName()).toBe("0192abcd");
				expect(registry.self.name).toBe("0192abcd");
			});
		}
	});
});

