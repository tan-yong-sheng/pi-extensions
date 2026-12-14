// peer-registration-mode.test.ts
//
// The registration mode guard (ADR-0016).
//
// The peer-native test file is a legacy-oversize file, so the mode
// cases live here: the guard is a POSIX rule, and the cases that pin it
// down belong with the guard, not with the transport.

import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Peer } from "./protocol.ts";
import { createPeerRegistry } from "./registry.ts";

function tempDir(prefix: string): string {
	const dir = join(tmpdir(), `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

describe("the registration mode guard", () => {
	test("the mode guard is a POSIX rule, so Windows registrations still read", () => {
		// Windows has no POSIX mode bits: Node synthesizes 0o666 for a
		// regular file there, so a world-readable check would reject every
		// registration on that platform. Isolation on Windows comes from
		// the ACL of the registration directory instead.
		const dir = tempDir("peer-registry-win32-");
		try {
			const windows = createPeerRegistry({
				agentDir: dir,
				tmpRoot: dir,
				platform: "win32",
				acl: { isPrivate: () => true, makePrivate: () => true },
				session: { id: "s1", name: "alpha", cwd: "C:\\tmp", pid: process.pid },			});
			const peer: Peer = {
				version: 2,
				protocol: 1,
				id: "s1",
				instanceId: windows.self.instanceId,
				name: "alpha",
				cwd: "C:\\tmp",
				pid: process.pid,
				startedAt: 1,
				updatedAt: 2,
				status: "idle",
				inbound: "accept",
				socketPath: windows.paths.socketPathFor(windows.self.instanceId),
				token: windows.newToken(),
			};
			windows.writeRegistration(peer);
			// The mode Node reports on Windows, written explicitly here: the
			// point is that the guard does not consult it on win32.
			for (const path of [
				windows.paths.registrationPathFor(peer.instanceId),
				windows.paths.legacyRegistrationPathFor(peer.instanceId),
			]) {
				chmodSync(path, 0o666);
			}
			expect(windows.readPeer(peer.instanceId)?.name).toBe("alpha");

			// The same bytes on the same path are refused on a POSIX platform.
			// Note this is not a mode test: the POSIX registry expects its own
			// socket path, so the pipe fails validation first. The mode guard
			// has its own test below.
			const posix = createPeerRegistry({
				agentDir: dir,
				tmpRoot: dir,
				platform: "linux",
				session: { id: "s1", name: "alpha", cwd: "/tmp", pid: process.pid },
			});
			expect(posix.readPeer(peer.instanceId)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a Windows registration in a shared directory is refused", () => {
		// Windows has no mode bits, so the ACL of the directory is what
		// keeps a registration private. A directory that grants access to
		// anybody else is not read.
		const dir = tempDir("peer-registry-win32-shared-");
		try {
			const windows = createPeerRegistry({
				agentDir: dir,
				tmpRoot: dir,
				platform: "win32",
				acl: { isPrivate: () => false, makePrivate: () => true },
				session: { id: "s1", name: "alpha", cwd: "C:\\tmp", pid: process.pid },
			});
			const peer: Peer = {
				version: 2,
				protocol: 1,
				id: "s1",
				instanceId: windows.self.instanceId,
				name: "alpha",
				cwd: "C:\\tmp",
				pid: process.pid,
				startedAt: 1,
				updatedAt: 2,
				status: "idle",
				inbound: "accept",
				socketPath: windows.paths.socketPathFor(windows.self.instanceId),
				token: windows.newToken(),
			};
			windows.writeRegistration(peer);
			expect(windows.readPeer(peer.instanceId)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a Windows registration in a directory that cannot be made private is refused", () => {
		// When the ACL cannot be set, the registration is not written at
		// all: a registration in a directory that grants access to
		// anybody else would be readable by them.
		const dir = tempDir("peer-registry-win32-refused-");
		try {
			const windows = createPeerRegistry({
				agentDir: dir,
				tmpRoot: dir,
				platform: "win32",
				acl: { isPrivate: () => true, makePrivate: () => false },
				session: { id: "s1", name: "alpha", cwd: "C:\\tmp", pid: process.pid },
			});
			const peer: Peer = {
				version: 2,
				protocol: 1,
				id: "s1",
				instanceId: windows.self.instanceId,
				name: "alpha",
				cwd: "C:\\tmp",
				pid: process.pid,
				startedAt: 1,
				updatedAt: 2,
				status: "idle",
				inbound: "accept",
				socketPath: windows.paths.socketPathFor(windows.self.instanceId),
				token: windows.newToken(),
			};
			expect(() => windows.writeRegistration(peer)).toThrow(/refused|private/);
			// Nothing was published.
			expect(windows.readPeer(peer.instanceId)).toBeNull();
			expect(existsSync(windows.paths.registrationPathFor(peer.instanceId))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform === "win32")("a POSIX registration is read at mode 0o600 and refused at 0o666", () => {
		// The permission guard is what keeps a registration readable only
		// by its owner, so it is tested with a registration that is valid
		// for this platform: the socket path has to be the POSIX one, or
		// the name would fail validation before the mode is consulted.
		//
		// Windows has no POSIX mode bits, so chmod there does not make
		// the file unreadable and the test says nothing about the guard.
		const dir = tempDir("peer-registry-mode-");
		try {
			const registry = createPeerRegistry({
				agentDir: dir,
				tmpRoot: dir,
				platform: "linux",
				session: { id: "s1", name: "alpha", cwd: "/tmp", pid: process.pid },
			});
			const peer: Peer = {
				version: 2,
				protocol: 1,
				id: "s1",
				instanceId: registry.self.instanceId,
				name: "alpha",
				cwd: "/tmp",
				pid: process.pid,
				startedAt: 1,
				updatedAt: 2,
				status: "idle",
				inbound: "accept",
				socketPath: registry.paths.socketPathFor(registry.self.instanceId),
				token: registry.newToken(),
			};
			registry.writeRegistration(peer);
			const paths = [
				registry.paths.registrationPathFor(peer.instanceId),
				registry.paths.legacyRegistrationPathFor(peer.instanceId),
			];
			for (const path of paths) chmodSync(path, 0o600);
			expect(registry.readPeer(peer.instanceId)?.name).toBe("alpha");

			// World-readable is refused: the same bytes, one permission bit
			// wider.
			for (const path of paths) chmodSync(path, 0o666);
			expect(registry.readPeer(peer.instanceId)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
