
// delivery.ts
//
// Terminal-state delivery for task-orchestrator. Callers use noteDispatch,
// observe, reconcile, flushable, and the confirmation methods. The registries,
// settled queue, pending file, hold claims, and vanish detection stay
// inside; tests drive the interface with scripted snapshots, no live daemon
// required.

import { readFileSync, writeFileSync } from "node:fs";
import {
	isActiveState,
	isActiveTask,
	isFailedTask,
	scopedStatePath,
	taskState,
	type PueueTask,
} from "../model/task-state.ts";
import { taskMetadata, type CompletionMode } from "../model/task-label.ts";
import { reportCapturedLog } from "./captured-log.ts";

// Pending blob: dispatched-but-undelivered tasks, persisted across /reload
// so a reload between dispatch and completion can't orphan the notify (the
// in-memory waiter dies with the old process; the new process respawns from
// here).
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
	subagentAgent?: string;
	chainAfter?: number[];
	chainId?: string;
	isTail?: boolean;
	completionInstruction?: string;
	// One-shot --delay (Next §6, Approach B): the daemon expression so
	// reconcile can skip the waiter for still-Stashed tasks (`wait -q`
	// hangs on them, rc=124). Absent = dispatched without delay (or old
	// blob, degrades to waiter path like any pre-delay dispatch).
	delay?: string;
	controlInbox?: string;
	output?: string;
	result?: string;
	claimedAt?: number;
	daemonCreatedAt?: string;
	// The daemon snapshot can miss a freshly-dispatched task (group/scope
	// race, clean between add and first poll). A blob that was never observed
	// present must never vanish-note on first absence.
	seenAt?: number;
	vanishMisses?: number;
	// Run generation for the per-run-once invariant: bumped on every
	// noteDispatch (dispatch + restart re-dispatch). A confirm keys
	// (sessionId, numericId, runSeq), so a restart -i re-run is a NEW run
	// that may notify again, while a retry of the SAME run is suppressed.
	runSeq?: number;
	deliveredAt?: number;
};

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
			}
		},
	};
}

function pendingFilePath(): string {
	return scopedStatePath("pending");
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
// at reconcile (blobSeq <= tombstoned).
export type VanishTombstone = { sessionId: string; numericId: number; runSeq: number; at: number; vanishedSeq?: number };

export interface VanishTombstoneStore {
	load(): VanishTombstone[];
	save(entries: VanishTombstone[]): void;
}

function vanishTombstonePath(): string {
	return scopedStatePath("vanished");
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
	return scopedStatePath("settled");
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
// Blocking wait primitive: resolves true when the task may be terminal
// (prod: `pueue wait -q <id>` exit 0), false when the waiter itself failed
// and the poll fallback owns the task.
export type WaitRunner = (numericId: number) => Promise<boolean>;
// The task rides along so the reader can size the window for the log's
// kind: a subagent's `pi --mode json` stream needs the wide window or its
// usage records fall outside the tail.
export type LogReader = (numericId: number, task?: PueueTask) => Promise<string | undefined>;
export type DeliverySource = "waiter" | "poll" | "catchup" | "reconcile";

export type FollowUpTarget = { task: PueueTask; sessionId: string; live?: PueueTask[] };
export type ImmediateTarget = { task: PueueTask; sessionId: string; silenced: boolean };
// A followUp whose daemon label has no matching dispatch blob is
// label-forged (direct `pueue add` bypasses noteDispatch). The label is
// unauthenticated, so the completionInstruction must not ride the
// trusted <completion-instruction> + triggerTurn path — it degrades to a
// no-turn untrusted note (rendered as data, never as an instruction).
export type UntrustedTarget = { task: PueueTask; sessionId: string };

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
	settledAt?: number;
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
	private readonly observed = new Map<string, string>();
	private readonly notified = new Set<string>();
	private readonly silenced = new Set<string>();
	// Ids whose vanish note was confirmed (confirmVanish leaves them
	// re-notifiable by design). A later real terminal Success for such an
	// id is legitimate — the blob was removed by confirmVanish, so the
	// first-sight blob gate must exempt it.
	private readonly vanishConfirmed = new Set<string>();
	private readonly classifiedTerminal = new Set<string>();
	private readonly settled = new Map<string, SettledEntry>();
	// startedAt bounds the flush gate from the read's own start rather than
	// the row's age, so a long process downtime cannot defeat the recovery.
	private readonly captures = new Map<string, { token: number; startedAt: number }>();
	private captureSeq = 0;
	// Session-scoped flush: the settled queue + outbox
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
		// shared tmpfile. Production must not rely on this branch — use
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
				this.runGenerations.set(key, Math.max(this.runGenerations.get(key) ?? 0, t.runSeq));
				if (t.vanishedSeq !== undefined) {
					this.vanishTombstones.set(key, Math.max(this.vanishTombstones.get(key) ?? 0, t.vanishedSeq));
				}
			}
			if (fresh.length !== this.tombstoneStore.load().length) this.tombstoneStore.save(fresh);
		} catch {
		}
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
		}
		this.waitFor = options.waitFor;
		this.readLog = options.readLog;
		this.onFollowUpReady = options.onFollowUpReady;
		this.onLogCaptured = options.onLogCaptured;
		this.debug = options.debug ?? (() => {});
	}

	bindHostAdapters(waitFor: WaitRunner, readLog: LogReader, onFollowUpReady?: () => void): void {
		this.waitFor = waitFor;
		this.readLog = readLog;
		this.onFollowUpReady = onFollowUpReady;
		// Rehydrated rows whose capture was in flight when the previous process
		// died re-read the daemon log here, before any flush can observe them
		// (deliveryHost() binds adapters before it reads flushable()).
		this.resumePendingCaptures();
	}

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
		this.resumePendingCaptures();
	}

	noteDispatch(
		sessionId: string | undefined,
		numericId: number,
		entry: Omit<PendingEntry, "id" | "sessionId"> & { sessionId?: string },
	): void {
		if (this.closed) return;
		if (sessionId) this.observed.set(finishedKey(sessionId, numericId), "queued");
		const rows = this.store.load();
		const list = rows.filter((e) => e.id !== numericId);
		const prev = rows.find((e) => e.id === numericId);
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

	markSilent(sessionId: string, numericId: number): void {
		if (!sessionId) return;
		this.silenced.add(finishedKey(sessionId, numericId));
		if (!this.observed.has(finishedKey(sessionId, numericId))) {
			this.observed.set(finishedKey(sessionId, numericId), "running");
		}
	}

	isSilent(sessionId: string | undefined, numericId: number): boolean {
		return !!sessionId && this.silenced.has(finishedKey(sessionId, numericId));
	}

	observe(tasks: PueueTask[], sessionId: string, _source: DeliverySource, notify: boolean): ObserveResult {
		const result = emptyObserveResult();
		if (this.closed) return result;
		if (!notify) {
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
		if (isActiveTask(task)) return;
		if (previous !== undefined && !isActiveState(previous)) {
			// Previous was already terminal: retry only if no send ever
			// succeeded (pre-reload history is pre-marked delivered).
			// A terminal the record-only reconcile pass marked is NOT
			// trusted — only a blob, a vanish confirmation, or a prior
			// classify in a notifying pass confers trust.
			if (!this.isDelivered(sessionId, task.id)) {
				const trust = this.terminalTrust(sessionId, task.id);
				this.classify(task, sessionId, live, result, trust === "untrusted" ? "first-sight" : "watched");
			}
			return;
		}
		// Previous undefined (first sight) or active → active→terminal edge.
		// First-sight terminal still delivers unless already delivered: this
		// is what makes reload-adopted pending tasks notify from the
		// reconcile snapshot (their waiter died with the old process).
		const trust = previous === undefined && this.isNewRun(sessionId, task.id) ? "redispatch" : previous === undefined ? "first-sight" : "watched";
		this.classify(task, sessionId, live, result, trust);
	}

	private isChainAncestor(sessionId: string, numericId: number): boolean {
		for (const pending of this.store.load()) {
			if (pending.sessionId !== sessionId) continue;
			if (pending.chainAfter?.includes(numericId)) return true;
		}
		return false;
	}

	private hasDispatchBlob(sessionId: string, numericId: number): boolean {
		const pending = this.blob(numericId);
		return pending?.sessionId === sessionId;
	}

	private isNewRun(sessionId: string, numericId: number): boolean {
		const pending = this.blob(numericId);
		const tombstoned = this.vanishTombstones.get(finishedKey(sessionId, numericId));
		return pending?.sessionId === sessionId && (pending.runSeq ?? 0) > (tombstoned ?? 0);
	}

	/** Whether this terminal may carry the trusted followUp path. The daemon
	 * label is unauthenticated (a same-uid actor can `pueue add` a forged
	 * task), so trust requires our own dispatch blob, a confirmed vanish,
	 * a prior classify in a notifying pass, or a run generation newer than
	 * the vanish tombstone. Everything else degrades to an untrusted note. */
	private terminalTrust(sessionId: string, numericId: number): "trusted" | "untrusted" {
		const key = finishedKey(sessionId, numericId);
		if (this.hasDispatchBlob(sessionId, numericId)) return "trusted";
		if (this.vanishConfirmed.has(key)) return "trusted";
		if (this.classifiedTerminal.has(key)) return "trusted";
		if (this.isNewRun(sessionId, numericId)) return "trusted";
		return "untrusted";
	}

	private classify(task: PueueTask, sessionId: string, live: PueueTask[], result: ObserveResult, trust: "first-sight" | "watched" | "redispatch"): void {
		if (this.isDelivered(sessionId, task.id)) return;
		const meta = taskMetadata(task);
		const silenced = this.isSilent(sessionId, task.id);
		if ((meta.onCompletion === "silent" || meta.onCompletion === "hold") && !silenced) {
			const status = taskState(task);
			if (status.state === "done" && status.result === "success" && !isFailedTask(task)) {
				if (this.readLog) {
					const numericId = task.id;
					const resultName = status.result;
					void this.readLog(numericId, task).then((output) => {
						if (this.closed) return;
						this.stampBlob(numericId, output, resultName);
						reportCapturedLog(this.onLogCaptured, task, output);
					});
				}
			}
			result.silent.push({ task, sessionId });
			return;
		}
		if (meta.onCompletion === "follow-up" && !silenced) {
			const key = finishedKey(sessionId, task.id);
			if (trust !== "first-sight" || this.hasDispatchBlob(sessionId, task.id) || this.vanishConfirmed.has(key) || this.isNewRun(sessionId, task.id)) {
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

	reconcile(tasks: PueueTask[], sessionId: string): ObserveResult {
		const result = emptyObserveResult();
		if (this.closed) return result;
		const byId = new Map(tasks.map((t) => [t.id, t]));
		for (const pending of this.store.load()) {
			if (pending.sessionId !== sessionId) continue;
			const task = byId.get(pending.id);
			if (!task) continue;
			if (isActiveTask(task)) {
				this.observed.set(finishedKey(sessionId, task.id), taskState(task).state);
				// Delayed tasks sit Stashed — a waiter would hang (rc=124).
				// The poll/settle flush delivers them at terminal (same as
				// the dispatch path skipping spawnCompletionWaiter). Old
				// blobs without `delay` keep the old waiter behavior.
				const stillDelayed = taskState(task).state === "stashed" && typeof pending.delay === "string";
				if (!stillDelayed) result.spawnWaiters.push({ sessionId, numericId: task.id });
			} else if (!this.isDelivered(sessionId, task.id)) {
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
		const recordOnly = this.observe(tasks, sessionId, "reconcile", false);
		result.followUp.push(...recordOnly.followUp);
		result.immediate.push(...recordOnly.immediate);
		result.silent.push(...recordOnly.silent);
		result.untrusted.push(...recordOnly.untrusted);
		result.vanish.push(...recordOnly.vanish);
		result.spawnWaiters.push(...recordOnly.spawnWaiters);
		return result;
	}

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
					const meta = taskMetadata(task);
					const status = taskState(task);
					const mergedChain = Array.from(
						new Set([...(pending.chainAfter ?? []), ...(meta.chainAfter ?? [])]),
					).sort((a, b) => a - b);
					this.updateBlob(pending.id, {
						result: status.result ?? pending.result,
						command: pending.command,
						chainAfter: mergedChain,
						completionInstruction: meta.completionInstruction ?? pending.completionInstruction,
						onCompletion: meta.onCompletion ?? pending.onCompletion,
					});
				}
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

	private captureOutput(key: string, task: PueueTask, sessionId: string, live: PueueTask[]): void {
		const readLog = this.readLog;
		if (!readLog || this.closed || this.captures.has(key)) return;
		const token = ++this.captureSeq;
		this.captures.set(key, { token, startedAt: Date.now() });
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
		this.captures.delete(key);
		this.persistOutbox();
	}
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

	isDelivered(sessionId: string | undefined, numericId: number): boolean {
		if (!sessionId) return false;
		if (this.notified.has(finishedKey(sessionId, numericId))) return true;
		const pending = this.blob(numericId);
		return pending?.sessionId === sessionId && pending.deliveredAt !== undefined;
	}

	private markDelivered(sessionId: string | undefined, numericId: number): void {
		if (sessionId) this.notified.add(finishedKey(sessionId, numericId));
	}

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
			this.updateBlob(numericId, { deliveredAt: Date.now() });
			return;
		}
		this.removeBlob(numericId);
	}

	confirmSilent(sessionId: string, numericId: number): void {
		this.markDelivered(sessionId, numericId);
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
		if (sessionId) this.vanishConfirmed.add(finishedKey(sessionId, numericId));
		this.vanishTombstones.set(finishedKey(sessionId, numericId), tombstonedSeq);
		this.persistVanishTombstones(finishedKey(sessionId, numericId));
	}

	vanishTombstonedSeq(sessionId: string, numericId: number): number | undefined {
		return this.vanishTombstones.get(finishedKey(sessionId, numericId));
	}

	private persistVanishTombstones(changedKey?: string): void {
		try {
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
		}
	}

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

	async waitForId(numericId: number): Promise<boolean> {
		if (!this.waitFor) return false;
		try {
			return await this.waitFor(numericId);
		} catch {
			return false;
		}
	}
}
