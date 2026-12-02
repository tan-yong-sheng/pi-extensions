/**
 * queue-steer: steer and queue follow-up messages across compaction boundaries.
 *
 * Ported from upstream @tmustier/pi-queue-steer (MIT, Thomas Mustier); see
 * DEPENDENCIES.md. Code is moved, not rewritten.
 */
import { isContextOverflow } from "@earendil-works/pi-ai/compat";
import { SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { editorFeatures, QUEUE_STEER_FEATURE, WIDGET_ID, type ReloadStash } from "./shared.ts";
import { parseQueuedCommand } from "./queue-state.ts";
import { createQueueSteerRuntime } from "./runtime.ts";

export default function queueSteerExtension(pi: ExtensionAPI) {
	const rt = createQueueSteerRuntime(pi);
	const { state } = rt;

	pi.on("session_start", (event, ctx) => {
		state.activeContext = ctx;
		state.settingsManager = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
		ctx.ui.setWidget(WIDGET_ID, undefined);
		rt.restoreReloadStash(event.reason, ctx);
		rt.installEditor(ctx);
		rt.scheduleEditorInstall(ctx);
		rt.renderQueue(ctx);
	});

	// Recompose after late-installed editor chrome, such as pi-session-hud.
	pi.on("agent_start", async (_event, ctx) => {
		rt.installEditor(ctx);
		rt.scheduleEditorInstall(ctx);
		await state.settingsManager?.reload();
		rt.renderQueue(ctx);
	});

	pi.on("input", (event, ctx) => {
		if (ctx.mode !== "tui" || event.source !== "interactive") return { action: "continue" };
		state.activeContext = ctx;

		// Safety net for editor wrappers installed after ours: an editing submit
		// always saves in place and never changes the row's delivery lane.
		if (state.editSession) {
			rt.finishEditing(ctx, true, event.text, event.images);
			return { action: "handled" };
		}

		const command = parseQueuedCommand(event.text);
		if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
			state.queue.enqueue(event.streamingBehavior, event.text, event.images);
			state.paused = false;
			rt.renderQueue(ctx);
			return { action: "handled" };
		}

		// Alt+Enter can bypass Pi's built-in command dispatch while idle.
		if (event.streamingBehavior === undefined && command && (event.images?.length ?? 0) === 0 && ctx.isIdle()) {
			state.queue.enqueue("followUp", event.text, event.images ?? []);
			state.paused = false;
			rt.renderQueue(ctx);
			rt.dispatchFromIdle(ctx);
			return { action: "handled" };
		}

		return { action: "continue" };
	});

	pi.on("session_before_compact", (event, ctx) => {
		state.activeContext = ctx;
		if (state.blockingActivity || event.reason === "manual") return;
		state.blockingActivity = "auto-compact";
		state.nativeCompactionInput = "none";
		rt.renderQueue(ctx);
	});

	pi.on("session_compact", (_event, ctx) => rt.finishCompaction(ctx));
	pi.on("session_compact_failed", (_event, ctx) => rt.finishCompaction(ctx));

	pi.on("turn_start", (_event, ctx) => {
		state.activeContext = ctx;
		if (state.nativeCompactionInput === "pending") state.nativeCompactionInput = "running";
	});

	pi.on("turn_end", async (event, ctx) => {
		state.activeContext = ctx;
		if (event.message.role === "assistant" && event.message.stopReason === "aborted") {
			if (state.queue.length > 0 && state.blockingActivity !== "compact") state.paused = true;
			rt.renderQueue(ctx);
			return;
		}
		if (state.paused) return;
		await rt.dispatchLaneAtBoundary(ctx, "steer");
	});

	// Pi checks its native queues again after extension agent_end handlers.
	// Feeding one item (or an all-mode batch) here preserves native follow-up
	// continuation semantics without relinquishing later editable rows early.
	pi.on("agent_end", async (event, ctx) => {
		state.activeContext = ctx;
		if (state.paused) return;
		const lastMessage = event.messages.at(-1);
		if (
			lastMessage?.role === "assistant"
			&& (
				lastMessage.stopReason === "length"
				|| lastMessage.stopReason === "error"
				|| isContextOverflow(lastMessage, ctx.model?.contextWindow ?? 0)
			)
		) {
			// Pi decides whether to retry or auto-compact only after agent_end.
			// Injecting a follow-up here would start it first and hide that signal.
			return;
		}
		if (state.queue.laneLength("steer") > 0) {
			await rt.dispatchLaneAtBoundary(ctx, "steer");
			return;
		}
		await rt.dispatchLaneAtBoundary(ctx, "followUp");
	});

	pi.on("agent_settled", (_event, ctx) => {
		state.activeContext = ctx;
		if (state.nativeCompactionInput === "pending") return;
		state.nativeCompactionInput = "none";
		rt.renderQueue(ctx);
		if (!state.paused && !state.editSession && ctx.isIdle()) rt.dispatchFromIdle(ctx);
	});

	pi.on("session_shutdown", (event) => {
		if (event.reason === "reload" && state.queue.length > 0) {
			const stash: ReloadStash = { paused: state.paused, rows: state.queue.snapshot() };
			globalThis.__tmustierPiQueueSteerReloadStash = stash;
		} else {
			globalThis.__tmustierPiQueueSteerReloadStash = undefined;
		}
		if (state.editorInstallTimer) clearTimeout(state.editorInstallTimer);
		if (state.reloadSubmitTimer) clearTimeout(state.reloadSubmitTimer);
		if (state.compactionFinishTimer) clearTimeout(state.compactionFinishTimer);
		if (state.autocompleteSyncTimer) clearTimeout(state.autocompleteSyncTimer);
		if (state.activeContext?.hasUI) {
			const currentFactory = state.activeContext.ui.getEditorComponent();
			if (
				state.baseEditorFactoryCaptured
				&& currentFactory
				&& editorFeatures(currentFactory).has(QUEUE_STEER_FEATURE)
			) {
				state.activeContext.ui.setEditorComponent(state.baseEditorFactory);
			}
			state.activeContext.ui.setWidget(WIDGET_ID, undefined);
		}
		state.activeContext = undefined;
		state.renderInlineEditor = undefined;
		state.editorInstallTimer = undefined;
		state.baseEditorFactory = undefined;
		state.baseEditorFactoryCaptured = false;
		state.reloadSubmitTimer = undefined;
		state.compactionFinishTimer = undefined;
		state.autocompleteSyncTimer = undefined;
		state.editSession = undefined;
		state.settingsManager = undefined;
		state.paused = false;
		state.blockingActivity = undefined;
		state.nativeCompactionInput = "none";
		state.tuiSubmit = undefined;
		state.queue.clear();
	});
}
