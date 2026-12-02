/**
 * Shared constants, types and pure helpers for queue-steer.
 *
 * Ported from upstream @tmustier/pi-queue-steer (MIT, Thomas Mustier); see
 * DEPENDENCIES.md. Code is moved, not rewritten.
 */
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { keyText } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type KeyId, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
	parseQueuedCommand,
	type QueuedCommand,
	type QueuedMessage,
	type QueueLane,
} from "./queue-state.ts";

export const WIDGET_ID = "queue-steer.timeline";
export const EDITOR_FEATURES = Symbol.for("@tmustier/pi-editor-features");
export const QUEUE_STEER_FEATURE = "queue-steer";
export const NEXT_ROW_KEY = "alt+down";
export const SUBMIT_GUARD = Symbol.for("@tmustier/pi-queue-steer.submit-guard");

/** Queue state parked on globalThis across Pi's in-process runtime swap. */
export interface ReloadStash {
	paused: boolean;
	rows: QueuedMessage<ImageContent>[];
}
declare global {
	var __tmustierPiQueueSteerReloadStash: ReloadStash | undefined;
}
export const REMOVE_ROW_KEY = "alt+x";
export const TOGGLE_LANE_KEY = "alt+l";

/** Hint for the row actions that also work without an edit session. */
export function rowActionKeyText(): string {
	return `${REMOVE_ROW_KEY} remove · ${TOGGLE_LANE_KEY} lane`;
}

/**
 * True when the user has bound one of Pi's own message actions to the given key.
 *
 * The row-action keys are fixed, but app.message.dequeue and
 * app.message.followUp are remappable. If the user puts either on our key,
 * their binding wins: a remap that turned "open the queue" into an
 * irreversible row deletion would be data loss the user never asked for.
 */
export function rowActionKeyIsRemapped(
	keyId: KeyId,
	keybindings: { getKeys(action: string): KeyId[] },
): boolean {
	return (
		keybindings.getKeys("app.message.dequeue").some((key) => key === keyId) ||
		keybindings.getKeys("app.message.followUp").some((key) => key === keyId)
	);
}

export type QueueMode = "all" | "one-at-a-time";
export type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
export type ComposedEditorFactory = EditorFactory & { [EDITOR_FEATURES]?: ReadonlySet<string> };
export type InlineEditorRenderer = (width: number) => string[];
export function editorFeatures(factory: EditorFactory | undefined): ReadonlySet<string> {
	return (factory as ComposedEditorFactory | undefined)?.[EDITOR_FEATURES] ?? new Set();
}

export function laneLabel(lane: QueueLane): string {
	return lane === "steer" ? "steer" : "follow-up";
}

export function laneColor(lane: QueueLane): ThemeColor {
	return lane === "steer" ? "accent" : "warning";
}

export function compactText(item: QueuedMessage<ImageContent>): string {
	const text = item.text.replace(/\s+/g, " ").trim();
	const imageNote = item.images.length > 0 ? ` [${item.images.length} image${item.images.length === 1 ? "" : "s"}]` : "";
	return `${text || `[image ${laneLabel(item.lane)}]`}${imageNote}`;
}

export function fitCell(content: string, width: number): string {
	const clipped = truncateToWidth(content, Math.max(0, width), "");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export function nextRowKeyText(): string {
	const previous = keyText("app.message.dequeue");
	return /up$/i.test(previous) ? previous.replace(/up$/i, "down") : "alt+down";
}

// The key id the dequeue binding maps to for the "next row" direction, derived
// from the same binding nextRowKeyText() advertises so display and matching
// cannot diverge when the user rebinds app.message.dequeue.
export function nextRowKeyId(): KeyId {
	const keys = getKeybindings().getKeys("app.message.dequeue");
	const key = String(keys[0] ?? "");
	if (/up$/i.test(key)) return key.replace(/up$/i, "down") as KeyId;
	return NEXT_ROW_KEY;
}
export interface QueueModes {
	steer: QueueMode;
	followUp: QueueMode;
}

/** A queue row with session drafts applied for display and navigation. */
export interface TimelineItem extends QueuedMessage<ImageContent> {
	removed: boolean;
	movedLane: boolean;
	held: boolean;
	command: QueuedCommand | undefined;
}
export function userContent(item: QueuedMessage<ImageContent>): string | (TextContent | ImageContent)[] {
	if (item.images.length === 0) return item.text;
	return [{ type: "text", text: item.text }, ...item.images];
}

export function itemCommand(item: Pick<QueuedMessage<ImageContent>, "text" | "images">): QueuedCommand | undefined {
	// Treat an image-bearing row as a message so executing a command can never
	// silently discard its attachments.
	return item.images.length === 0 ? parseQueuedCommand(item.text) : undefined;
}
