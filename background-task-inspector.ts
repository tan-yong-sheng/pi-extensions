import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { boundedText } from "../lib/prompt-cache.ts";
import { getPueueBin, spawnFollow } from "./pueue-process.ts";
import {
	formatAge,
	formatDuration,
	isActiveTask,
	isFailedTask,
	isStoppedResult,
	taskState,
	taskTiming,
	type PueueTask,
} from "./task-state.ts";
import { taskMetadata } from "./task-label.ts";
import { POLL_MS } from "./pueue-process.ts";
import { chainDepths, chainGroups, chainRowPrefix, chainSiblingLast, downstreamIds, fitChainRow, fitTaskSummary, padOverlayRow } from "./overlay-layout.ts";

// U5-removed: hold park gone. Legacy `hold` labels (decode-only, U6)
// ride the silent path — no predicate, no Hold rows. This alias stays
// only so old imports don't break; new code must not use it.
/** @deprecated Hold was removed (chain-first U5). Always false — do not use. */
export type IsHeldPredicate = (task: PueueTask) => boolean;

export type TaskOverlayLoader = () => Promise<PueueTask[]>;
export type TaskOverlayLogLoader = (task: PueueTask) => Promise<string>;
export type TaskOverlayKiller = (task: PueueTask, silent: boolean) => Promise<void>;
export type TaskOverlayRestarter = (task: PueueTask) => Promise<void>;
export type BulkRestartMode = "failed" | "all";
export type TaskOverlayBulkRestarter = (task: PueueTask, mode: BulkRestartMode) => Promise<number[]>;
export type TaskOverlayCleaner = (successfulOnly: boolean) => Promise<number>;
// Chain ancestry for the scoped Details "Chain inputs" row (plan Next §5):
// one summary line per upstream link, topo order. Blob-only (Delivery-owned
// stamped output); the inspector never re-reads the daemon log.
export type ChainInputSummary = { id: number; line: string };
export type TaskOverlayChainLoader = (task: PueueTask) => ChainInputSummary[];
type StatusColor = "success" | "accent" | "warning" | "error" | "muted";
type StatusPresentation = { icon: string; label: string; color: StatusColor };

const LONG_SHELL_COMMAND_THRESHOLD = 120;
function agentThinkingSuffix(meta: { subagentThinking?: string }): string {
	return meta.subagentThinking ? ` (${meta.subagentThinking})` : "";
}
function commandFor(task: PueueTask): string {
	const meta = taskMetadata(task);
	if (meta.subagentAgent) {
		const modelSuffix = meta.subagentModel ? ` · ${meta.subagentModel}` : "";
		return `subagent ${meta.subagentAgent}${modelSuffix}${agentThinkingSuffix(meta)}`;
	}
	const raw = String(task.original_command ?? task.command ?? "");
	const display = raw.length > LONG_SHELL_COMMAND_THRESHOLD
		? (() => {
			const firstLine = raw.split("\n")[0]!.trim();
			return firstLine.length > 80 ? `${firstLine.slice(0, 80)}...` : firstLine;
		})()
		: raw;
	return display;
}
function subagentLabel(task: PueueTask): string | undefined {
	const meta = taskMetadata(task);
	if (!meta.subagentAgent) return undefined;
	const model = meta.subagentModel ? ` · ${meta.subagentModel}` : "";
	return `${meta.subagentAgent}${model}${agentThinkingSuffix(meta)}`;
}

function shortPath(value: unknown, availableWidth: number): string {
	if (typeof value !== "string" || !value) return "Unknown directory";
	const home = process.env.HOME || process.env.USERPROFILE;
	const display = home && (value === home || value.startsWith(`${home}/`) || value.startsWith(`${home}\\`))
		? `~${value.slice(home.length)}`
		: value;
	if (visibleWidth(display) <= availableWidth) return display;
	const parts = display.split(/[\\/]/).filter(Boolean);
	const tail = parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : `…${display.slice(-Math.max(0, availableWidth - 1))}`;
	return truncateToWidth(tail || display, availableWidth, "…");
}

function statusPresentation(task: PueueTask): StatusPresentation {
	const status = taskState(task);
	if (status.state === "running") return { icon: "●", label: "Running", color: "accent" };
	if (status.state === "paused") return { icon: "Ⅱ", label: "Paused", color: "warning" };
	if (status.state === "queued" || status.state === "stashed") return { icon: "◷", label: "Queued", color: "warning" };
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
	if (timing.startedAt && (status.state !== "done" || timing.finishedAt)) {
		const duration = formatDuration(timing.startedAt, timing.finishedAt);
		if (duration) return duration;
	}
	const age = formatAge(timing.createdAt);
	return age ? `${age} ago` : "";
}

function completionText(task: PueueTask): string {
	const completion = taskMetadata(task).onCompletion;
	// Legacy `hold` (decode-only, U6) displays as silent: it behaves silent.
	if (completion === "silent" || completion === "hold") return "No notification";
	if (completion === "notify") return "Notify me";
	return "Continue automatically";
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

	constructor(
		private readonly theme: Theme,
		private readonly done: () => void,
		private readonly loadTasks: TaskOverlayLoader,
		private readonly loadLog: TaskOverlayLogLoader,
		private readonly killTask: TaskOverlayKiller,
		private readonly restartTask: TaskOverlayRestarter | undefined,
		private readonly bulkRestartTask: TaskOverlayBulkRestarter | undefined,
		private readonly requestRender: () => void,
		private readonly cleanTasks?: TaskOverlayCleaner,
		private readonly loadChainInputs?: TaskOverlayChainLoader,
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

	private async clearConfirmed(successfulOnly: boolean): Promise<void> {
		if (this.busy || !this.cleanTasks) return;
		this.busy = true;
		this.busyOp = null;
		this.confirmClear = null;
		this.requestRender();
		try {
			await this.cleanTasks(successfulOnly);
			this.stopFollow();
			this.expanded = false;
			this.output = '';
			this.detailsScroll = 0;
			this.selected = 0;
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
			const bulkAvailable = this.bulkOffer !== null && !!this.bulkRestartTask;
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
			if (matchesKey(data, "pageup")) {
				this.detailsScroll = Math.max(0, this.detailsScroll - 8);
				this.requestRender();
				return;
			}
			if (matchesKey(data, "pagedown")) {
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
			if (!this.busy && this.cleanTasks && this.finishedCount(false) > 0) {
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

	/** Pre-start state? queued / stashed / paused never ran — no log exists. */
	private static preStartReason(task: PueueTask): string | null {
		const state = taskState(task).state;
		if (state === "queued") return "Queued — waiting for a slot";
		if (state === "stashed") return "Stashed — waiting for delay/enqueue";
		if (state === "paused") return "Paused";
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
		try {
			this.output = await this.loadLog(task);
			this.error = undefined;
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		} finally {
			this.loading = false;
			this.detailsScroll = 0;
			this.requestRender();
		}
	}

	// Visual order: Chains first, then Agents, then Background tasks
	// (matches render). Selection is an index into this order, not into
	// the sorted flat list, so up/down never jumps unexpectedly.
	private chainPartition(): { chainIds: number[]; memberIds: Set<number> } {
		const nodes = this.tasks.map((t) => {
			const meta = taskMetadata(t);
			return { id: t.id, chainAfter: meta.chainAfter, chainId: meta.chainId };
		});
		const depths = chainDepths(nodes);
		const { groups, memberIds } = chainGroups(nodes, depths);
		const chainIds: number[] = [];
		for (const g of groups) chainIds.push(...g.memberIds);
		return { chainIds, memberIds };
	}
	private orderedTasks(): PueueTask[] {
		const { chainIds, memberIds } = this.chainPartition();
		const byId = new Map(this.tasks.map((t) => [t.id, t]));
		const chained = chainIds.map((id) => byId.get(id)!).filter(Boolean);
		const rest = this.tasks.filter((t) => !memberIds.has(t.id));
		const localAgents = rest.filter((t) => !!taskMetadata(t).subagentAgent);
		const shellTasks = rest.filter((t) => !taskMetadata(t).subagentAgent);
		return [...chained, ...localAgents, ...shellTasks];
	}
	private groupOf(task: PueueTask | undefined): 0 | 1 | 2 {
		// 0 = chains, 1 = agents, 2 = shell (tab order).
		if (!task) return 2;
		if (this.chainPartition().memberIds.has(task.id)) return 0;
		return taskMetadata(task).subagentAgent ? 1 : 2;
	}

	private selectedTask(): PueueTask | undefined {
		return this.orderedTasks()[this.selected];
	}

	private moveSelection(delta: number): void {
		const ordered = this.orderedTasks();
		if (ordered.length === 0) return;
		this.selected = Math.min(Math.max(0, this.selected + delta), ordered.length - 1);
		this.confirmStopId = null;
		this.stopFollow();
		this.expanded = false;
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
		this.requestRender();
	}

	/** Chain walk for expanded Details (`←→`/`a`/`d` on a chain row):
	 * `→` next downstream (smallest id waiting on me), `←` first upstream
	 * dep. Returns true when a chain step ran; non-chain rows return false
	 * so the caller falls back to the visual-order move. */
	private stepChain(dir: 1 | -1): boolean {
		const task = this.selectedTask();
		if (!task) return false;
		const nodes = this.tasks.map((t) => ({ id: t.id, chainAfter: taskMetadata(t).chainAfter }));
		const { memberIds } = chainGroups(nodes, chainDepths(nodes));
		if (!memberIds.has(task.id)) return false;
		let targetId: number | undefined;
		if (dir === 1) targetId = downstreamIds(nodes, task.id)[0];
		else targetId = (taskMetadata(task).chainAfter ?? [])[0];
		if (targetId === undefined) return false;
		const ordered = this.orderedTasks();
		const idx = ordered.findIndex((t) => t.id === targetId);
		if (idx < 0) return false;
		this.selected = idx;
		this.confirmStopId = null;
		this.detailsScroll = 0;
		this.stopFollow();
		this.output = "";
		this.pendingReason = null;
		this.loading = true;
		this.requestRender();
		void this.loadLogForSelected();
		return true;
	}

	private stepExpanded(delta: number): void {
		const ordered = this.orderedTasks();
		if (ordered.length === 0) return;
		this.selected = Math.min(Math.max(0, this.selected + delta), ordered.length - 1);
		this.confirmStopId = null;
		this.detailsScroll = 0;
		this.stopFollow();
		this.output = "";
		this.pendingReason = null;
		this.loading = true;
		this.requestRender();
		void this.loadLogForSelected();
	}

	private jumpToGroup(group: 0 | 1 | 2): void {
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
		const groups = [0, 1, 2].filter((g) => ordered.some((t) => this.groupOf(t) === (g as 0 | 1 | 2))) as Array<0 | 1 | 2>;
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
			const tasks = sortTasks(await this.loadTasks());
			this.tasks = tasks;
			const ordered = this.orderedTasks();
			if (selectedId !== undefined) {
				const nextIndex = ordered.findIndex((task) => task.id === selectedId);
				this.selected = nextIndex >= 0 ? nextIndex : Math.min(this.selected, Math.max(0, ordered.length - 1));
			} else {
				this.selected = Math.min(this.selected, Math.max(0, ordered.length - 1));
			}
			this.error = undefined;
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
						this.bulkOffer = this.bulkRestartTask ? this.downstreamOffer(pending.id) : null;
					}
				}
			}
			if (this.expanded && this.selectedTask() && !this.following) {
				const current = this.selectedTask()!;
				const preStart = TaskInspector.preStartReason(current);
				if (preStart !== null) {
					// Pre-start: skip the daemon call (no log exists) and
					// keep the honest pending copy across poll ticks.
					this.output = "";
					this.pendingReason = preStart;
				} else {
					this.pendingReason = null;
					this.output = await this.loadLog(current);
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
		this.loading = true;
		this.requestRender();
		try {
			this.output = await this.loadLog(task);
			this.error = undefined;
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		} finally {
			this.loading = false;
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
		if (!task || this.busy || !this.restartTask) return;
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
		this.bulkOffer = this.bulkRestartTask ? this.downstreamOffer(task.id) : null;
		this.requestRender();
	}
	/** Bulk offer for id: `failed` when a failed link sits downstream
	 * (red chain — the must-exist case), else `all` when any
	 * restartable (done, incl. stopped) link sits downstream (green
	 * re-run). Null when nothing downstream is restartable.
	 * Stopped counts as restartable here (re-runnable), though never
	 * as failed (failure semantics stay in isFailedTask). */
	private downstreamOffer(id: number): BulkRestartMode | null {
		const nodes = this.tasks.map((t) => ({ id: t.id, chainAfter: taskMetadata(t).chainAfter }));
		const byId = new Map(this.tasks.map((t) => [t.id, t]));
		const seen = new Set<number>([id]);
		const queue = downstreamIds(nodes, id);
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
			queue.push(...downstreamIds(nodes, cur));
		}
		return sawRestartable ? "all" : null;
	}

	private async restartConfirmed(taskId: number): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy || !this.restartTask) return;
		const state = taskState(task);
		if (state.state !== "done") return;
		const bulkMode = this.confirmRestartBulk ? (this.confirmBulkMode ?? undefined) : undefined;
		const bulk = bulkMode !== undefined && !!this.bulkRestartTask;
		this.busy = true;
		this.busyOp = "restart";
		this.requestRender();
		try {
			if (bulk) await this.bulkRestartTask!(task, bulkMode!);
			else await this.restartTask(task);
			this.stopFollow();
			this.expanded = false;
			this.output = "";
			this.detailsScroll = 0;
			this.confirmRestartId = null;
			this.confirmRestartBulk = false;
			this.confirmBulkMode = null;
			this.bulkOffer = null;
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

	private async killConfirmed(taskId: number, silent: boolean): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy || !isActiveTask(task)) return;
		this.busy = true;
		this.busyOp = "stop";
		this.requestRender();
		try {
			await this.killTask(task, silent);
			this.stopFollow();
			this.expanded = false;
			this.output = "";
			this.detailsScroll = 0;
			this.confirmStopId = null;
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

	render(width: number): string[] {
		const theme = this.theme;
		const outerWidth = Math.max(50, Math.min(width, 120));
		const innerWidth = outerWidth - 2;
		const rightPadding = 1;
		const contentWidth = innerWidth - rightPadding;
		const metrics = {
			visibleWidth,
			truncate: (value: string, width: number, ellipsis: string) => truncateToWidth(value, width, ellipsis),
		};
		const pad = (value: string): string => padOverlayRow(value, innerWidth, rightPadding, metrics);
		const row = (value: string): string =>
			theme.fg("border", "│") + pad(value) + theme.fg("border", "│");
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
		const hintChainWalk = !!hintSel && this.chainPartition().memberIds.has(hintSel.id);
		const listHint = `w/s move · Enter details${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintClearable ? " · c clear" : ""}${groupHint} · Esc close`;
		const detailsHint = this.following
			? "LIVE watch · Esc stops watch · k stop · f stop watching"
			: `w/s scroll · a/d ${hintChainWalk ? "walk chain" : "switch task"} · Enter collapse · Esc collapse${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintCanWatch ? " · f watch live" : ""}`;
		const lines: string[] = [
			theme.fg("border", `╭${"─".repeat(innerWidth)}╮`),
			row(` ${theme.fg("accent", theme.bold(`Tasks · Current session (${count})`))}`),
			row(` ${theme.fg("dim", this.expanded ? detailsHint : listHint)}`),
			row(""),
		];

		if (this.loading && this.tasks.length === 0) {
			lines.push(row(` ${theme.fg("dim", "Loading tasks...")}`));
		} else if (this.tasks.length === 0) {
			lines.push(row(` ${theme.fg("dim", "No tasks in the current session.")}`));
		} else {
			const orderedSelection = this.orderedTasks();
			const selectedTask = orderedSelection[this.selected];
			const chainNodesAll = this.tasks.map((t) => {
				const meta = taskMetadata(t);
				return { id: t.id, chainAfter: meta.chainAfter, chainId: meta.chainId };
			});
			const chainDepthsAll = chainDepths(chainNodesAll);
			const { groups: chainGroupsAll, memberIds: chainMemberIds } = chainGroups(chainNodesAll, chainDepthsAll);
			const taskByIdAll = new Map(this.tasks.map((t) => [t.id, t]));
			const chainLastAll = chainSiblingLast(chainNodesAll);
			const localAgents = this.tasks.filter((t) => !chainMemberIds.has(t.id) && !!taskMetadata(t).subagentAgent);
			const shellTasks = this.tasks.filter((t) => !chainMemberIds.has(t.id) && !taskMetadata(t).subagentAgent);
			const activeCount = this.tasks.filter(isActiveTask).length;
			const activeAgents = localAgents.filter(isActiveTask).length;
			const activeShell = shellTasks.filter(isActiveTask).length;
			// Summary header like claude-code: Background + active counts
			// (group-switch hint lives in the top header so it shows when idle too).
			if (activeCount > 0) {
				lines.push(row(` ${theme.fg("accent", theme.bold("Background"))} ${theme.fg("dim", `${activeCount} active`)}${activeAgents ? theme.fg("dim", ` · ${activeAgents} agents`) : ""}${activeShell ? theme.fg("dim", ` · ${activeShell} shell`) : ""}`));
				lines.push(row(""));
			}
			// Visual-order index range of this group (Chains head, then
			// agents, then shell).
			const groupStartIndex = (groupTasks: PueueTask[]): number => {
				if (groupTasks.length === 0) return 0;
				const firstId = groupTasks[0]!.id;
				return Math.max(0, orderedSelection.findIndex((t) => t.id === firstId));
			};
			const renderGroup = (title: string, tasks: PueueTask[]) => {
				if (tasks.length === 0) return;
				lines.push(row(` ${theme.fg("accent", theme.bold(`${title} (${tasks.length})`))}`));
				const maxRows = 10;
				// Window follows the visual-order selection so the highlight
				// never hides when a group exceeds maxRows.
				const base = groupStartIndex(tasks);
				const rel = selectedTask ? this.selected - base : -1;
				const inGroup = rel >= 0 && rel < tasks.length;
				const start = inGroup ? Math.min(Math.max(0, rel - maxRows + 1), Math.max(0, tasks.length - maxRows)) : 0;
				const visibleTasks = tasks.slice(start, start + maxRows);
				const taskById = taskByIdAll;
				for (const task of visibleTasks) {
					const presentation = statusPresentation(task);
					const isSelected = selectedTask?.id === task.id;
					const pointer = isSelected ? theme.fg("accent", "❯") : " ";
					const id = `#${task.id}`.padEnd(5);
					const state = theme.fg(presentation.color, statusText(task).padEnd(13));
					const time = timeText(task).padEnd(9);
					const prefixVisible = 1 + 1 + 5 + 1 + 13 + 1 + 9 + 1;
					const avail = Math.max(0, contentWidth - prefixVisible - 1);
					const rawCmd = commandFor(task);
					const deps = taskMetadata(task).chainAfter ?? [];
					let cmd: string;
					if (deps.length === 0) {
						cmd = fitTaskSummary(rawCmd, undefined, avail, metrics);
					} else {
						const depTask = taskById.get(deps[0]!);
						const depState = depTask ? taskState(depTask) : undefined;
						const depGlyph = !depState ? "?" : depState.state !== "done" ? (depState.state === "running" ? "\u25cf" : "\u25f7") : depState.result === "success" ? "\u2713" : isStoppedResult(depState.result) ? "\u25a0" : "\u2717";
						const prefix = chainRowPrefix({ chainAfter: deps, depth: chainDepthsAll.get(task.id) ?? 1, depGlyph, isLast: chainLastAll.get(task.id) ?? true });
						cmd = fitChainRow(rawCmd, prefix, avail, metrics);
					}
					lines.push(row(` ${pointer} ${id} ${state} ${time} ${cmd}`));
				}
				if (tasks.length > maxRows) {
					lines.push(row(`   ${theme.fg("dim", `${start + 1}-${Math.min(start + maxRows, tasks.length)} of ${tasks.length}`)}`));
				}
				lines.push(row(""));
			};
			renderGroup("Agents", localAgents);
			renderGroup("Background tasks", shellTasks);
			// Chains section (plan row 4): members moved out of the two
			// groups above, topo order, subheader only when >1 chain.
			// Rendered FIRST visually — splice after the fact so the
			// existing group code stays untouched.
			if (chainGroupsAll.length > 0) {
				const chainLines: string[] = [];
				const maxRows = 10;
				chainLines.push(row(` ${theme.fg("accent", theme.bold(`Chains (${chainGroupsAll.reduce((n, g) => n + g.memberIds.length, 0)})`))}`));
				for (const group of chainGroupsAll) {
					if (chainGroupsAll.length > 1) {
						chainLines.push(row(`  ${theme.fg("dim", `chain ${group.shortId} · ${group.memberIds.length} links`)}`));
					}
					const members = group.memberIds.map((id) => taskByIdAll.get(id)!).filter(Boolean);
					const base = orderedSelection.findIndex((t) => t.id === members[0]?.id);
					const rel = selectedTask ? this.selected - Math.max(0, base) : -1;
					const inGroup = rel >= 0 && rel < members.length;
					const start = inGroup ? Math.min(Math.max(0, rel - maxRows + 1), Math.max(0, members.length - maxRows)) : 0;
					const visible = members.slice(start, start + maxRows);
					for (const task of visible) {
						const presentation = statusPresentation(task);
						const isSelected = selectedTask?.id === task.id;
						const pointer = isSelected ? theme.fg("accent", "❯") : " ";
						const id = `#${task.id}`.padEnd(5);
						const state = theme.fg(presentation.color, statusText(task).padEnd(13));
						const time = timeText(task).padEnd(9);
						const prefixVisible = 1 + 1 + 5 + 1 + 13 + 1 + 9 + 1;
						const avail = Math.max(0, contentWidth - prefixVisible - 1);
						const rawCmd = commandFor(task);
						const deps = taskMetadata(task).chainAfter ?? [];
						let cmd: string;
						if (deps.length === 0) {
							cmd = fitTaskSummary(rawCmd, undefined, avail, metrics);
						} else {
							const depTask = taskByIdAll.get(deps[0]!);
							const depState = depTask ? taskState(depTask) : undefined;
							const depGlyph = !depState ? "?" : depState.state !== "done" ? (depState.state === "running" ? "\u25cf" : "\u25f7") : depState.result === "success" ? "\u2713" : isStoppedResult(depState.result) ? "\u25a0" : "\u2717";
							const prefix = chainRowPrefix({ chainAfter: deps, depth: chainDepthsAll.get(task.id) ?? 1, depGlyph, isLast: chainLastAll.get(task.id) ?? true });
							cmd = fitChainRow(rawCmd, prefix, avail, metrics);
						}
						chainLines.push(row(` ${pointer} ${id} ${state} ${time} ${cmd}`));
					}
					if (members.length > maxRows) {
						chainLines.push(row(`   ${theme.fg("dim", `${start + 1}-${Math.min(start + maxRows, members.length)} of ${members.length}`)}`));
					}
				}
				chainLines.push(row(""));
				// Splice chains before the first group header line.
				const firstGroupIdx = lines.findIndex((l) => l.includes("Agents (") || l.includes("Background tasks ("));
				if (firstGroupIdx >= 0) lines.splice(firstGroupIdx, 0, ...chainLines);
				else lines.push(...chainLines);
			}
			// Trim trailing blank row if present
			if (lines.length > 0 && lines[lines.length - 1] === row("")) lines.pop();
		}

		if (this.expanded && this.selectedTask()) {
			const task = this.selectedTask()!;
			const status = taskState(task);
			const presentation = statusPresentation(task);
			const timing = taskTiming(task);
			const duration = timing.startedAt && (status.state !== "done" || timing.finishedAt)
				? formatDuration(timing.startedAt, timing.finishedAt)
				: undefined;
			const allLogLines = this.output ? this.output.split("\n").filter((line, index, lines) => index < lines.length - 1 || line.length > 0) : [];
			// Whole-Details scroll (f9): the `Details · #id` header row stays
			// pinned; everything below it (fields + Recent output) is one
			// windowed block so ↑↓ pages Status→logs together.
			const detailLines: string[] = [];
			const drow = (value: string): string => row(value);
			lines.push(row(""));
			lines.push(row(` ${theme.fg("accent", theme.bold(`Details · #${task.id}`))}`));
			detailLines.push(drow(` Status       ${theme.fg(presentation.color, `${statusText(task)}${duration ? ` · ${duration}` : ""}`)}`));
			const addWrappedField = (label: string, value: string) => {
				const prefix = ` ${label}`;
				const avail = Math.max(10, contentWidth - visibleWidth(prefix) - 1);
				const wrapped = wrapTextWithAnsi(value || "", avail);
				for (let i = 0; i < wrapped.length; i++) {
					if (i === 0) detailLines.push(drow(`${prefix} ${wrapped[i]}`));
					else detailLines.push(drow(`${" ".repeat(visibleWidth(prefix) + 1)}${wrapped[i]}`));
				}
			};
			const meta = taskMetadata(task);
			if (meta.chainAfter && meta.chainAfter.length > 0) {
				const parts = meta.chainAfter.map((depId) => {
					const dep = this.tasks.find((t) => t.id === depId);
					if (!dep) return `#${depId} (unknown)`;
					const st = taskState(dep);
					const icon = st.state === "done" ? (st.result === "success" ? "✓ Completed" : isStoppedResult(st.result) ? "■ Stopped" : "✗ Failed") : st.state === "running" ? "● Running" : `◷ ${st.state}`;
					return `#${depId} (${icon})`;
				});
				addWrappedField("Waits on     ", parts.join(", "));
			}
			// Downstream (plan row 4): who waits on ME — reverse
			// `chainAfter` scan, session-local, no daemon call.
			{
				const downNodes = this.tasks.map((t) => ({ id: t.id, chainAfter: taskMetadata(t).chainAfter }));
				const down = downstreamIds(downNodes, task.id);
				if (down.length > 0) {
					const parts = down.map((downId) => {
						const dep = this.tasks.find((t) => t.id === downId);
						if (!dep) return `#${downId} (unknown)`;
						const st = taskState(dep);
						const icon = st.state === "done" ? (st.result === "success" ? "✓ Completed" : isStoppedResult(st.result) ? "■ Stopped" : "✗ Failed") : st.state === "running" ? "● Running" : `◷ ${st.state}`;
						return `#${downId} (${icon})`;
					});
					addWrappedField("Needed by    ", parts.join(", "));
				}
			}
			// Scoped "Chain inputs" row (plan Next §5): upstream context, not
			// ids — only for chain members (chainAfter/chainId present), so
			// non-chain tasks pay no noise. Blob-only via injected loader.
			if ((meta.chainAfter && meta.chainAfter.length > 0) || meta.chainId) {
				try {
					const inputs = this.loadChainInputs?.(task) ?? [];
					if (inputs.length > 0) addWrappedField("Chain inputs", inputs.map((entry) => entry.line).join(" · "));
				} catch {
					// Best-effort row: loader failures must not break Details.
			}
			}
			if (meta.subagentAgent) {
				addWrappedField("Agent       ", `${meta.subagentAgent}${meta.subagentModel ? ` · ${meta.subagentModel}` : ""}${agentThinkingSuffix(meta)}`);
				if (meta.subagentTaskPreview) addWrappedField("Task        ", meta.subagentTaskPreview);
			}
			// Subagent display-command is identical to the Agent line above;
			// show the raw pueue command instead (truthful + copy-pasteable).
			addWrappedField("Command     ", meta.subagentAgent ? String(task.original_command ?? task.command ?? "") : commandFor(task));
			addWrappedField("Directory   ", shortPath(task.path, Math.max(10, contentWidth - 14)));
			addWrappedField("Completion  ", completionText(task));
			if (status.exitCode !== undefined) detailLines.push(drow(` Exit code    ${status.exitCode}`));
			detailLines.push(drow(` Output       ${allLogLines.length ? `${allLogLines.length} lines` : this.pendingReason ?? "No output yet"}`));
			detailLines.push(drow(""));
			detailLines.push(drow(` ${theme.fg("accent", "Recent output")}`));
			if (this.pendingReason) detailLines.push(drow(` ${theme.fg("dim", `(${this.pendingReason} — not started yet)`)}`));
			else if (this.loading) detailLines.push(drow(` ${theme.fg("dim", "Loading output...")}`));
			else if (!this.output) detailLines.push(drow(` ${theme.fg("dim", "No output yet")}`));
			else {
				const logLines = boundedText(this.output, 4_000, "overlay log").split("\n");
				const logWidth = Math.max(10, contentWidth - 1);
				for (const raw of logLines) {
					if (raw === "") detailLines.push(drow(" "));
					else for (const w of wrapTextWithAnsi(raw, logWidth)) detailLines.push(row(` ${w}`));
				}
			}
			// Single window over fields + logs (header stays pinned above).
			{
				const MAX_VISIBLE_DETAILS = 24;
				const maxScroll = Math.max(0, detailLines.length - MAX_VISIBLE_DETAILS);
				this.detailsScroll = Math.max(0, Math.min(this.detailsScroll, maxScroll));
				const visible = detailLines.slice(this.detailsScroll, this.detailsScroll + MAX_VISIBLE_DETAILS);
				for (const detailLine of visible) lines.push(detailLine);
				if (detailLines.length > MAX_VISIBLE_DETAILS) {
					const moreBelow = detailLines.length - (this.detailsScroll + visible.length);
					const moreAbove = this.detailsScroll;
					const pos = `${this.detailsScroll + 1}-${this.detailsScroll + visible.length} of ${detailLines.length}`;
					const hint = moreBelow > 0 && moreAbove > 0 ? `↕ ${pos} · ${moreAbove} above · ${moreBelow} below`
						: moreBelow > 0 ? `↕ ${pos} · ${moreBelow} more below`
						: `↕ ${pos} · ${moreAbove} more above`;
					lines.push(row(` ${theme.fg("dim", hint)}`));
				}
			}
		}
		if (this.error) {
			const avail = Math.max(10, innerWidth - 2);
			for (const w of wrapTextWithAnsi(this.error, avail)) lines.push(row(` ${theme.fg("error", w)}`));
		}
		if (this.confirmClear !== null) {
			const n = this.finishedCount(this.confirmClear === 'successful');
			lines.push(row(''));
			lines.push(
				row(
					` ${theme.fg('warning', theme.bold(`Clear ${n} finished? `))}` +
						theme.fg('dim', 'c = all finished · f = successful only · esc = cancel'),
				),
			);
		} else if (this.confirmStopId !== null) {
			lines.push(row(""));
			lines.push(
				row(
					` ${theme.fg("warning", theme.bold(`Stop #${this.confirmStopId}? `))}` +
						theme.fg("dim", "k/y = stop · x = silent kill · esc = cancel"),
				),
			);
		} else if (this.confirmRestartId !== null) {
			const target = this.tasks.find((t) => t.id === this.confirmRestartId);
			const failed = target ? isFailedTask(target) : true;
			const stopped = target ? isStoppedResult(taskState(target).result) : false;
			const offer = this.confirmRestartBulk ? this.confirmBulkMode : this.bulkOffer;
			const offerBulk = offer !== null && !!this.bulkRestartTask;
			const downCount = offerBulk && target
				? downstreamIds(this.tasks.map((t) => ({ id: t.id, chainAfter: taskMetadata(t).chainAfter })), target.id).length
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
			lines.push(row(""));
			lines.push(
				row(
					` ${theme.fg("warning", theme.bold(title))}` +
						theme.fg("dim", offerBulk ? "r/y = single · b = + downstream · esc = cancel" : "r/y = restart (log overwritten) · esc = cancel"),
				),
			);
		} else if (this.busy) lines.push(row(` ${theme.fg("warning", this.busyOp === "restart" ? "Restarting task..." : "Stopping task...")}`));
		// Bottom padding (f6): breathing room between content and border.
		lines.push(row(""));
		lines.push(theme.fg("border", `╰${"─".repeat(innerWidth)}╯`));
		return lines;
	}

	invalidate(): void {}

	dispose(): void {
		this.stopFollow();
		clearInterval(this.timer);
	}
}
