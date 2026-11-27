// registry.ts
//
// Peer presence on disk: one JSON registration per live Pi session, under
// <agentDir>/peers, with the Unix socket path derived from the instance id.
// Ported from npm:pi-cross-session@2.4.0 (MIT).
//
// Seam: discovery. Callers ask which peers exist and where a peer's socket
// is; they never learn the file layout. Identity is the agent dir, so every
// session under one Pi home shares one namespace and never sees peers from
// another home.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, posix } from "node:path";
import {
	DeliveryError,
	MAX_REGISTRATION_BYTES,
	REGISTRATION_VERSION,
	supportedVersion,
	type Peer,
	validInstance,
	validId,
} from "./protocol.ts";

export type PeerPaths = {
	/** <agentDir>/peers: one <instanceId>.json registration per session. */
	baseDir: string;
	/** Per-uid socket directory, shared by every session in this namespace. */
	runtimeDir: string;
	/** sha256(agentDir) hex, first 12 chars: isolates sockets per Pi home. */
	namespace: string;
	socketPathFor: (instanceId: string) => string;
	registrationPathFor: (instanceId: string) => string;
};

/** Namespaces are derived from the agent dir, not the username: two users
 * on one machine must never share a peer namespace. Windows keeps the
 * legacy pipe name; isolation there relies on registration-file ACLs and
 * the bearer token, not the pipe name. */
export function peerPaths(agentDir: string, platform: NodeJS.Platform, uid: number): PeerPaths {
	const namespace = createHash("sha256").update(agentDir).digest("hex").slice(0, 12);
	const baseDir = join(agentDir, "peers");
	const runtimeDir =
		platform === "win32" ? "" : join(tmpdir(), `pi-peers-${uid}-${namespace}`);
	return {
		baseDir,
		runtimeDir,
		namespace,
		socketPathFor: (instanceId: string) =>
			platform === "win32"
				? `\\\\.\\pipe\\pi-peer-${namespace}-${instanceId}`
				: posix.join(runtimeDir, `${instanceId}.sock`),
		registrationPathFor: (instanceId: string) => join(baseDir, `${instanceId}.json`),
	};
}

/** mkdir -p that also enforces the mode on a directory that already
 * existed: a peer directory left world-readable by an older run must not
 * keep serving registrations. Throws DeliveryError("unsafe_peer_dir") on a
 * foreign owner or a non-directory. */
export function ensurePrivateDir(dir: string) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new DeliveryError("unsafe_peer_dir", `Peer directory is not a real directory: ${dir}`);
	}
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new DeliveryError("unsafe_peer_dir", `Peer directory has foreign owner: ${dir}`);
	}
	if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function validPeer(value: unknown, socketPathFor: (id: string) => string): value is Peer {
	if (!value || typeof value !== "object") return false;
	const peer = value as Partial<Peer>;
	return (
		peer.version === REGISTRATION_VERSION &&
		supportedVersion(peer.protocol) &&
		typeof peer.id === "string" &&
		peer.id.length > 0 &&
		peer.id.length <= 512 &&
		validInstance(peer.instanceId) &&
		typeof peer.name === "string" &&
		Array.from(peer.name).length <= 200 &&
		typeof peer.cwd === "string" &&
		peer.cwd.length <= 32768 &&
		typeof peer.pid === "number" &&
		Number.isSafeInteger(peer.pid) &&
		peer.pid > 0 &&
		peer.pid <= 2147483647 &&
		typeof peer.startedAt === "number" &&
		Number.isFinite(peer.startedAt) &&
		typeof peer.updatedAt === "number" &&
		Number.isFinite(peer.updatedAt) &&
		(peer.status === "idle" || peer.status === "busy") &&
		(peer.inbound === "accept" || peer.inbound === "refuse") &&
		(peer.notify === undefined || typeof peer.notify === "boolean") &&
		typeof peer.socketPath === "string" &&
		peer.socketPath === socketPathFor(peer.instanceId) &&
		typeof peer.token === "string" &&
		/^[0-9a-f]{64}$/.test(peer.token)
	);
}

export type PeerRegistry = {
	paths: PeerPaths;
	/** This session's own identity; `self.instanceId` is the namespace key. */
	self: { id: string; instanceId: string; name: string; cwd: string; pid: number; startedAt: number };
	newToken(): string;
	readPeer(instanceId: string): Peer | null;
	registeredPeers(): Peer[];
	writeRegistration(peer: Peer): void;
	removePeer(peer: Pick<Peer, "instanceId">): void;
	pruneDeadPeers(isAlive: (pid: number) => boolean): void;
	/** Atomic-ish write: temp file in the same dir, then rename. */
	publish(peer: Peer): void;
};

export function createPeerRegistry(opts: {
	agentDir: string;
	platform?: NodeJS.Platform;
	uid?: number;
	session: { id: string; instanceId?: string; name: string; cwd: string; pid: number };
}): PeerRegistry {
	const platform = opts.platform ?? process.platform;
	const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
	const paths = peerPaths(opts.agentDir, platform, uid);
	const self = {
		id: opts.session.id,
		instanceId: opts.session.instanceId ?? randomUUID().replaceAll("-", ""),
		name: opts.session.name,
		cwd: opts.session.cwd,
		pid: opts.session.pid,
		startedAt: Date.now(),
	};
	if (!validInstance(self.instanceId)) {
		throw new DeliveryError("invalid_instance", `session instanceId must be 32 lowercase hex chars`);
	}

	return {
		paths,
		self,
		newToken: () => randomBytes(32).toString("hex"),

		readPeer(instanceId: string): Peer | null {
			if (!validInstance(instanceId)) return null;
			const path = paths.registrationPathFor(instanceId);
			let stat;
			try {
				stat = lstatSync(path);
			} catch {
				return null;
			}
			if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_REGISTRATION_BYTES) return null;
			if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
			if ((stat.mode & 0o077) !== 0) return null;
			try {
				const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
				return validPeer(parsed, paths.socketPathFor) ? parsed : null;
			} catch {
				return null;
			}
		},

		registeredPeers(): Peer[] {
			let names: string[];
			try {
				names = readdirSync(paths.baseDir);
			} catch {
				return [];
			}
			const peers: Peer[] = [];
			for (const name of names.slice(0, 512)) {
				if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
				const peer = this.readPeer(name.slice(0, -5));
				if (peer) peers.push(peer);
			}
			return peers;
		},

		writeRegistration(peer: Peer): void {
			ensurePrivateDir(paths.baseDir);
			if (platform !== "win32") ensurePrivateDir(paths.runtimeDir);
			const path = paths.registrationPathFor(peer.instanceId);
			const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
			writeFileSync(tmp, JSON.stringify(peer), { mode: 0o600 });
			chmodSync(tmp, 0o600);
			renameSync(tmp, path);
		},

		removePeer(peer: Pick<Peer, "instanceId">): void {
			try {
				rmSync(paths.registrationPathFor(peer.instanceId), { force: true });
			} catch {
				// A peer that already vanished is not an error.
			}
			if (platform !== "win32") {
				try {
					rmSync(paths.socketPathFor(peer.instanceId), { force: true });
				} catch {
					// Same: socket cleanup is best-effort.
				}
			}
		},

		pruneDeadPeers(isAlive: (pid: number) => boolean): void {
			for (const peer of this.registeredPeers()) {
				if (peer.instanceId === self.instanceId) continue;
				if (!isAlive(peer.pid)) this.removePeer(peer);
			}
		},

		publish(peer: Peer): void {
			this.writeRegistration(peer);
		},
	};
}

/** Kernel liveness probe used by the registry and the live-peer sweep. */
export function processAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** `basename`-style short ref shown to users: first 8 chars of instanceId. */
export function peerRef(instanceId: string) {
	return instanceId.slice(0, 8);
}
