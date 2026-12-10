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
	detailWindow,
	overlayPlan,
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
import { logLinesFor, logMtimeMs } from "../backend/task-backend.ts";

/** Header-hint label for the full-output key. One string for both hint
 * shapes, so the two headers cannot describe the same key differently; it is
 * deliberately short because the two-pane hint row is clipped at the list
 * column's width. */
function outputHint(deep: boolean): string {
	return deep ? "o less" : "o more";
}


/** Metrics for the pre-render document build in `ensureDocRows`: the row
 * text is never shown, only the ids and order matter, so the fitters can
 * be identity functions. */
const STRUCTURE_METRICS: OverlayTextMetrics = {
	visibleWidth: (value) => value.length,
	truncate: (value) => value,
	wrap: (value) => [value],
};

export class TaskInspector implements Component {
	private tasks: PueueTask[] = [];
	private selected = 0;
	/** The Messages pseudo-row sits BELOW every task row, matching where
	 * `buildList` renders it. `selectedTask` returns undefined while it is
	 * focused, which is what keeps the task-only keys (k/r/o/f, Details)
	 * away from it. */
	private readonly messages: MessagePane;
	private expanded = false;
	private peerIndex = -1;
	/** The peer the cursor is on, by its stable instance id. `peerIndex` is
	 * its position in the current row order, which a poll can reshuffle; the
	 * instance id is what survives, so refresh() re-derives the index from
	 * it. The display ref is mutable and must not carry the selection. */
	private selectedPeerInstanceId: string | undefined;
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
	private readonly peers: () => number;
	private readonly peerRows: PeerRows;
	// Peer count cached per poll tick: the registry probe scans and stats
	// every registration file, which is too much for render()'s redraw rate.
	private peerTotal = 0;
	// The list pane is one flat scrollable document (Subagents, Shell, Peers,
	// Messages). `docCursor` indexes `docRows`; the semantic selection fields
	// (`selected`, `peerIndex`, `messages.focused`) are derived from the row
	// under it, so a poll that drops a row clamps the cursor instead of
	// leaving the selection on a row that no longer exists.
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
		// An open peer pane on a peer row owns the scroll keys like an expanded
		// Details/Messages pane: Up/Down scroll the pane, not the cursor. Once
		// the cursor leaves the Peers section (Option A) the pane stays but the
		// scroll keys move the cursor again.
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
				// A message body or a peer pane has no dependency chain to walk;
				// swallow the key so the pane does not swap to a task's details.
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
			// A section header is a navigation stop, not a selection: Enter
			// opens nothing on one.
			if (cursorRow(this.ensureDocRows(), this.docCursor)?.kind === "section") return;
			if (this.messages.focused) {
				// Enter on the Messages row opens/closes its pane. The task
				// Details path (toggleDetails) early-returns on a null
				// selectedTask, so the messages row needs its own toggle.
				this.expanded = !this.expanded;
				this.detailsScroll = 0;
				if (this.expanded) {
					// Opening the Messages pane takes the right slot, so a
					// pinned peer pane yields. Collapsing does NOT close it:
					// nothing else wants the slot, and closePane clears paneRef
					// so followPane could not restore it.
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
			// Enter on a task row opens task Details. A pinned peer pane gives
			// up the right slot only when Details OPENS; collapsing Details (or
			// a no-op while busy) must not wipe it, because closePane clears
			// paneRef so followPane could not restore it.
			const openingDetails = !this.expanded && !!this.selectedTask() && !this.busy;
			if (openingDetails) this.peerRows.closePane();
			void this.toggleDetails();
			return;
		}
		// Task actions have no task to act on while a peer or a message row is
		// focused, or while the cursor sits on a section header; swallow them
		// rather than arming a modal on nothing.
		if (this.messages.focused || this.peerIndex >= 0 || !this.cursorOnTaskRow()) return;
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
			if (!task || preStartReason(task) !== null) return;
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

	// chains++ (Step 1): no chain partition — flat visual order: Subagents
	// first, then Shell commands. Selection is an index into this order,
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
		return this.messages.focused ? undefined : this.orderedTasks()[this.selected];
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

	/** Move the document cursor. `wrap` makes a single-row Up/Down cyclic,
	 * so the top of the document stays reachable from the bottom; page-sized
	 * moves stay clamped. */
	private moveSelection(delta: number, wrap = false): void {
		const rows = this.ensureDocRows();
		if (rows.length === 0) return;
		this.moveCursorTo(moveCursor(rows, this.docCursor, delta, { wrap }));
	}

	/** One viewport of document rows for PageUp/PageDown. */
	private docPageRows(): number {
		return Math.max(1, this.docViewRows);
	}

	private moveCursorTo(index: number): void {
		const rows = this.ensureDocRows();
		if (rows.length === 0) return;
		// 3A: a section header is structure, never a cursor stop, so every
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

	/** The document's lead rows (summary fence, empty/loading line), shared
	 * by the rendered document and the pre-render structure build so both
	 * carry the same row ids. */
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

	/** The document for key handling before the first render: built at the
	 * last rendered width (or a sane default) so movement works even when no
	 * frame has been drawn yet. Row ids and order match the rendered
	 * document; only the text is unformatted. */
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
			// Land on the row the selection points at, exactly as the first
			// render does, so a key pressed before any frame moves from the
			// selected task rather than from the document's first header.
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

	/** The document row id the semantic selection fields point at. Comparing
	 * it across renders tells an external selection change (a poll clamp, a
	 * chain step, a test poking `selected`) apart from the cursor sitting on
	 * a section header, which leaves the selection alone. */
	private anchorRowId(): string | undefined {
		return selectionAnchorId(this.selectionSnapshot(), this.orderedTasks());
	}

	/** Keep the document cursor on a row that exists, following the semantic
	 * selection when something other than a cursor move changed it. Never
	 * called from key handling: movement goes through moveCursorTo. */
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
		// The cursor can land on a row without a key press (first render, a poll
		// that moved it, an empty task list). Map that row onto the selection so
		// Enter acts on what is under the cursor.
		this.syncCursorSelection(rows[state.index]);
		return state.index;
	}

	/** True when the document cursor sits on a task row: the only row kind
	 * the task actions (k/r/c/o/f) and their hints apply to. */
	private cursorOnTaskRow(): boolean {
		return cursorRow(this.ensureDocRows(), this.docCursor)?.kind === "task";
	}

	/** Map a document row onto the semantic selection fields, without the side
	 * effects a cursor move has (collapsing panes). Used by both the key path
	 * and the render-time reconcile. */
	private syncCursorSelection(row: DocRow | undefined): void {
		const next = selectionFromRow(row, this.orderedTasks(), this.peerRows.all, this.selectionSnapshot());
		if (next) this.applySelection(next);
	}

	/** Map the row under the cursor onto the semantic selection fields. A
	 * section header is a navigation stop: it changes nothing. */
	private applyCursorRow(row: DocRow): void {
		this.syncCursorSelection(row);
		// The peer pane follows an open pane's peer while the cursor is in the
		// Peers section. Leaving the section keeps the pane on its peer: the
		// right pane survives navigation to other sections until the user
		// presses Esc or opens another pane (Option A).
		this.peerRows.followPane(this.peerIndex < 0 ? undefined : this.peerRows.all[this.peerIndex]?.instanceId);
		this.docAnchor = this.anchorRowId();
		this.resetSelection(true);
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
				// A peer-registry failure must not blank the overlay; keep the
				// last known count.
			}
			if (this.peerRows.enabled) await this.peerRows.refresh();
			// Peer rows re-sort on every poll; re-derive the index from the
			// instance id so the cursor stays on the same peer instead of
			// sliding to whatever now occupies the old position.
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
					this.modal = { kind: "restart", taskId: live.taskId, bulkOffer: downstreamOffer(this.tasks, live.taskId) };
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
				const preStart = preStartReason(current);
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
		this.modal = { kind: "restart", taskId: task.id, bulkOffer: downstreamOffer(this.tasks, task.id) };
		this.requestRender();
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

		// ── Geometry ────────────────────────────────────────────────────
		// pi-tui hard-slices render()'s tail past `maxHeight` with no marker,
		// so every row emitted here must fit the budget or it becomes
		// unreachable by any key. Wide terminals put the list and Details
		// side by side: they divide columns, not rows, so a full-concurrency
		// burst cannot squeeze Details out. Narrow terminals stack them and
		// divide the rows instead.
		const budget = overlayRowBudget(this.terminalRows());
		const ordered = this.orderedTasks();
		// A peer row that stopped rendering cannot stay focused.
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
		const listHint = this.messages.focused || this.peerIndex >= 0
			? `w/s move · Enter details${groupHint} · Esc close`
			: `w/s move · Enter details${hintCanStop ? " · k stop" : ""}${hintCanRestart ? " · r restart" : ""}${hintClearable ? " · c clear" : ""}${groupHint} · Esc close`;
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
			const banner = modalBanner(this.modal, theme, this.tasks, (successfulOnly) => this.finishedCount(successfulOnly));
			if (plan.separator > 0) tail.push(tailRow(""));
			tail.push(tailRow(banner));
		} else if (this.busy) tail.push(tailRow(` ${theme.fg("warning", this.busyOp === "restart" ? "Restarting task..." : "Stopping task...")}`));

		// How much of the frame survives on a short terminal, and what is left for
		// content, both come from the budget module (see `overlayPlan` there).
		const contentRowCount = plan.content;
		const showHint = plan.hint;
		const showSpacers = plan.spacers > 0;

		// ── List ────────────────────────────────────────────────────────
		// One flat document: every section and row the data has, scrolled by
		// a single cursor. The semantic selection fields are derived from the
		// row under the cursor, so a poll that drops a row clamps the cursor
		// instead of leaving the selection on a row that no longer exists.
		const localAgents = this.tasks.filter((t) => !!taskMetadata(t).subagentAgent);
		const shellTasks = this.tasks.filter((t) => !taskMetadata(t).subagentAgent);
		const peerMessages = this.peerMessages();
		// A peer or message row that stopped existing cannot stay focused.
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
		// may move (first frame, a poll that dropped the selected row): build
		// once to learn where the cursor lands, then rebuild so the pointer is
		// on the right row in the SAME frame.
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
		// 1A: each section header says which of its rows the window is showing,
		// so a scrollable document never hides rows silently (the job the pager
		// used to do). The hint is appended after the viewport slice, so it is
		// only ever drawn for a header that is on screen.
		for (const range of sectionRanges(this.docRows, view.start, listRowLines.length)) {
			const line = listRowLines[range.index - view.start];
			if (line !== undefined) {
				listRowLines[range.index - view.start] = `${line}${theme.fg("dim", ` [${range.from}-${range.to} of ${range.total}]`)}`;
			}
		}

		// ── Details ─────────────────────────────────────────────────────
		// The field block and log body live in `buildDetailsRows`; the pager and
		// the scroll window stay here, because they depend on the row budget the
		// frame composer owns.
		const messageSelected = this.messages.selected();
		// The header counts every message, not just the rows the pane renders.
		const messageTotals = messageCounts(this.peerMessages());
		const detailCell: string[] = hasPeerPane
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
			const scroll = this.detailsScroll;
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
			const windowed = detailWindow(body.length, capacity, scroll);
			this.detailsScroll = windowed.start;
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
			listRows = listRowLines;
			detailRowList = detailWindowRows(contentRowCount);
		} else if (!detailOpen) {
			listRows = listRowLines;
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
				listRows = listRowLines;
				detailRowList = [];
			}
		}

		// The pane's own identity, muted: correlates this terminal with peer
		// rows in other terminals' overlays without counting itself as a peer.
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
