// presence.ts
//
// Peer presence: what this session knows about the other live Pi sessions.
//
// Seam: knowledge, not transport. Callers hand in a list of live peers
// (the peer service already knows them) and a way to inject a line of
// text into this session's context; this module decides WHAT is said
// and WHEN. Nothing here opens a socket, writes a registration, or
// formats a peer for the `peer` tool — those stay in peer/.
//
// Why the split earns its keep: the peer service answers "who can I
// talk to right now" (pull, on demand). Presence answers "who else is
// working here" (push, once per session and on churn), so the agent
// never has to remember to ask. Both read the same registry, but only
// one of them decides what the model is told.

import { boundedText } from "../../lib/output-limits.ts";

/** The minimum this module needs to know about a peer. */
export type PresencePeer = {
	instanceId: string;
	name: string;
	cwd: string;
};

export type PeerPresenceHost = {
	/** The live peers, excluding this session. */
	list(): readonly PresencePeer[];
	/** Inject one line into this session's context (hidden from the TUI). */
	inject(text: string): void | Promise<void>;
};

export type PeerPresenceOptions = {
	host: PeerPresenceHost;
	/** How often to look for join/leave. Defaults to 5 s. */
	pollIntervalMs?: number;
	/** Minimum gap between two events about the same peer. Defaults to 60 s. */
	throttleMs?: number;
	/** Names shown inline before the list is truncated. Defaults to 5. */
	maxInline?: number;
	/** Say the peers when `start()` runs. Defaults to true. */
	announceOnStart?: boolean;
	now?: () => number;
};

export type PeerPresence = {
	/** Announce the current peers once, then watch for churn. */
	start(): void;
	/** Say the current peers again (used after a compaction). */
	refresh(): void;
	/** Stop watching. Safe to call twice. */
	stop(): void;
	/** The exact line `start`/`refresh` would send. Exposed for tests. */
	snapshot(): string;
};

/** How the running session hands presence its peers and receives a line. */
export type PeerPresenceWiring = PeerPresenceHost & {
	/** Why this session started. A resumed one already holds the line. */
	reason?: "startup" | "reload" | "new" | "resume" | "fork";
};

const DEFAULT_POLL_MS = 5_000;
const DEFAULT_THROTTLE_MS = 60_000;
const DEFAULT_MAX_INLINE = 5;

function clean(text: string): string {
	return text.replace(/[\r\n]+/g, " ").trim();
}

/** One peer, the way a human would say it: `alice (/home/me/repo)`. */
function describePeer(peer: PresencePeer): string {
	const name = clean(peer.name) || peer.instanceId.slice(0, 8);
	return `${name} (${clean(peer.cwd)})`;
}

/** How long a presence line may be before it is cut. */
const MAX_LINE_CHARS = 600;

/**
 * The one-line snapshot: every live peer inline, truncated past
 * `maxInline`, plus a pointer to the pull-based listing for the rest.
 */
export function formatSnapshot(peers: readonly PresencePeer[], maxInline = DEFAULT_MAX_INLINE): string {
	if (peers.length === 0) return "";
	const shown = peers.slice(0, maxInline).map(describePeer);
	const rest = peers.length - shown.length;
	const tail = rest > 0 ? `, +${rest} more` : "";
	return `Other Pi sessions are live here: ${shown.join(", ")}${tail}. Use peer action="peers" for the full list with status.`;
}

/**
 * The one-line churn report: who joined, who left.
 *
 * Bounded like the snapshot: only `maxInline` peers are named, the rest
 * are counted, and the whole line is cut to `MAX_LINE_CHARS`. A batch of
 * sessions starting at once must not be able to inject an unbounded
 * hidden message into every watching session.
 */
export function formatEvents(
	joined: readonly PresencePeer[],
	left: readonly PresencePeer[],
	maxInline = DEFAULT_MAX_INLINE,
): string {
	const parts: string[] = [];
	const name = (label: string, peers: readonly PresencePeer[]): void => {
		if (peers.length === 0) return;
		const shown = peers.slice(0, maxInline).map(describePeer);
		const rest = peers.length - shown.length;
		const tail = rest > 0 ? `, +${rest} more` : "";
		parts.push(`${label}: ${shown.join(", ")}${tail}`);
	};
	name("joined", joined);
	name("left", left);
	if (parts.length === 0) return "";
	return boundedText(
		`Peer presence changed — ${parts.join("; ")}. Use peer action="peers" for the full list.`,
		MAX_LINE_CHARS,
		"peer presence",
	);
}

export function createPeerPresence(options: PeerPresenceOptions): PeerPresence {
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
	const throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
	const maxInline = options.maxInline ?? DEFAULT_MAX_INLINE;
	const announceOnStart = options.announceOnStart ?? true;
	const now = options.now ?? (() => Date.now());
	const host = options.host;

	/** What we last saw, by instance id. */
	let known = new Map<string, PresencePeer>();
	/** Last time we said something about a peer. */
	const lastEventAt = new Map<string, number>();
	/**
	 * The net unreported change per peer, with when it was seen.
	 *
	 * A change suppressed by the throttle waits here instead of being
	 * dropped: a peer that leaves within a minute of joining was already
	 * announced, and the model must hear that it left. A peer whose join
	 * AND leave were both suppressed cancels out and never reaches the
	 * model at all.
	 */
	const pending = new Map<string, { kind: "joined" | "left"; peer: PresencePeer; at: number }>();
	let timer: ReturnType<typeof setInterval> | null = null;
	let stopped = false;

	function currentPeers(): PresencePeer[] {
		try {
			return host.list().map((peer) => ({
				instanceId: peer.instanceId,
				name: peer.name,
				cwd: peer.cwd,
			}));
		} catch {
			// A listing failure must never break the session.
			return [];
		}
	}

	function snapshot(): string {
		return formatSnapshot(currentPeers(), maxInline);
	}

	async function say(text: string): Promise<void> {
		if (!text) return;
		try {
			await host.inject(text);
		} catch {
			// Best effort: a failed injection is not a session failure.
		}
	}

	/** Announce who is here, then start watching for churn. */
	function start(): void {
		stopped = false;
		const peers = currentPeers();
		known = new Map(peers.map((peer) => [peer.instanceId, peer]));
		if (announceOnStart) void say(formatSnapshot(peers, maxInline));
		if (stopped || timer) return;
		timer = setInterval(() => {
			void tick();
		}, pollIntervalMs);
		timer.unref?.();
	}

	/** Say the peers again (after a compaction dropped the old line). */
	function refresh(): void {
		const peers = currentPeers();
		// The snapshot already names everyone live, so re-baseline: a churn
		// event about the same set would only repeat what was just said.
		known = new Map(peers.map((peer) => [peer.instanceId, peer]));
		pending.clear();
		void say(formatSnapshot(peers, maxInline));
	}

	/** One poll: diff the peer list against what we last saw. */
	async function tick(): Promise<void> {
		if (stopped) return;
		const peers = currentPeers();
		const seen = new Map(peers.map((peer) => [peer.instanceId, peer]));
		const joined = peers.filter((peer) => !known.has(peer.instanceId));
		const left = [...known.values()].filter((peer) => !seen.has(peer.instanceId));
		known = seen;

		const at = now();
		// Fold the new changes into the pending set. A peer that flips back
		// cancels its own pending change: the model never heard about it, and
		// the net effect on the live set is nothing.
		for (const peer of left) {
			const pendingChange = pending.get(peer.instanceId);
			if (pendingChange?.kind === "joined") pending.delete(peer.instanceId);
			else pending.set(peer.instanceId, { kind: "left", peer, at });
		}
		for (const peer of joined) {
			const pendingChange = pending.get(peer.instanceId);
			if (pendingChange?.kind === "left") pending.delete(peer.instanceId);
			else pending.set(peer.instanceId, { kind: "joined", peer, at });
		}

		// Report every pending change whose throttle window has passed. The
		// window is measured from the last thing we said ABOUT THAT PEER:
		// a first change is reported at once, a change right after another
		// one waits for the window to pass.
		const reportJoined: PresencePeer[] = [];
		const reportLeft: PresencePeer[] = [];
		for (const [instanceId, change] of pending) {
			const last = lastEventAt.get(instanceId);
			if (last !== undefined && at - last < throttleMs) continue;
			pending.delete(instanceId);
			lastEventAt.set(instanceId, at);
			if (change.kind === "joined") reportJoined.push(change.peer);
			else reportLeft.push(change.peer);
		}
		if (reportJoined.length === 0 && reportLeft.length === 0) return;
		await say(formatEvents(reportJoined, reportLeft, maxInline));
	}

	function stop(): void {
		stopped = true;
		if (timer) {
			clearInterval(timer);
			timer = null;
		}
		known = new Map();
		lastEventAt.clear();
		pending.clear();
	}

	return { start, refresh, stop, snapshot };
}

// ── the one live presence, owned here so index.ts stays small ──────────────

/**
 * The presence watcher for the running session.
 *
 * It lives in this module rather than in index.ts on purpose: index.ts is
 * already a legacy oversize file that the repository's file-size gate only
 * lets grow by a few hundred bytes, and the presence lifecycle is three
 * lines of wiring plus one call.
 */
let live: PeerPresence | null = null;

/**
 * Start (or restart) presence for this session.
 *
 * Only a fresh session announces the peers. A reload, resume, or fork
 * re-reads a session file that already holds the line the previous
 * incarnation injected, so saying it again would repeat it.
 */
export function startPeerPresence(wiring: PeerPresenceWiring): void {
	stopPeerPresence();
	live = createPeerPresence({
		host: wiring,
		announceOnStart: wiring.reason === "startup" || wiring.reason === "new",
	});
	live.start();
}

/** Say the peers again, after a compaction dropped the old line. */
export function refreshPeerPresence(): void {
	live?.refresh();
}

/** Stop presence. Safe to call when nothing is running. */
export function stopPeerPresence(): void {
	const stopping = live;
	live = null;
	stopping?.stop();
}
