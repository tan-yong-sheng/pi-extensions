import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { CompactOptions, SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import queueSteerExtension from "../index.ts";
import { DeliveryQueue, QueueEditSession, type QueueLane } from "../queue-state.ts";
import { createHarness, enqueue, renderWidget, waitFor } from "./queue-state-harness.ts";

test("editing-mode Enter saves in place without changing the delivery lane", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "original");

	harness.editor.handleInput("alt-up");
	harness.editor.setText("edited");
	harness.editor.handleInput("enter");
	assert.equal(harness.sent.length, 0);
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.deepEqual(harness.sent[0], { content: "edited", options: { deliverAs: "steer" } });
});

test("Escape rolls back an inline edit and releases its pin", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "original");

	harness.editor.handleInput("alt-up");
	harness.editor.setText("discard me");
	harness.editor.handleInput("escape");
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(harness.sent[0]?.content, "original");
});

test("editing a steering head pins it while editing a later row does not", async () => {
	const held = createHarness();
	await held.emit("session_start");
	await enqueue(held, "steer", "first");
	await enqueue(held, "steer", "second");
	held.editor.handleInput("alt-up");
	held.editor.handleInput("alt-up");
	await held.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(held.sent.length, 0);
	assert.match(renderWidget(held), /held while editing/);
	assert.match(renderWidget(held), /› first/);

	const later = createHarness();
	await later.emit("session_start");
	await enqueue(later, "steer", "first");
	await enqueue(later, "steer", "second");
	later.editor.handleInput("alt-up");
	await later.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(later.sent[0]?.content, "first");
	assert.equal(later.editor.getText(), "second");
});

test("editing a later follow-up does not block its lane head", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "first");
	await enqueue(harness, "followUp", "second");

	harness.editor.handleInput("alt-up");
	harness.editor.setText("second edited");
	await harness.emit("agent_end");
	assert.equal(harness.sent[0]?.content, "first");
	assert.equal(harness.editor.getText(), "second edited");
});

test("abort pauses both owned lanes and empty Enter explicitly resumes", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "do not auto-send");
	harness.editor.handleInput("escape");
	assert.equal(harness.aborted, true);

	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "aborted" } });
	await harness.emit("agent_end");
	harness.setIdle(true);
	await harness.emit("agent_settled");
	assert.equal(harness.sent.length, 0);
	assert.match(renderWidget(harness), /paused/);

	harness.editor.handleInput("enter");
	assert.equal(harness.sent[0]?.content, "do not auto-send");
});

test("empty Enter promotes the oldest follow-up to steering while busy", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "send this now");

	harness.editor.handleInput("enter");
	assert.deepEqual(harness.sent[0], { content: "send this now", options: { deliverAs: "steer" } });
});

test("clearing a selected text-only row deletes it on save", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "delete this");

	harness.editor.handleInput("alt-up");
	harness.editor.setText("");
	harness.editor.handleInput("enter");
	assert.equal(harness.widget, undefined);
	assert.match(harness.notifications[0]?.message ?? "", /Removed 1 queued message/);
});

test("Alt+X marks the selected row and save removes it", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "keep me");
	await enqueue(harness, "steer", "cancel me");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput("\x1bx");
	assert.match(renderWidget(harness), /removed on save/);

	harness.editor.handleInput("enter");
	assert.match(harness.notifications[0]?.message ?? "", /Removed 1 queued message/);
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.deepEqual(harness.sent[0], { content: "keep me", options: { deliverAs: "steer" } });
	assert.equal(harness.widget, undefined);
});

test("Escape rolls back a removal mark with the rest of the session", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "nearly gone");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput("\x1bx");
	harness.editor.handleInput("escape");
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.deepEqual(harness.sent[0], { content: "nearly gone", options: { deliverAs: "steer" } });
});

test("a removal-marked head stays pinned at delivery boundaries", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "marked head");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput("\x1bx");
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(harness.sent.length, 0);
	assert.match(renderWidget(harness), /held while editing/);
});

test("Alt+T previews a follow-up in the steering box and re-lanes on save", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "steer one");
	await enqueue(harness, "followUp", "promote me");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput("\x1bt");
	const preview = renderWidget(harness);
	assert.match(preview, /steering queue \(2\)/);
	assert.match(preview, /moves here on save/);
	assert.ok(preview.indexOf("steer one") < preview.indexOf("promote me"));

	harness.editor.handleInput("enter");
	assert.match(harness.notifications[0]?.message ?? "", /Moved 1 queued message to the other lane/);
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.deepEqual(harness.sent.map((item) => [item.content, item.options]), [
		["steer one", { deliverAs: "steer" }],
		["promote me", { deliverAs: "steer" }],
	]);
});

test("Escape rolls back a lane toggle with the rest of the session", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "stay a follow-up");

	harness.editor.handleInput("alt-up");
	harness.editor.handleInput("\x1bt");
	harness.editor.handleInput("escape");
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(harness.sent.length, 0);
	await harness.emit("agent_end");
	assert.deepEqual(harness.sent[0], { content: "stay a follow-up", options: { deliverAs: "followUp" } });
});

test("navigation follows the visual timeline while a lane draft is active", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "steer one");
	await enqueue(harness, "followUp", "later one");
	await enqueue(harness, "followUp", "later two");

	harness.editor.handleInput("alt-up");
	assert.equal(harness.editor.getText(), "later two");
	harness.editor.handleInput("\x1bt");
	// Now previewed at the steering tail: previous is the native steer row.
	harness.editor.handleInput("alt-up");
	assert.equal(harness.editor.getText(), "steer one");
	harness.editor.handleInput("\x1b[1;3B");
	assert.equal(harness.editor.getText(), "later two");
});

test("recomposes after another extension installs editor chrome on a later tick", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "original");
	await harness.emit("agent_start");

	harness.replaceEditor();
	await new Promise((resolve) => setTimeout(resolve, 5));
	harness.editor.handleInput("alt-up");
	assert.equal(harness.editor.getText(), "original");
});

test("expands queued prompt templates and short Agent Skill commands at delivery", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-queue-resources-"));
	const promptPath = join(dir, "do-less.md");
	const skillPath = join(dir, "SKILL.md");
	writeFileSync(promptPath, "---\ndescription: Do less\n---\nReview $1 and simplify it.");
	writeFileSync(skillPath, "---\nname: bro\ndescription: Speak plainly\n---\nSpeak plainly.");
	const sourceInfo = (path: string) => ({
		path,
		source: "test",
		scope: "temporary" as const,
		origin: "top-level" as const,
	});
	const harness = createHarness({
		commands: [
			{ name: "do-less", source: "prompt", sourceInfo: sourceInfo(promptPath) },
			{ name: "skill:bro", source: "skill", sourceInfo: sourceInfo(skillPath) },
		],
	});
	const image: ImageContent = { type: "image", data: "AA==", mimeType: "image/png" };
	try {
		await harness.emit("session_start");
		await harness.emit("input", {
			source: "interactive",
			text: "/do-less this",
			images: [image],
			streamingBehavior: "followUp",
		});
		await enqueue(harness, "steer", "/bro make this clearer");

		await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
		assert.match(String(harness.sent[0]?.content), /<skill name="bro"/);
		assert.match(String(harness.sent[0]?.content), /make this clearer$/);

		harness.clearPending();
		await harness.emit("agent_end");
		assert.deepEqual(harness.sent[1]?.content, [
			{ type: "text", text: "Review this and simplify it." },
			image,
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

