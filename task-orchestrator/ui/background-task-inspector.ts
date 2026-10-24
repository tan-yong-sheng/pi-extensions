import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { boundedText } from "../../lib/output-limits.ts";
import { getPueueBin, spawnFollow } from "../backend/pueue-process.ts";
import {
	formatAge,
	formatDuration,
	isActiveTask,
	isFailedTask,
	isStoppedResult,
	taskActivity,
	taskState,
	taskTiming,
	type PueueTask,
} from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";
import { extractSubagentFinalOutput, SUBAGENT_RESULT_MAX_CHARS } from "../delivery/subagent-output.ts";
import { fileWorktreeRegistry, type WorktreeRecord } from "../dispatch/worktree.ts";
import { bgTasksTmpDir } from "../model/task-state.ts";

/** U3 R7 details-not-rows: canonical-path registry lookup for one task.
 * Returns the record when the task runs inside a registered worktree,
 * else undefined. Best-effort sync read; throws only on unexpected
 * failure (caller guards). Exported for tests. */
export function findWorktreeRecord(taskPath: string): WorktreeRecord | undefined {
	if (!taskPath) return undefined;
	const records = fileWorktreeRegistry(bgTasksTmpDir()).load();
	return records.find((r) => r.path === taskPath);
}
import { POLL_MS } from "../backend/pueue-process.ts";
import {
	fitBody,
	fitField,
	fitRow,
	fitTaskSummary,
	padOverlayRow,
	type OverlayTextMetrics,
} from "./overlay-layout.ts";
import {
	detailWindow,
	frameLayout,
	listDetailsShare,
	priorityRows,
	allocateGroupRows,
	MIN_FRAME_ROWS,
	overlayRowBudget,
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
import { logMtimeMs } from "../backend/task-backend.ts";
type StatusColor = "success" | "accent" | "warning" | "error" | "muted";
type StatusPresentation = { icon: string; label: string; color: StatusColor };

function agentThinkingSuffix(meta: { subagentThinking?: string }): string {
	return meta.subagentThinking ? ` (${meta.subagentThinking})` : "";
}
/** The command as the daemon holds it. Deliberately un-truncated: fitting is
 * the renderer's job (grill Q2), so the width budget lives in one place.
 *
 * This previously sliced long commands to 80 chars + "..." here, which is how a
 * wrap-capable field ended up wrapping an already-truncated string. The slice
 * was also a raw JS index, not `visibleWidth`: a 72-code-unit CJK command
 * measures 132 columns and `.slice(0, 80)` returned it whole, 52 columns over
 * budget. */
function commandFor(task: PueueTask): string {
	const meta = taskMetadata(task);
	if (meta.subagentAgent) {
		const modelSuffix = meta.subagentModel ? ` · ${meta.subagentModel}` : "";
		return `subagent ${meta.subagentAgent}${modelSuffix}${agentThinkingSuffix(meta)}`;
	}
	return String(task.original_command ?? task.command ?? "");
}
function subagentLabel(task: PueueTask): string | undefined {
	const meta = taskMetadata(task);
	if (!meta.subagentAgent) return undefined;
	const model = meta.subagentModel ? ` · ${meta.subagentModel}` : "";
	return `${meta.subagentAgent}${model}${agentThinkingSuffix(meta)}`;
}

/** Display transform only: `~` for $HOME, else the last 3 segments. The final
 * column clamp is a fitting concern, so it delegates to the seam (grill Q11) —
 * which is also what makes it newline-safe. */
function shortPath(value: unknown, availableWidth: number, metrics: OverlayTextMetrics): string {
	if (typeof value !== "string" || !value) return "Unknown directory";
	const home = process.env.HOME || process.env.USERPROFILE;
	const display = home && (value === home || value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))
		? `~${value.slice(home.length)}`
		: value;
	if (metrics.visibleWidth(display) <= availableWidth) return display;
	const parts = display.split(/[\\/]/).filter(Boolean);
	const tail = parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : `…${display.slice(-Math.max(0, availableWidth - 1))}`;
	return fitRow(tail || display, availableWidth, metrics);
}



function statusPresentation(task: PueueTask): StatusPresentation {
	const status = taskState(task);
	if (status.state === "running") return { icon: "●", label: "Running", color: "accent" };
	if (status.state === "paused") return { icon: "Ⅱ", label: "Paused", color: "warning" };
	if (status.state === "queued") return { icon: "◷", label: "Queued", color: "warning" };
	if (status.state === "stashed") {
		// A `--delay` stash carries an `enqueue_at`; a plain `--stashed` is an
		// indefinite hold. Both are pre-start, but only the timed one can
		// promise a start time, so they must not share the word "Queued".
		if (taskTiming(task).scheduledAt) return { icon: "◷", label: "Scheduled", color: "warning" };
		return { icon: "⏸", label: "Stashed", color: "warning" };
	}
	if (status.state === "done") {
		if (isStoppedResult(status.result)) {
			return { icon: "■", label: "Stopped", color: "muted" };
		}
		if (status.result === "success") return { icon: "✓", label: "Completed", color: "success" };
		return { icon: "✗", label: "Failed", color: "error" };
	}
	return { icon: "?", label: "Unknown", color: "muted" };
}

function statusText(task: PueueTask): string {
	const presentation = statusPresentation(task);
	return `${presentation.icon} ${presentation.label}`;
}

function timeText(task: PueueTask): string {
	const status = taskState(task);
	const timing = taskTiming(task);
	if (status.state === "stashed" && timing.scheduledAt) {
		const countdown = scheduleCountdown(timing.scheduledAt, true);
		if (countdown) return countdown;
	}
	if (timing.startedAt && (status.state !== "done" || timing.finishedAt)) {
		const duration = formatDuration(timing.startedAt, timing.finishedAt);
		if (duration) return duration;
	}
	const age = formatAge(timing.createdAt);
	return age ? `${age} ago` : "";
}

/** Countdown to a delayed stash's `enqueue_at`: "in 41m". Past-due or
 * clock-skewed stamps read "starting…", never "in 0s"; a missing/invalid
 * stamp returns undefined so the row falls back to created-age.
 *
 * `coarse` bounds the result to the row's 9-column time budget — Details
 * keeps the precise form. Seconds appear only in the last minute, and the
 * lower unit is dropped once the leading value needs two digits, so the
 * longest form is "in 9h 59m" (9). Widening past that shifts the command
 * column, so `renderRow`'s hard-coded 9 depends on this bound.
 *
 * `now` defaults to `Date.now` but can be overridden for testing. */
function scheduleCountdown(scheduledAt: string | undefined, coarse = false, now: () => number = Date.now): string | undefined {
	if (typeof scheduledAt !== "string") return undefined;
	const atMs = Date.parse(scheduledAt);
	if (!Number.isFinite(atMs)) return undefined;
	// Under a second out reads as starting: `formatDuration` floors, so a
	// 1–999 ms gap would otherwise print the forbidden "in 0s".
	const nowMs = now();
	const seconds = Math.floor((atMs - nowMs) / 1000);
	if (seconds < 1) return "starting…";
	if (!coarse) {
		const duration = formatDuration(new Date(nowMs).toISOString(), scheduledAt);
		return duration ? `in ${duration}` : "starting…";
	}
	if (seconds < 60) return `in ${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `in ${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return minutes % 60 > 0 && hours < 10 ? `in ${hours}h ${minutes % 60}m` : `in ${hours}h`;
	const days = Math.floor(hours / 24);
	return hours % 24 > 0 && days < 10 ? `in ${days}d ${hours % 24}h` : `in ${days}d`;
}

/** Date-aware local wall clock for a Starts/Ended stamp, so a bare
 * "21:20" is never ambiguous across midnight: today, `tomorrow`/`yesterday`,
 * a weekday inside the week, else `Apr 1 18:30`. */
function formatWallClock(stamp: string, nowMs: number): string | undefined {
	const at = new Date(stamp);
	if (!Number.isFinite(at.getTime())) return undefined;
	const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	// Count calendar days, not elapsed ms: a 23h/25h DST day would skew an
	// elapsed-ms division, while a UTC day index stays exact.
	const dayIndex = (value: Date) => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / 86_400_000;
	const days = dayIndex(at) - dayIndex(new Date(nowMs));
	if (days === 0) return time;
	if (days === 1) return `tomorrow ${time}`;
	if (days === -1) return `yesterday ${time}`;
	if (days > 1 && days < 7) return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getDay()]} ${time}`;
	return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][at.getMonth()]} ${at.getDate()} ${time}`;
}

function completionText(task: PueueTask): string {
	const completion = taskMetadata(task).onCompletion;
	// Legacy `hold` (decode-only, U6) displays as silent: it behaves silent.
	if (completion === "silent" || completion === "hold") return "No notification";
	if (completion === "notify") return "Notify me";
	return "Continue automatically";
}

/** Details wake line: will this task reply back into the terminal
 * session? follow-up wakes a turn, notify shows a terminal note only,
 * silent stays quiet (still inspectable via status/log). Legacy `hold`
 * behaves silent. Lives in Details next to Completion — not in list
 * rows, where it would eat command columns at narrow widths. */
function wakeText(task: PueueTask, theme: Theme): string {
	const completion = taskMetadata(task).onCompletion;
	if (completion === "silent" || completion === "hold") return theme.fg("muted", "○ silent — never wakes, poll manually");
	if (completion === "notify") return theme.fg("warning", "◐ notify — terminal note only, no turn");
	return theme.fg("success", "● wake — follow-up turn on completion");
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
	private expanded = false;
	private output = "";
	// Pre-start reason when the expanded task never ran (queued / stashed /
	// paused): the log call is skipped and Details shows this instead of
	// the ambiguous `No output yet`. Null once the task started.
	private pendingReason: string | null = null;
	private loading = true;
	private busy = false;
	private error: string | undefined;
	private refreshing = false;
	private detailsScroll = 0;
	// Inline stop confirm armed by `s`: task id being confirmed, or null.
	private confirmStopId: number | null = null;
	// Inline restart confirm armed by `r` (done tasks only): id or null.
	private confirmRestartId: number | null = null;
	// Which operation set `busy`: drives the busy render line so a confirmed
	// restart shows "Restarting task..." instead of "Stopping task...".
	private busyOp: "stop" | "restart" | null = null;
	// Inline clear confirm armed by `c`: 'all' | 'successful' | null.
	private confirmClear: 'all' | 'successful' | null = null;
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
	) {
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
		this.confirmClear = null;
		await this.runOp(null, () => this.backend.clean(successfulOnly), () => { this.selected = 0; });
	}

	// Host-invoked: pi-tui `Component.handleInput?`, called when the overlay has
	// focus — no production caller by design, since deleting this kills keyboard
	// input. The overlay-fit tests drive it through Enter/Esc.
	handleInput(data: string): void {
		// Inline clear confirm takes precedence over all other keys.
		if (this.confirmClear !== null) {
			if (matchesKey(data, 'escape')) {
				this.confirmClear = null;
				this.requestRender();
				return;
			}
			// `c` = clear all finished, `f` = successful only (keep failed/stopped).
			if (data === 'c' || data === 'C') {
				this.confirmClear = null;
				void this.clearConfirmed(false);
				return;
			}
			if (data === 'f' || data === 'F') {
				this.confirmClear = null;
				void this.clearConfirmed(true);
				return;
			}
			return;
		}
		// Inline restart confirm takes precedence over stop/clear.
		// Single `r` entry: the modal offers single vs +downstream when
		// downstream exists. Second key decides: `r`/`R`/`y` = single,
		// `b`/`B` = bulk (`b` mnemonic bulk/below, no Shift).
		if (this.confirmRestartId !== null) {
			if (matchesKey(data, "escape")) {
				this.confirmRestartId = null;
				this.confirmRestartBulk = false;
				this.confirmBulkMode = null;
				this.bulkOffer = null;
				this.requestRender();
				return;
			}
			const bulkAvailable = this.bulkOffer !== null;
			const wantBulkKey = data === "b" || data === "B";
			if (wantBulkKey && !bulkAvailable) return; // nothing downstream: ignore
			if (data === "r" || data === "R" || data === "y" || data === "Y" || wantBulkKey) {
				const id = this.confirmRestartId;
				this.confirmRestartId = null;
				// Bulk runs in the offered mode (`failed` red chain,
				// `all` green re-run); anything else is single.
				this.confirmBulkMode = wantBulkKey ? this.bulkOffer : null;
				this.confirmRestartBulk = wantBulkKey;
				this.bulkOffer = null;
				void this.restartConfirmed(id);
				return;
			}
			return;
		}
		// Inline stop confirm takes precedence over all other keys.
		if (this.confirmStopId !== null) {
			if (matchesKey(data, "escape")) {
				this.confirmStopId = null;
			this.requestRender();
			return;
			}
			// `k`/`y` = stop with reply, `x` = silent kill (no reply to agent).
			if (data === "k" || data === "K" || data === "y" || data === "Y") {
				const id = this.confirmStopId;
				this.confirmStopId = null;
				void this.killConfirmed(id, false);
				return;
			}
			if (data === "x" || data === "X") {
				const id = this.confirmStopId;
				this.confirmStopId = null;
				void this.killConfirmed(id, true);
				return;
			}
			return;
		}
		if (matchesKey(data, "escape")) {
			if (this.expanded) {
				this.stopFollow();
				this.expanded = false;
				this.output = "";
				this.detailsScroll = 0;
				this.requestRender();
				return;
			}
			this.done();
			return;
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
			void this.toggleDetails();
			return;
		}
		// `k` arms stop confirm (clean cut from `s`; `s` is ↓ now).
		if (data === "k" || data === "K") {
			this.confirmClear = null;
			this.armStopConfirm();
			return;
		}
		if (data === "r" || data === "R") {
			this.confirmClear = null;
			this.confirmStopId = null;
			// One entry: `R` lands in the same modal (muscle memory).
			this.armRestartConfirm();
			return;
		}
		if (data === "c" || data === "C") {
			if (!this.busy && this.finishedCount(false) > 0) {
				this.confirmStopId = null;
				this.confirmClear = 'all';
				this.requestRender();
			}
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
		return this.orderedTasks()[this.selected];
	}

	/** Shared selection reset: confirm cleared, follow killed, output
	 * cleared, scroll home. `collapse` additionally closes Details. */
	private resetSelection(collapse: boolean): void {
		this.confirmStopId = null;
		this.stopFollow();
		if (collapse) this.expanded = false;
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
	}

	private moveSelection(delta: number): void {
		const ordered = this.orderedTasks();
		if (ordered.length === 0) return;
		this.selected = Math.min(Math.max(0, this.selected + delta), ordered.length - 1);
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
		this.confirmStopId = null;
		this.stopFollow();
		this.expanded = false;
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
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
			// Clear stale inline confirm if the task finished or vanished.
			if (this.confirmStopId !== null) {
				const pending = tasks.find((t) => t.id === this.confirmStopId);
				if (!pending || !isActiveTask(pending)) this.confirmStopId = null;
			}
			if (this.confirmRestartId !== null) {
				const pending = tasks.find((t) => t.id === this.confirmRestartId);
				if (!pending) { this.confirmRestartId = null; this.confirmRestartBulk = false; this.confirmBulkMode = null; this.bulkOffer = null; }
				else {
					const st = taskState(pending);
					if (st.state !== 'done') { this.confirmRestartId = null; this.confirmRestartBulk = false; this.confirmBulkMode = null; this.bulkOffer = null; }
					else if (this.bulkOffer !== null) {
						// Recompute the offer on fresh poll data: downstream
						// may have healed or failed since arming.
						this.bulkOffer = this.downstreamOffer(pending.id);
					}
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
					try {
						const output = await this.backend.log(current);
						if (request === this.logRequest && this.expanded && this.selectedTask()?.id === taskId) {
							this.output = output;
						}
					} catch (error) {
						if (request === this.logRequest && this.expanded && this.selectedTask()?.id === taskId) {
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
			const handle = spawnFollow(task.id, 50, (chunk) => {
				if (abort.signal.aborted) return;
			if (this.followTaskId !== task.id) return; // stale stream
				this.followChunks++;
				this.followBuffer = boundedText(this.followBuffer + chunk, 4_000, "follow stream");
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
		this.loading = true;
		this.requestRender();
		try {
			const output = await this.backend.log(task);
			if (request !== this.logRequest) return;
			if (!this.expanded || this.selectedTask()?.id !== taskId) return;
			this.output = output;
			this.error = undefined;
		} catch (error) {
			if (request !== this.logRequest) return;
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
		this.confirmStopId = task.id;
		this.requestRender();
	}

	private confirmRestartBulk = false;
	// Offered bulk mode when the armed confirm shows +downstream:
	// `failed` = red chain (failed links downstream), `all` = green
	// re-run (success links downstream). Null = single-only modal.
	private bulkOffer: BulkRestartMode | null = null;
	private confirmBulkMode: BulkRestartMode | null = null;
	private armRestartConfirm(): void {
		const task = this.selectedTask();
		if (!task || this.busy) return;
		const state = taskState(task);
		// Stopped (killed/removed/cancelled) is restartable: the daemon
		// accepts `restart -i` on any done task and the label (chain
		// edges included) is preserved — killing a root no longer
		// orphans its chain with no recovery path.
		if (state.state !== "done") return;
		this.confirmRestartId = task.id;
		this.confirmRestartBulk = false;
		this.confirmBulkMode = null;
		// Offer bulk when restartable downstream exists (in-memory
		// scan, no daemon call): otherwise the modal stays single-option,
		// byte-identical to the non-chain case.
		this.bulkOffer = this.downstreamOffer(task.id);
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

	private async restartConfirmed(taskId: number): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy) return;
		const state = taskState(task);
		if (state.state !== "done") return;
		const bulkMode = this.confirmRestartBulk ? (this.confirmBulkMode ?? undefined) : undefined;
		const bulk = bulkMode !== undefined;
		const clearRestartConfirm = () => {
			this.confirmRestartId = null;
			this.confirmRestartBulk = false;
			this.confirmBulkMode = null;
			this.bulkOffer = null;
		};
		if (bulk) await this.runOp("restart", () => this.backend.bulkRestart(task, bulkMode!), clearRestartConfirm);
		else await this.runOp("restart", () => this.backend.restart(task), clearRestartConfirm);
	}

	private async killConfirmed(taskId: number, silent: boolean): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy || !isActiveTask(task)) return;
		await this.runOp("stop", () => this.backend.kill(task, silent), () => { this.confirmStopId = null; });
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
		const border = (...cells: string[]): string => {
			// One row, N cells. Widths come from the geometry above:
			// `border(content)` is a full-width row, `border(left, right)` is a
			// two-pane row. The two-pane share divides `contentWidth`
			// (= innerWidth - rightPadding), so the last cell also carries the
			// reserved padding column back; without it every two-pane row is one
			// column short and pi-tui pads a gutter outside the border.
			const widths = cells.length > 1 ? [listWidth, detailWidth + rightPadding] : [innerWidth];
			const padded = widths.map((w, i) => padOverlayRow(cells[i] ?? "", w, 0, metrics));
			return theme.fg("border", "│") + padded.join(theme.fg("border", "│")) + theme.fg("border", "│");
		};
		const count = this.tasks.length;
		const hasAgents = this.tasks.some((t) => !!taskMetadata(t).subagentAgent);
		const hasShell = this.tasks.some((t) => !taskMetadata(t).subagentAgent);
		const groupHint = hasAgents && hasShell ? " · tab switch group" : "";
		// Contextual hints: `r` only names restart when the selection is
		// actually restartable (any done state, incl. stopped — the daemon
		// accepts `restart -i` on all of them) — otherwise the static
		// label lies on running tasks while `armRestartConfirm` no-ops.
		const hintSel = this.orderedTasks()[this.selected];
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
		const selectedTask = ordered[this.selected];
		const hasDetails = this.expanded && !!selectedTask;
		// The pane split is a function of BOTH width and whether Details is open.
		// Keying it on width alone drew the divider on a collapsed list, leaving
		// an empty right half and stealing most of the list's columns.
		const pane = hasDetails ? twoPaneSplit(contentWidth) : null;
		const listWidth = pane ? pane.list : contentWidth;
		const detailWidth = pane ? pane.details : contentWidth;
		const listHint = `w/s move · Enter details${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintClearable ? " · c clear" : ""}${groupHint} · Esc close`;
		const detailsHint = this.following
			? "LIVE watch · Esc stops watch · k stop · f stop watching"
			: `w/s scroll · a/d ${hintHasEdge ? "walk deps" : "switch task"} · Enter collapse · Esc collapse${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintCanWatch ? " · f watch live" : ""}`;
		// Two-pane keeps both surfaces live at once, so the header describes
		// both; every other shape describes whichever single surface is up.
		let headerHint = this.expanded ? detailsHint : listHint;
		if (pane) {
			const moveWord = this.expanded ? "scroll" : "move";
			headerHint = `w/s ${moveWord} · a/d ${hintHasEdge ? "walk deps" : "switch task"} · Esc collapse${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintCanWatch ? " · f watch" : ""}`;
		}

		// ── Tail: error banner, inline confirm, busy line ────────────────
		// The tail is sized FIRST: every row it holds is a row the frame
		// emits, and a pending confirmation is the user's outstanding action.
		// The old arithmetic sized the error banner against the frame alone
		// and dropped the hint and the spacers on the budget alone, so a
		// confirmation or an error could push the composed frame past the
		// budget — and pi-tui clips the bottom border of a frame that is too
		// tall.
		const tail: string[] = [];
		const tailRow = (value: string): string => border(value);
		// A confirmation is one row: the question and its keys share it, and
		// the blank above it is a separator that only earns a row when there
		// is content to separate. The busy line is one row.
		const confirming = this.confirmClear !== null || this.confirmStopId !== null || this.confirmRestartId !== null;
		const mandatoryTailRows = confirming || this.busy ? 1 : 0;
		// The frame's own rows: the two borders and the title. The title
		// yields to a pending confirmation — the question is the user's
		// outstanding action, the title is context.
		// The frame's own rows: the top border, the title and the bottom
		// border. The tail is counted first — a pending confirmation is the
		// user's outstanding action — so the frame gives up its own rows
		// before the tail loses one, and on a budget of one row the frame
		// gives up its borders entirely rather than the tail.
		const frame = frameLayout(budget, mandatoryTailRows);
		const frameRows = frame.rows;
		// The rows left for the error banner, the optional chrome and the
		// content.
		const freeRows = Math.max(0, budget - frameRows - mandatoryTailRows);
		// The error banner may spend at most a third of the free rows, and
		// always leaves a row for the content or the chrome. With no room at
		// all the banner is dropped rather than spend the frame.
		const errorCap = freeRows < 1 ? 0 : Math.max(0, Math.min(Math.floor(freeRows / 3), freeRows - 1));
		let errorRows = 0;
		if (this.error) {
			// A backend error is arbitrary text (a daemon dump can be dozens of
			// lines), so it cannot be appended unbounded: it would push the
			// frame past the budget and pi-tui would clip the bottom of the
			// overlay. Keep the FIRST lines (errors lead with the cause) and
			// always mark the cut.
			const errorLines = fitBody(this.error, contentWidth, metrics);
			// A marker and a cause cannot share one row, so the cause wins:
			// with a single banner row the first line is shown and the count
			// of the rest is dropped, because a count where the cause should
			// be tells the user nothing about what failed.
			const marked = errorCap >= 2 && errorLines.length > errorCap;
			const kept = errorLines.slice(0, marked ? errorCap - 1 : errorCap);
			const hidden = errorLines.length - kept.length;
			for (const line of kept) tail.push(tailRow(theme.fg("error", line)));
			// The marker itself costs a row, so it only appears when the cut
			// left room for it.
			if (marked && hidden > 0) {
				tail.push(tailRow(theme.fg("error", ` … ${hidden} more error line${hidden === 1 ? "" : "s"}`)));
			}
			errorRows = kept.length + (marked && hidden > 0 ? 1 : 0);
		}
		// The optional chrome: the hint and the two spacers. The thresholds
		// keep them only on a budget that has room for them, and the tail and
		// the error banner take precedence over both: the spacers go first
		// (they are pure decoration), then the hint. The content keeps a row
		// whenever the budget can give it one — the tasks are what the
		// overlay is for.
		let showSpacers = budget >= MIN_FRAME_ROWS + 4 ? 2 : 0;
		let showHint = budget >= MIN_FRAME_ROWS + 3;
		const chromeRows = (): number => (showHint ? 1 : 0) + showSpacers;
		const contentRoom = (): number => freeRows - errorRows - chromeRows();
		while (showSpacers > 0 && contentRoom() < 1) showSpacers = 0;
		while (showHint && contentRoom() < 1) showHint = false;
		// The tail's blank separator only earns a row when the content can
		// spare one.
		const contentBudget = Math.max(0, contentRoom());
		const separatorRows = confirming && contentBudget >= 2 ? 1 : 0;
		const contentRows = contentBudget - separatorRows;
		if (this.confirmClear !== null) {
			const n = this.finishedCount(this.confirmClear === "successful");
			if (separatorRows > 0) tail.push(tailRow(""));
			tail.push(tailRow(
				` ${theme.fg("warning", theme.bold(`Clear ${n} finished? `))}` +
					theme.fg("dim", "c = all finished · f = successful only · esc = cancel"),
			));
		} else if (this.confirmStopId !== null) {
			if (separatorRows > 0) tail.push(tailRow(""));
			tail.push(tailRow(
				` ${theme.fg("warning", theme.bold(`Stop #${this.confirmStopId}? `))}` +
					theme.fg("dim", "k/y = stop · x = silent kill · esc = cancel"),
			));
		} else if (this.confirmRestartId !== null) {
			const target = this.tasks.find((t) => t.id === this.confirmRestartId);
			const failed = target ? isFailedTask(target) : true;
			const stopped = target ? isStoppedResult(taskState(target).result) : false;
			const offer = this.confirmRestartBulk ? this.confirmBulkMode : this.bulkOffer;
			const offerBulk = offer !== null;
			// chains++: reverse chainAfter scan inline (no overlay-layout import).
			const downCount = offerBulk && target
				? this.tasks.filter((t) => (taskMetadata(t).chainAfter ?? []).includes(target.id)).length
				: 0;
			const bulkCopy = offer === "failed"
				? " + failed downstream (upstream-first)"
				: offer === "all"
				? ` + downstream (${downCount} link${downCount === 1 ? "" : "s"}, logs overwritten)`
				: "";
			const title = stopped
				? `Re-run stopped #${this.confirmRestartId}${bulkCopy}? `
				: failed
				? `Restart #${this.confirmRestartId}${bulkCopy}? `
				: `Re-run successful #${this.confirmRestartId}${bulkCopy}? `;
			if (separatorRows > 0) tail.push(tailRow(""));
			tail.push(tailRow(
				` ${theme.fg("warning", theme.bold(title))}` +
					theme.fg("dim", offerBulk ? "r/y = single · b = + downstream · esc = cancel" : "r/y = restart (log overwritten) · esc = cancel"),
			));
		} else if (this.busy) tail.push(tailRow(` ${theme.fg("warning", this.busyOp === "restart" ? "Restarting task..." : "Stopping task...")}`));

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
		// The group holding the cursor. The list must never drop it: a hidden
		// cursor makes the next keypress unpredictable, because the user
		// cannot see which task `k`/`r`/`Enter` will act on.
		const selectedGroup = selectedTask
			? groups.findIndex((g) => g.tasks.some((t) => t.id === selectedTask.id))
			: -1;
		const summaryRows = activeCount > 0 ? 2 : 0;
		const renderRow = (task: PueueTask): string => {
			const presentation = statusPresentation(task);
			const pointer = selectedTask?.id === task.id ? theme.fg("accent", "❯") : " ";
			const id = `#${task.id}`.padEnd(5);
			const state = theme.fg(presentation.color, statusText(task).padEnd(13));
			const time = timeText(task).padEnd(9);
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

		/** List rows the content would like, before any windowing: the summary
		 * block, then one title + one blank per group, then its tasks. */
		const listDemand = summaryRows + groups.reduce((total, g) => total + g.tasks.length + 2, 0);

		/** Compose the list into at most `rows` rows. Titles and blanks are
		 * fixed; the remainder is split between groups, and a truncated group
		 * spends one of its rows on a pager so hiding is never silent. */
		const buildList = (rows: number): string[] => {
			const out: string[] = [];
			// No room at all: the pane emits no row. A placeholder would push
			// the frame past its budget — the frame is the floor, and the
			// caller adds this pane's rows to it.
			if (rows <= 0) return out;
			if (groups.length === 0) {
				// No tasks at all: the list still has to say whether it is still
				// loading or genuinely empty, or the overlay looks broken.
				out.push(` ${theme.fg("dim", this.loading ? "Loading tasks..." : "No tasks in the current session.")}`);
				return out;
			}
			// A budget too small for the summary fence AND a task row must not
			// spend itself on the fence: two rows of "Background / blank" carry no
			// task at all, and the allocator releases a group it cannot give a
			// task row to — leaving the overlay with neither the summary nor a
			// task. The fence only shows when what is left can still render a
			// group title plus a task and its pager.
			const fenceRoom = rows - groups.length * 2;
			const showSummary = activeCount > 0 && fenceRoom - 2 >= 2;
			const summaryCost = showSummary ? 2 : 0;
			if (showSummary) {
				out.push(` ${theme.fg("accent", theme.bold("Background"))} ${theme.fg("dim", `${activeCount} active`)}${activeAgents ? theme.fg("dim", ` · ${activeAgents} agents`) : ""}${activeShell ? theme.fg("dim", ` · ${activeShell} shell`) : ""}`);
				out.push("");
			}
			// Live work is funded before finished history: with 16 running
			// agents and 25 completed shell rows, an even split would hide 6
			// running tasks behind rows nobody is reading.
			const shares = allocateGroupRows(
				groups.map((g, index) => ({
					total: g.tasks.length,
					// Live work first, then the group holding the cursor: without
					// the selection the highlight can vanish on a short list while
					// some other group renders, so the user cannot see what
					// `k`/`r`/`Enter` target.
					priority: g.tasks.filter((t) => isActiveTask(t) || isFailedTask(t)).length
						+ (index === selectedGroup ? 1 : 0),
				})),
				Math.max(0, rows - summaryCost),
				selectedGroup >= 0 ? selectedGroup : undefined,
			);
			let renderedTasks = 0;
			groups.forEach((group, index) => {
				const share = shares[index] ?? 0;
				if (share <= 0) return;
				out.push(` ${theme.fg("accent", theme.bold(`${group.title} (${group.tasks.length})`))}`);
				const truncated = group.tasks.length > share;
				// A share of 1 on a truncated group would spend its only row on
				// the title and show no task — which is what happens to the
				// selected group, since the allocator never releases it. The
				// task outranks the pager: spend the row on the task and let
				// the missing pager be the lesser silence.
				const windowRows = truncated ? Math.max(1, share - 1) : share;
				if (windowRows <= 0) return;
				// The selected task is found by ID, not by its position in the
				// session list: the groups are filtered views, so the global
				// index only lines up with the group's order by accident.
				const rel = selectedTask ? group.tasks.findIndex((task) => task.id === selectedTask.id) : -1;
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
			return out.slice(0, rows);
		};

		// ── Details ─────────────────────────────────────────────────────
		const detailCell: string[] = [];
		if (hasDetails) {
			const task = selectedTask!;
			const status = taskState(task);
			const presentation = statusPresentation(task);
			const timing = taskTiming(task);
			const duration = timing.startedAt && (status.state !== "done" || timing.finishedAt)
				? formatDuration(timing.startedAt, timing.finishedAt)
				: undefined;
			// Label, escape-strip, width budget, hanging indent and the row cap all
			// live in `fitField` (grill Q1/Q10); this call site supplies only the
			// label, the value, and the total width it has to work with.
			const addWrappedField = (label: string, value: string) => {
				for (const line of fitField(label, value, detailWidth, metrics)) detailCell.push(line);
			};
			// Pinned header: the one line that says which task these fields
			// describe, so a scrolled pane never loses its subject.
			detailCell.push(` ${theme.fg("accent", theme.bold(`Details · #${task.id}`))}`);
			detailCell.push(` Status       ${theme.fg(presentation.color, `${statusText(task)}${duration ? ` · ${duration}` : ""}`)}`);
			// A delayed stash's trigger time is a state fact, not output: it sits
			// beside Status instead of hiding inside the (log-less) output block.
			// Absolute first — the row above only ever shows the countdown. One
			// shared `now` keeps the stamp and the countdown in step.
			if (timing.scheduledAt) {
				const now = Date.now();
				const absolute = formatWallClock(timing.scheduledAt, now);
				const countdown = scheduleCountdown(timing.scheduledAt, false, () => now);
				if (absolute && countdown) addWrappedField("Starts      ", `${absolute} (${countdown})`);
			}
			// Wall-clock end for a finished task. The row shows runtime
			// (`Completed · 2m 30s`), never when that was, so nothing anchored a
			// done task to the clock. From the daemon's `end`: a state-transition
			// stamp that can lag real exit by a poll tick — hence "Ended", not
			// "finished at". Never co-occurs with Starts (pre-start vs done).
			if (timing.finishedAt) {
				const ended = formatWallClock(timing.finishedAt, Date.now());
				if (ended) addWrappedField("Ended       ", ended);
			}
			const meta = taskMetadata(task);
			const depIcon = (depId: number): string => {
				const dep = this.tasks.find((t) => t.id === depId);
				if (!dep) return `#${depId} (unknown)`;
				const st = taskState(dep);
				const icon = st.state === "done" ? (st.result === "success" ? "✓ Completed" : isStoppedResult(st.result) ? "■ Stopped" : "✗ Failed") : st.state === "running" ? "● Running" : `◷ ${st.state}`;
				return `#${depId} (${icon})`;
			};
			if (meta.chainAfter && meta.chainAfter.length > 0) {
				addWrappedField("Waits on     ", meta.chainAfter.map(depIcon).join(", "));
			}
			// Downstream (plan row 4): who waits on ME — reverse
			// `chainAfter` scan, session-local, no daemon call.
			const down = this.tasks.filter((t) => (taskMetadata(t).chainAfter ?? []).includes(task.id)).map((t) => t.id).sort((a, b) => a - b);
			if (down.length > 0) addWrappedField("Needed by    ", down.map(depIcon).join(", "));
			// chains++ (Step 1): "Chain inputs" row deleted with chain-inputs.ts.
			// Upstream context is pull-on-demand via the log op; the
			// Waits-on / Needed-by rows above carry the edges.
			if (meta.subagentAgent) {
				addWrappedField("Agent       ", `${meta.subagentAgent}${meta.subagentModel ? ` · ${meta.subagentModel}` : ""}${agentThinkingSuffix(meta)}`);
				if (meta.subagentTaskPreview) addWrappedField("Task        ", meta.subagentTaskPreview);
			}
			// Subagent display-command is identical to the Agent line above;
			// show the raw pueue command instead (truthful + copy-pasteable).
			addWrappedField("Command     ", meta.subagentAgent ? String(task.original_command ?? task.command ?? "") : commandFor(task));
			addWrappedField("Directory   ", shortPath(task.path, Math.max(10, detailWidth - 14), metrics));
			// pueue group id: the one Details fact that feeds an id-free CLI verb
			// (`pueue clean --group X`, `pueue status --group X`). Per-task, not a
			// pane banner: one session can span the preferred and legacy groups
			// (`resolveSessionGroups`), so a header-level name would lie.
			if (typeof task.group === "string" && task.group) addWrappedField("Group       ", task.group);
			// Worktree line (U3 R7, details-not-rows): shown only when the
			// task's canonical daemon path matches a registry record.
			// Places live in Details, not in the task list — the list
			// stays purely processes. Registry read is best-effort and
			// synchronous (file store); failure renders no line.
			try {
				const wtRecord = findWorktreeRecord(String(task.path ?? ""));
				if (wtRecord) addWrappedField("Worktree    ", `${wtRecord.path} (${wtRecord.branch})`);
			} catch {
				// Best-effort: never break Details on registry failure.
			}
			addWrappedField("Completion  ", completionText(task));
			addWrappedField("Wake        ", wakeText(task, theme));
			// Activity recency (issue #11, Last-active-only): running/paused →
			// last log-output time via the task log file's mtime (pueue
			// 4.0.4 exposes no per-task updated stamp). Read-time only —
			// the overlay's normal poll interval refreshes it.
			// Missing/stale → no row (never a crash, never negative).
			// Details only: list rows already surface started-age.
			try {
				const activity = taskActivity(task, Date.now(), this.activityMtimeCache.get(task.id));
				if (activity) addWrappedField(activity.label, activity.value);
			} catch {
				// Best-effort: never break Details on a recency failure.
			}
			if (status.exitCode !== undefined) detailCell.push(` Exit code    ${status.exitCode}`);
			// Lifecycle label + kind-aware payload: a finished-success task
			// shows its OUTPUT (the extracted final text for a subagent, the
			// raw tail for a shell task — a shell command's output *is* its
			// log); every other state keeps the live RECENT LOGS tail.
			// Failures stay raw: the diagnostic lives in the log, not in the
			// shaped success view (and extraction may find no final message).
			const finishedOk = status.state === "done" && status.result === "success";
			const outputLabel = finishedOk ? "Output" : "Recent Logs";
			let bodyText = this.output;
			let bodyNote: string | undefined;
			if (finishedOk && meta.subagentAgent && this.output) {
				const result = extractSubagentFinalOutput(this.output);
				if (result) bodyText = result;
				else bodyNote = "no final result found — showing raw log";
			}
			detailCell.push("");
			detailCell.push(` ${theme.fg("accent", outputLabel)}`);
			if (this.pendingReason) detailCell.push(` ${theme.fg("dim", `(${this.pendingReason})`)}`);
			else if (this.loading) detailCell.push(` ${theme.fg("dim", "Loading output...")}`);
			else if (!bodyText) detailCell.push(` ${theme.fg("dim", "No output yet")}`);
			else {
				if (bodyNote) detailCell.push(` ${theme.fg("dim", `(${bodyNote})`)}`);
				// Byte bound first, then the seam (which strips escapes). Both are
				// needed: `boundedText` caps context, `fitBody` paints columns.
				// Subagent results use the 8K cap; shell logs keep the original 4K.
				const outputLimit = finishedOk && meta.subagentAgent ? SUBAGENT_RESULT_MAX_CHARS : 4_000;
				for (const line of fitBody(boundedText(bodyText, outputLimit, "overlay output"), detailWidth, metrics)) detailCell.push(line);
			}
		}

		// ── Compose ─────────────────────────────────────────────────────
		// On a terminal too short for the frame, the spacer and hint rows are
		// dropped (see `chromeRows`) so the box still fits the budget.
		const lines: string[] = [];
		if (frame.top) lines.push(theme.fg("border", `╭${"─".repeat(innerWidth)}╮`));
		// The title yields to a pending confirmation on a budget that cannot
		// hold both.
		if (frame.title) lines.push(border(` ${theme.fg("accent", theme.bold(`Tasks · Current session (${count})`))}`));
		if (showHint) lines.push(border(` ${theme.fg("dim", headerHint)}`));
		if (showSpacers > 0) lines.push(border(""));

		/** Rows for the Details pane: its pinned header, a windowed body, and a
		 * pager when the body is taller than the window. Exact height, so the
		 * caller can rely on it to stay inside the budget. */
		const detailRows = (rows: number): string[] => {
			if (!hasDetails || rows <= 0) return [];
			const headerLine = detailCell[0] ?? "";
			const body = detailCell.slice(1);
			// The pinned header is the first thing to go: a lone title tells
			// the user nothing, while the first body row — the task's state —
			// does. From two rows on, the pager is never dropped: a truncated
			// body that does not say so is silent truncation, so at two rows
			// the body and the pager share them. A single row cannot hold the
			// state and the pager together, so it shows the state and says
			// nothing about the rows below it.
			if (rows === 1) {
				const only = detailWindow(body.length, 1, this.detailsScroll);
				this.detailsScroll = only.start;
				return [body[only.start] ?? headerLine];
			}
			// Capacity depends on whether the pager is needed, so decide that
			// first: without a pager the body may use every row under the
			// header, with one it must give a row back. Computing the window
			// against the wrong capacity leaves the final body line reachable
			// only at a scroll position the clamp forbids, i.e. never.
			const needsPager = body.length > rows - 1;
			// The header only stays when the body and the pager both fit
			// beside it.
			const headerCost = needsPager ? (rows >= 3 ? 1 : 0) : 1;
			const capacity = Math.max(0, rows - headerCost - (needsPager ? 1 : 0));
			const windowed = detailWindow(body.length, capacity, this.detailsScroll);
			this.detailsScroll = windowed.start;
			const out = headerCost > 0 ? [headerLine] : [];
			out.push(...body.slice(windowed.start, windowed.start + windowed.count));
			if (needsPager) {
				const pos = `${windowed.start + 1}-${windowed.start + windowed.count} of ${body.length}`;
				const hint = windowed.below > 0 && windowed.above > 0 ? `↕ ${pos} · ${windowed.above} above · ${windowed.below} below`
					: windowed.below > 0 ? `↕ ${pos} · ${windowed.below} more below`
					: `↕ ${pos} · ${windowed.above} more above`;
				out.push(` ${theme.fg("dim", hint)}`);
			}
			return out;
		};

		if (pane) {
			// Side by side: each pane owns the full content height, so a long
			// list can never squeeze Details into unreadability. Both are
			// windowed to the same count, keeping the panes aligned row for row.
			const left = buildList(contentRows);
			const right = detailRows(contentRows);
			for (let i = 0; i < contentRows; i++) {
				lines.push(border(left[i] ?? "", right[i] ?? ""));
			}
		} else if (!hasDetails) {
			const listOnly = buildList(contentRows);
			for (const line of listOnly) lines.push(border(line));
		} else {
			// Stacked: the list takes its demand-driven share, Details the rest.
			const share = listDetailsShare(contentRows, listDemand, true);
			const listLines = buildList(share.list);
			for (const line of listLines) lines.push(border(line));
			for (const line of detailRows(Math.max(0, contentRows - listLines.length))) lines.push(border(line));
		}

		for (const line of tail) lines.push(line);
		// Bottom padding (f6): breathing room between content and border. It is
		// the same optional spacer as the one above, so a short terminal drops
		// it rather than overflowing the budget.
		if (showSpacers > 0) lines.push(pane ? border("", "") : border(""));
		if (frame.bottom) lines.push(theme.fg("border", `╰${"─".repeat(innerWidth)}╯`));
		return lines;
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
