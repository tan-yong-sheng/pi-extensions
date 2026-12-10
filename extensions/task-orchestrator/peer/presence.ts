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

import { boundedText, cutByGrapheme } from "../../lib/output-limits.ts";
import { formatPeerIdentityBounded, shortRef } from "./display-identity.ts";

/**
 * The minimum this module needs to know about a peer.
 *
 * `id` is the session id, which survives a reload; `instanceId` does
 * not, so keying on it would report every reload as a leave and a
 * join.
 */
export type PresencePeer = {
	id: string;
	name: string;
	/** Instance id: the ref this peer is addressed by. */
	instanceId: string;
	cwd: string;
};

export type PeerPresenceHost = {
	/** The live peers, excluding this session. */
	list(): readonly PresencePeer[];
	/** This session, so a name shared with it is qualified too. */
	self?(): PresencePeer | null;
	/** Inject one line into this session's context (hidden from the TUI). */
	inject(text: string): void | Promise<void>;
};

export type PeerPresenceOptions = {
	host: PeerPresenceHost;
	/** How often to look for join/leave. Defaults to 5 s. */
	pollIntervalMs?: number;
	/** Minimum gap between two events about the same peer. Defaults to 60 s. */
	throttleMs?: number;
	/**
	 * How long a change must persist before it is reported.
	 *
	 * Applies to joins and departures alike: a peer that flips back
	 * inside the window cancels its own pending change, so a quick
	 * exit-and-rejoin — or a join-and-quick-exit — announces nothing.
	 * It also covers the reload gap, where a poll can land between the
	 * old registration and the new one. Defaults to 15 s — long enough
	 * to mask a reload or a quick exit-and-rejoin, short enough that a
	 * real change is reported without much delay.
	 */
	graceMs?: number;
	/** Names shown inline before the list is truncated. Defaults to 5. */
	maxInline?: number;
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
export type PeerPresenceWiring = PeerPresenceHost;

const DEFAULT_POLL_MS = 5_000;
const DEFAULT_THROTTLE_MS = 60_000;
/**
 * How long a change must persist before it is reported.
 *
 * Kept short: this masks a reload or a quick exit-and-rejoin, not a
 * real departure. The per-peer throttle above is what stops repeat
 * events; this is what stops a flap from being announced at all.
 */
const DEFAULT_GRACE_MS = 15_000;
const DEFAULT_MAX_INLINE = 5;

function clean(text: string): string {
	return text.replace(/[\r\n]+/g, " ").trim();
}

/**
 * One peer, the way a human would say it: `alice (/home/me/repo)`.
 *
 * The name is printed in a target grammar, so a shared or ambiguous one is
 * qualified with the ref a `peer` call would accept.
 */
function describePeer(peer: PresencePeer, participants: readonly PresencePeer[]): string {
	// The identity and the path are bounded BEFORE the line is: a
	// line-level cut can land inside `name [ref]` and drop the ref that
	// makes the name a usable target.
	// The fallback ref must be the instance id, not the session id: a
	// session id is a uuidv7, so its first 8 characters are timestamp
	// bits that collide for every session started in the same 65-second
	// bucket, and the printed handle would not be addressable.
	const name = clean(formatPeerIdentityBounded(peer, participants, MAX_IDENTITY_CHARS)) || shortRef(peer.instanceId);
	return `${name} (${clean(cutByGrapheme(peer.cwd, MAX_CWD_CHARS))})`;
}

/** How long one peer's identity may be before the ref is printed alone. */
const MAX_IDENTITY_CHARS = 64;
/** How much of a peer's directory is shown. */
const MAX_CWD_CHARS = 40;

/** How long a presence line may be before it is cut. */
const MAX_LINE_CHARS = 600;

/**
 * The one-line snapshot: every live peer inline, truncated past
 * `maxInline`, plus a pointer to the pull-based listing for the rest.
 */
export function formatSnapshot(
	peers: readonly PresencePeer[],
	maxInline = DEFAULT_MAX_INLINE,
	self?: PresencePeer | null,
): string {
	// An empty list is a fact worth stating: it corrects a line that named
	// peers which have all left. A listing that FAILED is not a fact, and
	// is never turned into one (see listPeers below).
	if (peers.length === 0) return "No other Pi sessions are live here.";
	const participants = [...peers, ...(self ? [self] : [])];
	const shown = peers.slice(0, maxInline).map((peer) => describePeer(peer, participants));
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
	self?: PresencePeer | null,
	live: readonly PresencePeer[] = [],
): string {
	const parts: string[] = [];
	// A peer that left still participates, and so does every peer that
	// stayed: a name shared with one of them must be qualified on both
	// lines, or the event prints a bare name that is ambiguous.
	const participants = [...live, ...joined, ...left, ...(self ? [self] : [])];
	const name = (label: string, peers: readonly PresencePeer[]): void => {
		if (peers.length === 0) return;
		const shown = peers.slice(0, maxInline).map((peer) => describePeer(peer, participants));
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
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const maxInline = options.maxInline ?? DEFAULT_MAX_INLINE;
	const now = options.now ?? (() => Date.now());
	const host = options.host;

	/** What we last saw, by session id. */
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
	/**
	 * What the model was last told about each peer: live ("joined") or
	 * gone ("left"). The start/refresh snapshot counts as "joined" for
	 * every peer it names. A pending departure cancelled by a rejoin
	 * leaves this untouched, which is what lets a fast rejoin stay
	 * silent instead of earning a duplicate "joined" line.
	 */
	const announced = new Map<string, "joined" | "left">();
	let timer: ReturnType<typeof setInterval> | null = null;
	let stopped = false;

	/**
	 * The live peers, or null when the list could not be read.
	 *
	 * A failed listing is not the same as an empty one. Returning [] for a
	 * failure would make the module claim that nobody is live — a false
	 * statement the model would act on. null means "do not know", and the
	 * module then says nothing.
	 */
	function currentPeers(): PresencePeer[] | null {
		try {
			return host.list().map((peer) => ({ id: peer.id, name: peer.name, instanceId: peer.instanceId, cwd: peer.cwd }));
		} catch {
			// A listing failure must never break the session.
			return null;
		}
	}

	function currentSelf(): PresencePeer | null {
		try {
			return host.self?.() ?? null;
		} catch {
			return null;
		}
	}

	function snapshot(): string {
		const peers = currentPeers();
		return peers === null ? "" : formatSnapshot(peers, maxInline, currentSelf());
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
		const listed = currentPeers();
		const peers = listed ?? [];
		known = new Map(peers.map((peer) => [peer.id, peer]));
		lastEventAt.clear();
		pending.clear();
		announced.clear();
		// A failed listing says nothing: the previous line, if any, stays
		// the last thing the model was told, which is better than a wrong
		// claim that nobody is live.
		if (listed !== null) {
			for (const peer of peers) announced.set(peer.id, "joined");
			void say(formatSnapshot(peers, maxInline, currentSelf()));
		}
		if (stopped || timer) return;
		timer = setInterval(() => {
			void tick();
		}, pollIntervalMs);
		timer.unref?.();
	}

	/** Say the peers again (after a compaction dropped the old line). */
	function refresh(): void {
		const peers = currentPeers();
		if (peers === null) return;
		// The snapshot already names everyone live, so re-baseline: a churn
		// event about the same set would only repeat what was just said.
		known = new Map(peers.map((peer) => [peer.id, peer]));
		pending.clear();
		// The snapshot states who is live, so what the model was last told
		// must be re-baselined with it. A peer absent now keeps no
		// "joined" claim, so its next arrival is announced again.
		announced.clear();
		for (const peer of peers) announced.set(peer.id, "joined");
		void say(formatSnapshot(peers, maxInline, currentSelf()));
	}

	/** One poll: diff the peer list against what we last saw. */
	async function tick(): Promise<void> {
		if (stopped) return;
		const peers = currentPeers();
		// A failed listing changes nothing: what we knew stays known.
		if (peers === null) return;
		const seen = new Map(peers.map((peer) => [peer.id, peer]));
		const joined = peers.filter((peer) => !known.has(peer.id));
		const left = [...known.values()].filter((peer) => !seen.has(peer.id));
		known = seen;

		const at = now();
		// Fold the new changes into the pending set. A peer that flips back
		// cancels its own pending change: the model never heard about it, and
		// the net effect on the live set is nothing.
		for (const peer of left) {
			const pendingChange = pending.get(peer.id);
			if (pendingChange?.kind === "joined") pending.delete(peer.id);
			else pending.set(peer.id, { kind: "left", peer, at });
		}
		for (const peer of joined) {
			const pendingChange = pending.get(peer.id);
			if (pendingChange?.kind === "left") {
				// The departure was never reported, so the model still
				// believes this peer is live: the rejoin is not news.
				pending.delete(peer.id);
			} else if (announced.get(peer.id) !== "joined") {
				pending.set(peer.id, { kind: "joined", peer, at });
			}
		}

		// Report every pending change whose throttle window has passed. The
		// window is measured from the last thing we said ABOUT THAT PEER:
		// a first change is reported at once, a change right after another
		// one waits for the window to pass.
		const reportJoined: PresencePeer[] = [];
		const reportLeft: PresencePeer[] = [];
		for (const [id, change] of pending) {
			// Every change is held until it has persisted for the grace
			// window: a peer that flips back cancels its own pending
			// change, so a quick exit-and-rejoin — or join-and-exit —
			// announces nothing at all.
			if (at - change.at < graceMs) continue;
			const last = lastEventAt.get(id);
			if (last !== undefined && at - last < throttleMs) continue;
			pending.delete(id);
			lastEventAt.set(id, at);
			announced.set(id, change.kind);
			// Report the peer as it is NOW, not as it was when the change was
			// first seen: a name or cwd may have changed during the settle
			// window, and the line must describe the live peer.
			if (change.kind === "joined") reportJoined.push(seen.get(change.peer.id) ?? change.peer);
			else reportLeft.push(change.peer);
		}
		if (reportJoined.length === 0 && reportLeft.length === 0) return;
		await say(formatEvents(reportJoined, reportLeft, maxInline, currentSelf(), peers));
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
		announced.clear();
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
 * Every start announces, whatever the reason. A reload, resume, or fork
 * re-reads a session file that holds the line the previous incarnation
 * injected — but that line can be stale (the peers it names have since
 * left), and a session that started with no peers holds no line at all.
 * Re-stating the current set is the only way both cases end up true.
 */
export function startPeerPresence(wiring: PeerPresenceWiring): void {
	stopPeerPresence();
	live = createPeerPresence({ host: wiring });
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
