// task-backend.ts
//
// One TaskBackend interface behind the overlay seam (C2, Q3 + Q7).
// The TaskInspector drove 7 shallow callbacks — closures in index.ts that
// inlined daemon + delivery orchestration (overlay restart re-implemented
// resetForRestart + noteDispatch + waiter + stamp; kill duplicated
// stopTask + markSilent). Now N overlay ops cross one interface,
// implemented once over task-ops + Delivery; the inspector takes
// (theme, done, backend, requestRender). Tests drive the full inspector
// (timer, follow, confirms) with a fake backend — no daemon required.
//
// Depth notes: callers learn TaskBackend. Restart semantics (single vs
// bulk closure), kill-vs-remove selection, clean counting, and chain-input
// shaping stay inside the pi implementation. The fake owns nothing.

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cliError, parseJson, LOG_LINES, SUBAGENT_LOG_LINES, type CliResult } from "./pueue-process.ts";
import { DEEP_READ_LINES } from "../delivery/status-log.ts";
import { stopTask } from "./task-ops.ts";
import { taskMetadata, type CompletionMode } from "../model/task-label.ts";
import { readInboxState, type InboxState } from "../ui/inbox-state.ts";
import {
	isActiveTask,
	isFailedTask,
	isStoppedResult,
	taskState,
	taskSessionIdOf,
	type PueueTask,
} from "../model/task-state.ts";
import { collectDescendants, graphMaxTasks } from "../model/chain-graph.ts";
import type { NoteDispatchEntry } from "../model/dispatch-entry.ts";

export type BulkRestartMode = "failed" | "all";

// chains++ (Step 1): ChainInputSummary + chainInputs op removed with
// chain-inputs.ts. Upstream context is pull-on-demand via the log op.

/** Full 6-op overlay backend (Q3 verdict): list, log, kill, restart,
// bulkRestart, clean. One interface, N overlay ops (leverage); all
// daemon + delivery orchestration lives here (locality). The inspector
// never imports pueue, Delivery, or labels. */
export interface TaskBackend {
	list(): Promise<PueueTask[]>;
	/** Log text for one task. `deep` widens the daemon-side line window
	 * (`LOG_LINES` → `DEEP_READ_LINES`) for the overlay's full-output mode.
	 * It deliberately does NOT map to `pueue log --full`: pueued would then
	 * materialize the whole log as one non-streamable JSON blob. */
	log(task: PueueTask, deep?: boolean): Promise<string>;
	/** Control-inbox state for one task, for the Details pane's Inbox row.
	 * Undefined when the task has no control inbox (a shell task, or a
	 * subagent dispatched before the control channel existed). */
	inbox?(task: PueueTask): InboxState | undefined;
	kill(task: PueueTask, silent: boolean): Promise<void>;
	restart(task: PueueTask): Promise<void>;
	bulkRestart(task: PueueTask, mode: BulkRestartMode): Promise<number[]>;
	clean(successfulOnly: boolean): Promise<number>;
}

/** Restart policy shared by the pi implementation and the fake: which
 * restart entry points the inspector may offer for one task state. */
export function restartOffer(state: string): "none" | "single" {
	return state === "done" ? "single" : "none";
}

/** Portable pueue task-log directory (issue #11). Mirrors the daemon's
 * layout — `$XDG_DATA_HOME/pueue/task_logs`, else
 * `~/.local/share/pueue/task_logs` — with a `BG_TASKS_PUEUE_DIR`
 * override (the extension's existing `BG_TASKS_*` tunable pattern) for
 * profiles and custom `pueue_directory` configs. Pueue writes one
 * `<id>.log` per task and appends output as it streams, so mtime is the
 * last-activity signal (pueue 4.0.4 exposes no per-task updated stamp).
 * Never touches the real dir in tests — callers inject the reader. */
export function pueueLogDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.BG_TASKS_PUEUE_DIR?.trim();
	if (override) return join(override, "task_logs");
	const base = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
	return join(base, "pueue", "task_logs");
}

/** Log-file mtime for one task id, or undefined when absent/unreadable.
 * Sync + best-effort by design: the inspector calls it on Details render
 * (already sync), and any failure degrades to omitting the row — never
 * a throw into the render path. */
export function logMtimeMs(taskId: number, dir: string = pueueLogDir()): number | undefined {
	try {
		const stat = statSync(join(dir, `${taskId}.log`));
		return Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : undefined;
	} catch {
		return undefined;
	}
}

/** In-memory fake backend for inspector tests: scripted tasks + log,
// recorded ops, programmable failures. Drives timer/follow/confirms
// without a daemon. */
export class FakeTaskBackend implements TaskBackend {
	readonly calls: Array<{ op: string; id?: number; silent?: boolean; mode?: BulkRestartMode; successfulOnly?: boolean }> = [];
	failOn: Partial<Record<"list" | "log" | "kill" | "restart" | "bulkRestart" | "clean", string>> = {};
	/** Control-inbox state per task id, for the Details pane's Inbox row.
	 * A task with no entry here has no inbox, so no row is rendered. */
	inboxes: Record<number, InboxState> = {};

	constructor(
		private tasks: PueueTask[] = [],
		private logs: Record<number, string> = {},
	) {}

	setTasks(tasks: PueueTask[]): void {
		this.tasks = tasks;
	}

	/** Mirrors `PiTaskBackend.inbox`. Optional on the interface, so a
	 * backend that cannot answer yields undefined rather than a fake
	 * state the reader would trust. */
	inbox(task: PueueTask): InboxState | undefined {
		return this.inboxes[task.id];
	}

	async list(): Promise<PueueTask[]> {
		if (this.failOn.list) throw new Error(this.failOn.list);
		this.calls.push({ op: "list" });
		return this.tasks.map((t) => ({ ...t }));
	}

	async log(task: PueueTask, _deep = false): Promise<string> {
		if (this.failOn.log) throw new Error(this.failOn.log);
		this.calls.push({ op: "log", id: task.id });
		return this.logs[task.id] ?? "";
	}

	async kill(task: PueueTask, silent: boolean): Promise<void> {
		if (this.failOn.kill) throw new Error(this.failOn.kill);
		this.calls.push({ op: "kill", id: task.id, silent });
	}

	async restart(task: PueueTask): Promise<void> {
		if (this.failOn.restart) throw new Error(this.failOn.restart);
		this.calls.push({ op: "restart", id: task.id });
	}

	async bulkRestart(task: PueueTask, mode: BulkRestartMode): Promise<number[]> {
		if (this.failOn.bulkRestart) throw new Error(this.failOn.bulkRestart);
		this.calls.push({ op: "bulkRestart", id: task.id, mode });
		return [task.id];
	}

	async clean(successfulOnly: boolean): Promise<number> {
		if (this.failOn.clean) throw new Error(this.failOn.clean);
		this.calls.push({ op: "clean", successfulOnly });
		return 0;
	}

}

export type { CompletionMode };

/** Pi implementation over task-ops + Delivery + daemon CLI (Q7 verdict:
 * interface + implementation live in task-backend.ts, not as closures in
 * index.ts). Constructed per `/tasks` open with the session's group
 * wiring; the inspector drives all 7 ops through it. */
export type PiBackendDeps = {
	sessionId: string | undefined;
	groupNames: readonly string[];
	groupName: string;
	listSessionTasks: (sessionId: string | undefined, groupNames: readonly string[]) => Promise<PueueTask[]>;
	markSilent: (sessionId: string, numericId: number) => void;
	resetForRestart: (sessionId: string, numericId: number) => void;
	noteDispatch: (
		sessionId: string | undefined,
		numericId: number,
		entry: NoteDispatchEntry,
	) => void;
	stampCreatedAt: (groupName: string, numericId: number) => void;
	spawnWaiter: (sessionId: string | undefined, numericId: number) => void;
	supersede: (sessionId: string, numericId: number, reason: string) => number;
	sendSupersededNote: (sessionId: string, numericId: number, reason: string, commandPreview: string) => void;
	recreateWorktree?: RestartRecreateHook;
	refreshFooter: () => void;
	blob: (numericId: number) => { sessionId?: string; command?: string; output?: string; result?: string; chainAfter?: number[]; completionInstruction?: string; onCompletion?: CompletionMode; delay?: string; controlInbox?: string } | undefined;
	escapeXml: (value: unknown) => string;
};

/**
 * The `pueue log --lines` window for a task's log.
 *
 * One owner, because the window means different things for the two kinds of
 * log and the difference is not cosmetic:
 *
 * - A SHELL task's log is plain output. Its window is `LOG_LINES`, and the
 *   overlay's `o` widens it to `DEEP_READ_LINES`.
 * - A SUBAGENT's log is a `pi --mode json` event stream, where a complete
 *   tool call is 1.6% of the lines (see `SUBAGENT_LOG_LINES`). A window
 *   sized for plain text is a coin flip on whether the pane has any tool call
 *   to show, so a subagent always gets the wide window — and `o` then shows
 *   MORE of it (every row, and a far larger character budget) rather than
 *   fetching a different slice.
 *
 * `deep` never fetches LESS than the shallow path: a "more" key that quietly
 * narrows the window would be a lie.
 */
export function logLinesFor(task: PueueTask, deep: boolean): number {
	const shallow = taskMetadata(task).subagentAgent ? SUBAGENT_LOG_LINES : LOG_LINES;
	return deep ? Math.max(shallow, DEEP_READ_LINES) : shallow;
}

export class PiTaskBackend implements TaskBackend {
	constructor(
		private readonly deps: PiBackendDeps,
		private readonly pueueLog: (args: string[]) => Promise<CliResult> = (args) =>
			import("./pueue-process.ts").then((m) => m.runPueue(args)),
		private readonly pueueRestart: (args: string[], signal?: AbortSignal) => Promise<CliResult> = (args, signal) =>
			import("./pueue-process.ts").then((m) => m.runPueue(args, signal)),
		private readonly pueueClean: (args: string[]) => Promise<CliResult> = (args) =>
			import("./pueue-process.ts").then((m) => m.runPueue(args)),
	) {}

	async list(): Promise<PueueTask[]> {
		return this.deps.listSessionTasks(this.deps.sessionId, this.deps.groupNames);
	}

	async log(task: PueueTask, deep = false): Promise<string> {
		const lines = logLinesFor(task, deep);
		const result = await this.pueueLog(["log", "--json", "--lines", String(lines), String(task.id)]);
		if (result.code !== 0) throw cliError(result, "pueue log");
		if (!result.stdout.trim()) return "";
		const logs = parseJson<Record<string, { output?: string }>>(result, "pueue log");
		return logs[String(task.id)]?.output || "";
	}

	async kill(task: PueueTask, silent: boolean): Promise<void> {
		const state = taskState(task);
		if (!isActiveTask(task)) return;
		if (silent && this.deps.sessionId) this.deps.markSilent(this.deps.sessionId, task.id);
		const operation = state.state === "queued" || state.state === "stashed" ? "remove" : "kill";
		const result = await stopTask(task.id, state.state, undefined, task.group || this.deps.groupName);
		if (result.code !== 0) throw cliError(result, `pueue ${operation}`);
	}

	/** Control-inbox state for the Details pane.
	 *
	 * The inbox path comes from the delivery blob, which is recorded at
	 * dispatch and purged once the task's run is over — so this answers
	 * "what is queued RIGHT NOW", not "what was ever queued". That is the
	 * live question the pane should answer; the log is the audit trail.
	 *
	 * Best-effort: a blob without an inbox path yields undefined (no row),
	 * and the reader is guarded so a vanished directory cannot throw. */
	inbox(task: PueueTask): InboxState | undefined {
		return readInboxState(this.deps.blob(task.id)?.controlInbox);
	}

	async restart(task: PueueTask): Promise<void> {
		const current = taskState(task);
		// Stopped (killed/removed/cancelled) is restartable: the daemon
		// accepts `restart -i` on any done task and the label (chain
		// edges included) is preserved. Single restart reuses the shared
		// closure (supersede + coalesced note included) — one semantics.
		if (current.state !== "done") return;
		await restartLinks([task], this.deps.sessionId, task.group || this.deps.groupName, task.id, undefined, "all", {
			resetForRestart: (sid, id) => this.deps.resetForRestart(sid, id),
			blobDelay: (id) => this.deps.blob(id)?.delay,
			noteDispatch: (sid, id, entry) => this.deps.noteDispatch(sid, id, entry),
			stampCreatedAt: (group, id) => this.deps.stampCreatedAt(group, id),
			spawnWaiter: (sid, id) => this.deps.spawnWaiter(sid, id),
			supersede: (sid, id, reason) => this.deps.supersede(sid, id, reason),
			sendSupersededNote: (sid, id, reason, preview) => this.deps.sendSupersededNote(sid, id, reason, preview),
			pueueRestart: (args, signal) => this.pueueRestart(args, signal),
			...(this.deps.recreateWorktree ? { recreateWorktree: this.deps.recreateWorktree } : {}),
		});
		this.deps.refreshFooter();
	}

	async bulkRestart(task: PueueTask, mode: BulkRestartMode): Promise<number[]> {
		const live = await this.deps.listSessionTasks(this.deps.sessionId, this.deps.groupNames);
		const restarted = await this.restartClosure(live, task.id, mode);
		this.deps.refreshFooter();
		return restarted;
	}

	async clean(successfulOnly: boolean): Promise<number> {
		const args = successfulOnly
			? ["clean", "--successful-only", "--group", this.deps.groupName]
			: ["clean", "--group", this.deps.groupName];
		const result = await this.pueueClean(args);
		if (result.code !== 0) throw cliError(result, "pueue clean");
		// Finish bookkeeping lives in Delivery: clean() reports how many
		// finished tasks survived, and takes no pre-clean snapshot of its own.
		const after = await this.deps.listSessionTasks(this.deps.sessionId, this.deps.groupNames);
		return after.filter((t) => taskState(t).state === "done").length;
	}

	/** Forward closure restart (upstream-first) for the diamond case. */
	private async restartClosure(live: PueueTask[], rootId: number, mode: BulkRestartMode): Promise<number[]> {
		return restartLinks(live, this.deps.sessionId, this.deps.groupName, rootId, undefined, mode, {
			resetForRestart: (sid, id) => this.deps.resetForRestart(sid, id),
			blobDelay: (id) => this.deps.blob(id)?.delay,
			noteDispatch: (sid, id, entry) => this.deps.noteDispatch(sid, id, entry),
			stampCreatedAt: (group, id) => this.deps.stampCreatedAt(group, id),
			spawnWaiter: (sid, id) => this.deps.spawnWaiter(sid, id),
			supersede: (sid, id, reason) => this.deps.supersede(sid, id, reason),
			sendSupersededNote: (sid, id, reason, preview) => this.deps.sendSupersededNote(sid, id, reason, preview),
			pueueRestart: (args, signal) => this.pueueRestart(args, signal),
			...(this.deps.recreateWorktree ? { recreateWorktree: this.deps.recreateWorktree } : {}),
		});
	}
}



/** Shared restart closure (C2 locality): upstream-first re-run of a root
 * + its downstream closure. Single source of truth for the tool path
 * (index.ts restartClosure) and the overlay path (PiTaskBackend) — both
 * converge here. Each id reuses the single-restart path
 * (label-preserving `-i`, resetForRestart + noteDispatch + stamp +
 * waiter). Mode `failed`: only done failed/FailedDependency links —
 * active/success/stopped skipped. Mode `all`: every done non-stopped
 * link, success included. Reload mid-loop is crash-consistent: re-invoke
 * re-derives the remainder.
 *
 * U7b: recreate hook for `pueue restart -i` on removed worktrees.
 * The daemon re-runs the SAME command + `--working-directory` in place;
 * when terminal rescue already removed that dir, the re-run would spawn
 * with a deleted cwd. The hook runs BEFORE the daemon restart per link:
 * return `{ recreated: true }` after re-adding the tree (caller drops the
 * registry row on settle/terminal as usual), `{ recreated: false }` to
 * skip (non-ephemeral tasks), or `{ recreated: false, error }` to abort
 * the closure loud — never silently run unisolated. Optional so existing
 * callers (tests, older wiring) keep working. */
export type RestartRecreateHook = (
	task: PueueTask,
) => Promise<{ recreated: true } | { recreated: false; error?: string }>;

export type RestartLinkDeps = {
	recreateWorktree?: RestartRecreateHook;
	pueueRestart: (args: string[], signal?: AbortSignal) => Promise<CliResult>;
	blobDelay: (numericId: number) => string | undefined;
	resetForRestart: (sessionId: string, numericId: number) => void;
	noteDispatch: (
		sessionId: string | undefined,
		numericId: number,
		entry: NoteDispatchEntry,
	) => void;
	stampCreatedAt: (groupName: string, numericId: number) => void;
	spawnWaiter: (sessionId: string | undefined, numericId: number) => void;
	supersede: (sessionId: string, numericId: number, reason: string) => number;
	sendSupersededNote: (sessionId: string, numericId: number, reason: string, commandPreview: string) => void;
};

export async function restartLinks(
	tasks: PueueTask[],
	sessionId: string | undefined,
	groupName: string,
	rootId: number,
	signal: AbortSignal | undefined,
	mode: BulkRestartMode = "failed",
	deps: RestartLinkDeps,
): Promise<number[]> {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const readers = {
		scanSession: () => tasks.map((task) => task.id),
		readDeps: (id: number) => {
			const found = byId.get(id);
			if (!found) return undefined;
			if (!sessionId || taskSessionIdOf(found) !== sessionId) return undefined;
			return taskMetadata(found).chainAfter;
		},
	};
	const { ordered } = collectDescendants(rootId, readers, graphMaxTasks());
	const restarted: number[] = [];
	for (const id of [rootId, ...ordered]) {
		const found = byId.get(id);
		if (!found) continue;
		if (!sessionId || taskSessionIdOf(found) !== sessionId) continue;
		const current = taskState(found);
		if (current.state !== "done") continue;
		// `failed` mode: success downstream stays valid until the human
		// asks (re-run-success is single `restart`, never bulk).
		// FailedDependency is a real member of the failed closure — pueue
		// maps it to `Failed(_)`, so isFailedTask already covers it.
		// Stopped links re-run in both modes (daemon accepts `restart -i`
		// on any done task). `all` mode: every done link.
		if (id !== rootId && mode === "failed" && !isFailedTask(found) && !isStoppedResult(current.result)) continue;
		// U7b: recreate-before-restart — a removed ephemeral tree must
		// exist again before the daemon re-runs the same
		// `--working-directory` in place. Hook failure aborts the closure
		// loud (never run unisolated); skip keeps non-ephemeral flow.
		if (deps.recreateWorktree) {
			const recreated = await deps.recreateWorktree(found);
			if (recreated.recreated === false && recreated.error !== undefined) {
				throw new Error(`pueue restart refused: worktree recreate failed for pueue:${id}: ${recreated.error}`);
			}
		}
		const restart = await deps.pueueRestart(["restart", "-i", String(id)], signal);
		if (restart.code !== 0) throw cliError(restart, "pueue restart");
		// Delay must be read BEFORE resetForRestart removes the blob —
		// after the reset blobDelay(id) is always undefined and the
		// re-run would lose --delay (and spawn a hanging waiter).
		const delayPreReset = deps.blobDelay(id);
		// Supersede-instead-of-drop (plan row 7): a queued-but-unflushed
		// note for this id becomes one coalesced note on the new run.
		// File-backed truth still moves via resetForRestart; receipts
		// are trace only.
		const superseded = deps.supersede(sessionId ?? "", id, "restarted");
		deps.resetForRestart(sessionId ?? "", id);
		if (superseded > 0 && sessionId) {
			deps.sendSupersededNote(sessionId, id, "superseded by restart", String(found.command || ""));
		}
		const meta = taskMetadata(found);
		// delayPreReset (read before the reset above): re-stamp it on
		// the fresh blob. A delayed re-run sits Stashed — `pueue wait
		// -q` blocks forever on it (rc=124) — so skip the waiter and
		// let the poll/settle flush deliver, same as the dispatch path.
		const delay = delayPreReset;
		deps.noteDispatch(sessionId, id, {
			group: found.group || groupName,
			onCompletion: meta.onCompletion,
			command: String(found.command || "").slice(0, 200),
			queuedAt: Date.now(),
			chainAfter: meta.chainAfter,
			// chains++: no chainId/isTail carried (compat fields stay on
			// the entry for legacy blob reads).
			completionInstruction: meta.completionInstruction,
			...(typeof meta.subagentAgent === "string" ? { subagentAgent: meta.subagentAgent } : {}),
			...(delay !== undefined ? { delay } : {}),
		});
		deps.stampCreatedAt(found.group || groupName, id);
		if (delay === undefined) deps.spawnWaiter(sessionId, id);
		restarted.push(id);
	}
	return restarted;
}
