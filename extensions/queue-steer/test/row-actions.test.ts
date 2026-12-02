import assert from "node:assert/strict";
import test from "node:test";
import { createHarness, enqueue, renderWidget, waitFor } from "./queue-state-harness.ts";

/** alt+x as the terminal sends it without the Kitty keyboard protocol. */
const ALT_X = "\x1bx";
/** alt+l */
const ALT_L = "\x1bl";

test("alt+x removes the most recently queued row without an edit session", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "first prompt");
	await enqueue(harness, "followUp", "second prompt");

	harness.editor.handleInput(ALT_X);

	const rendered = renderWidget(harness);
	assert.match(rendered, /first prompt/);
	assert.doesNotMatch(rendered, /second prompt/);
	assert.ok(
		harness.notifications.some((note) =>
			note.level === "info" && /Removed queued follow-up message: second prompt/.test(note.message)),
		`expected a removal notification, got ${JSON.stringify(harness.notifications)}`,
	);
});

test("alt+x keeps working on the next newest row after a removal", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "first prompt");
	await enqueue(harness, "steer", "second prompt");

	harness.editor.handleInput(ALT_X);
	harness.editor.handleInput(ALT_X);

	assert.equal(
		harness.notifications.filter((note) => note.message.startsWith("Removed queued")).length,
		2,
	);

	// Nothing left to remove: the key falls through to Pi instead of
	// claiming it, so an empty queue never shadows a user remap.
	harness.editor.handleInput(ALT_X);
	assert.equal(
		harness.notifications.filter((note) => note.message.startsWith("Removed queued")).length,
		2,
	);
	assert.ok(!harness.notifications.some((note) => note.message === "No queued messages to remove"));
});

test("alt+l moves the most recently queued row to the other lane", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "steer one");
	await enqueue(harness, "followUp", "follow one");

	harness.editor.handleInput(ALT_L);

	const rendered = renderWidget(harness);
	assert.match(rendered, /steering queue \(2\)/);
	assert.doesNotMatch(rendered, /follow-ups \(/);
	assert.ok(rendered.indexOf("steer one") < rendered.indexOf("follow one"));
	assert.ok(
		harness.notifications.some((note) =>
			/Moved queued message to the steer lane: follow one/.test(note.message)),
		`expected a lane notification, got ${JSON.stringify(harness.notifications)}`,
	);
});

test("alt+l on an empty queue falls through to Pi instead of notifying", async () => {
	const harness = createHarness();
	await harness.emit("session_start");

	harness.editor.handleInput(ALT_L);

	assert.ok(!harness.notifications.some((note) => note.message === "No queued messages to move"));
});

test("the newest row shows the row-action hint", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "older prompt");
	await enqueue(harness, "steer", "newest prompt");

	const rendered = renderWidget(harness);
	assert.match(rendered, /alt\+x remove/);
	assert.match(rendered, /alt\+l lane/);
	// The hint sits on the newest row, not the older one.
	const lines = rendered.split("\n");
	const newestIndex = lines.findIndex((line) => line.includes("newest prompt"));
	const olderIndex = lines.findIndex((line) => line.includes("older prompt"));
	assert.ok(newestIndex >= 0 && olderIndex >= 0);
	assert.ok(lines[newestIndex + 1]!.includes("alt+x remove"));
	assert.ok(!lines[olderIndex + 1]!.includes("alt+x remove"));
});

test("alt+l moves the lane and dispatches when the agent is idle", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	await enqueue(harness, "followUp", "follow one");

	// The newest row is the follow-up; alt+l moves it to the steer lane.
	harness.editor.handleInput(ALT_L);

	// The edit-session path dispatches after a lane move, so the no-session
	// path must too, or the moved row waits for a turn that never comes.
	// An idle dispatch is a plain new turn, so no deliverAs.
	assert.deepEqual(harness.sent.map((item) => [item.content, item.options]), [
		["follow one", undefined],
	]);
});

test("alt+x inside an edit session still stages the removal until save", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "keep me");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput(ALT_X);
	const staged = renderWidget(harness);
	assert.match(staged, /keep me/);
	assert.match(staged, /removed on save/);

	harness.editor.handleInput("enter");
	assert.ok(harness.notifications.some((note) => note.message === "Removed 1 queued message"));
});

test("alt+x removes the row and dispatches the next one when the agent is idle", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	await enqueue(harness, "steer", "first prompt");
	await enqueue(harness, "followUp", "second prompt");

	// The newest row is the follow-up; removing it leaves the steer row,
	// which an idle agent can send as a plain new turn.
	harness.editor.handleInput(ALT_X);

	assert.deepEqual(harness.sent.map((item) => [item.content, item.options]), [
		["first prompt", undefined],
	]);
});

test("a paused queue stays paused across alt+l and alt+x", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "first prompt");
	await enqueue(harness, "followUp", "second prompt");

	// Pause while busy, then go idle: row actions may reshape the queue but
	// must not dispatch behind the user's back.
	harness.editor.handleInput("escape");
	harness.setIdle(true);
	harness.editor.handleInput(ALT_L);
	harness.editor.handleInput(ALT_X);

	assert.equal(harness.sent.length, 0);
	const rendered = renderWidget(harness);
	assert.match(rendered, /paused/);
	assert.match(rendered, /first prompt/);
	assert.doesNotMatch(rendered, /second prompt/);
});

test("a user remap of dequeue onto alt+x wins over the row action", async () => {
	// The user put app.message.dequeue on alt+x. Their binding must run
	// instead of the extension deleting a row with no undo.
	const harness = createHarness({ remappedKeys: { "app.message.dequeue": ["alt+x"] } });
	await harness.emit("session_start");
	await enqueue(harness, "steer", "keep me");

	harness.editor.handleInput(ALT_X);

	// The remap opened an edit session on the row instead of removing it:
	// the editor now holds the row text.
	assert.equal(harness.sent.length, 0);
	assert.ok(!harness.notifications.some((note) => note.message.startsWith("Removed queued")));
	assert.equal(harness.editor.getText(), "keep me");
	assert.match(renderWidget(harness), /keep me/);
});

test("a user remap of followUp onto alt+l wins over the lane move", async () => {
	const harness = createHarness({ remappedKeys: { "app.message.followUp": ["alt+l"] } });
	await harness.emit("session_start");
	await enqueue(harness, "steer", "keep me");

	harness.editor.handleInput(ALT_L);

	assert.ok(!harness.notifications.some((note) => note.message.startsWith("Moved queued")));
	assert.match(renderWidget(harness), /keep me/);
});

test("the row-action hint is hidden while the completion popup is open", async () => {
	// The keys are not claimed while a completion is open, so the hint must
	// not advertise them either.
	const harness = createHarness({ autocompleteVisible: true });
	await harness.emit("session_start");
	await enqueue(harness, "steer", "newest prompt");

	const rendered = renderWidget(harness);
	assert.doesNotMatch(rendered, /alt\+x remove/);
	assert.doesNotMatch(rendered, /alt\+l lane/);
	assert.match(rendered, /newest prompt/);
});

test("the hint appears and disappears as the completion popup opens and closes", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "newest prompt");

	// No popup yet: the hint is offered.
	assert.match(renderWidget(harness), /alt\+x remove/);

	// The popup opens after install. The re-render is deferred out of the
	// render pass, so wait for it to land.
	harness.editor.setAutocompleteVisible(true);
	harness.editor.handleInput("x");
	await waitFor(() => !renderWidget(harness).includes("alt+x remove"));
	assert.doesNotMatch(renderWidget(harness), /alt\+x remove/);

	// And it comes back when the popup closes.
	harness.editor.setAutocompleteVisible(false);
	harness.editor.handleInput("y");
	await waitFor(() => renderWidget(harness).includes("alt+x remove"));
	assert.match(renderWidget(harness), /alt\+x remove/);
});

test("the queue widget is not mutated during an editor render pass", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "newest prompt");

	// The popup opens, so the next render would see a changed state.
	harness.editor.setAutocompleteVisible(true);

	const before = harness.setWidgetCalls;
	harness.editor.render(76);
	assert.equal(
		harness.setWidgetCalls,
		before,
		"rendering the editor must not mutate the widget tree mid-frame",
	);
});

test("a deferred hint re-render does not fire after the session shuts down", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "newest prompt");

	// Schedule the deferred re-render, then tear the session down before the
	// timer fires.
	harness.editor.setAutocompleteVisible(true);
	harness.editor.handleInput("x");
	await harness.emit("session_shutdown", { reason: "quit" });

	// The shutdown clears the widget and the active context. If the timer
	// were still live it would call setWidget on a torn-down UI.
	const callsAfterShutdown = harness.setWidgetCalls;
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(
		harness.setWidgetCalls,
		callsAfterShutdown,
		"the deferred re-render must not run after shutdown",
	);
});
