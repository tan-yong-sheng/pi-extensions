/**
 * Mutable per-session state for queue-steer.
 *
 * Ported from upstream @tmustier/pi-queue-steer (MIT, Thomas Mustier); see
 * DEPENDENCIES.md. Code is moved, not rewritten.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
import { DeliveryQueue, QueueEditSession } from "./queue-state.ts";
import type { EditorFactory, InlineEditorRenderer } from "./shared.ts";

export interface QueueSteerState {
	readonly queue: DeliveryQueue<ImageContent>;
	editSession: QueueEditSession<ImageContent> | undefined;
	activeContext: ExtensionContext | undefined;
	renderInlineEditor: InlineEditorRenderer | undefined;
	editorInstallTimer: ReturnType<typeof setTimeout> | undefined;
	baseEditorFactory: EditorFactory | undefined;
	baseEditorFactoryCaptured: boolean;
	reloadSubmitTimer: ReturnType<typeof setTimeout> | undefined;
	renderingInline: boolean;
	/**
	 * Whether the editor's completion popup is currently open. The row-action
	 * keys are not claimed while it is, so the on-screen hint must not
	 * advertise them either.
	 */
	autocompleteVisible: boolean;
	/**
	 * Handle for the deferred queue re-render that follows a change in the
	 * completion popup's visibility. Cleared on session shutdown so the
	 * callback cannot outlive the runtime.
	 */
	autocompleteSyncTimer: ReturnType<typeof setTimeout> | undefined;
	paused: boolean;
	settingsManager: SettingsManager | undefined;
	blockingActivity: "compact" | "auto-compact" | "reload" | undefined;
	compactionFinishTimer: ReturnType<typeof setTimeout> | undefined;
	nativeCompactionInput: "none" | "pending" | "running";
	tuiSubmit: ((text: string) => void) | undefined;
}

export function createQueueSteerState(): QueueSteerState {
	return {
		queue: new DeliveryQueue<ImageContent>(),
		editSession: undefined,
		activeContext: undefined,
		renderInlineEditor: undefined,
		editorInstallTimer: undefined,
		baseEditorFactory: undefined,
		baseEditorFactoryCaptured: false,
		reloadSubmitTimer: undefined,
		renderingInline: false,
		autocompleteVisible: false,
		autocompleteSyncTimer: undefined,
		paused: false,
		settingsManager: undefined,
		blockingActivity: undefined,
		compactionFinishTimer: undefined,
		nativeCompactionInput: "none",
		tuiSubmit: undefined,
	};
}
