/**
 * Regression tests for the in-port fixes recorded in ADR-0004 Decision 5.
 *
 * Fix 2: nextRowKeyId() must follow a rebound app.message.dequeue key.
 * Fix 4: parseCommandArgs() must keep empty quoted arguments.
 * Fix 5: installSubmitGuard() must adopt the original submit across a reload.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	KeybindingsManager,
	getKeybindings,
	setKeybindings,
	type EditorComponent,
	type KeybindingDefinitions,
	type KeybindingsConfig,
} from "@earendil-works/pi-tui";
import { createEditorHost } from "../editor-host.ts";
import { extractInlineEditorLines, stripAnsi } from "../editor-render.ts";
import { parseCommandArgs } from "../queued-input.ts";
import { nextRowKeyId } from "../shared.ts";
import { createQueueSteerState } from "../state.ts";

/**
 * Minimal keybinding table carrying just the ids queue-steer reads. The real
 * table is app-defined, but nextRowKeyId() only depends on getKeys().
 */
const TEST_KEYBINDINGS: KeybindingDefinitions = {
	"app.message.dequeue": { defaultKeys: "alt+q", description: "Dequeue" },
	"app.message.followUp": { defaultKeys: "alt+f", description: "Follow up" },
	"app.interrupt": { defaultKeys: "escape", description: "Interrupt" },
};

function withKeybindings<T>(userBindings: KeybindingsConfig, run: () => T): T {
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager(TEST_KEYBINDINGS, userBindings));
	try {
		return run();
	} finally {
		setKeybindings(previous);
	}
}

test("nextRowKeyId follows a rebound dequeue key", () => {
	// A rebound key that ends in "up" is mirrored to its "down" counterpart.
	withKeybindings({ "app.message.dequeue": "alt+up" }, () => {
		assert.equal(nextRowKeyId(), "alt+down");
	});

	// Any other rebound key keeps the documented default rather than guessing.
	withKeybindings({ "app.message.dequeue": "ctrl+w" }, () => {
		assert.equal(nextRowKeyId(), "alt+down");
	});

	// The default binding (alt+q) also keeps the documented default.
	withKeybindings({}, () => {
		assert.equal(nextRowKeyId(), "alt+down");
	});
});

test("parseCommandArgs keeps empty quoted arguments", () => {
	assert.deepEqual(parseCommandArgs("cmd \"\""), ["cmd", ""]);
	assert.deepEqual(parseCommandArgs("cmd a \"\" b"), ["cmd", "a", "", "b"]);
	assert.deepEqual(parseCommandArgs("cmd ''"), ["cmd", ""]);
	assert.deepEqual(parseCommandArgs("cmd"), ["cmd"]);
	assert.deepEqual(parseCommandArgs("cmd two words"), ["cmd", "two", "words"]);
});

test("installSubmitGuard adopts the original submit across a reload", () => {
	const state = createQueueSteerState();
	const host = createEditorHost({
		state,
		renderQueue: () => {},
		selectQueueItem: () => {},
		finishEditing: () => {},
		isCompacting: () => false,
		trackNativeCompactionSubmission: () => {},
		deferCommand: () => {},
		dispatchFromIdle: () => false,
		sendFollowUpNow: () => {},
		removeQueuedRow: () => {},
		toggleQueuedLane: () => {},
		startCompaction: () => {},
	});

	let calls = 0;
	const editor = {
		getText: () => "",
		setText: () => {},
		handleInput: () => {},
		render: () => [],
		invalidate: () => {},
		onSubmit: () => {
			calls += 1;
		},
	} as unknown as EditorComponent;

	const ctx = {} as never;

	// First runtime installs the guard; the original submit is captured once.
	host.installSubmitGuard(editor, ctx);
	assert.equal(typeof state.tuiSubmit, "function");
	assert.equal(calls, 0);

	// The wrapped submit still reaches the original handler.
	editor.onSubmit?.("hello");
	assert.equal(calls, 1);

	// A second runtime reuses the same editor (a /reload): it must adopt the
	// original submit instead of wrapping the previous runtime's wrapper.
	const secondState = createQueueSteerState();
	const secondHost = createEditorHost({
		state: secondState,
		renderQueue: () => {},
		selectQueueItem: () => {},
		finishEditing: () => {},
		isCompacting: () => false,
		trackNativeCompactionSubmission: () => {},
		deferCommand: () => {},
		dispatchFromIdle: () => false,
		sendFollowUpNow: () => {},
		removeQueuedRow: () => {},
		toggleQueuedLane: () => {},
		startCompaction: () => {},
	});
	secondHost.installSubmitGuard(editor, ctx);
	assert.equal(typeof secondState.tuiSubmit, "function");

	editor.onSubmit?.("again");
	// Exactly one increment: the guard chain did not double-wrap.
	assert.equal(calls, 2);
});

test("a horizontal draft line narrower than the frame is not the bottom frame", () => {
	// Fix 3: only a frame of the SAME width as the top border closes the editor.
	const top = "─".repeat(20);
	const extracted = extractInlineEditorLines([
		top,
		"─".repeat(6),
		"draft",
		top,
	]);

	assert.equal(stripAnsi(extracted[0]!).trim(), "─".repeat(6));
	assert.equal(stripAnsi(extracted[1]!).trim(), "draft");
});
