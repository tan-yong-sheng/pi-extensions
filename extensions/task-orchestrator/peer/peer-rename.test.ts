// peer-rename.test.ts
//
// A rename after the session started reaches the other peers without
// waiting for a restart (ADR-0016).

import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPeerService, type PeerService, type PeerServiceHost } from "./service.ts";
import { createPeerRegistry } from "./registry.ts";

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

describe("peer rename", () => {
	test("a renamed peer republishes under the new name", async () => {
		const dir = tempDir("peer-rename-");
		const service: PeerService = createPeerService({
			agentDir: dir,
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", nameExplicit: false },
			host: host("0192abcd"),
		});
		try {
			await service.start();
			expect(service.registration?.name).toBe("0192abcd");
			// The user chose a name after the session started.
			service.rename("refactor", true);
			expect(service.registration?.name).toBe("refactor");
			// The registry read by other peers sees the new name too.
			const read = service.registry.readPeer(service.registry.self.instanceId);
			expect(read?.name).toBe("refactor");
		} finally {
			await service.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("an explicit name is never rewritten by the derivation", () => {
		const registry = createPeerRegistry({
			agentDir: tempDir("peer-rename-"),
			session: { id: "session-a", name: "chosen", cwd: "/tmp", pid: process.pid, nameExplicit: true },
		});
		expect(registry.registrationName()).toBe("chosen");
		expect(registry.rename("other", true)).toBe("other");
	});

	test("a derived name is re-derived after a rename", () => {
		const registry = createPeerRegistry({
			agentDir: tempDir("peer-rename-"),
			session: { id: "session-a", name: "0192abcd", cwd: "/tmp", pid: process.pid, nameExplicit: false },
		});
		expect(registry.registrationName()).toBe("0192abcd");
		// Renaming to a derived base keeps it derived: the discriminator
		// rules still apply.
		expect(registry.rename("0192abcd", false)).toBe("0192abcd");
	});
});
