import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { boundedTail } from "../../lib/output-limits.ts";
import { getPueueBin, spawnFollow } from "../backend/pueue-process.ts";
import {
	isActiveTask,
	isFailedTask,
	isStoppedResult,
	taskState,
	type PueueTask,
} from "../model/task-state.ts";
import { taskMetadata } from "../model/task-label.ts";

import { POLL_MS } from "../backend/pueue-process.ts";
import { fitBody, type OverlayTextMetrics } from "./overlay-layout.ts";
import { composeFrame, frameTailRows } from "./overlay-frame.ts";
import { findWorktreeRecord } from "./worktree-record.ts";
import { buildDetailsRows, DEEP_OUTPUT_MAX_CHARS } from "./overlay-details.ts";
import type { InboxState } from "./inbox-state.ts";
import { hasMessageTraffic, messageBodyRows, messageCounts, messageStamp, type PeerMessages } from "./message-section.ts";
import { PeerRows, type PeerRowsFn } from "./peer-section.ts";
import { cursorRow, jumpSection as jumpDocSectionRow, moveCursor, reconcileDocumentCursor, sectionRanges, selectionAnchorId, selectionFromRow, snapToDataRow, viewport, type DocRow, type DocumentSelection } from "./overlay-document.ts";
import { buildListDocument, sortTasks } from "./overlay-list-view.ts";
import { MessagePane } from "./message-pane.ts";
import { modalIsStale, modalKey, type Modal } from "./overlay-modal.ts";
import { downstreamOffer, modalBanner, preStartReason } from "./inspector-prompts.ts";
import { commandFor, statusPresentation, statusText, timeText } from "./task-row-format.ts";
import {
	capacityFor,
	detailWindow,
	overlayPlan,
	overlayRowBudget,
	twoPaneSplit,
	type OverlayPlan,
} from "./overlay-budget.ts";
import type { TaskBackend } from "../backend/task-backend.ts";
import type { BulkRestartMode } from "../backend/task-backend.ts";
import { logLinesFor, logMtimeMs } from "../backend/task-backend.ts";

function outputHint(deep: boolean): string {
	return deep ? "o less" : "o more";
}


const STRUCTURE_METRICS: OverlayTextMetrics = {
	visibleWidth: (value) => value.length,
	truncate: (value) => value,
	wrap: (value) => [value],
};

/** The watch stream's own initial window: the live view has always opened
 * with this much history, and a mode switch must not quietly narrow it. */
const FOLLOW_SEED_LINES = 50;

/** Re-render at most every Nth follow chunk: a burst can deliver ~100
 * lines/s, which a synchronous render() cannot keep up with. */
const FOLLOW_RENDER_EVERY = 10;

/** The shallow live buffer bound, in characters. */
const FOLLOW_TAIL_CHARS = 4_000;

export class TaskInspector implements Component {
	private tasks: PueueTask[] = [];
	private selected = 0;
	/** The Messages pseudo-row sits BELOW every task row. `selectedTask`
	 * returns undefined while it is focused, which is what keeps the
	 * task-only keys (k/r/o/f, Details) away from it. */
	private readonly messages: MessagePane;
	private expanded = false;
	private peerIndex = -1;
	private selectedPeerInstanceId: string | undefined;
	private output = "";
	private inbox: InboxState | undefined;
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
	private deep = false;
	private modal: Modal | null = null;
	private busyOp: "stop" | "restart" | null = null;

	// Live watch (`f` on expanded running Details): single `pueue follow -l`
	// stream for the selected id. Opt-in only — polling stays the default
	// for all states.
	private followAbort: AbortController | null = null;
	private followTaskId: number | null = null;
	private followBuffer = "";
	private followChunks = 0;
	private following = false;
	private readonly timer: ReturnType<typeof setInterval>;
	// Log-mtime cache: populated on the refresh() poll tick for active
	// tasks, read by render(), so the sync statSync never runs on the
	// per-redraw path.
	private readonly activityMtimeCache = new Map<number, number | undefined>();
	private readonly nowIso?: string;
	private readonly peerMessages: () => PeerMessages;
	private readonly peers: () => number;
	private readonly peerRows: PeerRows;
	private peerTotal = 0;
	// The list pane is one flat scrollable document (Subagents, Shell, Peers,
	// Messages). `docCursor` indexes `docRows`; the semantic selection fields
	// (`selected`, `peerIndex`, `messages.focused`) are derived from the row
	// under it, so a poll that drops a row clamps the cursor instead of
	// leaving the selection on a row that no longer exists.
	//
	// The cursor can land on a row without a key press (first render, a poll
	// that moved it, an empty task list); that row still drives the selection.
	private docRows: DocRow[] = [];
	private docCursor = 0;
	private docScroll = 0;
	private docCursorId: string | undefined;
	private docAnchor: string | undefined;
	private docListWidth = 80;
	private docViewRows = 0;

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
		options?: { nowIso?: string; peerMessages?: () => PeerMessages; peers?: () => number; peerRows?: PeerRowsFn },
	) {
		this.nowIso = options?.nowIso;
		this.peerMessages = options?.peerMessages ?? (() => ({}));
		this.peers = options?.peers ?? (() => 0);
		this.peerRows = new PeerRows(options?.peerRows);
		this.messages = new MessagePane(this.peerMessages);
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
					return;
			}
		}
		if (matchesKey(data, "escape")) {
			if (this.peerRows.paneOpen) {
				this.peerRows.closePane();
				this.requestRender();
				return;
			}
			if (this.expanded) {
				this.stopFollow();
				this.expanded = false;
				this.output = "";
				this.detailsScroll = 0;
				this.deep = false;
				this.requestRender();
				return;
			}
			this.done();
			return;
		}
		const peerPaneScroll = this.peerRows.paneOpen && this.peerIndex >= 0;
		if (this.expanded || peerPaneScroll) {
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
				if (this.messages.focused || this.peerRows.paneOpen) return;
				if (this.stepChain(-1)) return;
				this.stepExpanded(-1);
				return;
			}
			if (matchesKey(data, "right") || data === "d" || data === "D") {
				if (this.messages.focused || this.peerRows.paneOpen) return;
				if (this.stepChain(1)) return;
				this.stepExpanded(1);
				return;
			}
		} else {
			if (matchesKey(data, "up") || data === "w" || data === "W") {
				this.moveSelection(-1, true);
				return;
			}
			if (matchesKey(data, "down") || data === "s" || data === "S") {
				this.moveSelection(1, true);
				return;
			}
			if (matchesKey(data, "home")) {
				this.moveCursorTo(0);
				return;
			}
			if (matchesKey(data, "end")) {
				this.moveCursorTo(this.ensureDocRows().length - 1);
				return;
			}
			if (matchesKey(data, "pageUp")) {
				this.moveSelection(-this.docPageRows());
				return;
			}
			if (matchesKey(data, "pageDown")) {
				this.moveSelection(this.docPageRows());
				return;
			}
		}
		if (matchesKey(data, "tab")) {
			this.jumpDocSection(1);
			return;
		}
		if (matchesKey(data, "shift+tab")) {
			this.jumpDocSection(-1);
			return;
		}
		if (data === "[" || data === "]") {
			this.cycleGroup(data === "]" ? 1 : -1);
			return;
		}
		if (matchesKey(data, "return")) {
			if (cursorRow(this.ensureDocRows(), this.docCursor)?.kind === "section") return;
			if (this.messages.focused) {
				this.expanded = !this.expanded;
				this.detailsScroll = 0;
				if (this.expanded) {
					this.peerRows.closePane();
				} else {
					this.messages.clearSelection();
				}
				this.requestRender();
				return;
			}
			if (this.peerIndex >= 0) {
				const peer = this.peerRows.all[this.peerIndex];
				if (peer) this.peerRows.togglePane(peer.instanceId);
				this.requestRender();
				return;
			}
			const openingDetails = !this.expanded && !!this.selectedTask() && !this.busy;
			if (openingDetails) this.peerRows.closePane();
			void this.toggleDetails();
			return;
		}
		if (this.messages.focused || this.peerIndex >= 0 || !this.cursorOnTaskRow()) return;
		if (data === "k" || data === "K") {
			this.armStopConfirm();
			return;
		}
		if (data === "r" || data === "R") {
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
		if (data === "o" || data === "O") {
			if (!this.expanded || this.busy) return;
			this.setDeep(!this.deep);
			return;
		}
		if (data === "f" || data === "F") {
			if (this.expanded && !this.busy) {
				if (this.following) this.stopFollow();
				else this.startFollow();
			}
			return;
		}
	}

	private async loadLogForSelected(): Promise<void> {
		const task = this.selectedTask();
		if (!task) return;
		const preStart = preStartReason(task);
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

	private orderedTasks(): PueueTask[] {
		const localAgents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent);
		const shellTasks = this.tasks.filter((t) => !taskMetadata(t).subagentAgent);
		return [...localAgents, ...shellTasks];
	}
	private groupOf(task: PueueTask | undefined): 0 | 1 {
		if (!task) return 1;
		return taskMetadata(task).subagentAgent ? 0 : 1;
	}

	private selectedTask(): PueueTask | undefined {
		return this.messages.focused ? undefined : this.orderedTasks()[this.selected];
	}

	/** Toggle the full-output window for the selected task: ON reloads the
	 * wider output, OFF falls back to the already-fetched `output`.
	 * Entering deep drops live watch, whose chunks replace `output` and
	 * would overwrite the deep fetch under the "· full" label. */
	private setDeep(next: boolean): void {
		this.deep = next;
		if (!next) {
			this.requestRender();
			return;
		}
		this.detailsScroll = 0;
		if (this.following) this.stopFollow();
		this.requestRender();
		const task = this.selectedTask();
		if (!task || preStartReason(task) !== null) return;
		void this.loadLogInto(task, false);
	}

	/** Shared selection reset: confirm cleared, follow killed, output
	 * cleared, scroll home. `collapse` additionally closes Details.
	 *
	 * `deep` is display state per selected task, not per session, so it is
	 * reset here with the rest: an `o` left on would silently make the next
	 * task deep too. */
	private resetSelection(collapse: boolean): void {
		this.modal = null;
		this.stopFollow();
		if (collapse) this.expanded = false;
		this.output = "";
		this.pendingReason = null;
		this.detailsScroll = 0;
		this.deep = false;
		this.inbox = undefined;
	}

	private moveSelection(delta: number, wrap = false): void {
		const rows = this.ensureDocRows();
		if (rows.length === 0) return;
		this.moveCursorTo(moveCursor(rows, this.docCursor, delta, { wrap }));
	}

	private docPageRows(): number {
		return Math.max(1, this.docViewRows);
	}

	private moveCursorTo(index: number): void {
		const rows = this.ensureDocRows();
		if (rows.length === 0) return;
		// A section header is structure, never a cursor stop, so every
		// position funnels through here and lands on a data row.
		const at = snapToDataRow(rows, index);
		this.docCursor = at;
		const row = rows[at];
		this.docCursorId = row?.id;
		if (row) this.applyCursorRow(row);
		this.requestRender();
	}

	private jumpDocSection(dir: 1 | -1): void {
		this.moveCursorTo(jumpDocSectionRow(this.ensureDocRows(), this.docCursor, dir));
	}

	private docLeadInput(): { summary?: string; emptyText?: string } {
		if (this.tasks.length === 0) {
			return { emptyText: ` ${this.theme.fg("dim", this.loading ? "Loading tasks..." : "No tasks in the current session.")}` };
		}
		const activeCount = this.tasks.filter(isActiveTask).length;
		if (activeCount === 0) return {};
		const activeAgents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent && isActiveTask(t)).length;
		const activeShell = activeCount - activeAgents;
		const theme = this.theme;
		return { summary: ` ${theme.fg("accent", theme.bold("Background"))} ${theme.fg("dim", `${activeCount} active`)}${activeAgents ? theme.fg("dim", ` · ${activeAgents} agents`) : ""}${activeShell ? theme.fg("dim", ` · ${activeShell} shell`) : ""}${this.peerTotal > 0 ? theme.fg("dim", ` · peers ${this.peerTotal}`) : ""}` };
	}

	private ensureDocRows(): DocRow[] {
		if (this.docRows.length === 0) {
			const agents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent);
			const shells = this.tasks.filter((t) => !taskMetadata(t).subagentAgent);
			this.docRows = buildListDocument({
				theme: this.theme,
				metrics: STRUCTURE_METRICS,
				width: this.docListWidth,
				agents,
				shells,
				peers: this.peerRows.all,
				messages: this.peerMessages(),
				nowIso: this.nowIso,
				cursorId: this.docCursorId,
				...this.docLeadInput(),
			});
			this.reconcileDocCursor();
		}
		return this.docRows;
	}

	private selectionSnapshot(): DocumentSelection {
		return {
			selected: this.selected,
			peerIndex: this.peerIndex,
			selectedPeerInstanceId: this.selectedPeerInstanceId,
			messagesFocused: this.messages.focused,
			messagesSelectedId: this.messages.selectedId,
		};
	}

	private applySelection(next: DocumentSelection): void {
		this.selected = next.selected;
		this.peerIndex = next.peerIndex;
		this.selectedPeerInstanceId = next.selectedPeerInstanceId;
		this.messages.focused = next.messagesFocused;
		this.messages.selectedId = next.messagesSelectedId;
	}

	private anchorRowId(): string | undefined {
		return selectionAnchorId(this.selectionSnapshot(), this.orderedTasks());
	}

	private reconcileDocCursor(): number {
		const rows = this.docRows;
		if (rows.length === 0) {
			this.docCursor = 0;
			this.docCursorId = undefined;
			return 0;
		}
		const state = reconcileDocumentCursor(rows, this.anchorRowId(), {
			index: this.docCursor,
			id: this.docCursorId,
			anchor: this.docAnchor,
		});
		this.docAnchor = state.anchor;
		this.docCursor = state.index;
		this.docCursorId = state.id;
		this.syncCursorSelection(rows[state.index]);
		return state.index;
	}

	private cursorOnTaskRow(): boolean {
		return cursorRow(this.ensureDocRows(), this.docCursor)?.kind === "task";
	}

	private syncCursorSelection(row: DocRow | undefined): void {
		const next = selectionFromRow(row, this.orderedTasks(), this.peerRows.all, this.selectionSnapshot());
		if (next) this.applySelection(next);
	}

	private applyCursorRow(row: DocRow): void {
		this.syncCursorSelection(row);
		this.peerRows.followPane(this.peerIndex < 0 ? undefined : this.peerRows.all[this.peerIndex]?.instanceId);
		this.docAnchor = this.anchorRowId();
		this.resetSelection(true);
	}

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

	private stepTo(idx: number): void {
		this.selected = idx;
		this.messages.focused = false;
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
		this.messages.focused = false;
		this.peerIndex = -1;
		this.selectedPeerInstanceId = undefined;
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
			try {
				this.peerTotal = this.peers();
			} catch {
			}
			if (this.peerRows.enabled) await this.peerRows.refresh();
			if (this.selectedPeerInstanceId !== undefined) {
				const peerIndex = this.peerRows.all.findIndex((peer) => peer.instanceId === this.selectedPeerInstanceId);
				this.peerIndex = peerIndex;
				if (peerIndex < 0) this.selectedPeerInstanceId = undefined;
			}
			const ordered = this.orderedTasks();
			if (selectedId !== undefined) {
				const nextIndex = ordered.findIndex((task) => task.id === selectedId);
				this.selected = nextIndex >= 0 ? nextIndex : Math.min(this.selected, Math.max(0, ordered.length - 1));
				if (nextIndex < 0) {
					this.output = "";
					this.pendingReason = null;
					this.detailsScroll = 0;
					this.deep = false;
					this.inbox = undefined;
				}
				// Selection moved under a live follow stream: kill it so
				// old-task output never renders under the new task. The
				// expanded branch below reloads.
				if (this.following && this.selectedTask()?.id !== this.followTaskId) this.stopFollow();
			} else {
				this.selected = Math.min(this.selected, Math.max(0, ordered.length - 1));
			}
			this.error = undefined;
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
			if (this.modal !== null) {
				const live = this.modal;
				const stale = modalIsStale(
					live,
					(id) => tasks.find((t) => t.id === id),
					(t: PueueTask) => isActiveTask(t),
					(t: PueueTask) => taskState(t).state === "done",
				);
				if (stale) this.modal = null;
				else if (live.kind === "restart" && live.bulkOffer !== null) {
					this.modal = { kind: "restart", taskId: live.taskId, bulkOffer: downstreamOffer(this.tasks, live.taskId) };
				}
			}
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
				const preStart = preStartReason(current);
				if (preStart !== null) {
					this.logRequest++;
					this.output = "";
					this.pendingReason = preStart;
				} else {
					this.pendingReason = null;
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
			const handle = spawnFollow(
				task.id,
				Math.max(FOLLOW_SEED_LINES, logLinesFor(task, this.deep)),
				(chunk) => {
					if (abort.signal.aborted) return;
					if (this.followTaskId !== task.id) return; // stale stream
					this.onFollowChunk(chunk);
				},
				abort.signal,
			);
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

	/** Fold one follow chunk into the live buffer and the displayed output.
	 *
	 * The buffer carries the SAME bound the pane will display: capping it at
	 * the shallow 4k would leave `o` empty in live mode, because the bytes the
	 * wider window needs are already dropped. The pane's own bound only
	 * truncates, never widens, so a deep buffer stays honest in the default
	 * view.
	 *
	 * The TAIL is kept: a follow chunk is the newest output, and the buffer is
	 * bounded, so a head-keeping cut would throw away the very bytes the chunk
	 * just delivered. */
	private onFollowChunk(chunk: string): void {
		this.followChunks++;
		this.followBuffer = boundedTail(
			this.followBuffer + chunk,
			this.deep ? DEEP_OUTPUT_MAX_CHARS : FOLLOW_TAIL_CHARS,
			"follow stream",
		);
		this.output = this.followBuffer;
		this.loading = false;
		this.detailsScroll = Number.MAX_SAFE_INTEGER;
		if (this.followChunks % FOLLOW_RENDER_EVERY === 1) this.requestRender();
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
		const preStart = preStartReason(task);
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
	 * overlay state.
	 *
	 * The MODE is part of what a result means: a deep window that lands
	 * after the user pressed `o` again would put the wider output under
	 * the shallow label. A result fetched in the other mode is stale, so
	 * it is dropped — the pane keeps the window it was already showing. */
	private logRequest = 0;

	/** Shared log-load tail: fetch via the backend, error into the
	 * overlay line, settle loading + scroll + render identically.
	 * Stale results (selection moved or Details collapsed mid-await)
	 * are dropped, never written into the new selection's view. */
	private async loadLogInto(task: PueueTask, resetScroll: boolean): Promise<void> {
		const request = ++this.logRequest;
		const taskId = task.id;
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
		if (state.state !== "done") return;
		this.modal = { kind: "restart", taskId: task.id, bulkOffer: downstreamOffer(this.tasks, task.id) };
		this.requestRender();
	}
	private async restartConfirmed(taskId: number, bulkMode: BulkRestartMode | undefined): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy) return;
		const state = taskState(task);
		if (state.state !== "done") return;
		const clearModal = () => { this.modal = null; };
		if (bulkMode !== undefined) await this.runOp("restart", () => this.backend.bulkRestart(task, bulkMode), clearModal);
		else await this.runOp("restart", () => this.backend.restart(task), clearModal);
	}

		private async killConfirmed(taskId: number, silent: boolean): Promise<void> {
		const task = this.tasks.find((t) => t.id === taskId);
		if (!task || this.busy || !isActiveTask(task)) return;
		await this.runOp("stop", () => this.backend.kill(task, silent), () => { this.modal = null; });
	}

	/** The list pane's visible rows: the flat document built from the current
	 * data, windowed to `contentRowCount`, with each section header's range
	 * hint appended. */
	private renderListCell(opts: {
		theme: Theme;
		metrics: OverlayTextMetrics;
		listWidth: number;
		contentRowCount: number;
	}): string[] {
		const { theme, metrics, listWidth, contentRowCount } = opts;
		const localAgents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent);
		const shellTasks = this.tasks.filter((t) => !taskMetadata(t).subagentAgent);
		const peerMessages = this.peerMessages();
		if (this.messages.focused && !hasMessageTraffic(peerMessages)) this.messages.focused = false;
		const { summary, emptyText } = this.docLeadInput();
		this.docListWidth = listWidth;
		const docInput = {
			theme,
			metrics,
			width: listWidth,
			agents: localAgents,
			shells: shellTasks,
			peers: this.peerRows.all,
			messages: peerMessages,
			nowIso: this.nowIso,
			emptyText,
			summary,
		};
		// The pointer is drawn from the cursor id, which the reconcile below
		// may move: build once to learn where the cursor lands, then rebuild
		// so the pointer is on the right row in the SAME frame.
		const builtWith = this.docCursorId;
		this.docRows = buildListDocument({ ...docInput, cursorId: builtWith });
		const docCursor = this.reconcileDocCursor();
		if (this.docCursorId !== builtWith) {
			this.docRows = buildListDocument({ ...docInput, cursorId: this.docCursorId });
		}
		const view = viewport(this.docRows, docCursor, contentRowCount, this.docScroll);
		this.docScroll = view.start;
		this.docViewRows = contentRowCount;
		const listRowLines = view.lines;
		for (const range of sectionRanges(this.docRows, view.start, listRowLines.length)) {
			const line = listRowLines[range.index - view.start];
			if (line !== undefined) {
				listRowLines[range.index - view.start] = `${line}${theme.fg("dim", ` [${range.from}-${range.to} of ${range.total}]`)}`;
			}
		}
		return listRowLines;
	}

	/** The Detail pane's rows: the pinned header plus the windowed body,
	 * with a pager when the body is taller than the window. Exact height,
	 * so the caller can rely on it to stay inside the budget. */
	private detailWindowRows(detailCell: string[], detailOpen: boolean, rows: number, theme: Theme): string[] {
		if (!detailOpen || rows <= 0) return [];
		const headerLine = detailCell[0] ?? "";
		const body = detailCell.slice(1);
		const scroll = this.detailsScroll;
		if (rows === 1) return [body[0] ?? headerLine];
		const wantsPager = body.length > rows - 1;
		const { needsPager, capacity } = capacityFor(rows, wantsPager);
		const windowed = detailWindow(body.length, capacity, scroll);
		this.detailsScroll = windowed.start;
		const out = [headerLine, ...body.slice(windowed.start, windowed.start + windowed.count)];
		if (needsPager) {
			const pos = `${windowed.start + 1}-${windowed.start + windowed.count} of ${body.length}`;
			const hint = windowed.below > 0 && windowed.above > 0
				? `↕ ${pos} · ${windowed.above} above · ${windowed.below} below`
				: windowed.below > 0 ? `↕ ${pos} · ${windowed.below} more below`
				: `↕ ${pos} · ${windowed.above} more above`;
			out.push(` ${theme.fg("dim", hint)}`);
		}
		return out;
	}

	/** The frame's tail rows: the error banner first, then the armed
	 * confirmation (or the busy line). Returns the budget plan alongside so
	 * the caller can size the content area from the same arithmetic.
	 *
	 * The tail is sized FIRST: every row it holds is a row the frame emits,
	 * and a pending confirmation is the user's outstanding action. The budget
	 * module divides the rows and says which of them survive — the view does
	 * not restate the arithmetic. */
	private renderTailLines(opts: {
		theme: Theme;
		metrics: OverlayTextMetrics;
		innerWidth: number;
		rightPadding: number;
		contentWidth: number;
		budget: number;
		hasDetails: boolean;
		paneOpen: boolean;
	}): { plan: OverlayPlan; tail: string[] } {
		const { theme, metrics, innerWidth, rightPadding, contentWidth, budget, hasDetails, paneOpen } = opts;
		const tail: string[] = [];
		const tailRow = (value: string): string => frameTailRows([value], theme, metrics, innerWidth, rightPadding)[0]!;
		// A backend error is arbitrary text (a daemon dump can be dozens of
		// lines), so it cannot be appended unbounded: it would push the frame
		// past the budget and pi-tui would clip the bottom of the overlay.
		const errorLines = this.error ? fitBody(this.error, contentWidth, metrics) : [];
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
			spacers: !hasDetails || paneOpen,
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
		if (this.modal !== null) {
			const banner = modalBanner(this.modal, theme, this.tasks, (successfulOnly) => this.finishedCount(successfulOnly));
			if (plan.separator > 0) tail.push(tailRow(""));
			tail.push(tailRow(banner));
		} else if (this.busy) tail.push(tailRow(` ${theme.fg("warning", this.busyOp === "restart" ? "Restarting task..." : "Stopping task...")}`));
		return { plan, tail };
	}

	/** The Detail pane's unwindowed rows: peer pane, Messages pane, or task
	 * Details, whichever is open. */
	private renderDetailCell(opts: {
		theme: Theme;
		metrics: OverlayTextMetrics;
		detailWidth: number;
		selectedTask: PueueTask | undefined;
		hasPeerPane: boolean;
		hasMessages: boolean;
		hasDetails: boolean;
	}): string[] {
		const { theme, metrics, detailWidth, selectedTask, hasPeerPane, hasMessages, hasDetails } = opts;
		const messageSelected = this.messages.selected();
		const messageTotals = messageCounts(this.peerMessages());
		return hasPeerPane
			? this.peerRows.detailLines(this.peerMessages(), detailWidth, theme)
			: hasMessages
			? [
				` ${theme.fg("accent", theme.bold(`Messages (${messageTotals.total})`))}`,
				...(messageSelected
					? [` ${theme.fg("dim", `${messageStamp(messageSelected.at)} ${messageSelected.direction === "in" ? "←" : "→"} ${messageSelected.peer}`)}`]
					: []),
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
	}

	/** The header hint row: which keys are live right now.
	 *
	 * Two-pane keeps both surfaces live at once, so the header describes
	 * both; every other shape describes whichever single surface is up.
	 * `o` sits third and stays terse: this hint renders in the LIST pane's
	 * header, the narrow half of a two-pane frame, and everything past its
	 * width is clipped. A longer label here pushed `a/d switch task` off the
	 * row entirely, and a key the user cannot see is a key that does not
	 * exist. Which output mode is ACTIVE is stated by the section label in
	 * the pane itself, so the hint only has to name the key. */
	private renderHeaderHint(keys: {
		groupHint: string;
		hintCanStop: boolean;
		hintCanRestart: boolean;
		hintCanWatch: boolean;
		hintClearable: boolean;
		hintHasEdge: boolean;
		pane: boolean;
	}): string {
		const { groupHint, hintCanStop, hintCanRestart, hintCanWatch, hintClearable, hintHasEdge } = keys;
		const listHint = this.messages.focused || this.peerIndex >= 0
			? `w/s move · Enter details${groupHint} · Esc close`
			: `w/s move · Enter details${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintClearable ? " · c clear" : ""}${groupHint} · Esc close`;
		const detailsHint = this.following
			? "LIVE watch · Esc stops watch · k stop · f stop watching"
			: `w/s scroll · a/d ${hintHasEdge ? "walk deps" : "switch task"} · ${outputHint(this.deep)} · Enter collapse · Esc collapse${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintCanWatch ? " · f watch live" : ""}`;
		const paneHint = [
			"Esc collapse",
			`w/s ${this.expanded ? "scroll" : "move"}`,
			outputHint(this.deep),
			`a/d ${hintHasEdge ? "walk deps" : "switch task"}`,
			...(hintCanStop ? ["k stop"] : []),
			...(hintCanRestart ? ["r restart"] : []),
			...(hintCanWatch ? ["f watch"] : []),
		].join(" · ");
		return keys.pane
			? paneHint
			: this.expanded ? detailsHint : listHint;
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
		const groupHint = " · tab sections";
		// Contextual hints: `r` only names restart when the selection is
		// actually restartable (any done state, incl. stopped — the daemon
		// accepts `restart -i` on all of them) — otherwise the static
		// label lies on running tasks while `armRestartConfirm` no-ops.
		// A focused peer row swallows the task keys, so the hints go with it.
		const hintSel = this.messages.focused || this.peerIndex >= 0 || !this.cursorOnTaskRow() ? undefined : this.orderedTasks()[this.selected];
		const hintState = hintSel ? taskState(hintSel) : undefined;
		const hintCanStop = !!hintSel && isActiveTask(hintSel);
		const hintCanRestart = !!hintSel && !!hintState && hintState.state === "done";
		const hintCanWatch = !!hintSel && !!hintState && hintState.state === "running";
		const hintClearable = this.peerIndex < 0 && this.finishedCount(false) > 0;
		const hintHasEdge = !!hintSel && (((taskMetadata(hintSel).chainAfter ?? []).length > 0) || this.tasks.some((t) => (taskMetadata(t).chainAfter ?? []).includes(hintSel.id)));

		// pi-tui hard-slices render()'s tail past `maxHeight` with no marker,
		// so every row emitted here must fit the budget or it becomes
		// unreachable by any key. Wide terminals put the list and Details
		// side by side: they divide columns, not rows, so a full-concurrency
		// burst cannot squeeze Details out. Narrow terminals stack them and
		// divide the rows instead.
		const budget = overlayRowBudget(this.terminalRows());
		const ordered = this.orderedTasks();
		if (this.peerIndex >= this.peerRows.all.length) {
			this.peerIndex = -1;
			this.selectedPeerInstanceId = undefined;
		}
		const selectedTask = this.messages.focused || this.peerIndex >= 0 ? undefined : ordered[this.selected];
		const hasDetails = this.expanded && !!selectedTask;
		const hasMessages = this.expanded && this.messages.focused;
		const hasPeerPane = this.peerRows.paneOpen;
		const detailOpen = hasDetails || hasMessages || hasPeerPane;
		// The pane split is a function of BOTH width and whether Details is open.
		// Keying it on width alone drew the divider on a collapsed list, leaving
		// an empty right half and stealing most of the list's columns.
		const pane = detailOpen ? twoPaneSplit(contentWidth) : null;
		const listWidth = pane ? pane.list : contentWidth;
		const detailWidth = pane ? pane.details : contentWidth;
		const headerHint = this.renderHeaderHint({
			groupHint,
			hintCanStop,
			hintCanRestart,
			hintCanWatch,
			hintClearable,
			hintHasEdge,
			pane: pane !== null,
		});

		const { plan, tail } = this.renderTailLines({
			theme,
			metrics,
			innerWidth,
			rightPadding,
			contentWidth,
			budget,
			hasDetails,
			paneOpen: pane !== null,
		});

		const contentRowCount = plan.content;
		const showHint = plan.hint;
		const showSpacers = plan.spacers > 0;

		const listRowLines = this.renderListCell({
			theme,
			metrics,
			listWidth,
			contentRowCount,
		});

		const detailCell = this.renderDetailCell({
			theme,
			metrics,
			detailWidth,
			selectedTask,
			hasPeerPane,
			hasMessages,
			hasDetails,
		});
		const detailWindowRows = (rows: number): string[] =>
			this.detailWindowRows(detailCell, detailOpen, rows, theme);

		let listRows: string[];
		let detailRowList: string[];
		if (pane) {
			listRows = listRowLines;
			detailRowList = detailWindowRows(contentRowCount);
		} else if (!detailOpen) {
			listRows = listRowLines;
			detailRowList = [];
		} else {
			const page = detailWindowRows(contentRowCount);
			if (page.length > 0) {
				listRows = [];
				detailRowList = page;
			} else {
				listRows = listRowLines;
				detailRowList = [];
			}
		}

		const selfRef = this.peerMessages().inbox?.self.ref;
		return composeFrame({
			theme,
			metrics,
			innerWidth,
			rightPadding,
			pane,
			title: `Tasks · Current session (${count})${selfRef ? ` · you: ${selfRef}` : ""}`,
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
