/**
 * Queue-steer runtime: queue state, dispatch and editing.
 *
 * Ported from upstream @tmustier/pi-queue-steer (MIT, Thomas Mustier); see
 * DEPENDENCIES.md. Code is moved, not rewritten.
 */
import { isContextOverflow } from "@earendil-works/pi-ai/compat";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expandQueuedInput, queuesDuringCompaction } from "./queued-input.ts";
import {
	compactText,
	itemCommand,
	laneLabel,
	userContent,
	WIDGET_ID,
	type QueueModes,
	type TimelineItem,
} from "./shared.ts";
import { createQueueSteerState, type QueueSteerState } from "./state.ts";
import { QueueTimelineWidget } from "./timeline-widget.ts";
import { createEditorHost, type EditorHost } from "./editor-host.ts";
import {
	parseQueuedCommand,
	QueueEditSession,
	type QueuedMessage,
	type QueueLane,
} from "./queue-state.ts";

export interface QueueSteerRuntime {
	renderQueue(ctx: ExtensionContext): void;
	dispatchFromIdle(ctx: ExtensionContext): boolean;
	finishCompaction(ctx: ExtensionContext): void;
	startCompaction(ctx: ExtensionContext, instructions: string | undefined): void;
	deferCommand(ctx: ExtensionContext, text: string): void;
	sendFollowUpNow(ctx: ExtensionContext): void;
	finishEditing(ctx: ExtensionContext, submit: boolean, text?: string, images?: ImageContent[]): void;
	/** Remove the most recently queued row outright, without an edit session (alt+x). */
	removeQueuedRow(ctx: ExtensionContext): void;
	/** Move the most recently queued row to the other lane, without an edit session (alt+l). */
	toggleQueuedLane(ctx: ExtensionContext): void;
	selectQueueItem(ctx: ExtensionContext, direction: "next" | "previous"): void;
	isCompacting(): boolean;
	trackNativeCompactionSubmission(text: string, behavior?: "submit" | "followUp"): void;
	installEditor(ctx: ExtensionContext): void;
	installSubmitGuard(editor: Parameters<EditorHost["installSubmitGuard"]>[0], ctx: ExtensionContext): void;
	scheduleEditorInstall(ctx: ExtensionContext): void;
	restoreReloadStash(reason: string, ctx: ExtensionContext): void;
	dispatchLaneAtBoundary(ctx: ExtensionContext, lane: QueueLane): boolean;
	executeCommandRow(ctx: ExtensionContext, lane: QueueLane): boolean;
	sendHeadMessage(ctx: ExtensionContext, lane: QueueLane, deliverAs?: QueueLane): boolean;
	pauseAfterPreparationFailure(ctx: ExtensionContext, lane: QueueLane, error: unknown): void;
	laneIsHeld(lane: QueueLane): boolean;
	timelineItems(): TimelineItem[];
	queueModes(): QueueModes;
	readonly state: QueueSteerState;
}

export function createQueueSteerRuntime(pi: ExtensionAPI): QueueSteerRuntime {
	const state = createQueueSteerState();

	const isCompacting = (): boolean => state.blockingActivity === "compact" || state.blockingActivity === "auto-compact";
	const trackNativeCompactionSubmission = (
		text: string,
		behavior: "submit" | "followUp" = "submit",
	): void => {
		if (isCompacting() && queuesDuringCompaction(text, pi.getCommands(), behavior)) {
			state.nativeCompactionInput = "pending";
		}
	};

	const queueModes = (): QueueModes => ({
		steer: state.settingsManager?.getSteeringMode() ?? "one-at-a-time",
		followUp: state.settingsManager?.getFollowUpMode() ?? "one-at-a-time",
	});

	const pauseAfterPreparationFailure = (ctx: ExtensionContext, lane: QueueLane, error: unknown): void => {
		state.paused = true;
		renderQueue(ctx);
		ctx.ui.notify(
			`Could not prepare queued ${laneLabel(lane)}; queue paused: ${error instanceof Error ? error.message : String(error)}`,
			"error",
		);
	};

	const laneIsHeld = (lane: QueueLane): boolean => {
		if (!state.editSession) return false;
		const mode = queueModes()[lane];
		if (mode === "all") return state.editSession.touchesLane(state.queue, lane);
		const head = state.queue.peek(lane);
		return !!head && state.editSession.touches(head.id);
	};

	/**
	 * Queue rows with session drafts applied, in visual timeline order.
	 *
	 * Rows keep their FIFO position; rows re-laned in the current session
	 * preview at their destination lane's tail, matching where commit puts
	 * them. Held flags follow dispatch truth: they reflect each row's
	 * *committed* lane, so an uncommitted lane draft never changes delivery.
	 */
	const timelineItems = (): TimelineItem[] => {
		const modes = queueModes();
		const heldLane: Record<QueueLane, boolean> = {
			steer: laneIsHeld("steer"),
			followUp: laneIsHeld("followUp"),
		};
		const heads: Record<QueueLane, string | undefined> = {
			steer: state.queue.peek("steer")?.id,
			followUp: state.queue.peek("followUp")?.id,
		};
		const decorated = state.queue.snapshot().map((item): TimelineItem => {
			const lane = state.editSession?.laneFor(item.id) ?? item.lane;
			const text = state.editSession?.textFor(item.id) ?? item.text;
			const images = state.editSession?.imagesFor(item.id) ?? item.images;
			return {
				...item,
				text,
				images,
				lane,
				removed: state.editSession?.isRemoved(item.id) ?? false,
				movedLane: lane !== item.lane,
				held: heldLane[item.lane] && (modes[item.lane] === "all" || heads[item.lane] === item.id),
				command: itemCommand({ text, images }),
			};
		});
		return [
			...decorated.filter((item) => item.lane === "steer" && !item.movedLane),
			...decorated.filter((item) => item.lane === "steer" && item.movedLane),
			...decorated.filter((item) => item.lane === "followUp" && !item.movedLane),
			...decorated.filter((item) => item.lane === "followUp" && item.movedLane),
		];
	};

	const renderQueue = (ctx: ExtensionContext): void => {
		state.activeContext = ctx;
		if (state.queue.length === 0) state.paused = false;
		if (ctx.mode !== "tui" || state.queue.length === 0) {
			ctx.ui.setWidget(WIDGET_ID, undefined);
			return;
		}

		const items = timelineItems();
		ctx.ui.setWidget(
			WIDGET_ID,
			(_tui, theme) => new QueueTimelineWidget({
				items,
				editingId: state.editSession?.selectedId,
				rowActionTargetId: state.queue.mostRecentId(),
				autocompleteVisible: state.autocompleteVisible,
				renderInlineEditor: state.renderInlineEditor,
				paused: state.paused,
				modes: queueModes(),
				theme,
			}),
		);
	};

	const dispatchLaneAtBoundary = (ctx: ExtensionContext, lane: QueueLane): boolean => {
		state.activeContext = ctx;
		if (state.paused || state.blockingActivity || state.nativeCompactionInput === "pending" || laneIsHeld(lane)) {
			renderQueue(ctx);
			return false;
		}
		const mode = queueModes()[lane];
		const headId = state.queue.peek(lane)?.id;
		const items = state.queue.shiftWhile(lane, (item) => (
			!itemCommand(item) && (mode === "all" || item.id === headId)
		));
		if (items.length === 0) {
			renderQueue(ctx);
			return false;
		}
		let prepared: QueuedMessage<ImageContent>[];
		try {
			const commands = pi.getCommands();
			prepared = items.map((item) => ({ ...item, text: expandQueuedInput(item.text, commands) }));
		} catch (error) {
			state.queue.prependMany(items);
			pauseAfterPreparationFailure(ctx, lane, error);
			return false;
		}
		renderQueue(ctx);
		let submitted = 0;
		try {
			for (const item of prepared) {
				pi.sendUserMessage(userContent(item), { deliverAs: lane });
				submitted += 1;
			}
			// The public send API is fire-and-forget. Once invoked, do not infer
			// rejection from aggregate queue timing: a delayed preflight could
			// otherwise accept the original after we restored and duplicate it.
			return true;
		} catch (error) {
			state.queue.prependMany(items.slice(submitted));
			renderQueue(ctx);
			ctx.ui.notify(
				`Could not deliver queued ${laneLabel(lane)}: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
	};

	// Execute the command row at the lane head. Only called when the agent is idle.
	const executeCommandRow = (ctx: ExtensionContext, lane: QueueLane): boolean => {
		const next = state.queue.peek(lane);
		if (!next) return false;
		const command = itemCommand(next);
		if (!command) return false;
		const submit = state.tuiSubmit;
		if (command.kind === "reload" && !submit) {
			state.paused = true;
			renderQueue(ctx);
			ctx.ui.notify("Could not run queued /reload; queue paused because no interactive submit handler is available", "error");
			return false;
		}
		state.queue.shift(lane);
		state.paused = false;
		renderQueue(ctx);
		if (command.kind === "compact") {
			startCompaction(ctx, command.instructions);
			return true;
		}
		state.blockingActivity = "reload";
		// Defer so the extension runtime is never torn down from inside this handler.
		state.reloadSubmitTimer = setTimeout(() => {
			state.reloadSubmitTimer = undefined;
			submit?.("/reload");
		}, 0);
		return true;
	};

	const sendHeadMessage = (ctx: ExtensionContext, lane: QueueLane, deliverAs?: QueueLane): boolean => {
		const head = state.queue.peek(lane);
		if (!head) return false;
		let prepared: QueuedMessage<ImageContent>;
		try {
			prepared = { ...head, text: expandQueuedInput(head.text, pi.getCommands()) };
		} catch (error) {
			pauseAfterPreparationFailure(ctx, lane, error);
			return false;
		}
		state.queue.shift(lane);
		state.paused = false;
		renderQueue(ctx);
		try {
			pi.sendUserMessage(userContent(prepared), deliverAs ? { deliverAs } : undefined);
			return true;
		} catch (error) {
			state.queue.prepend(head);
			renderQueue(ctx);
			ctx.ui.notify(
				`Could not send queued ${laneLabel(lane)}: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return false;
		}
	};

	const dispatchFromIdle = (ctx: ExtensionContext): boolean => {
		state.activeContext = ctx;
		if (state.blockingActivity || state.nativeCompactionInput !== "none") {
			renderQueue(ctx);
			return false;
		}
		const lane: QueueLane | undefined = state.queue.laneLength("steer") > 0
			? "steer"
			: state.queue.laneLength("followUp") > 0
				? "followUp"
				: undefined;
		if (!lane || laneIsHeld(lane)) {
			renderQueue(ctx);
			return false;
		}
		const head = state.queue.peek(lane);
		if (head && itemCommand(head)) return executeCommandRow(ctx, lane);
		return sendHeadMessage(ctx, lane);
	};

	const finishCompaction = (ctx: ExtensionContext): void => {
		if (!isCompacting()) return;
		state.blockingActivity = undefined;
		renderQueue(ctx);
		if (state.compactionFinishTimer) clearTimeout(state.compactionFinishTimer);
		state.compactionFinishTimer = setTimeout(() => {
			state.compactionFinishTimer = undefined;
			const current = state.activeContext ?? ctx;
			if (!state.paused && !state.editSession && current.isIdle()) dispatchFromIdle(current);
		}, 0);
	};

	const startCompaction = (ctx: ExtensionContext, instructions: string | undefined): void => {
		state.blockingActivity = "compact";
		state.nativeCompactionInput = "none";
		ctx.compact({
			customInstructions: instructions,
			onComplete: () => finishCompaction(ctx),
			onError: () => finishCompaction(ctx),
		});
	};

	const deferCommand = (ctx: ExtensionContext, text: string): void => {
		state.queue.enqueue("followUp", text);
		state.paused = false;
		renderQueue(ctx);
	};

	const sendFollowUpNow = (ctx: ExtensionContext): boolean => {
		const head = state.queue.peek("followUp");
		if (!head) return false;
		const headCommand = itemCommand(head);
		if (headCommand) {
			if (state.blockingActivity === "reload" || !ctx.isIdle()) {
				ctx.ui.notify(`Queued /${headCommand.kind} runs when the agent is idle`, "info");
				return false;
			}
			return executeCommandRow(ctx, "followUp");
		}
		return sendHeadMessage(ctx, "followUp", ctx.isIdle() ? undefined : "steer");
	};

	const finishEditing = (
		ctx: ExtensionContext,
		save: boolean,
		text = ctx.ui.getEditorText(),
		images?: readonly ImageContent[],
	): void => {
		const session = state.editSession;
		if (!session) return;
		const result = save ? session.commit(state.queue, text, images) : undefined;

		state.editSession = undefined;
		ctx.ui.setEditorText(session.composerDraft);
		if (result?.removed) {
			ctx.ui.notify(`Removed ${result.removed} queued message${result.removed === 1 ? "" : "s"}`, "info");
		}
		if (result?.moved) {
			ctx.ui.notify(`Moved ${result.moved} queued message${result.moved === 1 ? "" : "s"} to the other lane`, "info");
		}
		renderQueue(ctx);

		// A pinned head may have let the agent settle while it was edited.
		if (ctx.isIdle() && !state.paused && !state.blockingActivity) dispatchFromIdle(ctx);
	};

	const selectQueueItem = (ctx: ExtensionContext, direction: "previous" | "next"): void => {
		state.activeContext = ctx;
		if (state.queue.length === 0) {
			ctx.ui.notify("No queued messages to edit", "info");
			return;
		}

		if (!state.editSession) {
			const composerDraft = ctx.ui.getEditorText();
			const selectedId = state.queue.mostRecentId();
			const selected = selectedId ? state.queue.get(selectedId) : undefined;
			if (!selected) return;
			state.editSession = new QueueEditSession(selected, composerDraft);
			ctx.ui.setEditorText(selected.text);
			renderQueue(ctx);
			return;
		}

		// Navigate the visual timeline so movement matches what is on screen
		// even while a lane draft previews a row inside the other box.
		const session = state.editSession;
		const ordered = timelineItems();
		const currentText = ctx.ui.getEditorText();
		const index = ordered.findIndex((item) => item.id === session.selectedId);
		const selectedId = direction === "previous"
			? index <= 0
				? ordered.at(-1)?.id
				: ordered[index - 1]?.id
			: index === -1 || index === ordered.length - 1
				? ordered[0]?.id
				: ordered[index + 1]?.id;
		const selected = selectedId ? state.queue.get(selectedId) : undefined;
		if (!selected) return;
		const selectedText = session.select(selected, currentText);
		ctx.ui.setEditorText(selectedText);
		renderQueue(ctx);
	};


	function restoreReloadStash(reason: string, ctx: ExtensionContext): void {
		const stash = globalThis.__tmustierPiQueueSteerReloadStash;
		globalThis.__tmustierPiQueueSteerReloadStash = undefined;
		if (!stash || reason !== "reload" || stash.rows.length === 0) return;
		state.queue.restore(stash.rows);
		state.paused = stash.paused;
		ctx.ui.notify(`Restored ${stash.rows.length} queued row${stash.rows.length === 1 ? "" : "s"} after reload`, "info");
		setTimeout(() => {
			const current = state.activeContext;
			if (current && !state.paused && !state.editSession && state.queue.length > 0 && current.isIdle()) {
				dispatchFromIdle(current);
			}
		}, 0);
	}
	/**
	 * Remove the most recently queued row without opening an edit session.
	 *
	 * alt+x and alt+l only ever acted on a row while an edit session was open,
	 * so outside one the editor swallowed them. They now act on the same row
	 * alt+up opens: the most recently queued one.
	 */
	const removeQueuedRow = (ctx: ExtensionContext): void => {
		state.activeContext = ctx;
		const id = state.queue.mostRecentId();
		const row = id ? state.queue.get(id) : undefined;
		if (!row || !state.queue.remove(row.id)) {
			ctx.ui.notify("No queued messages to remove", "info");
			return;
		}
		renderQueue(ctx);
		ctx.ui.notify(`Removed queued ${laneLabel(row.lane)} message: ${compactText(row)}`, "info");
		if (ctx.isIdle() && !state.paused && !state.blockingActivity) dispatchFromIdle(ctx);
	};

	/** Move the most recently queued row to the other lane without an edit session. */
	const toggleQueuedLane = (ctx: ExtensionContext): void => {
		state.activeContext = ctx;
		const id = state.queue.mostRecentId();
		const row = id ? state.queue.get(id) : undefined;
		if (!row) {
			ctx.ui.notify("No queued messages to move", "info");
			return;
		}
		const lane: QueueLane = row.lane === "steer" ? "followUp" : "steer";
		if (!state.queue.moveToLaneTail(row.id, lane)) {
			ctx.ui.notify("No queued messages to move", "info");
			return;
		}
		renderQueue(ctx);
		ctx.ui.notify(`Moved queued message to the ${laneLabel(lane)} lane: ${compactText(row)}`, "info");
		// The edit-session path dispatches after a lane move, so this one must
		// too, or the moved row waits for a turn that never comes.
		if (ctx.isIdle() && !state.paused && !state.blockingActivity) dispatchFromIdle(ctx);
	};

	const editorHost = createEditorHost({
		state,
		renderQueue,
		selectQueueItem,
		finishEditing,
		isCompacting,
		trackNativeCompactionSubmission,
		deferCommand,
		dispatchFromIdle,
		sendFollowUpNow,
		removeQueuedRow,
		toggleQueuedLane,
		startCompaction,
	});

	return {
		renderQueue,
		dispatchFromIdle,
		finishCompaction,
		startCompaction,
		deferCommand,
		sendFollowUpNow,
		finishEditing,
		removeQueuedRow,
		toggleQueuedLane,
		selectQueueItem,
		isCompacting,
		trackNativeCompactionSubmission,
		installEditor: editorHost.installEditor,
		installSubmitGuard: editorHost.installSubmitGuard,
		scheduleEditorInstall: editorHost.scheduleEditorInstall,
		restoreReloadStash,
		dispatchLaneAtBoundary,
		executeCommandRow,
		sendHeadMessage,
		pauseAfterPreparationFailure,
		laneIsHeld,
		timelineItems,
		queueModes,
		state,
	};
}
