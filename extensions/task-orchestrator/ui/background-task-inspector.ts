import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { boundedTail } from "../../lib/output-limits.ts";
import { getPueueBin, spawnFollow } from "../backend/pueue-process.ts";
import {
	isActiveTask,
	isFailedTask,
	isStoppedResult,
	taskState,
	taskTiming,
	type PueueTask,
} from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";

import { POLL_MS } from "../backend/pueue-process.ts";
import { fitBody, fitTaskSummary } from "./overlay-layout.ts";
import { composeFrame, frameTailRows } from "./overlay-frame.ts";
import { findWorktreeRecord } from "./worktree-record.ts";
import { buildDetailsRows, DEEP_OUTPUT_MAX_CHARS } from "./overlay-details.ts";
import type { InboxState } from "./inbox-state.ts";
import { messageBodyRows, messagePaneRows, messageRows, messageSectionRow, type MessageRow, type PeerMessages } from "./message-section.ts";
import { modalIsStale, modalKey, type Modal } from "./overlay-modal.ts";
import { commandFor, statusPresentation, statusText, timeText } from "./task-row-format.ts";
import {
	detailWindow,
	allocateGroupRows,
	GROUP_CHROME_ROWS,
	overlayPlan,
	overlayRowBudget,
	priorityRows,
	SUMMARY_ROWS,
	twoPaneSplit,
} from "./overlay-budget.ts";
// chains++ (Step 1): chain row/grouping helpers no longer imported — the
// overlay renders every task as a flat row with the `after` summary
// suffix (fitTaskSummary). chainAfter edges still drive downstream offer
// + Details "Needed by" via the local helpers below.

// Overlay backend seam (C2, Q7): the 7 shallow callbacks collapsed into
// one TaskBackend interface (see task-backend.ts). The inspector takes
// (theme, done, backend, requestRender) — orchestration (restart/kill/
// clean semantics) lives in the backend implementation, never in
// view-layer closures. Legacy callback types + IsHeldPredicate alias
// deleted (fallow flagged IsHeldPredicate unused-type).
import type { TaskBackend } from "../backend/task-backend.ts";
import type { BulkRestartMode } from "../backend/task-backend.ts";
import { logLinesFor, logMtimeMs } from "../backend/task-backend.ts";

/** Header-hint label for the full-output key. One string for both hint
 * shapes, so the two headers cannot describe the same key differently; it is
 * deliberately short because the two-pane hint row is clipped at the list
 * column's width. */
function outputHint(deep: boolean): string {
	return deep ? "o less" : "o more";
}

function sortTasks(tasks: PueueTask[]): PueueTask[] {
	return [...tasks].sort((left, right) => {
		const leftActive = isActiveTask(left);
		const rightActive = isActiveTask(right);
		if (leftActive !== rightActive) return leftActive ? -1 : 1;
		const leftStatus = taskState(left);
		const rightStatus = taskState(right);
		const leftFailed = isFailedTask(left);
		const rightFailed = isFailedTask(right);
		if (leftFailed !== rightFailed) return leftFailed ? -1 : 1;
		const leftCreated = typeof left.created_at === "string" ? Date.parse(left.created_at) : 0;
		const rightCreated = typeof right.created_at === "string" ? Date.parse(right.created_at) : 0;
		if (leftCreated !== rightCreated) return rightCreated - leftCreated;
		return right.id - left.id;
	});
}


export class TaskInspector implements Component {
	private tasks: PueueTask[] = [];
	private selected = 0;
	/** The Messages pseudo-row sits BELOW every task row, matching where
	 * `buildList` renders it. `selectedTask` returns undefined while it is
	 * focused, which is what keeps the task-only keys (k/r/o/f, Details)
	 * away from it. */
	private messagesFocused = false;
	/** Which message the pane has selected, by `MessageRow.id`. */
	private messageSelectedId: string | undefined;
	/** Scroll offset into the message pane, in rows. */
	private messagesScroll = 0;
	/** Body rows the detail window showed on the last render; the message
	 * pane reads it to keep the selection inside the window. */
	private detailCapacity = 0;
	private expanded = false;
	private output = "";
	// Control-inbox state for the SELECTED task, for the Details pane's
	// `Inbox` row. Refreshed on the same poll tick as the log, so a steer
	// sent while the overlay is open shows up without a manual refresh.
	// Undefined when the task has no inbox, or the inbox has nothing to
	// report — then no row is rendered.
	private inbox: InboxState | undefined;
	// Pre-start reason when the expanded task never ran (queued / stashed /
	// paused): the log call is skipped and Details shows this instead of
	// the ambiguous `No output yet`. Null once the task started.
	private pendingReason: string | null = null;
	private loading = true;
	private busy = false;
	private error: string | undefined;
	private refreshing = false;
	private detailsScroll = 0;
	// Full-output mode (`o` on expanded Details): the pane lifts its display
	// bounds, so a truncated tail can be read in place instead of "more via
	// bg_task status". For a SHELL task it also widens the daemon-side line
	// window (see `logLinesFor`); a subagent's window is already the wide one
	// its event stream needs, so `o` shows MORE of the same window rather
	// than a different slice.
	//
	// It is display state per selected task, not per session, so every path
	// that moves the selection or collapses the pane resets it with the rest
	// of `resetSelection` — an `o` left on would silently make the next
	// task deep too.
	private deep = false;
	// The one armed confirmation, if any. A discriminated union rather than one
	// field per modal: two armed at once was representable before, and the `f`
	// key meant different things depending on check order (see overlay-modal.ts).
	private modal: Modal | null = null;
	// Which operation set `busy`: drives the busy render line so a confirmed
	// restart shows "Restarting task..." instead of "Stopping task...".
	private busyOp: "stop" | "restart" | null = null;

	// Live watch (`f` on expanded running Details): single `pueue follow -l`
	// stream for the selected id. Opt-in only — polling stays the default
	// for all states. Killed on selection change, esc-collpase, errors/exit.
	private followAbort: AbortController | null = null;
	private followTaskId: number | null = null;
	private followBuffer = "";
	private followChunks = 0;
	private following = false;
	private readonly timer: ReturnType<typeof setInterval>;
	// Log-mtime cache (OCR perf): populated on the refresh() poll tick
	// for active tasks, read by render(). Keeps the sync statSync off
	// the per-redraw path — render never calls the activityMtime seam.
	private readonly activityMtimeCache = new Map<number, number | undefined>();
	// Clock injection for deterministic golden-frame tests: when set, timeText
	// and formatDuration use this instead of real now.
	private readonly nowIso?: string;
	private readonly peerMessages: () => PeerMessages;

	constructor(
		private readonly theme: Theme,
		private readonly done: () => void,
		private readonly backend: TaskBackend,
		private readonly requestRender: () => void,
		private readonly activityMtime: (taskId: number) => number | undefined = logMtimeMs,
		// Rows the host will composite (pi-tui's `maxHeight: "80%"`). Read per
		// render, never captured: the terminal can be resized while the
		// overlay is open. Default keeps direct construction in tests working
		// at a realistic 40-row terminal.
		private readonly terminalRows: () => number = () => 40,
		options?: { nowIso?: string; peerMessages?: () => PeerMessages },
	) {
		this.nowIso = options?.nowIso;
		this.peerMessages = options?.peerMessages ?? (() => ({}));
		this.timer = setInterval(() => void this.refresh(), POLL_MS);
		void this.refresh();
	}

	finishedCount(successfulOnly: boolean): number {
		return this.tasks.filter((t) => {
			const s = taskState(t);
			if (s.state !== 'done') return false;
			if (successfulOnly) return s.result === 'success' && !isStoppedResult(s.result);
			return true;
		}).length;
	}

	/** Run an op under the busy guard with the shared settle/reset tail:
	 * stopFollow + collapse + clear selection state + refresh, error
	 * into the overlay error line, busy reset + render always. */
	private async runOp(op: "stop" | "restart" | null, run: () => Promise<unknown>, after?: () => void): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.busyOp = op;
		this.requestRender();
		try {
			await run();
			this.stopFollow();
			this.expanded = false;
			this.output = '';
			this.detailsScroll = 0;
			this.deep = false;
			after?.();
			await this.refresh();
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
			this.requestRender();
		} finally {
			this.busy = false;
			this.busyOp = null;
			this.requestRender();
		}
	}

	private async clearConfirmed(successfulOnly: boolean): Promise<void> {
		if (this.busy) return;
		this.modal = null;
		await this.runOp(null, () => this.backend.clean(successfulOnly), () => { this.selected = 0; });
	}

	// Host-invoked: pi-tui `Component.handleInput?`, called when the overlay has
	// focus — no production caller by design, since deleting this kills keyboard
	// input. The overlay-fit tests drive it through Enter/Esc.
	handleInput(data: string): void {
		// An armed confirmation owns the keyboard: one modal, resolved by the
		// pure `modalKey` table rather than by the order of these checks.
		if (this.modal !== null) {
			const intent = modalKey(this.modal, data);
			switch (intent.type) {
				case "cancel":
					this.modal = null;
					this.requestRender();
					return;
				case "clear":
					this.modal = null;
					void this.clearConfirmed(intent.successfulOnly);
					return;
				case "stop":
					this.modal = null;
					void this.killConfirmed(intent.taskId, intent.silent);
					return;
				case "restart":
					this.modal = null;
					void this.restartConfirmed(intent.taskId, intent.bulk);
					return;
				case "swallow":
					// The modal keeps the keystroke; nothing falls through.
					return;
			}
		}
		if (matchesKey(data, "escape")) {
			if (this.expanded) {
				this.stopFollow();
				this.expanded = false;
				this.output = "";
				this.detailsScroll = 0;
				this.messagesScroll = 0;
				this.deep = false;
				this.requestRender();
				return;
			}
			this.done();
			return;
		}
		if (this.messagesFocused && this.expanded) {
			// The message pane owns the keyboard while it is open: w/s move
			// the selection through the merged in/out list, and the body pane
			// shows the selected message. Task keys (k/r/o/f, tab groups)
			// stay out of the way until the pane closes.
			const rows = messageRows(this.peerMessages());
			if (rows.length > 0) {
				const delta = matchesKey(data, "up") || data === "w" || data === "W" ? -1
					: matchesKey(data, "down") || data === "s" || data === "S" ? 1 : 0;
				if (delta !== 0) {
					const at = rows.findIndex((row) => row.id === this.messageSelectedId);
					const next = Math.min(Math.max(0, (at < 0 ? 0 : at) + delta), rows.length - 1);
					this.messageSelectedId = rows[next]!.id;
					// Keep the selected row inside the pane window instead of
					// jumping back to the top on every move. The pane body is
					// the message list followed by the selected body, so the
					// selected list row sits at body index `next`.
					const capacity = this.detailCapacity;
					if (capacity > 0) {
						if (next < this.messagesScroll) this.messagesScroll = next;
						else if (next >= this.messagesScroll + capacity) {
							this.messagesScroll = next - capacity + 1;
						}
					}
					this.requestRender();
				}
				// The pane owns the keyboard, so it needs the same scroll keys
				// the Details body has - without them a long history or body
				// is unreachable once the list fills the window.
				if (matchesKey(data, "pageUp")) {
					this.messagesScroll = Math.max(0, this.messagesScroll - 8);
					this.requestRender();
					return;
				}
				if (matchesKey(data, "pageDown")) {
					this.messagesScroll += 8;
					this.requestRender();
					return;
				}
				if (matchesKey(data, "home")) {
					this.messagesScroll = 0;
					this.requestRender();
					return;
				}
				if (matchesKey(data, "end")) {
					this.messagesScroll = Number.MAX_SAFE_INTEGER;
					this.requestRender();
					return;
				}
				return;
			}
		}
		if (this.expanded) {
			if (matchesKey(data, "up") || data === "w" || data === "W") {
				this.detailsScroll = Math.max(0, this.detailsScroll - 1);
				this.requestRender();
				return;
			}
			if (matchesKey(data, "down") || data === "s" || data === "S") {
				this.detailsScroll++;
				this.requestRender();
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.detailsScroll = Math.max(0, this.detailsScroll - 8);
				this.requestRender();
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.detailsScroll += 8;
				this.requestRender();
				return;
			}
			if (matchesKey(data, "home")) {
				this.detailsScroll = 0;
				this.requestRender();
				return;
			}
			if (matchesKey(data, "end")) {
				this.detailsScroll = Number.MAX_SAFE_INTEGER;
				this.requestRender();
				return;
			}
			if (matchesKey(data, "left") || data === "a" || data === "A") {
				if (this.stepChain(-1)) return;
				this.stepExpanded(-1);
				return;
			}
			if (matchesKey(data, "right") || data === "d" || data === "D") {
				if (this.stepChain(1)) return;
				this.stepExpanded(1);
				return;
			}
		} else {
			if (matchesKey(data, "up") || data === "w" || data === "W") {
				this.moveSelection(-1);
				return;
			}
			if (matchesKey(data, "down") || data === "s" || data === "S") {
				this.moveSelection(1);
				return;
			}
		}
		if (matchesKey(data, "tab")) {
			this.cycleGroup(1);
			return;
		}
		if (data === "[" || data === "]") {
			this.cycleGroup(data === "]" ? 1 : -1);
			return;
		}
		if (matchesKey(data, "return")) {
			if (this.messagesFocused) {
				// Enter on the Messages row opens/closes its pane. The task
				// Details path (toggleDetails) early-returns on a null
				// selectedTask, so the messages row needs its own toggle.
				this.expanded = !this.expanded;
				this.messagesScroll = 0;
				if (!this.expanded) this.messageSelectedId = undefined;
				this.requestRender();
				return;
			}
			void this.toggleDetails();
			return;
		}
		// While the Messages row is focused, task actions (stop/restart/clear/
		// deep output) have no task to act on; swallow them rather than letting
		// a modal arm against an undefined selection.
		if (this.messagesFocused) return;
		// `k` arms stop confirm (clean cut from `s`; `s` is ↓ now).
		if (data === "k" || data === "K") {
			this.armStopConfirm();
			return;
		}
		if (data === "r" || data === "R") {
			// One entry: `R` lands in the same modal (muscle memory).
			this.armRestartConfirm();
			return;
		}
		if (data === "c" || data === "C") {
			if (!this.busy && this.finishedCount(false) > 0) {
				this.modal = { kind: "clear" };
				this.requestRender();
			}
			return;
		}
		// Full output: `o` on expanded Details only. The fetch is awaited like
		// Enter's, so the pane shows the wider window rather than a stale tail
		// under a promising label. Off is free: it falls back to the
		// already-fetched `output`, so no second round trip.
		if (data === "o" || data === "O") {
			if (!this.expanded || this.busy) return;
			if (this.deep) {
				this.deep = false;
				this.requestRender();
				return;
			}
			this.deep = true;
			this.detailsScroll = 0;
			// Live watch and the deep fetch are two different windows: the follow
			// stream is seeded with its own line count and every chunk REPLACES
			// `output`, so leaving it running would overwrite the deep fetch with
			// the shallower stream and label the pane "· full" while showing
			// the watch window. The watch wins the key press and is dropped; `f`
			// brings it back, seeded through the same `logLinesFor` rule.
			if (this.following) this.stopFollow();
			this.requestRender();
			const task = this.selectedTask();
			if (!task || TaskInspector.preStartReason(task) !== null) return;
			void this.loadLogInto(task, false);
			return;
		}
		// Live watch: `f` on expanded running Details only. Polling stays
		// the default; `f` is free here (only the clear modal binds `f`).
		if (data === "f" || data === "F") {
			if (this.expanded && !this.busy) {
				if (this.following) this.stopFollow();
				else this.startFollow();
			}
			return;
		}
	}

	/** Pre-start state? queued / stashed never ran — no log exists.
	 * Paused counts only when it never started: a paused task that ran
	 * already accumulated output, which the log call must still load
	 * (OCR medium — paused-hides-output). */
	private static preStartReason(task: PueueTask): string | null {
		const state = taskState(task).state;
		if (state === "queued") {
			const deps = taskMetadata(task).chainAfter ?? [];
			if (deps.length > 0) return `Queued — waiting on ${deps.map((id) => `#${id}`).join(", ")}`;
			return "Queued — waiting for a slot";
		}
		if (state === "stashed") {
			// A delayed stash's trigger time is the `Starts` field in Details;
			// this line only explains why no output exists yet. A plain
			// `--stashed` hold keeps its actionable "no timer" cue.
			return taskTiming(task).scheduledAt ? "not started yet" : "no timer — start it manually";
		}
		if (state === "paused" && !taskTiming(task).startedAt) return "Paused — not started yet";
		return null;
	}

	private async loadLogForSelected(): Promise<void> {
		const task = this.selectedTask();
		if (!task) return;
		const preStart = TaskInspector.preStartReason(task);
		if (preStart !== null) {
			this.output = "";
			this.pendingReason = preStart;
			this.error = undefined;
			this.loading = false;
			this.detailsScroll = 0;
			this.requestRender();
			return;
		}
		this.pendingReason = null;
		await this.loadLogInto(task, true);
	}

	// chains++ (Step 1): no chain partition — flat visual order: Agents
	// first, then Background tasks. Selection is an index into this order,
	// not into the sorted flat list, so up/down never jumps unexpectedly.
	// chainAfter edges still show per-row (fitTaskSummary `after` suffix)
	// and drive downstream offer + Details "Needed by" below.
	private orderedTasks(): PueueTask[] {
		const localAgents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent);
		const shellTasks = this.tasks.filter((t) => !taskMetadata(t).subagentAgent);
		return [...localAgents, ...shellTasks];
	}
	private groupOf(task: PueueTask | undefined): 0 | 1 {
		// 0 = agents, 1 = shell (tab order).
		if (!task) return 1;
		return taskMetadata(task).subagentAgent ? 0 : 1;
	}

	private selectedTask(): PueueTask | undefined {
		return this.messagesFocused ? undefined : this.orderedTasks()[this.selected];
	}

	/** Shared selection reset: confirm cleared, follow killed, output
	 * cleared, scroll home. `collapse` additionally closes Details. */
	private resetSelection(collapse: boolean): void {
		this.modal = null;
		this.stopFollow();
		if (collapse) this.expanded = false;
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
		this.deep = false;
		// The inbox is selection-scoped state, exactly like the log: keeping
		// it would show one task's queued steers under another task's header.
		this.inbox = undefined;
	}

	private moveSelection(delta: number): void {
		const ordered = this.orderedTasks();
		// The Messages row only exists while there are messages to show; a
		// focused row that stopped rendering would swallow the cursor.
		const hasMessages = messageRows(this.peerMessages()).length > 0;
		if (this.messagesFocused && !hasMessages) {
			this.messagesFocused = false;
			this.expanded = false;
		}
		const rows = ordered.length + (hasMessages ? 1 : 0); // +1: the Messages row below them
		if (rows === 0) return;
		// Messages renders below the task list (see buildList), so it is the
		// LAST row, not the first: navigation follows the visible order.
		const messagesIndex = ordered.length;
		const at = this.messagesFocused ? messagesIndex : this.selected;
		const next = Math.min(Math.max(0, at + delta), rows - 1);
		// Leaving the Messages row collapses its pane: `expanded` now belongs
		// to the task the cursor lands on, and a stale message pane would
		// render under that task's header.
		if (this.messagesFocused && next !== messagesIndex) this.expanded = false;
		this.messagesFocused = hasMessages && next === messagesIndex;
		this.selected = Math.max(0, Math.min(next, ordered.length - 1));
		this.resetSelection(true);
		this.requestRender();
	}

	/** Dependency walk for expanded Details (`←→`/`a`/`d` on a row with
	 * `after` deps): `→` next downstream (smallest id waiting on me),
	 * `←` first upstream dep. Returns true when a dependency step ran;
	 * rows without deps return false so the caller falls back to the
	 * visual-order move. chains++: walks chainAfter edges directly (no
	 * grouping); membership gating replaced by "has any edge". */
	private stepChain(dir: 1 | -1): boolean {
		const task = this.selectedTask();
		if (!task) return false;
		const depsOf = (id: number): number[] => {
			const found = this.tasks.find((t) => t.id === id);
			return taskMetadata(found ?? task).chainAfter ?? [];
		};
		let targetId: number | undefined;
		if (dir === 1) {
			targetId = this.tasks
				.filter((t) => (taskMetadata(t).chainAfter ?? []).includes(task.id))
				.map((t) => t.id)
				.sort((a, b) => a - b)[0];
		} else targetId = depsOf(task.id)[0];
		if (targetId === undefined) return false;
		const ordered = this.orderedTasks();
		const idx = ordered.findIndex((t) => t.id === targetId);
		if (idx < 0) return false;
		this.stepTo(idx);
		return true;
	}

	/** Step to an already-resolved index (chain walk lands here too). */
	private stepTo(idx: number): void {
		this.selected = idx;
		this.messagesFocused = false;
		this.resetSelection(false);
		this.loading = true;
		this.requestRender();
		void this.loadLogForSelected();
	}

	private stepExpanded(delta: number): void {
		const ordered = this.orderedTasks();
		if (ordered.length === 0) return;
		this.stepTo(Math.min(Math.max(0, this.selected + delta), ordered.length - 1));
	}

	private jumpToGroup(group: 0 | 1): void {
		const ordered = this.orderedTasks();
		const idx = ordered.findIndex((t) => this.groupOf(t) === group);
		if (idx < 0) return;
		this.selected = idx;
		this.messagesFocused = false;
		this.modal = null;
		this.stopFollow();
		this.expanded = false;
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
		this.deep = false;
		this.inbox = undefined;
		this.requestRender();
	}

	private cycleGroup(dir: 1 | -1): void {
		const ordered = this.orderedTasks();
		if (ordered.length === 0) return;
		const currentGroup = this.groupOf(this.selectedTask());
		const groups = [0, 1].filter((g) => ordered.some((t) => this.groupOf(t) === (g as 0 | 1))) as Array<0 | 1>;
		if (groups.length === 0) return;
		const pos = Math.max(0, groups.indexOf(currentGroup));
		const next = groups[(pos + dir + groups.length) % groups.length]!;
		this.jumpToGroup(next);
	}

	private async refresh(): Promise<void> {
		if (this.refreshing) return;
		this.refreshing = true;
		const selectedId = this.selectedTask()?.id;
		try {
			const tasks = sortTasks(await this.backend.list());
			this.tasks = tasks;
			const ordered = this.orderedTasks();
			if (selectedId !== undefined) {
				const nextIndex = ordered.findIndex((task) => task.id === selectedId);
				this.selected = nextIndex >= 0 ? nextIndex : Math.min(this.selected, Math.max(0, ordered.length - 1));
				if (nextIndex < 0) {
					// The selected task vanished (cleared, or another session's
					// cleanup took it). The index now points at a DIFFERENT task,
					// so every piece of selection-scoped state belongs to a task
					// that is gone: keeping it would show the dead task's log — and
					// its deep mode — under the new task's header.
					this.output = "";
					this.pendingReason = null;
					this.detailsScroll = 0;
					this.deep = false;
					this.inbox = undefined;
				}
				// Selection moved under an live follow stream (task
				// vanished or index shifted): kill the stale stream so
				// old-task output never renders under the new task
				// (OCR medium). The expanded branch below reloads.
				if (this.following && this.selectedTask()?.id !== this.followTaskId) this.stopFollow();
			} else {
				this.selected = Math.min(this.selected, Math.max(0, ordered.length - 1));
			}
			this.error = undefined;
			// Refresh the log-mtime cache for active tasks on this poll
			// tick (same seam the render path used to call per redraw).
			// Best-effort per task: a throwing reader degrades to an
			// undefined entry (row omitted), never a broken refresh.
			for (const task of tasks) {
				const state = taskState(task).state;
				if (state !== "running" && state !== "paused") {
					this.activityMtimeCache.delete(task.id);
					continue;
				}
				try {
					this.activityMtimeCache.set(task.id, this.activityMtime(task.id));
				} catch {
					this.activityMtimeCache.set(task.id, undefined);
				}
			}
			// A confirm must not outlive the state that justified it.
			// `modalIsStale` owns that rule; this poll merely applies it.
			if (this.modal !== null) {
				const live = this.modal;
				const stale = modalIsStale(
					live,
					(id) => tasks.find((t) => t.id === id),
					(t: PueueTask) => isActiveTask(t),
					(t: PueueTask) => taskState(t).state === "done",
				);
				if (stale) this.modal = null;
				// Recompute the bulk offer on fresh poll data: downstream may have
				// healed or failed since arming.
				else if (live.kind === "restart" && live.bulkOffer !== null) {
					this.modal = { kind: "restart", taskId: live.taskId, bulkOffer: this.downstreamOffer(live.taskId) };
				}
			}
			// The inbox is read on every poll tick, next to the log, because
			// both answer the same question ("what is this task doing right
			// now?") and both must refresh together. It is OUTSIDE the
			// expanded gate: the row belongs to the selected task, and
			// selection is known whether or not the pane is open.
			//
			// Best-effort: a backend without the optional `inbox` accessor, or
			// a throw, leaves the row absent rather than breaking the pane.
			const inboxTarget = this.selectedTask();
			if (inboxTarget) {
				try {
					this.inbox = this.backend.inbox?.(inboxTarget);
				} catch {
					this.inbox = undefined;
				}
			}
			if (this.expanded && this.selectedTask() && !this.following) {
				const current = this.selectedTask()!;
				const preStart = TaskInspector.preStartReason(current);
				if (preStart !== null) {
					// Pre-start: skip the daemon call (no log exists) and
					// keep the honest pending copy across poll ticks.
					// Invalidate in-flight loads so a stale response
					// cannot overwrite this copy (same token as
					// loadLogInto — one guard, both paths).
					this.logRequest++;
					this.output = "";
					this.pendingReason = preStart;
				} else {
					this.pendingReason = null;
					// Awaited inline (not loadLogInto): the poll tick
					// owns the refresh cycle and must settle loading
					// in its own finally. Same request token +
					// selection guard.
					const request = ++this.logRequest;
					const taskId = current.id;
					const deep = this.deep;
					try {
						const output = await this.backend.log(current, deep);
						if (request === this.logRequest && deep === this.deep && this.expanded && this.selectedTask()?.id === taskId) {
							this.output = output;
						}
					} catch (error) {
						if (request === this.logRequest && deep === this.deep && this.expanded && this.selectedTask()?.id === taskId) {
							this.error = error instanceof Error ? error.message : String(error);
						}
					}
				}
			}
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		} finally {
			this.loading = false;
			this.refreshing = false;
			this.requestRender();
		}
	}

	/** Live watch: stream `pueue follow -l` for the expanded running task.
	 * Opt-in only — polling stays the default. Killed on selection change,
	 * collapse, overlay close, errors, and non-running states (follow exits
	 * or errors there; the poll path re-renders with the stale-free tail).
	 */
	private startFollow(): void {
		const task = this.selectedTask();
		if (!task || !getPueueBin()) {
			this.error = "pueue executable was not found.";
			this.requestRender();
			return;
		}
		if (taskState(task).state !== "running") return;
		this.stopFollow();
		this.followTaskId = task.id;
		this.followBuffer = "";
		this.followChunks = 0;
		this.following = true;
		this.detailsScroll = Number.MAX_SAFE_INTEGER;
		this.requestRender();
		const abort = new AbortController();
		this.followAbort = abort;
		try {
			// The stream's initial window follows the CURRENT MODE and the task
			// kind, through the same rule the fetch uses: a deep pane watching
			// live must show at least what the deep fetch showed, or the "· full"
			// label would promise more than the stream carries; and a subagent
			// needs the wide window even shallow, because its tool calls are
			// 1.6% of the stream's lines.
			//
			// The floor is the watch's own 50-line seed: the live view has always
			// opened with that much history, and a mode switch must not quietly
			// narrow it.
			const handle = spawnFollow(task.id, Math.max(50, logLinesFor(task, this.deep)), (chunk) => {
				if (abort.signal.aborted) return;
			if (this.followTaskId !== task.id) return; // stale stream
				this.followChunks++;
				// The live buffer carries the SAME bound the pane will display:
				// capping it at the shallow 4k would leave `o` empty in live mode,
				// because the bytes the wider window needs are already dropped. The
				// pane's own bound only truncates, never widens, so a deep buffer
				// stays honest in the default view.
				// The TAIL is kept: a follow chunk is the newest output, and the
				// buffer is bounded, so a head-keeping cut would throw away the
				// very bytes the chunk just delivered.
				this.followBuffer = boundedTail(this.followBuffer + chunk, this.deep ? DEEP_OUTPUT_MAX_CHARS : 4_000, "follow stream");
				this.output = this.followBuffer;
				this.loading = false;
				this.detailsScroll = Number.MAX_SAFE_INTEGER;
				// Throttle: re-render at most every 10th chunk on a burst
				// (sync render() cannot keep up with 100 lines/s raw).
				if (this.followChunks % 10 === 1) this.requestRender();
			}, abort.signal);
			void handle.done.then(() => {
				if (abort.signal.aborted) return;
				if (this.followTaskId !== task.id) return;
				this.stopFollow(); // error/exit → fall back to poll
				void this.loadLogForSelected();
			});
		} catch (error) {
			this.stopFollow();
			this.error = error instanceof Error ? error.message : String(error);
			this.requestRender();
		}
	}

	private stopFollow(): void {
		this.followAbort?.abort();
		this.followAbort = null;
		this.followTaskId = null;
		this.following = false;
		this.followChunks = 0;
	}

	private async toggleDetails(): Promise<void> {
		const task = this.selectedTask();
		if (!task || this.busy) return;
		this.expanded = !this.expanded;
		this.stopFollow();
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
		this.deep = false;
		if (!this.expanded) {
			this.requestRender();
			return;
		}
		const preStart = TaskInspector.preStartReason(task);
		if (preStart !== null) {
			this.pendingReason = preStart;
			this.loading = false;
			this.error = undefined;
			this.requestRender();
			return;
		}
		await this.loadLogInto(task, false);
	}

	/** Request token: guards async log results against selection moves.
	 * Every load captures the token; only the latest load may mutate
	 * overlay state (OCR medium — stale log overwrites new selection). */
	private logRequest = 0;

	/** Shared log-load tail: fetch via the backend, error into the
	 * overlay line, settle loading + scroll + render identically.
	 * Stale results (selection moved or Details collapsed mid-await)
	 * are dropped, never written into the new selection's view. */
	private async loadLogInto(task: PueueTask, resetScroll: boolean): Promise<void> {
		const request = ++this.logRequest;
		const taskId = task.id;
		// The MODE is part of what a result means: a deep window that lands
		// after the user pressed `o` again would put the wider output under
		// the shallow label. A result fetched in the other mode is stale, so
		// it is dropped — the pane keeps the window it was already showing.
		const deep = this.deep;
		this.loading = true;
		this.requestRender();
		try {
			const output = await this.backend.log(task, deep);
			if (request !== this.logRequest) return;
			if (deep !== this.deep) return;
			if (!this.expanded || this.selectedTask()?.id !== taskId) return;
			this.output = output;
			this.error = undefined;
		} catch (error) {
			if (request !== this.logRequest) return;
			if (deep !== this.deep) return;
			if (!this.expanded || this.selectedTask()?.id !== taskId) return;
			this.error = error instanceof Error ? error.message : String(error);
		} finally {
			if (request !== this.logRequest) return;
			this.loading = false;
			if (resetScroll) this.detailsScroll = 0;
			this.requestRender();
		}
	}

	private armStopConfirm(): void {
		const task = this.selectedTask();
		if (!task || this.busy || !isActiveTask(task)) return;
		this.modal = { kind: "stop", taskId: task.id };
		this.requestRender();
	}


	private armRestartConfirm(): void {
		const task = this.selectedTask();
		if (!task || this.busy) return;
		const state = taskState(task);
		// Stopped (killed/removed/cancelled) is restartable: the daemon
		// accepts `restart -i` on any done task and the label (chain
		// edges included) is preserved — killing a root no longer
		// orphans its chain with no recovery path.
		if (state.state !== "done") return;
		// Offer bulk when restartable downstream exists (in-memory scan, no
		// daemon call): otherwise the modal stays single-option, identical to
		// the non-chain case.
		this.modal = { kind: "restart", taskId: task.id, bulkOffer: this.downstreamOffer(task.id) };
		this.requestRender();
	}
	/** Bulk offer for id: `failed` when a failed link sits downstream
	 * (red chain — the must-exist case), else `all` when any
	 * restartable (done, incl. stopped) link sits downstream (green
	 * re-run). Null when nothing downstream is restartable.
	 * Stopped counts as restartable here (re-runnable), though never
	 * as failed (failure semantics stay in isFailedTask). */
	private downstreamOffer(id: number): BulkRestartMode | null {
		// chains++: downstream = reverse chainAfter scan over session
		// tasks (local helper — overlay-layout chain fns no longer
		// imported). BFS from id through links gated on it.
		const depsOf = (t: PueueTask): number[] => taskMetadata(t).chainAfter ?? [];
		const byId = new Map(this.tasks.map((t) => [t.id, t]));
		const seen = new Set<number>([id]);
		const downs = (cur: number): number[] =>
			this.tasks.filter((t) => depsOf(t).includes(cur)).map((t) => t.id).sort((a, b) => a - b);
		const queue = downs(id);
		let sawRestartable = false;
		while (queue.length > 0) {
			const cur = queue.shift()!;
			if (seen.has(cur)) continue;
			seen.add(cur);
			const found = byId.get(cur);
			if (found) {
				const st = taskState(found);
				if (st.state === "done") {
					if (isFailedTask(found)) return "failed";
					sawRestartable = true;
				}
			}
			queue.push(...downs(cur));
		}
		return sawRestartable ? "all" : null;
	}

	private async restartConfirmed(taskId: number, bulkMode: BulkRestartMode | undefined): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy) return;
		const state = taskState(task);
		if (state.state !== "done") return;
		const clearModal = () => { this.modal = null; };
		// `bulkMode` arrives from the modal intent, so the mode the user picked is
		// the mode that runs: no second field can disagree with it.
		if (bulkMode !== undefined) await this.runOp("restart", () => this.backend.bulkRestart(task, bulkMode), clearModal);
		else await this.runOp("restart", () => this.backend.restart(task), clearModal);
	}

	/** The prompt line for the armed modal. Extracted from `render` so the
	 * banner text and the keys `modalKey` accepts are read together: the hint
	 * names exactly the keys that resolve to a non-`swallow` intent. */
	private modalBanner(modal: Modal, theme: Theme): string {
		const hint = (value: string) => theme.fg("dim", value);
		if (modal.kind === "clear") {
			// The prompt names BOTH scopes with their own counts. A single total
			// misdescribed the `f` action whenever failures or stopped tasks were
			// present, so a user could confirm a scope they had not read.
			const all = this.finishedCount(false);
			const successful = this.finishedCount(true);
			return ` ${theme.fg("warning", theme.bold(`Clear finished? `))}`
				+ hint(`c = all ${all} · f = successful only ${successful} · esc = cancel`);
		}
		if (modal.kind === "stop") {
			return ` ${theme.fg("warning", theme.bold(`Stop #${modal.taskId}? `))}` + hint("k/y = stop · x = silent kill · esc = cancel");
		}
		const target = this.tasks.find((t) => t.id === modal.taskId);
		const failed = target ? isFailedTask(target) : true;
		const stopped = target ? isStoppedResult(taskState(target).result) : false;
		const offer = modal.bulkOffer;
		const offerBulk = offer !== null;
		const downCount = offerBulk && target
			? this.tasks.filter((t) => (taskMetadata(t).chainAfter ?? []).includes(target.id)).length
			: 0;
		const bulkCopy = offer === "failed"
			? " + failed downstream (upstream-first)"
			: offer === "all"
			? ` + downstream (${downCount} link${downCount === 1 ? "" : "s"}, logs overwritten)`
			: "";
		const title = stopped
			? `Re-run stopped #${modal.taskId}${bulkCopy}? `
			: failed
			? `Restart #${modal.taskId}${bulkCopy}? `
			: `Re-run successful #${modal.taskId}${bulkCopy}? `;
		return ` ${theme.fg("warning", theme.bold(title))}` +
			hint(offerBulk ? "r/y = single · b = + downstream · esc = cancel" : "r/y = restart (log overwritten) · esc = cancel");
	}

		private async killConfirmed(taskId: number, silent: boolean): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy || !isActiveTask(task)) return;
		await this.runOp("stop", () => this.backend.kill(task, silent), () => { this.modal = null; });
	}

	render(width: number): string[] {
		const theme = this.theme;
		// No width cap: overlayOptions carries width "90%" (minWidth 50)
		// and pi-tui composites using the RESERVED width, padding every
		// short line out to it — so a self-imposed cap below the reserved
		// width renders as an unstyled gutter between the drawn box and
		// the overlay edge (2026-10-05 screenshot: blue border floating in
		// black). Draw the full reserved width instead; long rows are
		// already truncated by the fitRow/fitField/fitBody seam. The
		// max(50) floor matches minWidth.
		const outerWidth = Math.max(50, width);
		const innerWidth = outerWidth - 2;
		const rightPadding = 1;
		const contentWidth = innerWidth - rightPadding;
		const metrics = {
			visibleWidth,
			truncate: (value: string, width: number, ellipsis: string) => truncateToWidth(value, width, ellipsis),
			wrap: (value: string, width: number) => wrapTextWithAnsi(value, width),
		};
		const count = this.tasks.length;
		const hasAgents = this.tasks.some((t) => !!taskMetadata(t).subagentAgent);
		const hasShell = this.tasks.some((t) => !taskMetadata(t).subagentAgent);
		const groupHint = hasAgents && hasShell ? " · tab switch group" : "";
		// Contextual hints: `r` only names restart when the selection is
		// actually restartable (any done state, incl. stopped — the daemon
		// accepts `restart -i` on all of them) — otherwise the static
		// label lies on running tasks while `armRestartConfirm` no-ops.
		const hintSel = this.messagesFocused ? undefined : this.orderedTasks()[this.selected];
		const hintState = hintSel ? taskState(hintSel) : undefined;
		const hintCanStop = !!hintSel && isActiveTask(hintSel);
		const hintCanRestart = !!hintSel && !!hintState && hintState.state === "done";
		const hintCanWatch = !!hintSel && !!hintState && hintState.state === "running";
		const hintClearable = this.finishedCount(false) > 0;
		const hintHasEdge = !!hintSel && (((taskMetadata(hintSel).chainAfter ?? []).length > 0) || this.tasks.some((t) => (taskMetadata(t).chainAfter ?? []).includes(hintSel.id)));

		// ── Geometry ────────────────────────────────────────────────────
		// pi-tui hard-slices render()'s tail past `maxHeight` with no marker,
		// so every row emitted here must fit the budget or it becomes
		// unreachable by any key. Wide terminals put the list and Details
		// side by side: they divide columns, not rows, so a full-concurrency
		// burst cannot squeeze Details out. Narrow terminals stack them and
		// divide the rows instead.
		const budget = overlayRowBudget(this.terminalRows());
		const ordered = this.orderedTasks();
		const selectedTask = this.messagesFocused ? undefined : ordered[this.selected];
		const hasDetails = this.expanded && !!selectedTask;
		const hasMessages = this.expanded && this.messagesFocused;
		const detailOpen = hasDetails || hasMessages;
		// The pane split is a function of BOTH width and whether Details is open.
		// Keying it on width alone drew the divider on a collapsed list, leaving
		// an empty right half and stealing most of the list's columns.
		const pane = detailOpen ? twoPaneSplit(contentWidth) : null;
		const listWidth = pane ? pane.list : contentWidth;
		const detailWidth = pane ? pane.details : contentWidth;
		const listHint = `w/s move · Enter details${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintClearable ? " · c clear" : ""}${groupHint} · Esc close`;
		const detailsHint = this.following
			? "LIVE watch · Esc stops watch · k stop · f stop watching"
			: `w/s scroll · a/d ${hintHasEdge ? "walk deps" : "switch task"} · ${outputHint(this.deep)} · Enter collapse · Esc collapse${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintCanWatch ? " · f watch live" : ""}`;
		// Two-pane keeps both surfaces live at once, so the header describes
		// both; every other shape describes whichever single surface is up.
		// `o` sits third and stays terse: this hint renders in the LIST pane's
		// header, the narrow half of a two-pane frame, and everything past its
		// width is clipped. A longer label here pushed `a/d switch task` off the
		// row entirely, and a key the user cannot see is a key that does not
		// exist. Which output mode is ACTIVE is stated by the section label in
		// the pane itself, so the hint only has to name the key.
		const paneHint = [
			"Esc collapse",
			`w/s ${this.expanded ? "scroll" : "move"}`,
			outputHint(this.deep),
			`a/d ${hintHasEdge ? "walk deps" : "switch task"}`,
			...(hintCanStop ? ["k stop"] : []),
			...(hintCanRestart ? ["r restart"] : []),
			...(hintCanWatch ? ["f watch"] : []),
		].join(" · ");
		const headerHint = pane
			? paneHint
			: this.expanded ? detailsHint : listHint;

		// ── Tail: error banner, inline confirm, busy line ────────────────
		// Banners sit outside both panes, so they span the full inner width; the
		// composer's `frameTailRows` owns that padding.
		const tail: string[] = [];
		const tailRow = (value: string): string => frameTailRows([value], theme, metrics, innerWidth, rightPadding)[0]!;
		// A backend error is arbitrary text (a daemon dump can be dozens of
		// lines), so it cannot be appended unbounded: it would push the frame
		// past the budget and pi-tui would clip the bottom of the overlay.
		const errorLines = this.error ? fitBody(this.error, contentWidth, metrics) : [];
		// The tail is sized FIRST: every row it holds is a row the frame emits,
		// and a pending confirmation is the user's outstanding action. The budget
		// module divides the rows and says which of them survive — the view does
		// not restate the arithmetic.
		const plan = overlayPlan(budget, {
			// A confirmation is one row: the question and its keys share it, and
			// the blank above it is a separator that only earns a row when there
			// is content to separate. The busy line is one row too.
			tailRows: this.modal !== null || this.busy ? 1 : 0,
			separator: this.modal !== null,
			errorLines: errorLines.length,
			// The blank rows above and below the content separate the LIST from
			// the frame. A details-only page has no list, so they would be dead
			// space between the page and the frame — and they would cost the
			// page the row that holds the heading that names the task.
			spacers: !hasDetails || pane !== null,
		});
		if (this.error) {
			// Keep the FIRST lines (errors lead with the cause) and mark the cut
			// when the banner had the room for a marker: a count where the cause
			// should be tells the user nothing about what failed.
			for (const line of errorLines.slice(0, plan.error.kept)) {
				tail.push(tailRow(theme.fg("error", line)));
			}
			if (plan.error.marked) {
				const hidden = errorLines.length - plan.error.kept;
				tail.push(tailRow(theme.fg("error", ` … ${hidden} more error line${hidden === 1 ? "" : "s"}`)));
			}
		}
		// One modal, so at most one banner: the union makes "two prompts at once"
		// impossible to render, not merely unlikely.
		if (this.modal !== null) {
			const banner = this.modalBanner(this.modal, theme);
			if (plan.separator > 0) tail.push(tailRow(""));
			tail.push(tailRow(banner));
		} else if (this.busy) tail.push(tailRow(` ${theme.fg("warning", this.busyOp === "restart" ? "Restarting task..." : "Stopping task...")}`));

		// How much of the frame survives on a short terminal, and what is left for
		// content, both come from the budget module (see `overlayPlan` there).
		const contentRowCount = plan.content;
		const showHint = plan.hint;
		const showSpacers = plan.spacers > 0;

		// ── List ────────────────────────────────────────────────────────
		const localAgents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent);
		const shellTasks = this.tasks.filter((t) => !taskMetadata(t).subagentAgent);
		const activeCount = this.tasks.filter(isActiveTask).length;
		const activeAgents = localAgents.filter(isActiveTask).length;
		const activeShell = shellTasks.filter(isActiveTask).length;
		const groups = [
			{ title: "Agents", tasks: localAgents },
			{ title: "Background tasks", tasks: shellTasks },
		].filter((g) => g.tasks.length > 0);
		const summaryRows = activeCount > 0 ? SUMMARY_ROWS : 0;
		// Peer messages are session state.
		const messagesRow = messageSectionRow(this.peerMessages(), listWidth, this.theme);
		// The focused Messages row gets the same `❯` marker task rows use, so
		// the cursor is never on a row that gives no sign of it.
		const messagesLine = messagesRow
			? ` ${this.messagesFocused ? theme.fg("accent", "❯ ") : ""}${messagesRow}`
			: "";
		const renderRow = (task: PueueTask): string => {
			const presentation = statusPresentation(task);
			const pointer = selectedTask?.id === task.id ? theme.fg("accent", "❯") : " ";
			const id = `#${task.id}`.padEnd(5);
			const state = theme.fg(presentation.color, statusText(task).padEnd(13));
			const time = timeText(task, this.nowIso).padEnd(9);
			// 9 = the time-column bound `scheduleCountdown(…, coarse)` keeps;
			// a wider value would silently shift the command column right.
			const prefixVisible = 1 + 1 + 5 + 1 + 13 + 1 + 9 + 1;
			const avail = Math.max(0, listWidth - prefixVisible - 1);
			const deps = taskMetadata(task).chainAfter ?? [];
			// chains++ flat row: no chain glyphs; the fitTaskSummary `after`
			// suffix carries deps.
			const cmd = fitTaskSummary(commandFor(task), deps.length > 0 ? deps : undefined, avail, metrics);
			return ` ${pointer} ${id} ${state} ${time} ${cmd}`;
		};

		/** Compose the list into at most `rows` rows. Titles and blanks are
		 * fixed; the remainder is split between groups, and a truncated group
		 * spends one of its rows on a pager so hiding is never silent. */
		const buildList = (rows: number): string[] => {
			const out: string[] = [];
			if (groups.length === 0) {
				// No tasks at all: the list still has to say whether it is still
				// loading or genuinely empty, or the overlay looks broken. Nothing
				// renders without a row to spend (a short terminal may give the
				// frame and the tail the whole budget).
				if (rows < 1) return out;
				out.push(` ${theme.fg("dim", this.loading ? "Loading tasks..." : "No tasks in the current session.")}`);
				if (messagesLine) out.push(messagesLine);
				return out.slice(0, rows);
			}
			// A budget too small for the summary fence AND a task row must not
			// spend itself on the fence: two rows of "Background / blank" carry no
			// task at all, and the allocator releases a group it cannot give a
			// task row to — leaving the overlay with neither the summary nor a
			// task. The fence only shows when what is left can still render a
			// group title plus a task.
			const fenceRoom = rows - groups.length * GROUP_CHROME_ROWS - (messagesRow ? 1 : 0);
			const showSummary = activeCount > 0 && fenceRoom - SUMMARY_ROWS >= 2;
			const summaryCost = showSummary ? SUMMARY_ROWS : 0;
			if (showSummary) {
				out.push(` ${theme.fg("accent", theme.bold("Background"))} ${theme.fg("dim", `${activeCount} active`)}${activeAgents ? theme.fg("dim", ` · ${activeAgents} agents`) : ""}${activeShell ? theme.fg("dim", ` · ${activeShell} shell`) : ""}`);
				out.push("");
			}
			// Live work is funded before finished history: with 16 running
			// agents and 25 completed shell rows, an even split would hide 6
			// running tasks behind rows nobody is reading.
			const shares = allocateGroupRows(
				groups.map((g) => ({
					total: g.tasks.length,
					// Live work first, then the group holding the cursor: without the
					// selection the highlight can vanish on a short list while some
					// other group renders, so the user cannot see what `k`/`r` target.
					priority: g.tasks.filter((t) => isActiveTask(t) || isFailedTask(t)).length
						+ (selectedTask && g.tasks.some((t) => t.id === selectedTask.id) ? 1 : 0),
				})),
				Math.max(0, rows - summaryCost - (messagesRow ? 1 : 0)),
				// The group holding the cursor is never released.
				groups.findIndex((g) => selectedTask && g.tasks.some((t) => t.id === selectedTask.id)),
			);
			let renderedTasks = 0;
			groups.forEach((group, index) => {
				const share = shares[index] ?? 0;
				if (share <= 0) return;
				out.push(` ${theme.fg("accent", theme.bold(`${group.title} (${group.tasks.length})`))}`);
				const truncated = group.tasks.length > share;
				// A share of 1 on a truncated group would render its title and its
				// pager and no task — which is exactly what happens to the SELECTED
				// group, since the allocator never releases it. Column order matters
				// more than the pager: spend the row on the task and let the missing
				// pager be the lesser silence.
				const windowRows = truncated ? Math.max(1, share - 1) : share;
				if (windowRows <= 0) return;
				// The selected task is found by ID, not by its position in the
				// session list: the groups are filtered views, so the global
				// index only lines up with the group's order by accident.
				const rel = selectedTask
					? group.tasks.findIndex((task) => task.id === selectedTask.id)
					: -1;
				// The allocator funds this group for its live and failed tasks,
				// so those are the rows it may draw: the group's finished
				// history must not spend the rows that were reserved for the
				// running work.
				const priorityIndexes = group.tasks.flatMap((task, i) =>
					isActiveTask(task) || isFailedTask(task) ? [i] : []);
				const visible = priorityRows(group.tasks.length, windowRows, rel, priorityIndexes);
				for (const i of visible.indexes) {
					const task = group.tasks[i];
					if (!task) continue;
					out.push(renderRow(task));
					renderedTasks++;
				}
				if (visible.hidden > 0 && share - windowRows >= 1) {
					// The pager only claims a row the share paid for: a group
					// whose single row went to the task has no room left to
					// say what it is hiding.
					const pos = `${visible.indexes.length} of ${group.tasks.length} shown`;
					out.push(`   ${theme.fg("dim", `${pos} · ${visible.hidden} hidden`)}`);
				}
				out.push("");
			});
			// A dropped trailing group leaves a blank nobody needs.
			while (out.length > 0 && out[out.length - 1] === "") out.pop();
			// Tiny-budget floor: on a very short terminal the group chrome (title,
			// blank) can consume every row the allocator sees, leaving no task at
			// all. Showing the selected row with no chrome is strictly more useful
			// than an empty box, and it is never silent: the header still reports
			// the total session count.
			if (renderedTasks === 0 && rows >= 1) {
				const focus = selectedTask ?? groups[0]!.tasks[0];
				if (focus) {
					// Drop whatever chrome was emitted (fence and/or a group title): the
					// task outranks all of it, and keeping a title would let the final
					// `slice(0, rows)` drop the task instead of the heading.
					out.length = 0;
					out.push(renderRow(focus));
				}
			}
			// Hard guarantee: the summary block alone can exceed a tiny budget
			// (it is emitted before any group allocation runs), and the frame must
			// never be taller than the host will composite.
			if (messagesLine) out.push(messagesLine);
			return out.slice(0, rows);
		};

		// ── Details ─────────────────────────────────────────────────────
		// The field block and log body live in `buildDetailsRows`; the pager and
		// the scroll window stay here, because they depend on the row budget the
		// frame composer owns.
		const messageList = messageRows(this.peerMessages());
		const messageSelected = messageList.find((row) => row.id === this.messageSelectedId) ?? messageList[0] ?? null;
		const detailCell: string[] = hasMessages
			? [
				` ${theme.fg("accent", theme.bold(`Messages (${messageList.length})`))}`,
				...messagePaneRows(this.peerMessages(), this.messageSelectedId ?? null, detailWidth, theme),
				...messageBodyRows(messageSelected, detailWidth, theme),
			]
			: hasDetails
			? buildDetailsRows({
				task: selectedTask!,
				siblings: this.tasks,
				theme,
				metrics,
				width: detailWidth,
				output: this.output,
				pendingReason: this.pendingReason,
				loading: this.loading,
				activityMtime: this.activityMtimeCache.get(selectedTask!.id),
				nowIso: this.nowIso,
				deep: this.deep,
				inbox: this.inbox,
			})
			: [];


		// ── Compose ─────────────────────────────────────────────────────
		// Frame, padding and the pane interleave belong to `composeFrame`; this
		// method only supplies the content cells and the chrome decisions.

		/** Rows for the Details pane: its pinned header, a windowed body, and a
		 * pager when the body is taller than the window. Exact height, so the
		 * caller can rely on it to stay inside the budget. */
		const detailWindowRows = (rows: number): string[] => {
			if (!detailOpen || rows <= 0) return [];
			const headerLine = detailCell[0] ?? "";
			const body = detailCell.slice(1);
			const scroll = hasMessages ? this.messagesScroll : this.detailsScroll;
			// One row is the task's state, not its heading: a lone title tells
			// the user nothing, while the Status row says what the task is
			// doing. A single row cannot hold the state and the pager
			// together, so it shows the state and says nothing about the rows
			// below it.
			if (rows === 1) {
				// The lone row is the task's state, whatever the scroll position:
				// a scrolled pane that lands on an output row hides the only
				// thing that says what the task is doing. The scroll itself is
				// left alone, so the pane resumes where the user left it once
				// there is room for more rows again.
				return [body[0] ?? headerLine];
			}
			// Capacity depends on whether the pager is needed, so decide that
			// first: without a pager the body may use every row under the
			// header, with one it must give a row back. Computing the window
			// against the wrong capacity leaves the final body line reachable
			// only at a scroll position the clamp forbids, i.e. never.
			// Two rows is header + ONE body line, and that is the floor: spending the
			// second row on a pager instead rendered a heading, a pager reading
			// "1-0 of N", and no content at all.
			const wantsPager = body.length > rows - 1;
			const needsPager = wantsPager && rows - 2 >= 1;
			const capacity = needsPager ? Math.max(1, rows - 2) : rows - 1;
			this.detailCapacity = capacity;
			const windowed = detailWindow(body.length, capacity, scroll);
			if (hasMessages) this.messagesScroll = windowed.start;
			else this.detailsScroll = windowed.start;
			const out = [headerLine, ...body.slice(windowed.start, windowed.start + windowed.count)];
			if (needsPager) {
				const pos = `${windowed.start + 1}-${windowed.start + windowed.count} of ${body.length}`;
				const hint = windowed.below > 0 && windowed.above > 0 ? `↕ ${pos} · ${windowed.above} above · ${windowed.below} below`
					: windowed.below > 0 ? `↕ ${pos} · ${windowed.below} more below`
					: `↕ ${pos} · ${windowed.above} more above`;
				out.push(` ${theme.fg("dim", hint)}`);
			}
			return out;
		};

		// Content cells for each shape. The composer owns framing, padding and the
		// row interleave; this method only decides WHAT each pane contains.
		let listRows: string[];
		let detailRowList: string[];
		if (pane) {
			// Side by side: each pane owns the full content height, so a long
			// list can never squeeze Details into unreadability. Both are
			// windowed to the same count, keeping the panes aligned row for row.
			listRows = buildList(contentRowCount);
			detailRowList = detailWindowRows(contentRowCount);
		} else if (!detailOpen) {
			listRows = buildList(contentRowCount);
			detailRowList = [];
		} else {
			// Details is open and the split failed, so Details gets a full-height
			// PAGE of its own rather than being stacked into a sliver. Esc
			// collapses back to the list.
			const page = detailWindowRows(contentRowCount);
			if (page.length > 0) {
				listRows = [];
				detailRowList = page;
			} else {
				// No room even for a heading plus one line. Showing the list's
				// selected row beats showing nothing at all.
				listRows = buildList(contentRowCount);
				detailRowList = [];
			}
		}

		return composeFrame({
			theme,
			metrics,
			innerWidth,
			rightPadding,
			pane,
			title: `Tasks · Current session (${count})`,
			frame: plan.frame,
			hint: showHint ? headerHint : null,
			topSpacer: showSpacers,
			listRows,
			detailRows: detailRowList,
			contentRows: contentRowCount,
			tail,
			bottomSpacer: showSpacers,
			maxRows: budget,
		});
	}

	// Host-invoked: pi-tui `Component.invalidate()`, called on theme change.
	// Empty on purpose — this class caches no theme or size state, and Pi's theme
	// export is a Proxy that re-reads the live palette on every access.
	// fallow-ignore-next-line unused-class-member
	invalidate(): void {}

	// Host-invoked: `ctx.ui.custom()` returns `Component & { dispose?(): void }`
	// and calls this on overlay teardown. It does real work.
	// fallow-ignore-next-line unused-class-member
	dispose(): void {
		this.stopFollow();
		clearInterval(this.timer);
	}
}
