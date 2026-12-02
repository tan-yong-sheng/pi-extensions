/**
 * Editor host: inline queue editing and the submit guard.
 *
 * Ported from upstream @tmustier/pi-queue-steer (MIT, Thomas Mustier); see
 * DEPENDENCIES.md. Code is moved, not rewritten.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type Component, type EditorComponent } from "@earendil-works/pi-tui";
import { extractEmbeddedStatusBorder, extractInlineEditorLines } from "./editor-render.ts";
import { parseQueuedCommand, type QueueLane, type QueuedMessage } from "./queue-state.ts";
import {
	EDITOR_FEATURES,
	editorFeatures,
	nextRowKeyId,
	QUEUE_STEER_FEATURE,
	REMOVE_ROW_KEY,
	rowActionKeyIsRemapped,
	SUBMIT_GUARD,
	TOGGLE_LANE_KEY,
	type ComposedEditorFactory,
	type EditorFactory,
} from "./shared.ts";
import type { QueueSteerState } from "./state.ts";

export interface EditorHostDeps {
	state: QueueSteerState;
	renderQueue(ctx: ExtensionContext): void;
	selectQueueItem(ctx: ExtensionContext, direction: "next" | "previous"): void;
	finishEditing(ctx: ExtensionContext, submit: boolean, text?: string, images?: ImageContent[]): void;
	isCompacting(): boolean;
	trackNativeCompactionSubmission(text: string, behavior?: "submit" | "followUp"): void;
	deferCommand(ctx: ExtensionContext, text: string): void;
	dispatchFromIdle(ctx: ExtensionContext): boolean;
	sendFollowUpNow(ctx: ExtensionContext): void;
	/** Remove the most recently queued row outright, without an edit session. */
	removeQueuedRow(ctx: ExtensionContext): void;
	/** Move the most recently queued row to the other lane, without an edit session. */
	toggleQueuedLane(ctx: ExtensionContext): void;
	startCompaction(ctx: ExtensionContext, instructions: string | undefined): void;
}

export interface EditorHost {
	installEditor(ctx: ExtensionContext): void;
	installSubmitGuard(editor: EditorComponent, ctx: ExtensionContext): void;
	scheduleEditorInstall(ctx: ExtensionContext): void;
}

const ORIGINAL_SUBMIT = Symbol.for("@tmustier/pi-queue-steer.original-submit");

export function createEditorHost(deps: EditorHostDeps): EditorHost {
	const {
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
	} = deps;
	// Per-runtime token: distinguishes this runtime's submit wrapper from a stale
	// one left on a reused editor by a previous runtime (e.g. across /reload).
	const submitGuardToken = {};

	const installEditor = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;

		const previousFactory = ctx.ui.getEditorComponent();
		const features = editorFeatures(previousFactory);
		if (features.has(QUEUE_STEER_FEATURE)) return;

		const factory = ((tui: Parameters<EditorFactory>[0], theme: Parameters<EditorFactory>[1], keybindings: Parameters<EditorFactory>[2]) => {
			const editor = previousFactory?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings, {
				embedWorkingStatus: true,
			});
			installSubmitGuard(editor, ctx);
			const handleInput = editor.handleInput.bind(editor);
			const renderEditor = editor.render.bind(editor);
			const isShowingAutocomplete = (): boolean => {
				const candidate = editor as typeof editor & { isShowingAutocomplete?: () => boolean };
				return candidate.isShowingAutocomplete?.() ?? false;
			};

			// The completion popup can open or close between inputs. Track it so
			// the hint can follow it, but never re-render from inside the render
			// pass: renderQueue mutates the widget tree, and doing that mid-frame
			// can rebuild the widget while the TUI is drawing it.
			state.autocompleteVisible = isShowingAutocomplete();
			const syncAutocomplete = (): void => {
				const autocompleteVisible = isShowingAutocomplete();
				if (autocompleteVisible === state.autocompleteVisible) return;
				state.autocompleteVisible = autocompleteVisible;
				if (state.autocompleteSyncTimer) clearTimeout(state.autocompleteSyncTimer);
				state.autocompleteSyncTimer = setTimeout(() => {
					state.autocompleteSyncTimer = undefined;
					// The session may have shut down between scheduling and
					// firing; a dead ctx must not be re-rendered.
					if (state.activeContext === ctx) renderQueue(ctx);
				}, 0);
			};

			state.renderInlineEditor = (width: number): string[] => {
				state.renderingInline = true;
				try {
					const candidate = editor as typeof editor & { getPaddingX?: () => number };
					const paddingX = candidate.getPaddingX?.() ?? 0;
					return extractInlineEditorLines(renderEditor(width), paddingX);
				} finally {
					state.renderingInline = false;
				}
			};

			const embedsWorkingStatus = "embedWorkingStatus" in editor && editor.embedWorkingStatus === true;
			// Return type follows the SDK: pi-tui 1.6.0 widened Component.render to
			// `readonly string[]`, 1.5.2 used `string[]`. Tying it to the component
			// type keeps this override valid across both SDK versions.
			editor.render = (width: number): ReturnType<Component["render"]> => {
				// Detect the popup change here, where it is observable, but defer
				// the re-render so the widget tree is not mutated mid-frame.
				syncAutocomplete();
				if (state.editSession && !state.renderingInline) {
					return embedsWorkingStatus ? extractEmbeddedStatusBorder(renderEditor(width)) : [];
				}
				return renderEditor(width);
			};

			editor.handleInput = (data: string): void => {
				syncAutocomplete();
				if (state.editSession) {
					if (keybindings.matches(data, "app.message.dequeue")) {
						selectQueueItem(ctx, "previous");
						return;
					}
					if (matchesKey(data, nextRowKeyId())) {
						selectQueueItem(ctx, "next");
						return;
					}
					if (matchesKey(data, REMOVE_ROW_KEY)) {
						state.editSession.toggleRemoved(state.editSession.selectedId);
						renderQueue(ctx);
						return;
					}
					if (matchesKey(data, TOGGLE_LANE_KEY)) {
						state.editSession.toggleLane(state.editSession.selectedId);
						renderQueue(ctx);
						return;
					}
					if (keybindings.matches(data, "app.interrupt") && !isShowingAutocomplete()) {
						finishEditing(ctx, false);
						return;
					}
					if (keybindings.matches(data, "app.message.followUp")) {
						finishEditing(ctx, true);
						return;
					}
					if (keybindings.matches(data, "tui.input.submit") && !isShowingAutocomplete()) {
						finishEditing(ctx, true);
						return;
					}
				}

				// Row actions also work without an edit session. They act on the
				// same row alt+up would open: the most recently queued one. Like
				// dequeue below, they claim the keys only while a row exists and
				// no completion is open, so an empty queue leaves them to Pi.
				// A user remap of dequeue or followUp onto one of these keys
				// wins, so a rebind never turns into an irreversible deletion.
				if (state.queue.length > 0 && !isShowingAutocomplete()) {
					if (matchesKey(data, REMOVE_ROW_KEY) && !rowActionKeyIsRemapped(REMOVE_ROW_KEY, keybindings)) {
						removeQueuedRow(ctx);
						return;
					}
					if (matchesKey(data, TOGGLE_LANE_KEY) && !rowActionKeyIsRemapped(TOGGLE_LANE_KEY, keybindings)) {
						toggleQueuedLane(ctx);
						return;
					}
				}

				if (keybindings.matches(data, "app.message.followUp")) {
					const text = (editor.getExpandedText?.() ?? editor.getText()).trim();
					if (isCompacting() && parseQueuedCommand(text)) {
						deferCommand(ctx, text);
						editor.addToHistory?.(text);
						editor.setText("");
						return;
					}
					trackNativeCompactionSubmission(text, "followUp");
				}

				if (state.queue.length > 0 && keybindings.matches(data, "app.message.dequeue")) {
					selectQueueItem(ctx, "previous");
					return;
				}
				if (
					state.queue.length > 0 &&
					!ctx.isIdle() &&
					keybindings.matches(data, "app.interrupt") &&
					!isShowingAutocomplete()
				) {
					state.paused = true;
					ctx.abort();
					renderQueue(ctx);
					return;
				}
				if (
					state.queue.length > 0 &&
					!editor.getText().trim() &&
					keybindings.matches(data, "tui.input.submit")
				) {
					if (isCompacting()) {
						ctx.ui.notify("Queued messages will run after compaction finishes", "info");
						return;
					}
					if (state.paused) {
						state.paused = false;
						if (ctx.isIdle()) dispatchFromIdle(ctx);
						else renderQueue(ctx);
						return;
					}
					if (state.queue.laneLength("followUp") > 0) {
						sendFollowUpNow(ctx);
						return;
					}
				}
				handleInput(data);
			};
			return editor;
		}) as ComposedEditorFactory;
		factory[EDITOR_FEATURES] = new Set([...features, QUEUE_STEER_FEATURE]);
		// Preserve the factory from before this runtime's first wrapper. A later
		// unmarked composer may itself close over our wrapper; restoring that on
		// reload would carry stale submit guards into the replacement runtime.
		if (!state.baseEditorFactoryCaptured) {
			state.baseEditorFactory = previousFactory;
			state.baseEditorFactoryCaptured = true;
		}
		ctx.ui.setEditorComponent(factory);
		renderQueue(ctx);
	};

	const installSubmitGuard = (editor: EditorComponent, ctx: ExtensionContext): void => {
		const guarded = editor as EditorComponent & {
			[SUBMIT_GUARD]?: unknown;
			[ORIGINAL_SUBMIT]?: ((text: string) => void) | undefined;
		};
		if (guarded[SUBMIT_GUARD] === submitGuardToken) return;
		// Adopt the raw submit captured by an earlier runtime so a reload that
		// reuses this editor delegates to the original handler, not a stale wrapper.
		let innerSubmit = guarded[ORIGINAL_SUBMIT];
		if (innerSubmit === undefined) {
			innerSubmit = editor.onSubmit;
			guarded[ORIGINAL_SUBMIT] = innerSubmit;
		}
		if (innerSubmit) state.tuiSubmit = innerSubmit;
		const wrappedSubmit = (text: string) => {
			const command = parseQueuedCommand(text);
			if (!state.editSession && command && isCompacting()) {
				deferCommand(ctx, text);
				editor.addToHistory?.(text);
				editor.setText("");
				return;
			}
			if (command?.kind === "compact" && !state.editSession) {
				editor.addToHistory?.(text);
				editor.setText("");
				startCompaction(ctx, command.instructions);
				return;
			}
			if (command?.kind === "reload" && !state.editSession && (state.blockingActivity === "reload" || !ctx.isIdle())) {
				state.queue.enqueue("followUp", text, []);
				state.paused = false;
				renderQueue(ctx);
				return;
			}
			if (!state.editSession) trackNativeCompactionSubmission(text);
			innerSubmit?.(text);
		};
		Object.defineProperty(editor, "onSubmit", {
			configurable: true,
			enumerable: true,
			get: () => wrappedSubmit,
			set: (fn: ((text: string) => void) | undefined) => {
				innerSubmit = fn;
				guarded[ORIGINAL_SUBMIT] = fn;
				if (fn) state.tuiSubmit = fn;
			},
		});
		guarded[SUBMIT_GUARD] = submitGuardToken;
	};

	const scheduleEditorInstall = (ctx: ExtensionContext): void => {
		if (state.editorInstallTimer) clearTimeout(state.editorInstallTimer);
		state.editorInstallTimer = setTimeout(() => {
			state.editorInstallTimer = undefined;
			installEditor(ctx);
		}, 0);
	};
	return { installEditor, installSubmitGuard, scheduleEditorInstall };
}
