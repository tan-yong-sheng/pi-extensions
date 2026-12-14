// fallback-name.test.ts
//
// The name a session registers under when the user named none.
//
// Seam A of the spec (peer identity): the derivation itself is pure, so
// it is tested here directly, and the registration path is tested with
// two real services in one agent dir - the layout two Pi sessions share.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	deriveFallbackName,
	fallbackNameBase,
	FALLBACK_DISCRIMINATOR_LENGTH,
} from "./fallback-name.ts";
import { createPeerRegistry } from "./registry.ts";
import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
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

const INSTANCE = "0123456789abcdef0123456789abcdef";

describe("fallback name derivation", () => {
	test("the base is the first 8 characters of the session id", () => {
		expect(fallbackNameBase("0192abcd-ef01-7abc-8def-0123456789ab")).toBe("0192abcd");
	});

	test("a free base is used as it is", () => {
		const name = deriveFallbackName({
			base: "0192abcd",
			instanceId: INSTANCE,
			isTaken: () => false,
		});
		expect(name).toBe("0192abcd");
	});

	test("a taken base grows a discriminator from the instance id", () => {
		const name = deriveFallbackName({
			base: "0192abcd",
			instanceId: INSTANCE,
			isTaken: (candidate) => candidate === "0192abcd",
		});
		expect(name).toBe(`0192abcd-${INSTANCE.slice(0, FALLBACK_DISCRIMINATOR_LENGTH)}`);
	});

	test("the discriminator grows one character at a time until a name is free", () => {
		const taken = new Set([
			"0192abcd",
			`0192abcd-${INSTANCE.slice(0, 4)}`,
			`0192abcd-${INSTANCE.slice(0, 5)}`,
		]);
		const name = deriveFallbackName({
			base: "0192abcd",
			instanceId: INSTANCE,
			isTaken: (candidate) => taken.has(candidate),
		});
		expect(name).toBe(`0192abcd-${INSTANCE.slice(0, 6)}`);
	});

	test("every length taken keeps the full suffix and accepts a shared name", () => {
		const name = deriveFallbackName({
			base: "0192abcd",
			instanceId: INSTANCE,
			isTaken: (candidate) => candidate !== `0192abcd-${INSTANCE}`,
		});
		expect(name).toBe(`0192abcd-${INSTANCE}`);
	});

	test("two sessions in one bucket derive different names", () => {
		const a = "aaaa1111bbbb2222cccc3333dddd4444";
		const b = "aaaa1111bbbb2222cccc3333dddd5555";
		const taken = new Set<string>();
		const first = deriveFallbackName({
			base: "0192abcd",
			instanceId: a,
			isTaken: (candidate) => taken.has(candidate),
		});
		taken.add(first);
		const second = deriveFallbackName({
			base: "0192abcd",
			instanceId: b,
			isTaken: (candidate) => taken.has(candidate),
		});
		expect(first).not.toBe(second);
	});

	test("a base that cleans to another name is checked as the cleaned name", () => {
		// The published name is cleaned, so a base carrying a control
		// character is checked against the peers as the name they hold.
		const taken = new Set(["work er"]);
		const name = deriveFallbackName({
			base: "work\ter",
			instanceId: INSTANCE,
			isTaken: (candidate) => taken.has(candidate),
		});
		expect(name).toBe(`work er-${INSTANCE.slice(0, FALLBACK_DISCRIMINATOR_LENGTH)}`);
	});

	test("a base at the name limit keeps room for the discriminator", () => {
		// Cleaning truncates a published name, so a full-length base would
		// lose the discriminator and collide with the peer it was
		// disambiguated from.
		const base = "x".repeat(200);
		const name = deriveFallbackName({
			base,
			instanceId: INSTANCE,
			isTaken: (candidate) => candidate === base,
		});
		expect(name).not.toBe(base);
		expect(name.endsWith(`-${INSTANCE.slice(0, FALLBACK_DISCRIMINATOR_LENGTH)}`)).toBe(true);
		expect(Array.from(name)).toHaveLength(200);
	});
});

describe("registration names", () => {
	test("a derived name gets a discriminator when a live peer holds the base", async () => {
		const dir = tempDir("peer-fallback-");
		const receivedA: IncomingDetails[] = [];
		const receivedB: IncomingDetails[] = [];
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd", receivedA),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd", receivedB),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();

		const names = a.list().map((peer) => peer.name);
		expect(names).toHaveLength(1);
		expect(names[0]).not.toBe("0192abcd");
		expect(names[0]!.startsWith("0192abcd-")).toBe(true);
		// The two peers are distinguishable in the listing.
		expect(b.list().map((peer) => peer.name)).not.toEqual(names);
	});

	test("a chosen name is never rewritten", async () => {
		const dir = tempDir("peer-fallback-explicit-");
		const received: IncomingDetails[] = [];
		const a = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: true },
			host: host("0192abcd", received),
		});
		const b = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd", received),
		});
		cleanups.push(async () => {
			await a.stop();
			await b.stop();
		});
		await a.start();
		await b.start();
		// The chosen name wins; only the derived peer yields to it.
		expect(a.registration?.name).toBe("0192abcd");
		expect(b.registration?.name).not.toBe("0192abcd");
		expect(b.registration?.name.startsWith("0192abcd-")).toBe(true);
	});

	test("clearing returns to the name the session started under", async () => {
		// An ID-less session starts under "pi"; clearing returns to that
		// name, not to a base derived from its synthetic pi-<time> id.
		const dir = tempDir("peer-fallback-pi-");
		const service = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "pi-lx3k", name: "pi", cwd: "/tmp", nameExplicit: false },
			host: host("pi", []),
		});
		cleanups.push(async () => {
			await service.stop();
		});
		await service.start();
		expect(service.registration?.name).toBe("pi");
		service.rename("refactor", true);
		expect(service.registration?.name).toBe("refactor");
		service.clearName();
		expect(service.registration?.name).toBe("pi");
	});

	test("a fallback base carrying a control character is checked cleaned", async () => {
		const dir = tempDir("peer-fallback-base-");
		// Another peer holds the cleaned form of the base.
		const other = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-b", name: "work er", cwd: "/tmp", nameExplicit: true },
			host: host("work er", []),
		});
		const service = createPeerService({
			agentDir: dir,
			tmpRoot: dir,
			session: {
				id: "session-a",
				name: "refactor",
				cwd: "/tmp",
				nameExplicit: true,
				fallbackBase: "work\ter",
			},
			host: host("refactor", []),
		});
		cleanups.push(async () => {
			await other.stop();
			await service.stop();
		});
		await other.start();
		await service.start();
		service.clearName();
		expect(service.registration?.name).not.toBe("work er");
		expect(service.registration?.name.startsWith("work er-")).toBe(true);
	});

	test("a reload does not collide with its own earlier registration", async () => {
		const dir = tempDir("peer-fallback-reload-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", pid: process.pid, nameExplicit: false },
		});
		// The session registers under the base name.
		expect(registry.registrationName()).toBe("0192abcd");
		registry.writeRegistration({
			version: 2,
			protocol: 1,
			id: "session-a",
			instanceId: registry.self.instanceId,
			name: "0192abcd",
			cwd: "/tmp",
			pid: process.pid,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: registry.paths.socketPathFor(registry.self.instanceId),
			token: registry.newToken(),
		});
		// A second registry for the same session identity sees its own
		// registration, which must not count as a collision.
		const again = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", pid: process.pid, nameExplicit: false },
		});
		expect(again.registrationName()).toBe("0192abcd");
	});
});

describe("registration names with dead peers", () => {
	test("a dead peer's name is reusable", () => {
		const dir = tempDir("peer-fallback-dead-");
		const registry = createPeerRegistry({
			agentDir: dir,
			tmpRoot: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", pid: process.pid, nameExplicit: false },
		});
		registry.writeRegistration({
			version: 2,
			protocol: 1,
			id: "session-dead",
			instanceId: "fedcba9876543210fedcba9876543210",
			name: "0192abcd",
			cwd: "/tmp",
			pid: 2 ** 30,
			startedAt: 1,
			updatedAt: 2,
			status: "idle",
			inbound: "accept",
			socketPath: registry.paths.socketPathFor("fedcba9876543210fedcba9876543210"),
			token: registry.newToken(),
		});
		// The dead peer is pruned, so the base name is free again.
		expect(registry.registrationName()).toBe("0192abcd");
	});
});

export type { PeerService };
