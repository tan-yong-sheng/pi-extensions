// delivery.ts
//
// Terminal-state delivery for task-orchestrator: one owning module behind a small
// interface, placed at the seam where waiter, poll, catch-up, and reload
// reconcile converge.
//
// Settled in grilling rounds 1+2 (2026-09-24):
//   - Split ship: chain-graph builders live in chain-graph.ts (Step 2),
//     consumed here through stamped pending blobs — never the reverse.
//   - The pending file store lives inside as an internal seam.
//   - Dormant HOLD_*/STALL_* knobs and stall-era blob fields are deleted
//     outright (no reader survived the stall excision; old blobs degrade
//     to inert extra keys, stripped on next write).
//   - The waiter stays behind an injected WaitRunner: blocking `pueue wait`
//     in prod, a script in tests. Two adapters justify the seam.
//   - observe() returns effects, the host performs them: Delivery never
//     touches the extension host, the footer, or the daemon CLI directly.
//     The interface is the test surface.
//
// Depth notes: callers learn four calls (noteDispatch, observe, reconcile,
// flushable + confirm). Everything else — five registries, the settled
// queue, the pending file, hold claims, vanish detection — stays inside.
// Tests drive the interface with scripted snapshots plus a scripted waiter;
// no live daemon required.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	GROUP,
	bgTasksTmpDir,
	isActiveState,
	isActiveTask,
	isFailedTask,
	taskState,
	type PueueTask,
} from "../model/task-state.ts";
import { taskMetadata, type CompletionMode } from "../model/task-label.ts";
import { reportCapturedLog } from "./captured-log.ts";

// Pending blob: dispatched-but-undelivered tasks, persisted across /reload
// so a reload between dispatch and completion can't orphan the notify (the
// in-memory waiter dies with the old process; the new process respawns from
// here). Stall-era fields (heldSince/holdReminders/holdNextAt/stall*) were
// deleted with the stall excision — only dispatch-time fields, the claim
// flag, the id-reuse guard, and the output snapshot remain.
//
// Delivery invariant (per-run once): each (sessionId, numericId, run)
// notifies at most once. A pueue id may legitimately produce TWO notes
// across runs — `restart -i` re-runs the same id, and a vanish note may
// precede the real terminal Success — so truth keys include a run
// generation: dispatch/restart bumps `runSeq`, confirmVanish tombstones
// the vanished generation. See confirmVanish + resetForRestart.
export type PendingEntry = {
	id: number;
	sessionId?: string;
	group?: string;
	onCompletion?: CompletionMode;
	command?: string;
	queuedAt: number;
	// Subagent marker (coderabbit finding 4): subagent dispatches run Pi
	// --mode json, so their pueue log is a JSON event stream. Stamped at
	// dispatch (both noteDispatch call sites); absent on old blobs, which
	// safely degrade to the raw-output path.
	subagentAgent?: string;
	chainAfter?: number[];
	// Chain-first (U2): forward identifier + tail marker ride the blob
	// alongside chainAfter so the tail walk + reload need no daemon reads.
	chainId?: string;
	isTail?: boolean;
	completionInstruction?: string;
	// One-shot --delay (Next §6, Approach B): the daemon expression so
	// reconcile can skip the waiter for still-Stashed tasks (`wait -q`
	// hangs on them, rc=124). Absent = dispatched without delay (or old
	// blob, degrades to waiter path like any pre-delay dispatch).
	delay?: string;
	// Per-run control-inbox path (#98): the directory the runner opened via
	// PI_AGENT_INBOX. Recorded at dispatch so the steer/queue actions can
	// find it by task id after a /reload; absent on shell tasks and old
	// blobs (not steerable).
	controlInbox?: string;
	output?: string;
	result?: string;
	claimedAt?: number;
	daemonCreatedAt?: string;
	// Vanish grace (deterministic-delivery fix, 2026-09-25): the daemon
	// snapshot can miss a freshly-dispatched task (group/scope race,
	// clean between add and first poll). A blob that was never observed
	// present must never vanish-note on first absence.
	seenAt?: number;
	vanishMisses?: number;
	// Run generation for the per-run-once invariant: bumped on every
	// noteDispatch (dispatch + restart re-dispatch). A confirm keys
	// (sessionId, numericId, runSeq), so a restart -i re-run is a NEW run
	// that may notify again, while a retry of the SAME run is suppressed.
	runSeq?: number;
	// Persistent delivery truth for blobs confirmImmediate RETAINS (chain
	// ancestors kept for the tail walk). The in-memory notified set dies
	// with /reload; without this the retained blob re-delivers on every
	// reload (duplicate 170/171 notes). Set when a retained blob's send
	// succeeds; vanish removes delivered blobs once the daemon drops them.
	deliveredAt?: number;
};

// Vanish grace policy: min age past dispatch + consecutive absences.
export const VANISH_MIN_AGE_MS = 30_000;
export const VANISH_MISSES = 2;

const DORMANT_BLOB_KEYS = [
	"heldSince",
	"holdReminders",
	"holdNextAt",
	"stallHash",
	"stallAt",
	"stallSampledAt",
	"stallNotified",
];

function stripDormant(entry: Record<string, unknown>): void {
	for (const key of DORMANT_BLOB_KEYS) delete entry[key];
}

export interface PendingStore {
	load(): PendingEntry[];
	save(entries: PendingEntry[]): void;
}

/**
 * A JSON-file store of rows, with one shape for every owned file.
 *
 * All three durable stores (pending, settled outbox, vanish tombstones)
 * read a JSON array and write it back, and all three are best-effort: a
 * read that fails yields no rows, and a write that fails is swallowed
 * because the poll fallback still covers delivery. Sharing one
 * implementation keeps that behaviour identical across the three, and
 * leaves one place to change if the on-disk format ever moves.
 */
export interface RowStore<Row> {
	load(): Row[];
	save(entries: Row[]): void;
}

/**
 * Build a file-backed row store.
 *
 * `validate` decides which parsed rows are usable; a row that fails it is
 * dropped rather than trusted, because these files are written by a
 * process that may have been killed mid-write. `beforeSave` runs on each
 * row before it is written.
 */
export function fileRowStore<Row>(
	path: string,
	validate: (row: unknown) => row is Row,
	beforeSave?: (row: Row) => void,
): RowStore<Row> {
	return {
		load(): Row[] {
			try {
				const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (!Array.isArray(parsed)) return [];
				return parsed.filter(validate);
			} catch {
				return [];
			}
		},
		save(entries: Row[]): void {
			try {
				if (beforeSave) for (const entry of entries) beforeSave(entry);
				writeFileSync(path, JSON.stringify(entries), "utf8");
			} catch {
				// Best-effort: the poll fallback still covers delivery.
			}
		},
	};
}

function pendingFilePath(): string {
	return join(
		bgTasksTmpDir(),
		`pending-${createHash("sha256")
			.update(`${GROUP}\0${process.env.PUEUE_CONFIG_PATH || ""}\0${process.env.PUEUE_PROFILE || ""}`)
			.digest("hex")
			.slice(0, 16)}.json`,
	);
}

/** The process singleton's stores: every durable side of delivery on disk.
 * One constructor so the production call site names all three together.
 * This protects callers that use it; the constructor's memory default is
 * still reachable by any code that passes `store` alone, which is why the
 * wiring is pinned by a test as well. */
export function processDelivery(options: Omit<DeliveryOptions, "store" | "outbox" | "tombstones"> = {}): Delivery {
	return new Delivery({
		store: filePendingStore(),
		outbox: fileSettledOutbox(),
		tombstones: fileVanishTombstones(),
		...options,
	});
}

export function filePendingStore(path: string = pendingFilePath()): PendingStore {
	return fileRowStore<PendingEntry>(
		path,
		(e): e is PendingEntry =>
			!!e && typeof e === "object" && Number.isSafeInteger((e as PendingEntry).id),
		(entry) => stripDormant(entry as Record<string, unknown>),
	);
}

export function memoryPendingStore(seed: PendingEntry[] = []): PendingStore {
	let entries = seed.map((e) => ({ ...e }));
	return {
		load(): PendingEntry[] {
			return entries.map((e) => ({ ...e }));
		},
		save(next: PendingEntry[]): void {
			for (const entry of next) stripDormant(entry as Record<string, unknown>);
			entries = next.map((e) => ({ ...e }));
		},
	};
}

// H3 tombstone store: vanish-noted (sessionId, numericId) → runSeq.
// Same file-backed pattern as the pending store; old entries are inert
// (a later dispatch bumps runSeq past them).
export const TOMBSTONE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Upper bound on a pending output capture. With a read in flight the bound
 * runs from that read's start; with no read running it runs from the row's
 * `settledAt`. Expiry is passive — `flushable()` opens on its next call, not on
 * a timer (this module owns no timers) — and the prod reader is already bounded
 * by the pueue CLI's 15s timeout. */
export const CAPTURE_GRACE_MS = 30_000;
// One file, two row kinds: the generation ledger (every minted runSeq)
// and vanish markers. They MUST stay distinct fields: rehydrate restores
// runGenerations from every row but vanishTombstones only from rows
// carrying vanishedSeq — otherwise a plain dispatch row would promote
// its own generation into a vanish tombstone and suppress its own run
// at reconcile (blobSeq <= tombstoned). See the round-2 review.
export type VanishTombstone = { sessionId: string; numericId: number; runSeq: number; at: number; vanishedSeq?: number };

export interface VanishTombstoneStore {
	load(): VanishTombstone[];
	save(entries: VanishTombstone[]): void;
}

function vanishTombstonePath(): string {
	return join(
		bgTasksTmpDir(),
		`vanished-${createHash("sha256")
			.update(`${GROUP}\0${process.env.PUEUE_CONFIG_PATH || ""}\0${process.env.PUEUE_PROFILE || ""}`)
			.digest("hex")
			.slice(0, 16)}.json`,
	);
}

export function fileVanishTombstones(path: string = vanishTombstonePath()): VanishTombstoneStore {
	return fileRowStore<VanishTombstone>(path, (e): e is VanishTombstone => {
		if (!e || typeof e !== "object") return false;
		const row = e as VanishTombstone;
		if (typeof row.sessionId !== "string" || !Number.isSafeInteger(row.numericId)) return false;
		if (!Number.isSafeInteger(row.runSeq) || !Number.isFinite(row.at)) return false;
		if (row.vanishedSeq !== undefined && !Number.isSafeInteger(row.vanishedSeq)) return false;
		return true;
	});
}

export function memoryVanishTombstones(seed: VanishTombstone[] = []): VanishTombstoneStore {
	let entries = seed.map((e) => ({ ...e }));
	return {
		load(): VanishTombstone[] {
			return entries.map((e) => ({ ...e }));
		},
		save(next: VanishTombstone[]): void {
			entries = next.map((e) => ({ ...e }));
		},
	};
}

// Blocking wait primitive: resolves true when the task may be terminal
// (prod: `pueue wait -q <id>` exit 0), false when the waiter itself failed
// and the poll fallback owns the task.
// Durable outbox file: mirrors the in-memory settled follow-up queue so
// queued-but-unflushed notifies survive /reload. Keyed like PendingEntry
// ids; entries carry the output captured at enqueue time (the daemon log
// may be cleaned by flush time). Best-effort like the pending file.
export type SettledOutboxEntry = {
	numericId: number;
	sessionId: string;
	task?: PueueTask;
	output?: string;
	result?: string;
	live?: PueueTask[];
	settledAt: number;
	outputReady?: boolean;
};
function settledOutboxPath(): string {
	// Explicit construction next to pendingFilePath (not a string-replace
	// derivation): if the pending name ever changes, a replace-based path
	// could silently collide and overwrite pending blobs on outbox save.
	return join(
		bgTasksTmpDir(),
		`settled-${createHash("sha256")
			.update(`${GROUP}\0${process.env.PUEUE_CONFIG_PATH || ""}\0${process.env.PUEUE_PROFILE || ""}`)
			.digest("hex")
			.slice(0, 16)}.json`,
	);
}
export function fileSettledOutbox(path: string = settledOutboxPath()): RowStore<SettledOutboxEntry> {
	return fileRowStore<SettledOutboxEntry>(
		path,
		(e): e is SettledOutboxEntry =>
			!!e && typeof e === "object" && Number.isSafeInteger((e as SettledOutboxEntry).numericId),
	);
}
export function memorySettledOutbox(seed: SettledOutboxEntry[] = []): {
	load(): SettledOutboxEntry[];
	save(entries: SettledOutboxEntry[]): void;
} {
	let entries = seed.map((e) => ({ ...e }));
	return {
		load(): SettledOutboxEntry[] {
			return entries.map((e) => ({ ...e }));
		},
		save(next: SettledOutboxEntry[]): void {
			entries = next.map((e) => ({ ...e }));
		},
	};
}
export type WaitRunner = (numericId: number) => Promise<boolean>;
// Bounded output tail reader (prod: `pueue log --json --lines <LOG_LINES>`).
// The task rides along so the reader can size the window for the log's
// kind: a subagent's `pi --mode json` stream needs the wide window or its
// usage records fall outside the tail.
export type LogReader = (numericId: number, task?: PueueTask) => Promise<string | undefined>;
export type DeliverySource = "waiter" | "poll" | "catchup" | "reconcile";

export type FollowUpTarget = { task: PueueTask; sessionId: string; live?: PueueTask[] };
export type ImmediateTarget = { task: PueueTask; sessionId: string; silenced: boolean };
// M3: a followUp whose daemon label has no matching dispatch blob is
// label-forged (direct `pueue add` bypasses noteDispatch). The label is
// unauthenticated, so the completionInstruction must not ride the
// trusted <completion-instruction> + triggerTurn path — it degrades to a
// no-turn untrusted note (rendered as data, never as an instruction).
export type UntrustedTarget = { task: PueueTask; sessionId: string };

// Effects returned by observe()/reconcile(). The host performs them:
// followUp via the settled queue path, immediate via a synchronous send,
// untrusted via a no-turn data-only note, vanish via a vanish note,
// spawnWaiters via fresh waiter loops.
// Confirmation flows back through confirm* so the
// notified set is only marked on successful sends — a send failure stays
// un-notified and the next pass retries instead of stranding the task.
export type ObserveResult = {
	followUp: FollowUpTarget[];
	immediate: ImmediateTarget[];
	silent: FollowUpTarget[];
	untrusted: UntrustedTarget[];
	vanish: PendingEntry[];
	spawnWaiters: Array<{ sessionId: string; numericId: number }>;
};

export function emptyObserveResult(): ObserveResult {
	return { followUp: [], immediate: [], silent: [], untrusted: [], vanish: [], spawnWaiters: [] };
}

export type SettledEntry = {
	task: PueueTask;
	sessionId: string;
	numericId: number;
	output?: string;
	result?: string;
	// Durable outbox (deterministic-delivery fix, 2026-09-25): when this
	// entry was enqueued. Persisted to the tmpfile so a reload keeps the
	// placeholder + captured output; the old in-memory-only queue lost
	// queued-but-unflushed notifies across reloads.
	settledAt?: number;
	/** Subagent entries stay unflushable until their final child log read resolves. */
	outputReady?: boolean;
	/** Daemon snapshot at classify time — lets ChainGraph read live labels
	 * for links (e.g. held) that never enter the settled queue. */
	live?: PueueTask[];
};

export interface DeliveryOptions {
	store?: PendingStore;
	outbox?: { load(): SettledOutboxEntry[]; save(entries: SettledOutboxEntry[]): void };
	tombstones?: VanishTombstoneStore;
	waitFor?: WaitRunner;
	readLog?: LogReader;
	onFollowUpReady?: () => void;
	/** Called with a captured child log and its text, once per capture. */
	onLogCaptured?: (task: PueueTask, output: string) => void;
	debug?: (...args: unknown[]) => void;
}

function finishedKey(sessionId: string, numericId: number): string {
	return `${sessionId}:${numericId}`;
}

export class Delivery {
	private readonly store: PendingStore;
	private readonly outbox: { load(): SettledOutboxEntry[]; save(entries: SettledOutboxEntry[]): void };
	private readonly tombstoneStore: VanishTombstoneStore;
	private waitFor: WaitRunner | undefined;
	private readLog: LogReader | undefined;
	private onFollowUpReady: (() => void) | undefined;
	private onLogCaptured: ((task: PueueTask, output: string) => void) | undefined;
	private readonly debug: (...args: unknown[]) => void;
	// Registries. All keyed `${sessionId}:${numericId}`; all internal.
	private readonly observed = new Map<string, string>();
	private readonly notified = new Set<string>();
	private readonly silenced = new Set<string>();
	// M3: ids whose vanish note was confirmed (confirmVanish leaves them
	// re-notifiable by design). A later real terminal Success for such an
	// id is legitimate — the blob was removed by confirmVanish, so the
	// first-sight blob gate must exempt it.
	private readonly vanishConfirmed = new Set<string>();
	// OCR review: terminal states already routed through classify in a
	// notifying pass. A terminal retry (no send ever succeeded) follows
	// the same routing instead of re-entering the first-sight blob gate —
	// the record-only reconcile pass also marks `observed` terminal but
	// never classifies, so it must not confer trust.
	private readonly classifiedTerminal = new Set<string>();
	// U5-removed: hold-claim registry deleted with the park. claimedAt blobs
	// from before the change degrade to inert extra keys (never read).
	private readonly settled = new Map<string, SettledEntry>();
	// In-flight captures (enqueue + resumed after reload), keyed like the
	// settled row. The token lets a read whose row was replaced (restart,
	// purge, confirm) be discarded instead of stamping the next run;
	// `startedAt` bounds the flush gate from the read's own start rather than
	// the row's age, so a long process downtime cannot defeat the recovery.
	private readonly captures = new Map<string, { token: number; startedAt: number }>();
	private captureSeq = 0;
	// Session-scoped flush (2026-10-05 leak fix): the settled queue + outbox
	// file are shared across sessions (keyed by GROUP, not session). Only
	// the current session's rows may flush. Undefined = pre-session_start
	// (tests, early boot): unfiltered, preserving the old behavior.
	private currentSession: string | undefined;
	private closed = false;

	constructor(options: DeliveryOptions = {}) {
		this.store = options.store ?? filePendingStore();
		// Test default: an explicitly-provided store without an outbox or
		// tombstones gets the in-memory versions (with no store at all, the file
		// stores are used). Stops tests leaking queued placeholders via the
		// shared tmpfile. Production must not rely on this branch (2026-10-20:
		// the process singleton passed only `store`, so the settled outbox was a
		// memory object and the durable capture gate never reached disk) — use
		// processDelivery().
		this.outbox = options.outbox ?? (options.store ? memorySettledOutbox() : fileSettledOutbox());
		this.tombstoneStore = options.tombstones ?? (options.store ? memoryVanishTombstones() : fileVanishTombstones());
		// Rehydrate tombstones + generations first: vanish→reload→Success
		// must see the vanished generation even when the pending blob is
		// gone, and re-dispatch must keep minting strictly newer runSeq
		// even though restarts delete the blob. Expired rows (>7d) drop.
		try {
			const cutoff = Date.now() - TOMBSTONE_MAX_AGE_MS;
			const fresh: VanishTombstone[] = [];
			for (const t of this.tombstoneStore.load()) {
				// Validate here too, not just in fileVanishTombstones:
				// memory stores (and stale files) can carry NaN rows
				// that would poison runSeq arithmetic (round-2 medium).
				if (typeof t.sessionId !== "string" || !Number.isSafeInteger(t.numericId)) continue;
				if (!Number.isSafeInteger(t.runSeq) || !Number.isFinite(t.at)) continue;
				if (t.vanishedSeq !== undefined && !Number.isSafeInteger(t.vanishedSeq)) continue;
				if (t.at < cutoff) continue;
				fresh.push(t);
				const key = finishedKey(t.sessionId, t.numericId);
				// Generations restore from every row; the vanish marker
				// restores ONLY from rows that carry vanishedSeq (round-2
				// finding: a plain generation row must never promote its
				// own runSeq into a tombstone and suppress its own run).
				this.runGenerations.set(key, Math.max(this.runGenerations.get(key) ?? 0, t.runSeq));
				if (t.vanishedSeq !== undefined) {
					this.vanishTombstones.set(key, Math.max(this.vanishTombstones.get(key) ?? 0, t.vanishedSeq));
				}
			}
			// Expired rows are dropped on next persist; shrink now if any.
			if (fresh.length !== this.tombstoneStore.load().length) this.tombstoneStore.save(fresh);
		} catch {
			// Tombstone rehydrate is best-effort; the in-memory
			// vanishConfirmed path still covers same-process.
		}
		// Rehydrate: queued-but-unflushed notifies from before a reload
		// come back as placeholders (task may be re-attached by observe).
		try {
			for (const e of this.outbox.load()) {
				if (!e.sessionId) continue;
				const key = finishedKey(e.sessionId, e.numericId);
				if (!this.settled.has(key)) {
					this.settled.set(key, {
						task: e.task ?? ({ id: e.numericId } as PueueTask),
						sessionId: e.sessionId,
						numericId: e.numericId,
						...(e.output !== undefined ? { output: e.output } : {}),
						...(e.result !== undefined ? { result: e.result } : {}),
						...(e.live ? { live: e.live } : {}),
						...(e.settledAt !== undefined ? { settledAt: e.settledAt } : {}),
						...(e.outputReady !== undefined ? { outputReady: e.outputReady } : {}),
					});
				}
			}
		} catch {
			// Outbox rehydrate is best-effort; poll fallback still covers.
		}
		this.waitFor = options.waitFor;
		this.readLog = options.readLog;
		this.onFollowUpReady = options.onFollowUpReady;
		this.onLogCaptured = options.onLogCaptured;
		this.debug = options.debug ?? (() => {});
	}

	/** Bind the process adapters (daemon CLI). Called once by the host. */
	bindHostAdapters(waitFor: WaitRunner, readLog: LogReader, onFollowUpReady?: () => void): void {
		this.waitFor = waitFor;
		this.readLog = readLog;
		this.onFollowUpReady = onFollowUpReady;
		// Rehydrated rows whose capture was in flight when the previous process
		// died re-read the daemon log here, before any flush can observe them
		// (deliveryHost() binds adapters before it reads flushable()).
		this.resumePendingCaptures();
	}

	// -- lifecycle -------------------------------------------------------

	shutdown(): void {
		this.closed = true;
		this.observed.clear();
		this.notified.clear();
		this.captures.clear();
	}

	beginSession(sessionId?: string): void {
		this.closed = false;
		this.observed.clear();
		this.notified.clear();
		// Never inherit another session's notifies: rows for a different
		// session belong to a dead session (its shutdown dropped them, or
		// its process died without shutdown). Same-id reload keeps its rows.
		if (sessionId !== undefined) {
			this.currentSession = sessionId;
			let purged = false;
			for (const [key, entry] of this.settled) {
				if (entry.sessionId !== sessionId) {
					this.settled.delete(key);
					this.captures.delete(key);
					purged = true;
				}
			}
			if (purged) this.persistOutbox();
		}
		// Same recovery on the reload path that reuses this session id.
		this.resumePendingCaptures();
	}

	// -- dispatch ----------------------------------------------------------

	noteDispatch(
		sessionId: string | undefined,
		numericId: number,
		entry: Omit<PendingEntry, "id" | "sessionId"> & { sessionId?: string },
	): void {
		if (this.closed) return;
		if (sessionId) this.observed.set(finishedKey(sessionId, numericId), "queued");
		const list = this.store.load().filter((e) => e.id !== numericId);
		const prev = this.store.load().find((e) => e.id === numericId);
		// Run generation: each dispatch of this id (fresh add or restart
		// re-dispatch) is a new run. Floor off the vanish tombstone so a
		// post-vanish re-dispatch (blob was consumed by confirmVanish)
		// still advances past the tombstoned generation instead of
		// colliding with it.
		const tombstoned = sessionId ? this.vanishTombstones.get(finishedKey(sessionId, numericId)) ?? 0 : 0;
		const minted = sessionId ? this.runGenerations.get(finishedKey(sessionId, numericId)) ?? 0 : 0;
		const runSeq = Math.max(prev?.runSeq ?? 0, tombstoned, minted) + 1;
		if (sessionId) this.runGenerations.set(finishedKey(sessionId, numericId), runSeq);
		list.push({ ...entry, id: numericId, sessionId, runSeq });
		this.store.save(list);
		if (sessionId) this.persistVanishTombstones(finishedKey(sessionId, numericId));
	}

	markQueued(sessionId: string, numericId: number, state = "queued"): void {
		if (sessionId) this.observed.set(finishedKey(sessionId, numericId), state);
	}

	/** Restart reset (plan Next: pueue restart): clear delivery truth for one
	 * task so its re-run re-notifies exactly once. Mirrors the dispatch path
	 * (fresh queued observation + fresh blob) without touching other tasks.
	 * Both the in-memory edge (`observed`, `notified`) and the persisted
	 * truth (`deliveredAt` on any retained blob) must clear — otherwise the
	 * retry suppresses as already-delivered (the 170/171 duplicate-note fix
	 * in reverse). The next noteDispatch assigns a strictly newer runSeq
	 * (monotonic store, below): repeated restart cycles can never collide
	 * on one generation, so the per-run-once invariant holds across N
	 * restarts of the same pueue id. */
	resetForRestart(sessionId: string, numericId: number): void {
		if (this.closed) return;
		const key = finishedKey(sessionId, numericId);
		this.observed.delete(key);
		this.notified.delete(key);
		// A stopped task restarted through any path must not keep its
		// silent-kill marker: classify() would route its completion to
		// `immediate` (or a kill note) instead of its configured wake.
		this.silenced.delete(key);
		this.removeBlob(numericId);
		// Queued-but-unflushed settled entry + outbox row for the old run
		// must go too — otherwise flushable() can send the stale completion
		// after the reset and race the restarted run (OCR + CR agreed).
		this.dropSettled(sessionId, numericId);
	}

	// -- silent kill ---------------------------------------------------------

	markSilent(sessionId: string, numericId: number): void {
		if (!sessionId) return;
		this.silenced.add(finishedKey(sessionId, numericId));
		// Pre-seed the observed state so the kill transition still fires the
		// notifier path (which then sends the manual-stop note instead of
		// suppressing entirely).
		if (!this.observed.has(finishedKey(sessionId, numericId))) {
			this.observed.set(finishedKey(sessionId, numericId), "running");
		}
	}

	isSilent(sessionId: string | undefined, numericId: number): boolean {
		return !!sessionId && this.silenced.has(finishedKey(sessionId, numericId));
	}

	// -- observation ---------------------------------------------------------

	observe(tasks: PueueTask[], sessionId: string, _source: DeliverySource, notify: boolean): ObserveResult {
		const result = emptyObserveResult();
		if (this.closed) return result;
		if (!notify) {
			// Reconcile/startup: record without notifying. Terminal tasks
			// are treated as already-delivered EXCEPT adopted pending
			// (dispatched pre-reload, waiter dead) — those stay un-notified
			// so the reconcile adoption path can deliver them once.
			// H3: a tombstoned-vanish id with a NEWER blob runSeq is also
				// exempt — it is a distinct run after the vanish note,
				// not pre-reload history. Without this the record-only
				// pass suppresses the real vanish→reload→Success.
			const blobs = new Map(
				this.store.load().filter((e) => e.sessionId === sessionId).map((e) => [e.id, e]),
			);
			for (const task of tasks) {
				this.observed.set(finishedKey(sessionId, task.id), taskState(task).state);
				if (isActiveTask(task) || blobs.has(task.id)) continue;
				const tombstoned = this.vanishTombstones.get(finishedKey(sessionId, task.id));
				// No blob at all: only pre-reload history (no tombstone
				// means no vanish either) → delivered. A tombstone with
					// no blob means the new run hasn't dispatched yet —
					// nothing to deliver, stay quiet.
				if (tombstoned === undefined) this.markDelivered(sessionId, task.id);
			}
			return result;
		}
		for (const task of tasks) this.observeOne(task, sessionId, tasks, result);
		return result;
	}

	private observeOne(task: PueueTask, sessionId: string, live: PueueTask[], result: ObserveResult): void {
		const key = finishedKey(sessionId, task.id);
		const previous = this.observed.get(key);
		this.observed.set(key, taskState(task).state);
		// Never notify active tasks (running/queued/paused/stashed) — the f9
		// `status:running` ghost came from delivering on every poll while the
		// previous state was still active. Only active→terminal edges deliver.
		if (isActiveTask(task)) return;
		if (previous !== undefined && !isActiveState(previous)) {
			// Previous was already terminal: retry only if no send ever
			// succeeded (pre-reload history is pre-marked delivered).
			// OCR review: the record-only reconcile pass (`notify: false`)
			// pre-marks observed edges terminal, so a terminal retry must
			// re-check the blob gate — EXCEPT when the previous terminal
			// was itself classified before (a real notifying pass saw
			// it: waiter-wins retry). Track that in classifiedTerminal.
			// NOTE (OCR high, rejected as stated): passing
			// `previous === undefined` as firstSight on the terminal-retry
			// path would be WRONG — the record-only reconcile pass sets
			// `observed` terminal without classifying, so a forged task
			// seen only by reconcile would arrive with previous !== undefined
			// and skip the gate. The classifiedTerminal set above is the
			// correct discriminator: only a terminal state routed through
			// classify in a notifying pass confers trust.
			// only a task whose terminal state was never classified
			// re-enters the first-sight gate (forged -> untrusted). — pass firstSight=false ONLY when a
			// notifying pass actually saw the task before (i.e. the
			// retry follows a real active edge, not a reconcile mark).
			// The record-only pass sets `observed` but never delivers,
			// so gate on whether delivery truth could have been
			// established: blob present or vanish-confirmed. A task whose
			// only history is a reconcile mark re-enters the first-sight
			// gate (forged → untrusted).
			if (!this.isDelivered(sessionId, task.id)) {
				const key2 = finishedKey(sessionId, task.id);
				const watched = this.hasDispatchBlob(sessionId, task.id)
					|| this.vanishConfirmed.has(key2)
					|| this.classifiedTerminal.has(key2);
				this.classify(task, sessionId, live, result, !watched);
			}
			return;
		}
		// Previous undefined (first sight) or active → active→terminal edge.
		// First-sight terminal still delivers unless already delivered: this
		// is what makes reload-adopted pending tasks notify from the
		// reconcile snapshot (their waiter died with the old process).
		// M3: firstSight tells classify whether the blob gate applies —
		// only a task never seen before skips it.
		this.classify(task, sessionId, live, result, previous === undefined);
	}

	// A successor chain link referencing this id as an ancestor. Direct
	// edges suffice: each link names its own deps, so every hop of a
	// longer chain is a direct reference from its successor.
	private isChainAncestor(sessionId: string, numericId: number): boolean {
		for (const pending of this.store.load()) {
			if (pending.sessionId !== sessionId) continue;
			if (pending.chainAfter?.includes(numericId)) return true;
		}
		return false;
	}

// M3: a dispatch blob authorizes the trusted followUp path. Every
	// dispatch path writes one: bg_task start + subagent dispatch via
	// noteDispatch, single/bulk restart via restartLinks' noteDispatch.
	// A task with NO blob never came from this session's machinery —
	// its label is unauthenticated (direct `pueue add` forgery).
	private hasDispatchBlob(sessionId: string, numericId: number): boolean {
		const pending = this.blob(numericId);
		return pending?.sessionId === sessionId;
	}

	private classify(task: PueueTask, sessionId: string, live: PueueTask[], result: ObserveResult, firstSight: boolean): void {
		if (this.isDelivered(sessionId, task.id)) return;
		// U5-removed: the hold park is gone (isHeld always false). Legacy
		// hold links fall through to the silent-with-output migration path
		// below. chains++: no chainId-gated path — every link classifies
		// by its own onCompletion; middle links are explicit silent.
		const meta = taskMetadata(task);
		const silenced = this.isSilent(sessionId, task.id);
		// Silent path also covers legacy `hold` (decode preserves it, but
		// nothing can dispatch it anymore): no park, no claim — just
		// silent-with-output like any other silent link. Stamping stays
		// unconditional here so a migrated hold never loses its output
		// by riding the plain-silent branch.
		if ((meta.onCompletion === "silent" || meta.onCompletion === "hold") && !silenced) {
			const status = taskState(task);
			if (status.state === "done" && status.result === "success" && !isFailedTask(task)) {
				if (this.readLog) {
					const numericId = task.id;
					const resultName = status.result;
					void this.readLog(numericId, task).then((output) => {
						if (this.closed) return;
						this.stampBlob(numericId, output, resultName);
						// Report the capture like the follow-up path does: a silent
						// child's usage counts too (the recorder dedupes repeats).
						reportCapturedLog(this.onLogCaptured, task, output);
					});
				}
			}
			result.silent.push({ task, sessionId });
			return;
		}
		if (meta.onCompletion === "follow-up" && !silenced) {
			// M3: the label is unauthenticated — a same-uid actor can
				// `pueue add` a task with our sessionId + a forged `note:`.
				// Only our own dispatch blob authorizes the trusted
				// <completion-instruction> + triggerTurn path. A label
				// without a matching blob degrades to a no-turn
				// untrusted-data note (the host renders it as data,
				// never as an instruction, and never requests a turn).
				// Same-uid ceiling: this raises the bar from
					// `pueue-add-only` to `must-also-write-blob-store`
				// (0700, same owner) — not a same-uid sandbox.
				// Blobs are removed on delivery (confirmFollowUp /
				// confirmImmediate drop them), so a legitimate task can
				// reach classify with no blob: restart re-runs (which
				// re-noteDispatch, restoring the blob) and vanish→Success
				// (confirmVanish leaves the id re-notifiable by design —
				// tracked in vanishConfirmed below). The gate is
				// therefore: only a task seen for the FIRST time with
				// no blob and no vanish record (first-sight terminal =
				// never dispatched here) is forged. Active→terminal
				// edges always pass — observeOne recorded the active
				// state in an earlier pass, so a task this process
				// watched start is ours. Residual: a forged task
				// injected mid-flight (active observed, then terminal)
				// still delivers once with the trusted tag — accepted;
				// the gate closes the steady-state first-sight
				// forgery, which is the unattended-delivery vector.
				// Full fix needs per-session daemon isolation.
				// H3: the tombstone authorizes the post-vanish run too —
				// after a /reload the in-memory vanishConfirmed set is
					// gone, but the persisted tombstone proves this id
					// was vanish-noted (not forged). Authorization needs a
					// NEWER blob generation: the tombstone alone (same run
					// re-observed post-reload, no re-dispatch) must NOT
					// re-notify — that would violate per-run-once
					// (round-2 high). Same/unknown generation stays
					// suppressed; only runSeq > tombstoned is a new run.
				const key = finishedKey(sessionId, task.id);
				const tombstoned = this.vanishTombstones.get(key);
				const pending = this.blob(task.id);
				const isNewRun = pending?.sessionId === sessionId && (pending.runSeq ?? 0) > (tombstoned ?? 0);
				if (!firstSight || this.hasDispatchBlob(sessionId, task.id) || this.vanishConfirmed.has(key) || isNewRun) {
					result.followUp.push({ task, sessionId, live });
					this.classifiedTerminal.add(finishedKey(sessionId, task.id));
				} else {
					result.untrusted.push({ task, sessionId });
				}
				return;
			}
		result.immediate.push({ task, sessionId, silenced });
		return;
	}

	// -- reload reconcile ------------------------------------------------------

	reconcile(tasks: PueueTask[], sessionId: string): ObserveResult {
		const result = emptyObserveResult();
		if (this.closed) return result;
		const byId = new Map(tasks.map((t) => [t.id, t]));
		// Reload adoption: pending entries from the pre-reload process that
		// are still active get fresh waiters in this process (their old
		// waiter died with the reload). Terminal-but-undelivered pending
		// entries deliver from this snapshot — no waiting on history that
		// already finished. Entries for a *different* session are left
		// alone: the owning session delivers them (or vanish-notes them).
		for (const pending of this.store.load()) {
			if (pending.sessionId !== sessionId) continue;
			const task = byId.get(pending.id);
			if (!task) continue; // vanish path decides, once, in checkVanish
			if (isActiveTask(task)) {
				this.observed.set(finishedKey(sessionId, task.id), taskState(task).state);
				// Delayed tasks sit Stashed — a waiter would hang (rc=124).
				// The poll/settle flush delivers them at terminal (same as
				// the dispatch path skipping spawnCompletionWaiter). Old
				// blobs without `delay` keep the old waiter behavior.
				const stillDelayed = taskState(task).state === "stashed" && typeof pending.delay === "string";
				if (!stillDelayed) result.spawnWaiters.push({ sessionId, numericId: task.id });
			} else if (!this.isDelivered(sessionId, task.id)) {
				// H3 tombstone gate: a task whose blob runSeq is NEWER than
				// the tombstoned vanish generation is a distinct run
				// after the vanish note — adopt it even though no
				// in-memory delivery truth survives the reload. A blob
				// at the SAME generation with no delivery truth means
				// the vanish path already consumed it — stay quiet.
				const tombstoned = this.vanishTombstones.get(finishedKey(sessionId, task.id));
				const blobSeq = pending.runSeq ?? 0;
				if (tombstoned !== undefined && blobSeq <= tombstoned) {
					this.observed.set(finishedKey(sessionId, task.id), taskState(task).state);
					continue;
				}
				// Adopted pending: waiter died with the old process, but the
				// task is already terminal — seed observed as ACTIVE so the
				// edge below fires exactly once. (Seeding terminal would
				// look like "already seen", delivering nothing; seeding
				// active reconstructs the missed edge.) Delivered blobs
				// (retained chain ancestors) are delivery truth: seed the
				// edge terminal so the record-only pass below can never
				// wake them.
				this.observed.set(finishedKey(sessionId, task.id), "running");
				this.observeOne(task, sessionId, tasks, result);
			} else {
				this.observed.set(finishedKey(sessionId, task.id), taskState(task).state);
			}
		}
		// Record the rest of the snapshot without notifying (pre-marks
		// pre-reload terminal history as delivered, except adopted pending
		// handled above).
		const recordOnly = this.observe(tasks, sessionId, "reconcile", false);
		result.followUp.push(...recordOnly.followUp);
		result.immediate.push(...recordOnly.immediate);
		result.silent.push(...recordOnly.silent);
		result.untrusted.push(...recordOnly.untrusted);
		result.vanish.push(...recordOnly.vanish);
		result.spawnWaiters.push(...recordOnly.spawnWaiters);
		return result;
	}

	// -- vanish-loud -------------------------------------------------------------

	// A dispatched-but-undelivered task absent from the daemon snapshot
	// (cleaned/removed/reset) gets ONE note instead of silence. Host sends
	// the note, then calls confirmVanish — until then the blob stays and the
	// next pass re-emits (retry, never strand).
	checkVanish(tasks: PueueTask[], sessionId: string): PendingEntry[] {
		const out: PendingEntry[] = [];
		if (this.closed) return out;
		const live = new Map(tasks.map((t) => [t.id, t]));
		for (const pending of this.store.load()) {
			if (pending.sessionId !== sessionId) continue;
			const task = live.get(pending.id);
			if (task) {
				// Delivered chain-ancestor blobs are kept for the tail
				// graph walk (see confirmImmediate) — daemon truth still
				// refreshes them, but they never re-deliver: the
				// non-notify observe in reconcile marks the observed edge
				// terminal, so observeOne takes the already-terminal path,
				// which classify drops via isDelivered.
				if (this.isDelivered(sessionId, pending.id)) {
					this.observed.set(finishedKey(sessionId, pending.id), taskState(task).state);
				} else {
				// Daemon wins: id-reuse guard + write-through refresh. If the
				// daemon recycled this id (pueue reset), created_at won't
				// match the dispatch snapshot — treat as vanished, not ours.
				// Old blobs without the field skip the guard (no false notes).
				const createdAt =
					typeof task.created_at === "string" ? task.created_at : undefined;
				if (
					pending.daemonCreatedAt !== undefined &&
					createdAt !== undefined &&
					createdAt !== pending.daemonCreatedAt
				) {
					this.debug(`id-reuse pueue:${pending.id} (reset?) — dropping stale blob`);
					this.removeBlob(pending.id);
					continue;
				}
				// Write-through cache: daemon truth refreshes the blob
				// whenever the task exists. Transitional fields (output
				// snapshot) are ours and never overwritten here.
				// chainAfter ATTACHES (does not overwrite): hold
				// predecessors are claimed at dispatch time — before they
				// complete — so lastLowest-wins over the predecessor's
				// own dispatch blob keeps the earliest edge. Without
				// this, the successor's chainAfter (= the predecessor's
				// chain only) erases the predecessor's own edge.
				const meta = taskMetadata(task);
				const status = taskState(task);
				const mergedChain = Array.from(
					new Set([...(pending.chainAfter ?? []), ...(meta.chainAfter ?? [])]),
				).sort((a, b) => a - b);
				this.updateBlob(pending.id, {
					result: status.result ?? pending.result,
					command: pending.command,
					chainAfter: mergedChain,
					// chains++: chainId/isTail no longer written (compat
					// fields stay on the entry for legacy blob reads).
					completionInstruction: meta.completionInstruction ?? pending.completionInstruction,
					onCompletion: meta.onCompletion ?? pending.onCompletion,
				});
				}
				// First sighting: stamp seenAt + reset misses.
				if (pending.seenAt === undefined || (pending.vanishMisses ?? 0) !== 0) {
					this.updateBlob(pending.id, { seenAt: pending.seenAt ?? Date.now(), vanishMisses: 0 });
				}
				continue;
			}
			if (this.isDelivered(sessionId, pending.id)) {
				this.removeBlob(pending.id);
				continue;
			}
			// Vanish grace: never note a blob never seen present, younger
				// than VANISH_MIN_AGE_MS, or missing fewer than VANISH_MISSES
				// consecutive polls. A false vanish used to markDelivered
				// and permanently suppress the real Success reply.
			// H2 backfill: a blob absent since before this code landed has
				// no seenAt and would otherwise leak forever (never noted,
				// never removed). Treat queuedAt as the sighting proxy so
				// the normal age/miss gates apply instead of skipping.
				const seenAt = pending.seenAt ?? pending.queuedAt;
				if (Date.now() - pending.queuedAt < VANISH_MIN_AGE_MS) continue;
				if (Date.now() - seenAt < VANISH_MIN_AGE_MS) continue;
				const misses = (pending.vanishMisses ?? 0) + 1;
			this.updateBlob(pending.id, { vanishMisses: misses });
			if (misses < VANISH_MISSES) continue;
			out.push({ ...pending });
		}
		return out;
	}

	// -- settled follow-up queue ---------------------------------------------------

	// Follow-up notifies queue here (async flush owns the delivered mark);
	// everything else confirms synchronously in the host. Capture the
	// bounded output tail NOW: by flush time the task may be cleaned and the
	// log gone. Stored on the queue entry AND the blob — the blob is what
	// late graph walks read (successor tails delivering after cleanup).
	enqueueFollowUp(task: PueueTask, sessionId: string, live: PueueTask[] = []): void {
		if (this.closed) return;
		const key = finishedKey(sessionId, task.id);
		// Placeholder so a racing flush still delivers (without output)
		// rather than dropping the notify. Persisted, pending flag included:
		// a reload between enqueue and flush must neither lose the queued
		// notify nor let it flush output-less — the resumed capture below
		// re-reads the log in the new process.
		if (!this.settled.has(key)) {
			this.settled.set(key, {
				task,
				sessionId,
				numericId: task.id,
				live,
				settledAt: Date.now(),
				...(this.readLog ? { outputReady: false } : {}),
			});
		}
		this.persistOutbox();
		// Gate every entry on capture (shell + subagent alike): the follow-up
		// body shapes <recent-output> / <subagent-result> from entry.output,
		// so flushing before readLog resolves would send a permanently
		// output-less notify (confirmed, never re-sent).
		this.captureOutput(key, task, sessionId, live);
	}

	/** Read the daemon log tail into the settled row, then open the flush
	 * gate. Shared by enqueueFollowUp and resumePendingCaptures: a reload
	 * between enqueue and capture resolution used to strand the notify with
	 * no output (persistOutbox dropped `outputReady:false`, so the reloaded
	 * row looked ready). The gate is durable now and the resumed capture
	 * re-reads the log pueue keeps until task removal. */
	private captureOutput(key: string, task: PueueTask, sessionId: string, live: PueueTask[]): void {
		const readLog = this.readLog;
		if (!readLog || this.closed || this.captures.has(key)) return;
		const token = ++this.captureSeq;
		this.captures.set(key, { token, startedAt: Date.now() });
		// Drop the outcome if this read was superseded (restart, purge, confirm)
		// or the row is gone: a late capture must never stamp the next run's row
		// or resurrect a dropped one.
		const settle = (): boolean => {
			if (this.captures.get(key)?.token !== token) return false;
			this.captures.delete(key);
			return !this.closed && this.settled.has(key);
		};
		void Promise.resolve()
			.then(() => readLog(task.id, task))
			.then(
				(output) => {
					if (!settle()) return;
					const existing = this.settled.get(key);
					const result = taskState(task).result;
					this.settled.set(key, {
						task: existing?.task ?? task,
						sessionId,
						numericId: task.id,
						output: output ?? existing?.output,
						result: result ?? existing?.result,
						live: existing?.live ?? live,
						settledAt: existing?.settledAt ?? Date.now(),
						outputReady: true,
					});
					this.stampBlob(task.id, output, result);
					this.persistOutbox();
					reportCapturedLog(this.onLogCaptured, task, output);
					this.onFollowUpReady?.();
				},
				() => {
					if (!settle()) return;
					const existing = this.settled.get(key);
					if (existing) existing.outputReady = true;
					this.persistOutbox();
					this.debug(`child output read failed pueue:${task.id} — delivering completion without result`);
					this.onFollowUpReady?.();
				},
			);
	}

	/** Reload recovery for rows persisted with the capture still in flight.
	 * Called from bindHostAdapters and beginSession, both of which run before
	 * any flush can observe the queue. With no reader bound the gate is
	 * released instead of stranding the notify: an output-less delivery
	 * always beats a queue that never drains. A reader that hangs is caught by
	 * the CAPTURE_GRACE_MS bound in `flushable`, which opens on the next flush
	 * attempt rather than on a timer. */
	resumePendingCaptures(): void {
		let released = false;
		for (const [key, entry] of [...this.settled]) {
			if (entry.outputReady !== false) continue;
			if (this.readLog) {
				this.captureOutput(key, entry.task, entry.sessionId, entry.live ?? []);
				continue;
			}
			entry.outputReady = true;
			released = true;
		}
		if (released) {
			this.persistOutbox();
			this.onFollowUpReady?.();
		}
	}
	// Entries due for flush (skips already-delivered so a racing confirm
	// can't double-send; skips foreign-session rows so a new session id
	// never delivers another session's notifies; holds a pending capture).
	// The hold is bounded from the read's own start when one is running, else
	// from the row's age. Host builds bodies, sends, then confirms.
	flushable(): SettledEntry[] {
		const current = this.currentSession;
		const now = Date.now();
		return [...this.settled.values()].filter((e) => {
			if (this.isDelivered(e.sessionId, e.numericId)) return false;
			if (e.outputReady === false) {
				const capture = this.captures.get(finishedKey(e.sessionId, e.numericId));
				const since = capture ? capture.startedAt : (e.settledAt ?? 0);
				if (now - since < CAPTURE_GRACE_MS) return false;
			}
			return current === undefined || e.sessionId === current;
		});
	}

	/** Non-reload shutdown: the closing session will never flush again —
	 * drop its settled rows (memory + outbox) so the next session's flush
	 * can't deliver them cross-session. Same-id reload never calls this. */
	dropSession(sessionId: string): void {
		let dropped = false;
		for (const [key, entry] of this.settled) {
			if (entry.sessionId === sessionId) {
				this.settled.delete(key);
				this.captures.delete(key);
				dropped = true;
			}
		}
		if (dropped) this.persistOutbox();
	}

	dropSettled(sessionId: string, numericId: number): void {
		const key = finishedKey(sessionId, numericId);
		this.settled.delete(key);
		// Release the key so a re-enqueued row (restart) starts its own read;
		// the old read keeps a stale token and its outcome is discarded.
		this.captures.delete(key);
		this.persistOutbox();
	}
	// Mirror the in-memory settled queue to the outbox file. Runs on every
	// enqueue/drop/confirm so a reload between enqueue and flush keeps the
	// placeholder + captured output (previously lost: in-memory only).
	// M3: live snapshots are NOT persisted (chain tails would embed the
	// whole ancestry per row on every write). Memory keeps them for the
	// graph walk; the file keeps task+output. Reload-during-capture
	// (2026-10-19 fix): `outputReady:false` persists too, so a reloaded row
	// carries the pending-capture gate instead of looking ready;
	// resumePendingCaptures re-reads the daemon log in the new process.
	private persistOutbox(): void {
		try {
			this.outbox.save(
				[...this.settled.values()].map((e) => ({
					numericId: e.numericId,
					sessionId: e.sessionId,
					task: e.task,
					...(e.output !== undefined ? { output: e.output } : {}),
					...(e.result !== undefined ? { result: e.result } : {}),
					...(e.outputReady !== undefined ? { outputReady: e.outputReady } : {}),
					settledAt: e.settledAt ?? Date.now(),
				})),
			);
		} catch {
			// Best-effort (see filePendingStore.save).
		}
	}

	private readonly vanishTombstones = new Map<string, number>();

	/** Monotonic run-generation ledger: highest runSeq ever assigned per
	 * (sessionId, numericId), persisted inside the tombstone file (same
	 * row shape, no second file). Survives blob removal (resetForRestart
	 * / confirmVanish / confirmFollowUp all delete the blob), so repeated
	 * restart cycles can never re-mint one generation — each re-dispatch
	 * is strictly newer. Old rows are inert: a dispatch always floors
	 * off max(generation, tombstoned). */
	private readonly runGenerations = new Map<string, number>();

	// -- delivery truth ----------------------------------------------------------

	isDelivered(sessionId: string | undefined, numericId: number): boolean {
		if (!sessionId) return false;
		if (this.notified.has(finishedKey(sessionId, numericId))) return true;
		// Retained chain-ancestor blobs survive /reload (memory truth dies).
		// The blob's own marker is delivery truth — never re-notify it.
		const pending = this.blob(numericId);
		return pending?.sessionId === sessionId && pending.deliveredAt !== undefined;
	}

	private markDelivered(sessionId: string | undefined, numericId: number): void {
		if (sessionId) this.notified.add(finishedKey(sessionId, numericId));
	}

	// Follow-up flush success: mark, stamp, remove. Failure: host does
	// nothing — the entry stays queued and the next flush retries.
	confirmFollowUp(
		sessionId: string,
		numericId: number,
		output: string | undefined,
		result: string | undefined,
	): void {
		this.markDelivered(sessionId, numericId);
		this.stampBlob(numericId, output, result);
		this.removeBlob(numericId);
		this.dropSettled(sessionId, numericId);
	}

	// Immediate (notify/manual-stop/held-fail) success: mark + remove —
	// EXCEPT successful hold links still referenced as a chain ancestor:
	// the successor tail walks the stamped blob for <output>, so the blob
	// must outlive the individual immediate note. Delivered-chain-ancestor
	// blobs ARE delivery truth: reconcile + observe treat them as delivered
	// (no re-notify), and vanish cleans them once the daemon drops the task
	// (delivered blobs are removed, never noted).
	confirmImmediate(sessionId: string, numericId: number): void {
		this.markDelivered(sessionId, numericId);
		const pending = this.blob(numericId);
		if (pending?.onCompletion === "hold" && this.isChainAncestor(sessionId, numericId)) {
			// Retain for the tail walk AND persist delivery truth — the
			// notified set dies with /reload, the blob does not.
			this.updateBlob(numericId, { deliveredAt: Date.now() });
			return;
		}
		this.removeBlob(numericId);
	}

	// Silent links never notify — but record delivery so later passes don't
	// retry them. The blob stays until the vanish pass cleans it (it is
	// already marked delivered, so it is removed, never noted).
	confirmSilent(sessionId: string, numericId: number): void {
		this.markDelivered(sessionId, numericId);
		// Blob stays until vanish cleans it; persist truth so a /reload
		// between confirm and vanish can't re-observe it as pending.
		this.updateBlob(numericId, { deliveredAt: Date.now() });
	}

	// Vanish-note success: tombstone the vanished RUN (not the id) so a
	// later real terminal Success for a NEW run is a distinct notification,
	// while a retry of the SAME run is suppressed. Tombstones persist in
	// the file store (see fileVanishTombstones) so the guarantee survives
	// /reload — closing the old single-process-only gap where the
	// record-only reconcile pass pre-marked blob-less terminal history as
	// delivered and suppressed the real Success.
	confirmVanish(sessionId: string, numericId: number, runSeq?: number): void {
		const tombstonedSeq = runSeq ?? this.blob(numericId)?.runSeq ?? 0;
		this.removeBlob(numericId);
		this.dropSettled(sessionId, numericId);
		// M3: the id stays re-notifiable — record that so the first-sight
		// blob gate exempts the later real terminal delivery.
		if (sessionId) this.vanishConfirmed.add(finishedKey(sessionId, numericId));
		// H3: persist the tombstoned generation. A later dispatch of the
		// same id bumps runSeq (new run → may notify); a same-generation
		// retry is suppressed even across /reload.
		this.vanishTombstones.set(finishedKey(sessionId, numericId), tombstonedSeq);
		this.persistVanishTombstones(finishedKey(sessionId, numericId));
	}

	/** Latest tombstoned (vanish-noted) run generation for one id.
	 * A terminal Success whose blob runSeq is NEWER than this is a
	 * distinct run and may notify; same-or-older is a same-run retry. */
	vanishTombstonedSeq(sessionId: string, numericId: number): number | undefined {
		return this.vanishTombstones.get(finishedKey(sessionId, numericId));
	}

	private persistVanishTombstones(changedKey?: string): void {
		try {
			// One file, two row kinds: the generation ledger (every minted
			// runSeq) and vanish markers (vanishedSeq only on ids that
			// were actually vanish-noted). The two MUST stay distinct:
			// restoring a plain generation row as a tombstone would
			// suppress its own run at reconcile (blobSeq <= tombstoned).
			// Per-row `at` is last-activity for THAT id only — a persist
			// refreshes `at` on the changed id, untouched rows keep
			// theirs, so 7d-idle rows age out independently (round-2 low).
			const now = Date.now();
			const prev = new Map(
				this.tombstoneStore.load().map((t) => [finishedKey(t.sessionId, t.numericId), t]),
			);
			const keys = new Set([...this.vanishTombstones.keys(), ...this.runGenerations.keys()]);
			const rows: VanishTombstone[] = [];
			for (const key of keys) {
				const sep = key.lastIndexOf(":");
				const runSeq = Math.max(
					this.vanishTombstones.get(key) ?? 0,
					this.runGenerations.get(key) ?? 0,
				);
				if (runSeq <= 0) continue;
				const tombstoned = this.vanishTombstones.get(key);
				const prior = prev.get(key);
				rows.push({
					sessionId: key.slice(0, sep),
					numericId: Number(key.slice(sep + 1)),
					runSeq,
					...(tombstoned !== undefined ? { vanishedSeq: tombstoned } : {}),
					at: key === changedKey ? now : (prior?.at ?? now),
				});
			}
			this.tombstoneStore.save(rows);
		} catch {
			// Best-effort (see fileVanishTombstones.save).
		}
	}

	// -- pending blob --------------------------------------------------------------

	blob(numericId: number): PendingEntry | undefined {
		return this.store.load().find((e) => e.id === numericId);
	}

	updateBlob(numericId: number, patch: Partial<PendingEntry>): void {
		const list = this.store.load();
		const entry = list.find((e) => e.id === numericId);
		if (!entry) return;
		Object.assign(entry, patch);
		this.store.save(list);
	}

	stampBlob(numericId: number, output: string | undefined, result: string | undefined): void {
		const list = this.store.load();
		const entry = list.find((e) => e.id === numericId);
		if (!entry) return;
		if (output !== undefined) entry.output = output;
		if (result !== undefined) entry.result = result;
		this.store.save(list);
	}

	removeBlob(numericId: number): void {
		this.store.save(this.store.load().filter((e) => e.id !== numericId));
	}

	// -- waiter ----------------------------------------------------------------------

	async waitForId(numericId: number): Promise<boolean> {
		if (!this.waitFor) return false;
		try {
			return await this.waitFor(numericId);
		} catch {
			return false;
		}
	}
}
