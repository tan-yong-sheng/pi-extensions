// Peer messaging service. Ported from npm:pi-cross-session@2.4.0 (MIT); SDK-free, so every SDK touch arrives through PeerServiceHost.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	DeliveryError,
	HEARTBEAT_MS,
	MAX_MESSAGE_CHARS,
	MAX_PENDING,
	MAX_PENDING_BYTES,
	MAX_PENDING_PER_SENDER,
	MAX_REGISTRATION_BYTES,
	MAX_FRAME_BYTES,
	MAX_SEEN_INBOX_ROWS,
	MAX_SUMMARY_CODE_POINTS,
	SEND_TIMEOUT_MS,
	TOTAL_BUDGET,
	cleanLine,
	cleanName,
	codePointLength,
	isWellFormedText,
	messageSummary,
	publicPeer,
	REGISTRATION_PROTOCOL,
	type GitContext,
	type InboundMode,
	type IncomingDetails,
	type MessageFrame,
	type NotifyFrame,
	type Peer,
	type PeerStatus,
	type PublicPeer,
	BUSY_HOLD_TTL_MS,
	LATCH_HOLD_TTL_MS,
	MAX_TIMESTAMP_MS,
	QUEUE_TTL_MS,
	validTimestamp,
} from "./protocol.ts";
import { createPeerRegistry, processAlive, type PeerRegistry } from "./registry.ts";
import { createPublication, type PeerIntent } from "./publication.ts";
import { createPublishedReg } from "./published-reg.ts";
import { intentSuffix } from "./intent-render.ts";
import {
	notifyFrame,
	notifyInboxRow,
	notifyNote,
	notifySuffix,
	type NotifyInboxRow,
	type NotifyNote,
} from "./notify-status.ts";
import { createAdmissionPolicy, createStatusLedger } from "./inbox.ts";
import { holdField, holdFlags, holdKind, holdTtl, type PendingHold } from "./pending-hold.ts";
import { exchange, listenPeer, type PeerServer, type ReceiptStatus } from "./link.ts";
import { notFoundRefusal } from "./refusal-text.ts";
import { peerRefFor, targetSafeRefs, withSafeRefs, type DisplayPeer } from "./display-identity.ts";
import { ambiguousSessionReason, matchSession, sessionCandidates } from "./target-resolver.ts";

export type PeerInbox = {
	self: {
		name: string;
		instanceId: string;
		ref: string;
		phase: PeerStatus;
		inbound: InboundMode;
		latched: boolean;
		shuttingDown: boolean;
	};
	pending: {
		count: number;
		rows: Array<{
			messageId: string;
			/** The sender's full instance id: the 8-char ref can collide. */
			from: { name: string; ref: string; instanceId: string };
			summary: string;
			/** Full body, so a held row is readable before it is delivered. */
			text: string;
			createdAt: number;
			/** True while the row waits on the latch rather than on a busy
			 * agent. A held row survives far longer than a queued one. */
			held: boolean;
			/** True while the row waits for the receiver's turn to end. */
			busy: boolean;
		}>;
	};
	admission: { senders: number; seen: number; outboundBudget: number };
	recent: Array<{ instanceId: string; messageId: string; status: string; at: number }>;
	/** Last idle/busy push each peer sent us (ADR-0009), keyed by the
	 * sender's instanceId. Presence is best-effort: a missing row means
	 * the peer never notified, not that it is busy. */
	notifies: NotifyInboxRow[];
	/** Everything that arrived for this session, newest first, with its body.
	 *
	 * The admission ledger above is a receipt log: it knows a message was
	 * accepted, refused or dropped, but not what it said. A viewer that wants
	 * to show what was said needs the body, so this ring keeps it. */
	history: PeerInboundRecord[];
};

/** One inbound message, with the body it carried. */
export type PeerInboundRecord = {
	messageId: string;
	from: { name: string; ref: string };
	/** The sender's instance id: messageIds are only unique per sender. */
	instanceId: string;
	summary: string;
	/** The message body, trimmed to MAX_HISTORY_TEXT_CHARS. */
	text: string;
	receivedAt: number;
	/** Delivery state: accepted, queued, refused, dropped, expired, ... */
	state: string;
};

/** How many inbound messages the ring keeps. A session that receives a
 * thousand messages should not grow without bound, and the overlay only ever
 * shows the recent ones. */
const MAX_HISTORY = 100;

/** Body kept per inbound message. Enough to read what was said, short enough
 * that the ring stays small. */
const MAX_HISTORY_TEXT_CHARS = 2000;

export type PeerServiceHost = {
	/** Agent identity shown to peers. */
	name: string;
	/** Called for every inbound message that passed admission. May be
	 * async; a rejection is reported to the sender as injection_failed. */
	submit(details: IncomingDetails): void | Promise<void>;
	/** True when the agent can take a turn right now. */
	canSubmit(): boolean;
	/** Authority preamble prepended to the message body. */
	authority(details: IncomingDetails): string;
	/** Optional transcript rendering for the inbound message. */
	render?(details: IncomingDetails): { content: string; details?: unknown };
	/** User-visible notice (peer joined, peer left, latch cleared). */
	notify(text: string): void;
	/** Git context for directory listings. */
	gitContext?(cwd: string): GitContext | null;
	/** Called after registration changes so the host can refresh UI. */
	onStatus?(): void;
	/** Called when the registration reached the disk (ADR-0016). */
	onPublished?(): void;
};

export type SendReceipt = {
	status: string;
	messageId: string;
	retryable: boolean;
	error?: string;
	target?: PublicPeer;
};

/** One outbound peer message. The fields are an object, not positional
 * arguments: the optional ones (summary, messageId, signal) are
 * easy to shift by one when they follow each other. */
export type SendOptions = {
	/** Peer name, id, or "name [ref]". */
	target: string;
	text: string;
	summary?: string;
	/** Reuse a message id to make a retry idempotent for the receiver. */
	messageId?: string;
	signal?: AbortSignal;
};

export type PeerService = {
	start(): Promise<void>;
	stop(): Promise<void>;
	setPhase(phase: "idle" | "busy", status?: string): void;
	/** Publish the intent (ADR-0017).
	 *
	 * `turn` names the turn the intent belongs to. */
	setIntent(intent: PeerIntent | undefined, turn: number): void;
	/** Undo the intent of a turn that was cut off (ADR-0017).
	 *
	 * `paths` are the files the turn's own tools touched: the tools ran,
	 * so the work they did is this session's work. */
	abortIntent(turn: number, paths: readonly string[]): void;
	/** Publish the name the user chose (ADR-0016). */
	rename(name: string, explicit: boolean): void;
	/** Publish the fallback name after the user cleared the name (ADR-0016). */
	clearName(): void;
	setInbound(mode: "accept" | "refuse"): void;
	/** Clear the latched refusal after an observed cancellation. */
	resume(): void;
	/** Latch the refusal after an observed cancellation; inbound messages
	 * are dropped until resume() or a new incarnation. */
	latch(): void;
	list(): PublicPeer[];
	/** The registry behind this service: who is alive, and where their
	 * write logs live (ADR-0013). One registry, one truth. */
	readonly registry: PeerRegistry;
	inbox(limit?: number): PeerInbox;
	/** The listing. Pass the peers you already read to avoid a second
	 * registry read; `annotations` maps a peer's instanceId to a suffix
	 * appended to its row (e.g. which subagent child it is, #222). */
	status(peers?: readonly PublicPeer[], annotations?: ReadonlyMap<string, string>): string;
	send(options: SendOptions): Promise<SendReceipt>;
	/** Flush queued inbound messages; call whenever the host becomes idle. */
	flushPending(): Promise<void>;
	readonly instanceId: string;
	readonly registration: Peer | null;
	/** The registration the peers can read, or null when none. */
	readonly published: Peer | null;
};

type PendingRow = {
	key: string;
	sender: PublicPeer;
	frame: MessageFrame;
	details: IncomingDetails;
	createdAt: number;
	attempts: number;
	/** Why the row waits: "held" for a latched receiver, "busy" for a
	 * mid-turn one. A row with a hold survives far longer than a plain
	 * queued row: the receiver may come back hours later. */
	hold?: PendingHold;
	/** When the busy turn a "busy" row waited on ended. Stamped once, on
	 * the first busy->idle transition after the row arrived, so a later
	 * turn does not restart its TTL. Absent on a row that never waited on
	 * a turn, or on a held row. */
	releaseAt?: number;
	/** True when the row was restored from disk. A restored row arrived
	 * before the current turn, so it has no delivery attempt pending in
	 * it and the busy TTL can expire it mid-turn. */
	restored?: boolean;
	/** Bytes the row occupies in the persisted queue. The queue is rewritten
	 * whole on every arrival, so the total is what bounds that cost. */
	bytes: number;
};

/** Each pending row stores the sender twice (`sender` and `details.from`),
 * plus the frame and the details separately, so the budget is two frames and
 * two sender copies per row plus the top-level JSON overhead. */
function pendingFileBudgetBytes(): number {
	return MAX_PENDING * (2 * MAX_FRAME_BYTES + 2 * MAX_REGISTRATION_BYTES) + MAX_REGISTRATION_BYTES;
}

/** A row as it is stored on disk: the same as a live row, minus the
 * per-process fields (`restored`) and the derived byte count. */
export type StoredPendingRow = Omit<PendingRow, "bytes" | "restored">;

/** Bytes one pending row occupies on disk.
 *
 * The row is measured with its turn-end stamp already in place. The stamp
 * is written when the turn ends, so a row that is admitted against the
 * byte cap must still fit after it grows: counting it in advance keeps the
 * cached byte count equal to the row's real cost on disk. The placeholder
 * carries a full-width timestamp, so the count is never below the cost.
 * Exported for tests: the guarantee is that the charged bytes are never
 * below the stored bytes. */
export function pendingRowBytes(row: Omit<PendingRow, "bytes">): number {
	return Buffer.byteLength(JSON.stringify({ ...row, releaseAt: row.releaseAt ?? STAMP_PLACEHOLDER })) + 1;
}

/** A placeholder turn-end stamp used for the byte count. It is the widest
 * timestamp the protocol accepts (`MAX_TIMESTAMP_MS`, 16 digits), so the
 * charged count covers a real stamp whatever the clock says: a 13-digit
 * `Date.now()` is narrower, and a mocked or future clock cannot widen the
 * reserved room. */
const STAMP_PLACEHOLDER = MAX_TIMESTAMP_MS;

/** A row read back from disk is untrusted input: it must be well-formed and
 * inside the wire limits a live send would have enforced, or it never
 * reaches the queue. */
function validQueuedRow(row: unknown): row is StoredPendingRow {
	if (typeof row !== "object" || row === null) return false;
	const r = row as Partial<StoredPendingRow>;
	if (
		typeof r.key !== "string" ||
		typeof r.sender?.instanceId !== "string" ||
		typeof r.frame?.messageId !== "string" ||
		typeof r.details?.text !== "string" ||
		typeof r.details?.summary !== "string" ||
		typeof r.createdAt !== "number"
	) {
		return false;
	}
	// The summary gets isMessage's code-point cap and non-blank rule too, so
	// a tampered row cannot smuggle a multi-MB summary into history and the
	// inbox. One code point is at most 2 UTF-16 units, so a longer string is
	// certainly over: reject before counting.
	if (
		!isWellFormedText(r.details.text) ||
		!isWellFormedText(r.details.summary) ||
		r.details.summary.trim() === "" ||
		r.details.summary.length > 2 * MAX_SUMMARY_CODE_POINTS ||
		(r.details.summary.length > MAX_SUMMARY_CODE_POINTS &&
			codePointLength(r.details.summary) > MAX_SUMMARY_CODE_POINTS)
	) {
		return false;
	}
	// flushPendingOnce delivers details.text, not the frame, so bound its
	// wire size the same way encodeFrame bounds a frame.
	if (Buffer.byteLength(r.details.text) + 1 > MAX_FRAME_BYTES) return false;
	// UTF-16 length bounds the code-point count from below by half, so a row
	// over twice the limit is certainly over: reject it without
	// materializing the whole string.
	if (
		r.details.text.length > 2 * MAX_MESSAGE_CHARS ||
		(r.details.text.length > MAX_MESSAGE_CHARS &&
			codePointLength(r.details.text) > MAX_MESSAGE_CHARS)
	) {
		return false;
	}
	// encodeFrame counts the trailing LF, so the JSON alone must leave one
	// byte of headroom under MAX_FRAME_BYTES.
	if (Buffer.byteLength(JSON.stringify(r.frame)) + 1 > MAX_FRAME_BYTES) return false;
	// A release stamp, when present, must be a real timestamp; anything else
	// would make the expiry arithmetic NaN and never expire the row.
	if (r.releaseAt !== undefined && !validTimestamp(r.releaseAt)) return false;
	// The hold is read from disk, so it is untrusted input like every other
	// field. An unknown hold value is not a reason to drop the row: the
	// contract in `pending-hold.ts` reads an unrecognized `hold` as "no
	// hold", so the row waits the short queue TTL. Dropping it here would
	// lose a message the sender was already told was "queued".
	return true;
}

export function createPeerService(opts: {
	agentDir: string;
	platform?: NodeJS.Platform;
	uid?: number;
	/** Root for ephemeral runtime state; defaults to <tmp>/pi-bg-tasks. */
	tmpRoot?: string;
	session: {
		id: string;
		instanceId?: string;
		name: string;
		cwd: string;
		pid?: number;
		/** True when `name` is a name the user chose. Pass `false` for a
		 * derived name so the registry adds a discriminator when another
		 * live peer already holds it; absent preserves the name unchanged. */
		nameExplicit?: boolean;
		/** The name to publish when the user clears the name. Defaults to
		 * the session-id prefix the name was derived from. */
		fallbackBase?: string;
	};
	host: PeerServiceHost;
	signal?: AbortSignal;
}): PeerService {
	const { host } = opts;
	const registry: PeerRegistry = createPeerRegistry({
		agentDir: opts.agentDir,
		platform: opts.platform,
		uid: opts.uid,
		tmpRoot: opts.tmpRoot,
		session: {
			id: opts.session.id,
			instanceId: opts.session.instanceId,
			name: host.name,
			cwd: opts.session.cwd,
			pid: opts.session.pid ?? process.pid,
			nameExplicit: opts.session.nameExplicit,
			fallbackBase: opts.session.fallbackBase,
		},
	});
	const admission = createAdmissionPolicy();
	const ledger = createStatusLedger();
	const pending: PendingRow[] = [];
	const history = new Map<string, PeerInboundRecord>();
	// Last notify push per sender instance (ADR-0009). Insertion order is
	// arrival order; the cap drops the oldest.
	const lastNotify = new Map<string, NotifyNote>();

	function evictOldestArrival(): void {
		while (history.size > MAX_HISTORY) {
			const oldest = history.keys().next().value;
			if (oldest === undefined) break;
			history.delete(oldest);
		}
	}

	/** messageId is scoped to the sender instance, not globally: two peers may
	 * legitimately reuse the same id, so the key is the full instanceId plus
	 * the id. The 8-char display ref is not unique enough for that. */
	function inboundKey(sender: PublicPeer, frame: MessageFrame): string {
		return `${sender.instanceId}\u0000${frame.messageId}`;
	}

	/** Record an inbound message, or update the state of one already
	 * recorded. The first sighting wins the timestamp and the position, so a
	 * queued message that is later accepted keeps the time it arrived, not
	 * the time it was handed over. */
	function recordInbound(
		sender: PublicPeer,
		frame: MessageFrame,
		details: IncomingDetails,
		state: string,
		now: number,
	): void {
		const key = inboundKey(sender, frame);
		const existing = history.get(key);
		if (existing) {
			existing.state = state;
			return;
		}
		history.set(key, {
			messageId: frame.messageId,
			from: { name: sender.name, ref: sender.ref },
			instanceId: sender.instanceId,
			summary: details.summary,
			text: details.text.slice(0, MAX_HISTORY_TEXT_CHARS),
			receivedAt: now,
			state,
		});
		evictOldestArrival();
	}

	/** Settle a row without ever inserting one: an outcome that lands after the
	 * message was evicted must not re-insert it at the front and trim a newer
	 * arrival instead. */
	function settleInbound(sender: PublicPeer, frame: MessageFrame, state: string): void {
		const existing = history.get(inboundKey(sender, frame));
		if (existing) existing.state = state;
	}

	// The pending queue is the receiver half of "queued" receipts: the
	// sender already marked its outbox row confirmed, so these rows must
	// survive a restart or the message is silently lost. One file per
	// session id keeps concurrent sessions in the same agentDir apart.
	const pendingDir = join(opts.agentDir, "peer-pending");
	const pendingFile = join(
		pendingDir,
		`${opts.session.id.replace(/[^A-Za-z0-9_-]/g, "_")}-${createHash("sha256").update(opts.session.id).digest("hex").slice(0, 12)}.json`,
	);

	let pendingDirModeEnsured = false;

	function ensurePendingDirMode() {
		if (pendingDirModeEnsured) return;
		try {
			chmodSync(pendingDir, 0o700);
			pendingDirModeEnsured = true;
		} catch {
			// Best-effort: a missing dir must not stop the service.
		}
	}

	function persistPending(): boolean {
		try {
			if (pending.length === 0) {
				rmSync(pendingFile, { force: true });
				ensurePendingDirMode();
				return true;
			}
			mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
			ensurePendingDirMode();
			const tmp = `${pendingFile}.tmp`;
			rmSync(tmp, { force: true });
			// `restored` is a property of this process's read, not of the
			// row: it is not written back to disk. `bytes` is recomputed
			// on load, so the disk copy does not carry it either.
			writeFileSync(
				tmp,
				JSON.stringify({
					sessionId: opts.session.id,
					rows: pending.map(({ restored: _restored, bytes: _bytes, ...row }) => row),
				}),
				{ mode: 0o600 },
			);
			try {
				chmodSync(tmp, 0o600);
			} catch {
				// writeFileSync's mode is best-effort; a failed chmod must not
				// drop the persist and lose the queued rows.
			}
			renameSync(tmp, pendingFile);
			return true;
		} catch {
			return false;
		}
	}

	/** Push a row and persist it. A row that cannot be written is rolled
	 * back: the "queued" receipt promises the message survives a restart,
	 * so a failed write is a retryable queue_full, not a silent loss. */
	function pushPending(row: PendingRow): boolean {
		pending.push(row);
		if (persistPending()) return true;
		pending.pop();
		return false;
	}

	/** Total bytes the pending queue occupies. */
	function pendingBytes(): number {
		let total = 0;
		for (const row of pending) total += row.bytes;
		return total;
	}

	function loadPending() {
		ensurePendingDirMode();
		// Open through a descriptor with O_NOFOLLOW and tighten the mode via
		// fchmod: chmod/readFileSync on the path both follow symlinks, and a
		// planted link must not replay its target's rows into the queue (peer
		// files reject symlinks everywhere else — link.ts, registry.ts).
		let fd: number;
		try {
			fd = openSync(pendingFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		} catch {
			// A file left at mode 000 cannot be opened read-only, so its rows
			// would never load. Tighten it via the path first — but only after
			// lstat proves it is not a symlink, since chmod follows links; the
			// O_NOFOLLOW open below still guards the read against a swap.
			try {
				const st = lstatSync(pendingFile);
				if (st.isSymbolicLink() || !st.isFile()) return;
				chmodSync(pendingFile, 0o600);
				fd = openSync(pendingFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
			} catch {
				return;
			}
		}
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile()) return;
			try {
				// Tighten permissions before any early return (including an
				// oversized file) and before parsing. A corrupt file must not
				// keep loose permissions just because parsing fails.
				fchmodSync(fd, 0o600);
			} catch {
				// Best-effort: a mode change must never suppress rows on disk.
			}
			if (stat.size > pendingFileBudgetBytes()) return;
			const raw = JSON.parse(readFileSync(fd, "utf8")) as { sessionId?: unknown; rows?: unknown };
			if (raw.sessionId !== opts.session.id || !Array.isArray(raw.rows)) return;
			const now = Date.now();
			for (const row of raw.rows) {
				if (!validQueuedRow(row)) continue;
				const r = row;
				// A held row waited on the latch and a busy row waited on a
				// turn, so both keep the long TTL. A busy row whose turn end
				// was recorded keeps that anchor; one restored without a stamp
				// waited no later than this service's start, so anchor there:
				// a restart is itself a delivery opportunity. A plain row
				// parked through a busy turn was stamped with the turn end,
				// so it keeps that anchor too: its short queue TTL runs from
				// the turn boundary, not from an arrival that happened while
				// delivery was impossible.
				const kind = holdKind(r);
				const releaseAt = typeof r.releaseAt === "number" ? r.releaseAt : undefined;
				const anchor =
					kind === "busy" ? Math.max(r.createdAt, releaseAt ?? startedAt) : (releaseAt ?? r.createdAt);
				if (now - anchor > holdTtl(kind)) continue;
				// The queue cap truncates the rest of the file: the queue is
				// shared, so the first rows in the file keep the slots. The
				// per-sender cap below skips a sender instead, so one
				// over-quota sender cannot push every later sender out.
				if (pending.length >= MAX_PENDING) break; // queue cap, same as deliver()
				// A queue written before the per-sender cap existed can hold
				// more rows from one sender than the cap allows. Restore
				// within the cap: skip the excess rows instead of letting
				// one sender occupy the shared queue after a restart.
				const fromSender = pending.filter((entry) => entry.sender.instanceId === r.sender.instanceId).length;
				if (fromSender >= MAX_PENDING_PER_SENDER) continue;
				const stored: StoredPendingRow = {
					key: r.key,
					sender: r.sender,
					frame: r.frame,
					details: r.details,
					createdAt: r.createdAt,
					attempts: typeof r.attempts === "number" ? r.attempts : 0,
					...holdField(kind),
					...(releaseAt !== undefined ? { releaseAt } : {}),
				};
				// The byte count is the stored shape: the process-only
				// `restored` flag is not written to disk, so counting it would
				// charge every restored row for bytes it never occupies.
				// The byte cap bounds NEW arrivals. A row that was already
				// confirmed to the sender as "queued" is kept on restore even
				// when it does not fit: dropping it would lose a message the
				// sender was told was safe, and the sender settles the
				// receipt as sent, so it never retries. The file-size check
				// above and the row cap keep the restore bounded.
				const bytes = pendingRowBytes(stored);
				pending.push({ ...stored, restored: true, bytes });
				recordInbound(r.sender, r.frame, r.details, "queued", r.createdAt);
			}
			persistPending();
		} catch {
		} finally {
			// closeSync can throw on an already-bad descriptor; a cleanup
			// failure must not take down service start.
			try {
				closeSync(fd);
			} catch {}
		}
	}

	let current: Peer | null = null;
	const published = createPublishedReg((id) => registry.readPeer(id));
	let phase: "idle" | "busy" = "idle";
	// Service start. A busy row restored from disk without a recorded
	// turn-end stamp gets a fresh window from here: the restart is itself a
	// delivery opportunity.
	const startedAt = Date.now();
	const publication = createPublication({ registry, cwd: opts.session.cwd, publish });
	let inbound: "accept" | "refuse" = "accept";
	let stopped = false;
	let shuttingDown = false;
	// Flushes are serialized: two callers (agent_start's resume+flush and
	// agent_settled's flush) can ask for a flush at the same time, and a
	// concurrent pass could submit the same pending row twice. Each flush
	// waits for the previous one instead of running beside it.
	let flushChain: Promise<void> = Promise.resolve();
	/** Rows whose submission is in flight. They are delivered or about to
	 * be, so a prune must not mark them "expired" underneath the submit. */
	const inFlight = new Set<PendingRow>();
	let server: PeerServer | null = null;
	let heartbeat: NodeJS.Timeout | null = null;
	let budget = TOTAL_BUDGET;
	const incarnation = new AbortController();
	const linkedSignal = opts.signal;
	if (linkedSignal) {
		if (linkedSignal.aborted) incarnation.abort();
		else linkedSignal.addEventListener("abort", () => incarnation.abort(), { once: true });
	}

	const socketPathFor = registry.paths.socketPathFor;

	function peerFor(instanceId: string): Peer | null {
		return registry.readPeer(instanceId);
	}

	function buildPeer(): Peer {
		return {
			version: 2,
			protocol: REGISTRATION_PROTOCOL,
			notify: true,
			id: opts.session.id,
			instanceId: registry.self.instanceId,
			// The registered name is the derived one, so a session in a
			// crowded uuidv7 bucket is reachable by the name it published.
			name: cleanName(registry.registrationName()),
			cwd: opts.session.cwd,
			pid: process.pid,
			startedAt: registry.self.startedAt,
			updatedAt: Date.now(),
			status: phase,
			inbound,
			...publication.fields(),
			socketPath: socketPathFor(registry.self.instanceId),
			token: registry.newToken(),
		};
	}

	function publish(patch: Partial<Peer> = {}) {
		if (!current) return;
		current = { ...current, ...patch, updatedAt: Date.now() };
		try {
			registry.writeRegistration(current);
		} catch {
			// A registration write failure must not take the session down.
		}
		if (published.record(current.instanceId)) host.onPublished?.();
		host.onStatus?.();
	}

	async function start() {
		if (current) return;
		loadPending();
		current = buildPeer();
		registry.writeRegistration(current);
		published.record(current.instanceId);
		removeSocket();
		server = listenPeer(current.socketPath, {
			current: () => (shuttingDown ? null : current),
			shuttingDown: () => shuttingDown,
			stopped: () => stopped,
			accepting: () => inbound === "accept",
			describeSender: (from) => describeSender(from),
			admit: (sender, frame) => admission.admit(sender, frame, Date.now()),
			deliver: (sender, frame, key) => deliver(sender, frame, key),
			onRespond: (key, status) => ledger.set(key, status, Date.now()),
			// Refusals answered before deliver() still count as arrived: the
			// sender gets a receipt, so the receiver's history must show the
			// message it just turned away.
			noteRefusal: (sender, frame, status) =>
				recordInbound(sender, frame, detailsFor(sender, frame), status, Date.now()),
			notify: {
				onNotify(sender, frame) {
					lastNotify.set(sender.instanceId, notifyNote(sender, frame));
					if (lastNotify.size > 256) {
						const oldest = lastNotify.keys().next().value;
						if (oldest !== undefined) lastNotify.delete(oldest);
					}
				},
			},
		});
		await new Promise<void>((resolve, reject) => {
			server!.server.once("error", reject);
			server!.server.listen(current!.socketPath, () => resolve());
		});
		try {
			chmodSync(current.socketPath, 0o600);
		} catch {
			// Windows named pipes have no mode bits.
		}
		heartbeat = setInterval(() => publish(), HEARTBEAT_MS);
		heartbeat.unref?.();
	}

	function removeSocket() {
		if (!current) return;
		try {
			rmSync(current.socketPath, { force: true });
		} catch {}
	}

	async function stop() {
		shuttingDown = true;
		if (heartbeat) clearInterval(heartbeat);
		heartbeat = null;
		if (server) {
			await server.close();
			server = null;
		}
		removeSocket();
		if (current) {
			try {
				registry.removePeer(current);
			} catch {}
			current = null;
			published.clear();
		}
		pending.length = 0;
		incarnation.abort();
	}

	function describeSender(from: { id: string; instanceId: string; token: string }): PublicPeer | null {
		const peer = peerFor(from.instanceId);
		if (!peer) return null;
		if (peer.id !== from.id) return null;
		if (peer.token !== from.token) return null;
		return publicPeer(peer, host.gitContext?.(peer.cwd) ?? null);
	}

	function detailsFor(sender: PublicPeer, frame: MessageFrame): IncomingDetails {
		return {
			from: sender,
			text: frame.text,
			summary: frame.summary,
			messageId: frame.messageId,
			sentAt: frame.sentAt,
		};
	}

	// Holding, not dropping, keeps the sender's "queued" receipt true: the
	// message lands once the latch clears, or once the busy turn ends.
	function holdRow(
		kind: PendingHold,
		sender: PublicPeer,
		frame: MessageFrame,
		key: string,
		details: IncomingDetails,
		now: number,
	): ReceiptStatus {
		const row = { key, sender, frame, details, createdAt: now, attempts: 0, hold: kind } as const;
		// The queue is shared, so one sender must not be able to fill it.
		const fromSender = pending.filter((entry) => entry.sender.instanceId === sender.instanceId).length;
		if (pending.length >= MAX_PENDING || fromSender >= MAX_PENDING_PER_SENDER) {
			ledger.set(key, "queue_full", now);
			recordInbound(sender, frame, details, "queue_full", now);
			return "queue_full";
		}
		// The queue is rewritten whole on every arrival, so the total bytes
		// bound that cost. A row that does not fit is refused rather than
		// admitted: the sender already has a retry path (queue_full). The
		// size is computed after the count checks so a refused row is not
		// serialized for nothing.
		const bytes = pendingRowBytes(row);
		if (pendingBytes() + bytes > MAX_PENDING_BYTES) {
			ledger.set(key, "queue_full", now);
			recordInbound(sender, frame, details, "queue_full", now);
			return "queue_full";
		}
		if (!pushPending({ ...row, bytes })) {
			ledger.set(key, "queue_full", now);
			recordInbound(sender, frame, details, "queue_full", now);
			return "queue_full";
		}
		ledger.set(key, "queued", now);
		recordInbound(sender, frame, details, "queued", now);
		return "queued";
	}

	async function deliver(sender: PublicPeer, frame: MessageFrame, key: string): Promise<ReceiptStatus> {
		const now = Date.now();
		// Expired rows must not count toward the queue cap.
		pruneExpired(now);
		const details = detailsFor(sender, frame);
		if (stopped) return holdRow("held", sender, frame, key, details, now);
		if (shuttingDown) {
			ledger.set(key, "dropped", now);
			recordInbound(sender, frame, details, "dropped", now);
			return "dropped";
		}
		if (inbound !== "accept") {
			ledger.set(key, "refused", now);
			recordInbound(sender, frame, details, "refused", now);
			return "refused";
		}
		// Mid-turn: a steer would interrupt the turn, so the message waits
		// for the turn to end.
		if (phase === "busy") return holdRow("busy", sender, frame, key, details, now);
		if (host.canSubmit()) {
			// Record before the await: a submission still in flight must be
			// visible, and arrival order must not depend on which submit
			// resolves first.
			recordInbound(sender, frame, details, "submitting", now);
			try {
				await host.submit(details);
				ledger.set(key, "accepted", now);
				settleInbound(sender, frame, "accepted");
				return "accepted";
			} catch (error) {
				ledger.set(key, "injection_failed", now);
				settleInbound(sender, frame, "injection_failed");
				throw error;
			}
		}
		if (pending.length >= MAX_PENDING) {
			ledger.set(key, "queue_full", now);
			recordInbound(sender, frame, details, "queue_full", now);
			return "queue_full";
		}
		const plain = { key, sender, frame, details, createdAt: now, attempts: 0 } as const;
		const plainBytes = pendingRowBytes(plain);
		const fromSender = pending.filter((entry) => entry.sender.instanceId === sender.instanceId).length;
		if (fromSender >= MAX_PENDING_PER_SENDER || pendingBytes() + plainBytes > MAX_PENDING_BYTES) {
			ledger.set(key, "queue_full", now);
			recordInbound(sender, frame, details, "queue_full", now);
			return "queue_full";
		}
		if (!pushPending({ ...plain, bytes: plainBytes })) {
			ledger.set(key, "queue_full", now);
			recordInbound(sender, frame, details, "queue_full", now);
			return "queue_full";
		}
		ledger.set(key, "queued", now);
		recordInbound(sender, frame, details, "queued", now);
		return "queued";
	}

	// The latch supersedes the busy wait: while stopped, a busy-held row
	// gets the latch's lifetime and label until resume() or the next run.
	function effectiveHoldKind(row: { hold?: unknown; held?: unknown }): PendingHold | undefined {
		const kind = holdKind(row);
		return stopped && kind === "busy" ? "held" : kind;
	}

	// The latch's own clock starts when it engages, not when a row
	// arrived: a busy row that waited on a turn for an hour must not have
	// that hour charged against the latch's day when the latch engages.
	// Rows that arrived while already latched keep their arrival anchor.
	let latchedAt: number | undefined;
	function latchAnchor(row: PendingRow): number {
		return holdKind(row) === "held" ? row.createdAt : (latchedAt ?? row.createdAt);
	}

	// Expiry anchor for a row: a busy-held row's clock starts when the turn
	// it waited on ended (stamped once per row), or at service start for a
	// row restored from disk without a stamp, not when it arrived. While
	// the phase is still busy its TTL has not started, so it cannot expire
	// mid-turn.
	function pendingRowExpired(row: PendingRow, now: number): boolean {
		const kind = effectiveHoldKind(row);
		// Only latch-held rows can expire mid-turn: they are the only rows
		// a turn can still submit. Busy-held and plain rows wait on the
		// turn boundary, so expiring one mid-turn would drop a message
		// that never got a delivery attempt.
		if (phase === "busy" && kind !== "held") {
			// A row restored from disk did not arrive during the current
			// turn, so it has no delivery attempt pending here: its busy
			// TTL, anchored at the service start, still applies and the
			// row can expire while the turn runs on.
			if (kind === "busy" && row.restored === true) {
				return now - Math.max(row.createdAt, row.releaseAt ?? startedAt) > BUSY_HOLD_TTL_MS;
			}
			return false;
		}
		if (kind === "held") return now - latchAnchor(row) > LATCH_HOLD_TTL_MS;
		if (kind === "busy") {
			return now - Math.max(row.createdAt, row.releaseAt ?? startedAt) > BUSY_HOLD_TTL_MS;
		}
		// A plain row parked through a busy turn was stamped with the
		// turn end, so its short queue TTL runs from there rather than
		// from an arrival that happened while delivery was impossible.
		return now - (row.releaseAt ?? row.createdAt) > QUEUE_TTL_MS;
	}

	// Drop rows past their TTL wherever they are noticed: a dead row must
	// not count toward MAX_PENDING or linger on disk until the next flush.
	function pruneExpired(now: number) {
		let removed = false;
		for (let i = pending.length - 1; i >= 0; i -= 1) {
			const row = pending[i]!;
			// A row whose submission is in flight is already delivered or
			// about to be: pruning it would mark it "expired" while the
			// submit resolves, and the bookkeeping pass would then write
			// "accepted" over it. The inbox would show a transient
			// "expired" for a delivered message.
			if (inFlight.has(row)) continue;
			if (!pendingRowExpired(row, now)) continue;
			pending.splice(i, 1);
			removed = true;
			ledger.set(row.key, "expired", now);
			settleInbound(row.sender, row.frame, "expired");
		}
		if (removed) persistPending();
	}

	async function flushPending(): Promise<void> {
		const run = flushChain.then(() => flushPendingOnce());
		flushChain = run.then(
			() => undefined,
			() => undefined,
		);
		await run;
	}

	async function flushPendingOnce() {
		const now = Date.now();
		pruneExpired(now);
		if (stopped || shuttingDown || !host.canSubmit()) return;
		// Submit every row before awaiting any of them: the delivery layer
		// holds each frame for its batch window, so serial awaits would pay
		// the window once per row and the frames could never share one
		// delivery. A rejected submit stays a rejected promise here and is
		// handled in the bookkeeping pass below.
		const submissions: { row: PendingRow; promise: Promise<unknown> }[] = [];
		// Walk pending in arrival order: a batch numbers its frames, so the
		// delivery order must match the order the frames arrived.
		for (const row of pending.slice()) {
			// Mid-turn only latch-held rows may submit: resume() and
			// agent_start release them into the turn that is starting.
			// Busy-held and plain rows wait for the turn to end.
			if (phase === "busy" && effectiveHoldKind(row) !== "held") continue;
			// Expiry was checked once before this loop, but each submit
			// awaits the delivery layer and a concurrent deliver() can
			// prune the row. Never submit a row that is gone or past its
			// TTL: the sender already got "queued", and submitting an
			// expired row would overwrite its "expired" ledger state with
			// "accepted".
			if (!pending.includes(row)) continue;
			if (pendingRowExpired(row, Date.now())) {
				// The row expired between the pre-loop check and now:
				// prune it here, so a stale row does not linger on disk
				// or count toward the queue capacity.
				const index = pending.indexOf(row);
				if (index >= 0) pending.splice(index, 1);
				ledger.set(row.key, "expired", Date.now());
				settleInbound(row.sender, row.frame, "expired");
				persistPending();
				continue;
			}
			let promise: Promise<unknown>;
			try {
				promise = Promise.resolve(host.submit(row.details));
			} catch (error) {
				promise = Promise.reject(error);
			}
			// The row is in flight from here until the bookkeeping pass
			// below: a prune in that window must not mark it "expired".
			inFlight.add(row);
			submissions.push({ row, promise });
		}
		const results = await Promise.allSettled(submissions.map((s) => s.promise));
		// One failed submission can reject every row in the flush (the
		// session is aborting, the ledger write failed). That is one failed
		// round, not a failure per row: flushPending runs on every settle,
		// so per-row counting would drop the whole queue as
		// `injection_failed` after three failing rounds. Only count attempts
		// when some submission succeeded, which marks the failure as
		// specific to the rows that rejected; a shared failure leaves them
		// to the TTL instead.
		const sharedFailure = !results.some((result) => result.status === "fulfilled");
		for (let i = 0; i < submissions.length; i += 1) {
			const { row } = submissions[i]!;
			const result = results[i]!;
			inFlight.delete(row);
			const at = pending.indexOf(row);
			if (result.status === "fulfilled") {
				if (at >= 0) pending.splice(at, 1);
				ledger.set(row.key, "accepted", now);
				settleInbound(row.sender, row.frame, "accepted");
				continue;
			}
			if (sharedFailure) continue;
			row.attempts += 1;
			if (row.attempts >= 3) {
				if (at >= 0) pending.splice(at, 1);
				ledger.set(row.key, "injection_failed", now);
				settleInbound(row.sender, row.frame, "injection_failed");
			}
		}
		persistPending();
	}

	function resolveTarget(target: string): { peer: Peer; ambiguous?: string } | { error: string } {
		const wanted = target.trim().replace(/^@/, "");
		if (!wanted) return { error: "Target is required" };
		// Prune dead peers first, exactly as `list()` does: a crashed
		// session must not be offered as a live peer in the refusal, or the
		// reader chases a peer that is gone.
		registry.pruneDeadPeers(processAlive);
		const peers = registry.registeredPeers().filter((peer) => peer.instanceId !== registry.self.instanceId);
		// Session matching is the shared core (peer/target-resolver.ts), so
		// the delivery path and the route resolver agree on every target
		// form. The delivery service matches sessions only: it never
		// resolves task ids or subagent stems, and a bare `pueue:` target
		// never matches a peer name.
		// The git probe is deferred to an ambiguity: it runs a git process
		// per registered peer, and an exact target never needs the branch.
		const sessions = peers.map((peer) => ({
			name: peer.name,
			id: peer.id,
			instanceId: peer.instanceId,
			cwd: peer.cwd,
		}));
		// Self is a naming participant, never a listed live peer.
		const participants = [...peers, selfPeer()];
		const match = matchSession(wanted, sessions);
		if (match.kind === "one") {
			const peer = peers.find((candidate) => candidate.instanceId === match.session.instanceId);
			return peer ? { peer } : { error: notFoundRefusal(wanted, peers, participants) };
		}
		if (match.kind === "many") {
			// The git probe runs only here, for the ambiguous candidates.
			const candidates = sessionCandidates(match.sessions, (cwd) => (cwd ? (host.gitContext?.(cwd) ?? null) : null));
			return { error: ambiguousSessionReason(candidates) };
		}
		return { error: notFoundRefusal(wanted, peers, participants) };
	}

	async function send(options: SendOptions): Promise<SendReceipt> {
		const { target, text, summary, messageId, signal } = options;
		if (!current) throw new DeliveryError("not_ready", "Peer service is not running");
		if (shuttingDown) throw new DeliveryError("not_ready", "Peer service is shutting down");
		if (!isWellFormedText(text) || codePointLength(text) > MAX_MESSAGE_CHARS) {
			throw new DeliveryError("invalid_message", `Message must be well-formed and at most ${MAX_MESSAGE_CHARS} characters`);
		}
		if (!text.trim()) throw new DeliveryError("invalid_message", "Message is empty");
		const resolved = resolveTarget(target);
		if ("error" in resolved) throw new DeliveryError("not_found", resolved.error);
		const peer = resolved.peer;
		const id = messageId && /^[A-Za-z0-9_-]{1,128}$/.test(messageId) ? messageId : randomUUID();
		if (budget <= 0) throw new DeliveryError("busy", "Peer send budget exhausted for this incarnation");
		budget -= 1;
		const frame: MessageFrame = {
			v: 1,
			type: "message",
			requestId: randomUUID(),
			messageId: id,
			text,
			summary: messageSummary(text, summary),
			sentAt: Date.now(),
		};
		try {
			const response = await exchange({
				peer,
				from: current,
				message: frame,
				timeoutMs: SEND_TIMEOUT_MS,
				signal: signal ?? incarnation.signal,
				socketPathFor,
			});
			const status = response.status;
			if (["accepted", "submitted", "queued"].includes(status)) {
				return { status, messageId: id, retryable: false, target: publicPeer(peer, host.gitContext?.(peer.cwd) ?? null) };
			}
			throw new DeliveryError(status, response.error ?? status);
		} catch (error) {
			if (error instanceof DeliveryError) {
				throw new DeliveryError(error.code, error.describe(id, peer.id));
			}
			throw error;
		}
	}

	/** Presence is one-shot and best-effort: the registry heartbeat remains
	 * the fallback signal, so a failed notify is swallowed. Resends are
	 * throttled per peer so a flapping phase cannot spam connections. */
	const NOTIFY_RESEND_MS = 60_000;
	const notifySentAt = new Map<string, number>();

	/** Drop stamps that no longer block anything, so the map never grows past
	 * the peers that were notified inside one window (no size cap that could
	 * evict a live stamp and let a 60s throttle slip). */
	function pruneNotifyStamps(now: number): void {
		for (const [instanceId, at] of notifySentAt) {
			if (now - at >= NOTIFY_RESEND_MS) notifySentAt.delete(instanceId);
		}
	}

	async function sendNotify(peer: Peer, kind: "idle" | "busy", status?: string): Promise<void> {
		// Only a peer that advertises the frame can read it; an old peer would
		// answer the connection with a refusal it cannot report.
		if (peer.notify !== true) return;
		const now = Date.now();
		const last = notifySentAt.get(peer.instanceId);
		if (last !== undefined && now - last < NOTIFY_RESEND_MS) return;
		pruneNotifyStamps(now);
		notifySentAt.set(peer.instanceId, now);
		const frame: NotifyFrame = notifyFrame(kind, now, randomUUID(), status);
		try {
			await exchange({ peer, from: current, notify: frame, timeoutMs: SEND_TIMEOUT_MS, socketPathFor });
		} catch {
			// Best effort by design (ADR-0009).
		}
	}

	function selfPeer(): DisplayPeer {
		return { name: current?.name ?? host.name, instanceId: registry.self.instanceId, id: registry.self.id };
	}

	function livePeers(): Peer[] {
		registry.pruneDeadPeers(processAlive);
		return registry.registeredPeers().filter((peer) => peer.instanceId !== registry.self.instanceId);
	}

	function list(): PublicPeer[] {
		return withSafeRefs(livePeers(), selfPeer(), (peer) => publicPeer(peer, host.gitContext?.(peer.cwd) ?? null))
			.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/** The listing, one row per live session. The caller may pass the peers
	 * it already read: listing the same peers twice reads the registry
	 * twice and can print a text and a detail list from two different
	 * snapshots. */
	function status(peers?: readonly PublicPeer[], annotations?: ReadonlyMap<string, string>): string {
		const lines: string[] = [];
		const rows = peers ?? list();
		if (current) {
			const selfRef = peerRefFor(selfPeer(), [...rows, selfPeer()]) ?? registry.self.instanceId;
			// The self row names its own intent too: a listing where every peer
			// but the reader's own shows what it is working on reads as if the
			// reader had published nothing.
			lines.push(
				`This session: ${cleanName(current.name)} [${selfRef}] ${current.status} inbound=${current.inbound}${stopped ? " stopped" : ""}${shuttingDown ? " shutting-down" : ""} cwd=${cleanLine(current.cwd)}${intentSuffix(current.intent)}`,
			);
		}
		if (rows.length === 0) lines.push("No other live Pi sessions in this namespace.");
		for (const peer of rows) {
			const git = peer.git ? ` ${peer.git.branch ?? "detached"}@${peer.git.head.slice(0, 8)}` : "";
			const note = lastNotify.get(peer.instanceId);
			const notify = note ? notifySuffix(note) : "";
			const annotation = annotations?.get(peer.instanceId) ?? "";
			// A directory name may hold a newline or a control character, and
			// this listing is one row per line, so the path is cleaned before
			// it is shown.
			lines.push(`${peer.name} [${peer.ref}] ${peer.status} inbound=${peer.inbound} pid=${peer.pid} cwd=${cleanLine(peer.cwd)}${git}${notify}${annotation}${intentSuffix(peer.intent)}`);
		}
		return lines.join("\n");
	}

	function inbox(limit = 10): PeerInbox {
		// Expiry is enforced wherever the queue is noticed, reads
		// included: a row past its TTL must not stay visible (or count
		// toward the cap) until the next flush.
		pruneExpired(Date.now());
		const rows = Math.max(1, Math.min(limit, MAX_SEEN_INBOX_ROWS));
		// Refs are computed without the git metadata `list()` attaches: this
		// read runs on every footer refresh and must stay cheap.
		const peers = livePeers();
		const self = selfPeer();
		const senders = pending.map((row) => row.sender);
		// One participant set for every ref in this payload, so the self
		// ref and the pending senders' refs are computed against the same
		// peers. A separate set for self could qualify a name the senders
		// see as shared, or the reverse.
		const participants = senders.length > 0 ? [...peers, self, ...senders] : [...peers, self];
		const refs = targetSafeRefs(participants);
		return {
			self: {
				name: current ? cleanName(current.name) : cleanName(host.name),
				instanceId: registry.self.instanceId,
				ref: refs.get(registry.self.instanceId) ?? registry.self.instanceId,
				phase,
				inbound,
				latched: stopped,
				shuttingDown,
			},
			pending: {
				count: pending.length,
				rows: pending.slice(0, rows).map((row) => ({
					messageId: row.frame.messageId,
					// The sender's ref is target-safe among the live peers and
					// the other pending senders, not the fixed 8-char slice.
					from: { name: row.sender.name, ref: refs.get(row.sender.instanceId) ?? row.sender.ref, instanceId: row.sender.instanceId },
					summary: row.details.summary,
					text: row.details.text,
					createdAt: row.createdAt,
					...holdFlags({ hold: effectiveHoldKind(row) }),
				})),
			},
			admission: { ...admission.stats(), outboundBudget: budget },
			notifies: [...lastNotify.entries()].slice(-MAX_SEEN_INBOX_ROWS).map(([instanceId, note]) =>
				notifyInboxRow(instanceId, note),
			),
			history: [...history.values()].reverse().slice(0, MAX_HISTORY),
			recent: ledger
				.entries()
				.sort((a, b) => b.at - a.at)
				.slice(0, rows)
				.map(({ key, status: rowStatus, at }) => {
					const separator = key.indexOf(":");
					return {
						instanceId: separator > 0 ? key.slice(0, separator) : key,
						messageId: separator > 0 ? key.slice(separator + 1) : "",
						status: rowStatus,
						at,
					};
				}),
		};
	}

	return {
		start,
		stop,
		registry,
		setPhase(next, status) {
			const changed = phase !== next;
			// The turn is over: stamp every busy-held row that has not been
			// stamped yet, so its TTL runs from the turn it waited on and a
			// later turn cannot restart that clock.
			if (changed && phase === "busy" && next === "idle") {
				const now = Date.now();
				// Expire restored busy rows past their service-start deadline
				// while the phase is still busy, before the turn-end stamp
				// gives them a fresh anchor.
				pruneExpired(now);
				let stamped = false;
				for (const row of pending) {
					// Stamp every row that waited on this turn, busy-held
					// and plain alike, once: its TTL runs from the turn it
					// waited on, so a long turn cannot expire a message
					// that never got a delivery attempt, and a later turn
					// cannot restart that clock. Latch-held rows keep
					// their own latch TTL.
					// Stamp by the persisted hold, not the effective one:
					// a latch on at the turn end must not stop a busy-held
					// row from being stamped, or after resume() its TTL
					// would anchor at the service start instead of this
					// turn end.
					// A restored busy row is the exception: it was loaded
					// mid-service and already anchors at the service start,
					// so this turn is not one it waited on. Stamping it
					// would move its deadline to this turn's end and hand
					// it a second full busy TTL.
					const kind = holdKind(row);
					if (kind !== "held" && row.releaseAt === undefined && !(row.restored === true && kind === "busy")) {
						row.releaseAt = now;
						// The stamp's room is reserved in the row's byte
						// count, so the cached count stays correct and the
						// queue does not grow past the byte cap behind the
						// accounting's back.
						stamped = true;
					}
				}
				if (stamped) persistPending();
			}
			phase = next;
			publish({ status: next });
			// Tell live peers we went idle so their presence updates without
			// waiting for a message round-trip (ADR-0009). Only a real
			// transition notifies, and sendNotify throttles per peer. The
			// settled turn's one-line status rides the frame (ADR-0011).
			if (changed && next === "idle" && current && !shuttingDown) {
				for (const peer of registry.registeredPeers()) {
					if (peer.instanceId !== registry.self.instanceId) void sendNotify(peer, "idle", status);
				}
			}
		},
		setInbound(mode) {
			inbound = mode;
			publish({ inbound: mode });
		},
		rename: publication.rename,
		clearName: publication.clear,
		setIntent: publication.setIntent,
		abortIntent: publication.abortIntent,
		resume() {
			stopped = false;
			latchedAt = undefined;
			host.notify("Peer inbound resumed; latched refusals cleared.");
			// Held mail exists precisely because the latch blocked it;
			// clearing the latch without flushing would leave it parked
			// until the next settle. agent_start does the same.
			void flushPending();
		},
		latch() {
			if (stopped) return;
			stopped = true;
			latchedAt ??= Date.now();
			host.notify(
				"Peer inbound latched after an observed cancellation; peer messages are held until peer action=resume (or the next run).",
			);
		},
		list,
		inbox,
		status,
		send,
		flushPending,
		get instanceId() {
			return registry.self.instanceId;
		},
		get registration() {
			return current;
		},
		get published() {
			return published.current;
		},
	};
}