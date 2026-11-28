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

/** The one-line churn report: who joined, who left. */
export function formatEvents(
	joined: readonly PresencePeer[],
	left: readonly PresencePeer[],
): string {
	const parts: string[] = [];
	if (joined.length > 0) parts.push(`joined: ${joined.map(describePeer).join(", ")}`);
	if (left.length > 0) parts.push(`left: ${left.map(describePeer).join(", ")}`);
	if (parts.length === 0) return "";
	return `Peer presence changed — ${parts.join("; ")}. Use peer action="peers" for the full list.`;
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
		if (joined.length === 0 && left.length === 0) return;

		const at = now();
		const reported: PresencePeer[] = [];
		for (const peer of [...joined, ...left]) {
			const last = lastEventAt.get(peer.instanceId);
			if (last !== undefined && at - last < throttleMs) continue;
			lastEventAt.set(peer.instanceId, at);
			reported.push(peer);
		}
		if (reported.length === 0) return;
		const reportedIds = new Set(reported.map((peer) => peer.instanceId));
		const text = formatEvents(
			joined.filter((peer) => reportedIds.has(peer.instanceId)),
			left.filter((peer) => reportedIds.has(peer.instanceId)),
		);
		await say(text);
	}

	function stop(): void {
		stopped = true;
		if (timer) {
			clearInterval(timer);
			timer = null;
		}
		known = new Map();
		lastEventAt.clear();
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
