// registry.ts
//
// Peer presence on disk: one JSON registration per live Pi session, under
// <agentDir>/peers, with the Unix socket path derived from the instance id.
// Ported from npm:pi-cross-session@2.4.0 (MIT).
//
// Seam: discovery. Callers ask which peers exist and where a peer's socket
// is; they never learn the file layout. Identity is the agent dir, so every
// session under one Pi home shares one namespace and never sees peers from
// another home. Registrations are ephemeral: they die with the machine, so
// they live under the shared tmp root (ADR-0012), namespaced by the agent
// dir. <agentDir>/peers is still read for one release so an older build
// keeps discovering peers during a rolling upgrade (see writeRegistration).

import { bgTasksTmpDir } from "../model/task-state.ts";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix } from "node:path";
import {
	cleanLine,
	cleanName,
	DeliveryError,
	MAX_REGISTRATION_BYTES,
	REGISTRATION_VERSION,
	supportedVersion,
	type Peer,
	validInstance,
	validId,
} from "./protocol.ts";
import { createRequestedName } from "./requested-name.ts";
import { fallbackNameBase } from "./fallback-name.ts";
import { validIntent } from "./intent.ts";
import { currentIdentity, winAclSeam, type AclSeam } from "./win-acl.ts";

export type PeerPaths = {
	/** <tmp>/pi-bg-tasks/peers/<namespace>: one registration per session. */
	baseDir: string;
	/** <agentDir>/peers: where releases before ADR-0012 still look. */
	legacyBaseDir: string;
	/** Per-uid socket directory, shared by every session in this namespace. */
	runtimeDir: string;
	/** sha256(agentDir) hex, first 12 chars: isolates peers per Pi home. */
	namespace: string;
	socketPathFor: (instanceId: string) => string;
	registrationPathFor: (instanceId: string) => string;
	legacyRegistrationPathFor: (instanceId: string) => string;
	/** Write log: the paths this session wrote recently, published so
	 * peers can spot a collision before they overwrite (ADR-0013). */
	writeLogPathFor: (instanceId: string) => string;
};

/** Namespaces are derived from the agent dir, not the username: two users
 * on one machine must never share a peer namespace. Windows keeps the
 * legacy pipe name; isolation there relies on registration-file ACLs and
 * the bearer token, not the pipe name. */
/** The namespace of a Pi home: sha256(agentDir) truncated to 12 hex chars.
 * Every path built under the shared tmp root carries it, so two Pi homes on
 * one machine never share runtime state (ADR-0012). */
export function peerNamespace(agentDir: string): string {
	return createHash("sha256").update(agentDir).digest("hex").slice(0, 12);
}

export function peerPaths(
	agentDir: string,
	platform: NodeJS.Platform,
	uid: number,
	tmpRoot: string = bgTasksTmpDir(),
): PeerPaths {
	const namespace = peerNamespace(agentDir);
	const baseDir = join(tmpRoot, "peers", namespace);
	const legacyBaseDir = join(agentDir, "peers");
	const runtimeDir =
		platform === "win32" ? "" : join(tmpdir(), `pi-peers-${uid}-${namespace}`);
	return {
		baseDir,
		legacyBaseDir,
		runtimeDir,
		namespace,
		socketPathFor: (instanceId: string) =>
			platform === "win32"
				? `\\\\.\\pipe\\pi-peer-${namespace}-${instanceId}`
				: posix.join(runtimeDir, `${instanceId}.sock`),
		registrationPathFor: (instanceId: string) => join(baseDir, `${instanceId}.json`),
		legacyRegistrationPathFor: (instanceId: string) => join(legacyBaseDir, `${instanceId}.json`),
		writeLogPathFor: (instanceId: string) => join(baseDir, `${instanceId}.writes.json`),
	};
}

/** mkdir -p that also enforces the mode on a directory that already
 * existed: a peer directory left world-readable by an older run must not
 * keep serving registrations. Throws DeliveryError("unsafe_peer_dir") on a
 * foreign owner or a non-directory.
 *
 * On Windows the mode bits say nothing, so the ACL does the work: the
 * directory is granted to this user alone (ADR-0016). */
export function ensurePrivateDir(dir: string, platform: NodeJS.Platform = process.platform, acl: AclSeam = winAclSeam) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new DeliveryError("unsafe_peer_dir", `Peer directory is not a real directory: ${dir}`);
	}
	if (platform === "win32") {
		// The seam decides whether the directory is private; the real
		// seam refuses when the account cannot be identified.
		if (!acl.makePrivate(dir, currentIdentity())) {
			throw new DeliveryError("unsafe_peer_dir", `Peer directory is not private to this user: ${dir}`);
		}
		return;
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
		(peer.intent === undefined || validIntent(peer.intent)) &&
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
	/** The name this session registers under.
	 *
	 * A name the user chose is kept verbatim. A derived name (the
	 * session-id prefix) gets a discriminator when another live peer
	 * already holds it, so two sessions started in the same uuidv7 bucket
	 * do not register the same name. */
	registrationName(): string;
	/** Replace this session's name after the user renamed it. */
	rename(name: string, explicit: boolean): string;
	/** Drop this session's name back to the fallback base. Returns the
	 * name to publish. */
	clearName(): string;
	writeRegistration(peer: Peer): void;
	removePeer(peer: Pick<Peer, "instanceId">): void;
	pruneDeadPeers(isAlive: (pid: number) => boolean): void;
	/** Atomic-ish write: temp file in the same dir, then rename. */
	publish(peer: Peer): void;
};

/** Registration file name: one file per live session, named by instance id. */
const REGISTRATION_FILE = /^[0-9a-f]{32}\.json$/;

export function createPeerRegistry(opts: {
	agentDir: string;
	platform?: NodeJS.Platform;
	uid?: number;
	/** Root for ephemeral runtime state; defaults to <tmp>/pi-bg-tasks. */
	tmpRoot?: string;
	/** The Windows ACL seam; the default talks to `icacls`. */
	acl?: AclSeam;
	session: {
		id: string;
		instanceId?: string;
		name: string;
		cwd: string;
		pid: number;
		/** False when `name` is a session-id prefix rather than a name the
		 * user chose. A derived name gets a discriminator when another
		 * live peer already holds it; a chosen name is never rewritten. */
		nameExplicit?: boolean;
		/** The name to publish when the user clears the name. Defaults to
		 * the session-id prefix the name was derived from. */
		fallbackBase?: string;
	};
}): PeerRegistry {
	const platform = opts.platform ?? process.platform;
	const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
	const paths = peerPaths(opts.agentDir, platform, uid, opts.tmpRoot ?? bgTasksTmpDir());
	const acl = opts.acl ?? winAclSeam;
	const instanceId = opts.session.instanceId ?? randomUUID().replaceAll("-", "");
	if (!validInstance(instanceId)) {
		throw new DeliveryError("invalid_instance", `session instanceId must be 32 lowercase hex chars`);
	}
	const self = {
		id: opts.session.id,
		instanceId,
		name: opts.session.name,
		cwd: opts.session.cwd,
		pid: opts.session.pid,
		startedAt: Date.now(),
	};
	// The name to publish when the user clears the name. A session that
	// started under a derived name goes back to that name: an ID-less
	// session publishes "pi", not a base derived from its synthetic
	// pi-<time> id. The base is cleaned here, so the collision check and
	// the name peers read off the disk are the same string.
	const fallbackBase = cleanName(
		opts.session.fallbackBase ??
			(opts.session.nameExplicit === false ? opts.session.name : fallbackNameBase(opts.session.id)),
	);

	// The requested name and whether the user chose it. `self.name` is
	// the requested name and `registrationName()` is the name actually
	// published. The name is cleaned before it is stored, so the
	// constructor and rename() keep the same form: the peers read
	// cleaned names off the disk, so an uncleaned requested name would
	// never match one and two peers could publish the same name.
	const requested = createRequestedName(
		cleanName(opts.session.name),
		opts.session.nameExplicit,
		fallbackBase,
	);
	self.name = requested.requested.name;
	// A name that carries nothing is no name here too: the constructor is
	// an entry point, and an explicit blank would publish the shared
	// "unnamed-session" address that every such session would then hold.
	// An absent name is the same thing, so the check tolerates it.
	if (typeof opts.session.name !== "string" || cleanLine(opts.session.name).length === 0) {
		requested.clear();
		self.name = requested.requested.name;
	}

	return {
		paths,
		self,
		newToken: () => randomBytes(32).toString("hex"),

		readPeer(instanceId: string): Peer | null {
			if (!validInstance(instanceId)) return null;
			// New location first, then the pre-ADR-0012 location: an older
			// build still writes <agentDir>/peers, and both builds must see
			// each other during a rolling upgrade.
			for (const path of [paths.registrationPathFor(instanceId), paths.legacyRegistrationPathFor(instanceId)]) {
				let stat;
				try {
					stat = lstatSync(path);
				} catch {
					continue;
				}
				if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_REGISTRATION_BYTES) continue;
				if (typeof process.getuid === "function" && stat.uid !== process.getuid()) continue;
				// Windows has no POSIX mode bits: Node synthesizes 0o666 for a
				// regular file, so this guard would reject every registration
				// there. The ACL of the directory carries the isolation on
				// that platform instead: a registration is only read from a
				// directory that grants access to this user alone.
				if (platform === "win32") {
					if (!acl.isPrivate(dirname(path), currentIdentity())) continue;
				} else if ((stat.mode & 0o077) !== 0) continue;
				try {
					const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
					if (validPeer(parsed, paths.socketPathFor)) return parsed;
				} catch {
					// Fall through to the legacy location.
				}
			}
			return null;
		},

		registeredPeers(): Peer[] {
			const ids = new Set<string>();
			for (const dir of [paths.baseDir, paths.legacyBaseDir]) {
				let names: string[];
				try {
					names = readdirSync(dir);
				} catch {
					continue;
				}
				for (const name of names.slice(0, 512)) {
					if (!REGISTRATION_FILE.test(name)) continue;
					ids.add(name.slice(0, -5));
				}
			}
			const peers: Peer[] = [];
			for (const id of [...ids].slice(0, 512)) {
				const peer = this.readPeer(id);
				if (peer) peers.push(peer);
			}
			return peers;
		},

		registrationName(): string {
			// A chosen name is kept verbatim, so it needs no peer scan.
			if (requested.requested.explicit) return requested.requested.name;
			// A derived name is checked against live peers only: a dead
			// session's name is reusable, and this session's own earlier
			// registration never counts as a collision.
			this.pruneDeadPeers(processAlive);
			const taken = (name: string): boolean =>
				this.registeredPeers().some(
					(peer) => peer.name === name && peer.instanceId !== self.instanceId && peer.id !== self.id,
				);
			return requested.publish(self.instanceId, taken);
		},

		rename(name: string, explicit: boolean): string {
			// A name that carries nothing is no name: the user cleared it.
			// Cleaning maps it to the shared "unnamed-session" literal, and
			// pinning that as an explicit name would publish the same
			// address to every such session and never let the derived name
			// come back. An absent name is the same thing: the policy
			// covers undefined and null, so an untyped caller must not
			// make the registry throw on one.
			if (typeof name !== "string" || cleanLine(name).length === 0) return this.clearName();
			// The name is cleaned before it is stored, so the collision
			// check compares like with like: the peers read cleaned names
			// off the disk, so an uncleaned candidate would never match
			// one and two peers could publish the same name.
			const cleaned = cleanName(name);
			requested.rename(cleaned, explicit);
			self.name = cleaned;
			return this.registrationName();
		},

		clearName(): string {
			// The name the user took away is dropped.
			requested.clear();
			self.name = requested.requested.name;
			return this.registrationName();
		},

		writeRegistration(peer: Peer): void {
			if (platform !== "win32") ensurePrivateDir(paths.runtimeDir);
			// The legacy copy is what an older build reads; it carries the
			// same socket path (the socket location did not move), so both
			// builds validate it identically. Dropped with the fallback.
			const failures: unknown[] = [];
			let written = 0;
			for (const dir of [paths.baseDir, paths.legacyBaseDir]) {
				try {
					ensurePrivateDir(dir, platform, acl);
					const path = join(dir, `${peer.instanceId}.json`);
					const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
					writeFileSync(tmp, JSON.stringify(peer), { mode: 0o600 });
					chmodSync(tmp, 0o600);
					renameSync(tmp, path);
					written += 1;
				} catch (error) {
					// One location may still have worked; only a total
					// failure means this session cannot be discovered.
					failures.push(error);
				}
			}
			if (written === 0) {
				throw new DeliveryError(
					"refused",
					`cannot write peer registration to ${paths.baseDir} or ${paths.legacyBaseDir}`,
				);
			}
		},

		removePeer(peer: Pick<Peer, "instanceId">): void {
			for (const path of [
				paths.registrationPathFor(peer.instanceId),
				paths.legacyRegistrationPathFor(peer.instanceId),
				// The write log is the peer's observation history (ADR-0013);
				// leaving it behind keeps absolute paths alive in a directory
				// that is meant to be ephemeral (ADR-0012).
				paths.writeLogPathFor(peer.instanceId),
			]) {
				try {
					rmSync(path, { force: true });
				} catch {
					// A peer that already vanished is not an error.
				}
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
