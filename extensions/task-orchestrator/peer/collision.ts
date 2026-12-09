// collision.ts
//
// Detect two live Pi sessions writing the same file.
//
// Seam: detection. This module never blocks a write and never claims
// ownership of a file; it warns the agent that another live peer touched
// the same path recently, so the agent re-reads before overwriting
// (ADR-0013). It is an experiment with a kill rule: if fewer than 30% of
// the warnings are followed by a read of the same path within 60s, the
// feature is deleted.
//
// How it works: every session publishes the paths it wrote to its own
// write log, `<instanceId>.writes.json`, next to its peer registration.
// A session about to write a path reads the logs of the other live peers
// and warns when one of them wrote the same normalized path inside the
// recency window.
//
// Privacy: a path is filtered at record time, so a denylisted path is
// never written to the log and no peer can learn it existed. The denylist
// is a module constant — no configuration, no environment variable. It is
// a sample of well-known secret homes and file names, not a guarantee: a
// credential file with an unrecognized name still reaches the log.
//
// The kill rule's counters live in each session's own log and are
// cumulative: a guard rebuilt after a reload or a new peer service resumes
// from the persisted numbers, so restarting cannot reset the experiment.
//
// Known gap: writes performed by the `bash` tool are invisible here; only
// the `write` and `edit` tools are observed.

import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";

import { processAlive, type PeerRegistry } from "./registry.ts";
import { boundedText } from "../../lib/output-limits.ts";
import { formatPeerIdentityBounded } from "./display-identity.ts";

/** One published write. */
export type WriteEntry = {
	/** Absolute, normalized path. */
	path: string;
	/** Epoch milliseconds. */
	ts: number;
};

export type WriteStats = {
	/** Warnings this session emitted. */
	warned: number;
	/** Warnings this session answered with a read of the same path. */
	reread: number;
	/** Warnings whose write completed before any read: the agent overwrote
	 * the file it was warned about. Counted apart, not counted as success. */
	overwritten: number;
};

export type WriteLog = {
	v: 1;
	writes: WriteEntry[];
	stats: WriteStats;
};

/** How recent a peer's write must be to warn about it. */
export const COLLISION_WINDOW_MS = 30 * 60 * 1000;

/** How many entries a write log keeps. Newest first. */
export const COLLISION_MAX_ENTRIES = 200;

/** How long a cached peer log is trusted before it is re-read. */
export const COLLISION_CACHE_TTL_MS = 5 * 1000;

/** Warnings for one (path, peer) pair before the pair is suppressed. */
export const COLLISION_MAX_PER_PAIR = 3;

/** Warnings per session before this session stops warning. */
export const COLLISION_MAX_PER_SESSION = 10;

/** How long after a warning a read of the same path counts as a response. */
export const COLLISION_REREAD_WINDOW_MS = 60 * 1000;

/** Path fragments whose contents must never reach a shared log. */
const DENIED_PATH_SEGMENTS = [
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".kube",
	".password-store",
	".docker",
];

/** Path fragments that must never reach a shared log — the credential homes
 * that live inside an otherwise harmless directory (`.config`, `.docker`).
 * Matched against a slash-normalized path, so Windows separators agree. */
const DENIED_PATH_FRAGMENTS = [
	"/.config/gcloud/",
	"/.config/gh/hosts.yml",
	"/.docker/config.json",
];

/** File names that must never reach a shared log. */
const DENIED_FILE_NAMES = [
	"shadow",
	"passwd",
	"sudoers",
	"credentials",
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
	".git-credentials",
	".netrc",
	".npmrc",
	".pypirc",
	".pgpass",
	"terraform.tfstate",
];

const DENIED_FILE_SUFFIXES = [
	".env",
	".pem",
	".key",
	".p12",
	".pfx",
	".keystore",
	".jks",
	".ovpn",
	".tfstate",
	"_credentials.json",
];

/** True when the path must never be published to peers. */
export function isDeniedPath(path: string): boolean {
	const segments = path.split(/[\\/]/);
	if (segments.some((segment) => DENIED_PATH_SEGMENTS.includes(segment))) return true;
	if (segments.some((segment) => DENIED_FILE_NAMES.includes(segment))) return true;
	const slashed = path.split("\\").join("/").toLowerCase();
	if (DENIED_PATH_FRAGMENTS.some((fragment) => slashed.includes(fragment))) return true;
	const name = basename(path).toLowerCase();
	if (DENIED_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
	// ".env", ".env.local", ".env.production" — every dotfile variant.
	if (name === ".env" || name.startsWith(".env.")) return true;
	if (DENIED_FILE_NAMES.some((denied) => name === denied || name.startsWith(`${denied}.`))) return true;
	return false;
}

/** Absolute, normalized path — the identity two sessions must agree on.
 * No realpath: it costs I/O and fails on a file that does not exist yet,
 * which is exactly the case where a collision starts. */
export function normalizeWritePath(path: string, cwd: string): string {
	return resolve(cwd, path);
}

/** The key two paths are compared by. macOS and Windows treat differently
 * cased paths as one file, so the guard must too or a collision slips
 * through on exactly those platforms. */
export function pathKey(path: string): string {
	return process.platform === "darwin" || process.platform === "win32"
		? path.toLowerCase()
		: path;
}

/** Read a peer's write log. A missing or broken log means "no writes". */
export function readWriteLog(path: string): WriteLog | null {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<WriteLog>;
		if (parsed.v !== 1 || !Array.isArray(parsed.writes)) return null;
		const writes: WriteEntry[] = [];
		for (const entry of parsed.writes) {
			if (!entry || typeof entry.path !== "string" || typeof entry.ts !== "number") continue;
			writes.push({ path: entry.path, ts: entry.ts });
		}
		const stats: Partial<WriteStats> = parsed.stats ?? {};
		return {
			v: 1,
			writes,
			stats: {
				warned: Number(stats.warned) || 0,
				reread: Number(stats.reread) || 0,
				overwritten: Number(stats.overwritten) || 0,
			},
		};
	} catch {
		return null;
	}
}

/** Publish a write log: temp file in the same dir, then rename. */
export function writeWriteLog(path: string, log: WriteLog): void {
	const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(log)}\n`, { mode: 0o600 });
		chmodSync(temp, 0o600);
		renameSync(temp, path);
	} catch {
		try {
			rmSync(temp, { force: true });
		} catch {
			// A leftover temp file is harmless; it is not a registration.
		}
	}
}

export type CollisionGuardOptions = {
	/** The registry that knows which peers are alive. */
	registry: PeerRegistry;
	/** This session's identity. */
	session: { instanceId: string; name: string; cwd: string };
	/** Deliver a warning to the agent. Non-blocking. */
	warn: (message: string) => void;
	/** Clock, for tests. */
	now?: () => number;
	/** False disables the guard entirely: no log, no warning. */
	enabled?: boolean;
};

export type CollisionGuard = {
	/** Called before a tool runs: warns about a colliding write. */
	onToolCall(toolName: string, toolCallId: string, path: string | undefined): void;
	/** Called after a tool ran: records the write, or counts the re-read. */
	onToolExecutionEnd(toolName: string, toolCallId: string, path: string | undefined, isError: boolean): void;
	/** The kill rule's counters, cumulative for this session. */
	stats(): WriteStats;
};

type PendingCall = {
	path: string;
	/** The peer whose write triggered the warning, when it did. */
	warnedPeer?: { instanceId: string; name: string };
	warnedAt?: number;
};

/** A peer name and a path are both untrusted text: a name comes from a
 * registration file and a path can contain a newline. The warning is one
 * steered line of context, so strip control characters and bound the line.
 * The original path stays untouched for comparisons. */
function displayPeerName(name: string): string {
	return oneLine(name, 80) || "(unnamed)";
}

function displayPath(path: string): string {
	return oneLine(path, 240);
}

function oneLine(text: string, maxChars: number): string {
	const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
	return boundedText(clean, maxChars, "peer-collision").replace(/\s+/g, " ").trim();
}

/** Tracks the paths a session wrote, so peers can spot a collision before
 * they overwrite the same file (ADR-0013). */
export function createCollisionGuard(options: CollisionGuardOptions): CollisionGuard {
	const now = options.now ?? (() => Date.now());
	const enabled = options.enabled ?? true;
	const self = options.session;
	const logPath = options.registry.paths.writeLogPathFor(self.instanceId);

	/** Peer logs, cached briefly so a write does not read every log. */
	const cache = new Map<string, { at: number; log: WriteLog | null }>();
	/** Warnings already emitted, per (path, peer). */
	const emitted = new Map<string, number>();
	/** Paths this session warned about, awaiting a re-read. */
	const pending = new Map<string, PendingCall>();
	/** Paths currently being written, by tool call id. */
	const calls = new Map<string, PendingCall>();
	// Resume the experiment's counters from the log this session already
	// published. A rebuilt guard would otherwise restart at zero and
	// overwrite the only record the kill rule has.
	const prior = enabled ? readWriteLog(logPath)?.stats : undefined;
	let warned = prior?.warned ?? 0;
	let reread = prior?.reread ?? 0;
	let overwritten = prior?.overwritten ?? 0;

	function ownLog(): WriteLog {
		const existing = readWriteLog(logPath);
		return existing ?? { v: 1, writes: [], stats: { warned: 0, reread: 0, overwritten: 0 } };
	}

	function peerLog(instanceId: string): WriteLog | null {
		const at = now();
		const cached = cache.get(instanceId);
		if (cached && at - cached.at < COLLISION_CACHE_TTL_MS) return cached.log;
		const log = readWriteLog(options.registry.paths.writeLogPathFor(instanceId));
		cache.set(instanceId, { at, log });
		return log;
	}

	/** Live peers other than this session. A registration whose process is
	 * gone is not a peer: its log is stale, not a collision. */
	function otherPeers(): { instanceId: string; name: string; pid: number }[] {
		return options.registry
			.registeredPeers()
			.filter((peer) => peer.instanceId !== self.instanceId && processAlive(peer.pid))
			.map((peer) => ({ instanceId: peer.instanceId, name: peer.name, pid: peer.pid }));
	}

	function publishWrites(): void {
		if (!enabled) return;
		const log = ownLog();
		writeWriteLog(logPath, {
			v: 1,
			writes: log.writes,
			stats: { warned, reread, overwritten },
		});
	}

	return {
		onToolCall(toolName, toolCallId, path) {
			if (!enabled) return;
			if (toolName !== "write" && toolName !== "edit" && toolName !== "read") return;
			if (!path) return;
			const absolute = normalizeWritePath(path, self.cwd);
			calls.set(toolCallId, { path: absolute });
			if (toolName === "read") return;
			if (isDeniedPath(absolute)) return;
			if (warned >= COLLISION_MAX_PER_SESSION) return;
			const at = now();
			const peers = otherPeers();
			// The participant set includes this session, so a name it shares
			// with a peer is qualified here too.
			const participants = [...peers, self];
			let emittedAny = false;
			for (const peer of peers) {
				// Stop at the session cap rather than at the first peer: every
				// warning is one steered line, and a three-way collision is
				// three of them.
				if (warned >= COLLISION_MAX_PER_SESSION) break;
				const key = JSON.stringify([peer.instanceId, pathKey(absolute)]);
				if ((emitted.get(key) ?? 0) >= COLLISION_MAX_PER_PAIR) continue;
				const log = peerLog(peer.instanceId);
				if (!log) continue;
				const hit = log.writes.find(
					(entry) => pathKey(entry.path) === pathKey(absolute) && at - entry.ts <= COLLISION_WINDOW_MS,
				);
				if (!hit) continue;
				emitted.set(key, (emitted.get(key) ?? 0) + 1);
				warned += 1;
				emittedAny = true;
				const minutes = Math.max(0, Math.round((at - hit.ts) / 60_000));
				const age = minutes === 0 ? "just now" : `${minutes}min ago`;
				options.warn(
					// The bound applies to the name, not the whole identity: a
					// qualified name carries the ref that makes it a target, and
					// cutting the string can drop it.
					`peer-collision: session "${displayPeerName(formatPeerIdentityBounded(peer, participants, 80))}" wrote ${displayPath(absolute)} ${age} — re-read before overwriting`,
				);
				const call = calls.get(toolCallId);
				if (call) {
					call.warnedPeer = { instanceId: peer.instanceId, name: peer.name };
					call.warnedAt = at;
					pending.set(pathKey(absolute), { ...call });
				}
			}
			// Persist the warning as it is emitted: an agent that stops or
			// switches paths right after a warning still owes the denominator.
			if (emittedAny) publishWrites();
		},

		onToolExecutionEnd(toolName, toolCallId, path, isError) {
			if (!enabled) return;
			const call = calls.get(toolCallId);
			calls.delete(toolCallId);
			if (toolName === "read") {
				// A read that failed is not evidence the agent responded.
				if (isError) return;
				const absolute = call?.path ?? (path ? normalizeWritePath(path, self.cwd) : undefined);
				if (!absolute) return;
				const key = pathKey(absolute);
				const waiting = pending.get(key);
				if (!waiting || waiting.warnedAt === undefined) return;
				if (now() - waiting.warnedAt > COLLISION_REREAD_WINDOW_MS) {
					pending.delete(key);
					return;
				}
				reread += 1;
				pending.delete(key);
				publishWrites();
				return;
			}
			if (toolName !== "write" && toolName !== "edit") return;
			if (isError) return;
			const absolute = call?.path ?? (path ? normalizeWritePath(path, self.cwd) : undefined);
			if (!absolute) return;
			if (isDeniedPath(absolute)) return;
			// The warned write completed: the agent overwrote the file without
			// re-reading it. Count it apart and stop waiting — a read from
			// here on is verification, not a response to the warning.
			const key = pathKey(absolute);
			const waiting = pending.get(key);
			if (waiting && waiting.warnedAt !== undefined && waiting.warnedAt === call?.warnedAt) {
				overwritten += 1;
				pending.delete(key);
			}
			const log = ownLog();
			const writes = [{ path: absolute, ts: now() }, ...log.writes]
				.slice(0, COLLISION_MAX_ENTRIES);
			writeWriteLog(logPath, { v: 1, writes, stats: { warned, reread, overwritten } });
			cache.delete(self.instanceId);
		},

		/** The kill rule's counters, cumulative for this session. */
		stats() {
			return { warned, reread, overwritten };
		},
	};
}
