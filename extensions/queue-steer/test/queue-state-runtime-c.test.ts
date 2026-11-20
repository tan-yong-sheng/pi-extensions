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

test("an expansion failure restores and pauses an entire all-mode batch", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-queue-expansion-failure-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ followUpMode: "all" }));
	const missingPath = join(cwd, "missing.md");
	const harness = createHarness({
		cwd,
		projectTrusted: true,
		commands: [{
			name: "missing",
			source: "prompt",
			sourceInfo: {
				path: missingPath,
				source: "test",
				scope: "temporary",
				origin: "top-level",
			},
		}],
	});
	try {
		await harness.emit("session_start");
		await enqueue(harness, "followUp", "sendable first");
		await enqueue(harness, "followUp", "/missing");

		await harness.emit("agent_end");
		assert.equal(harness.sent.length, 0);
		assert.match(renderWidget(harness), /sendable first/);
		assert.match(renderWidget(harness), /\/missing/);
		assert.match(renderWidget(harness), /paused/);
		assert.match(harness.notifications.at(-1)?.message ?? "", /Could not prepare queued follow-up; queue paused/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("keeps reload runnable when compact aborts a preflight prompt", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	await harness.emit("input", { source: "interactive", text: "native prompt" });

	harness.editor.onSubmit?.("/compact keep the prompt details");
	assert.equal(harness.compactCalls[0]?.customInstructions, "keep the prompt details");
	harness.editor.onSubmit?.("/reload");
	assert.match(renderWidget(harness), /\/reload/);

	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "aborted" } });
	harness.compactCalls[0]?.onError?.(new Error("summary failed"));
	await waitFor(() => harness.submitted.length === 1);
	assert.deepEqual(harness.submitted, ["/reload"]);
});

test("owns busy manual compaction so its abort does not pause queued rows", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "continue after compact");

	harness.editor.onSubmit?.("/compact preserve the queue");
	assert.equal(harness.compactCalls[0]?.customInstructions, "preserve the queue");
	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "aborted" } });
	assert.doesNotMatch(renderWidget(harness), /paused/);

	harness.setIdle(true);
	harness.compactCalls[0]?.onComplete?.({
		summary: "summary",
		firstKeptEntryId: "entry-1",
		tokensBefore: 100,
		estimatedTokensAfter: 20,
	});
	await waitFor(() => harness.sent.length === 1);
	assert.equal(harness.sent[0]?.content, "continue after compact");
});

test("leaves ordinary compaction input native and waits for its full run", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	harness.editor.onSubmit?.("/compact");
	assert.equal(harness.compactCalls.length, 1);

	harness.editor.onSubmit?.("ordinary native message");
	assert.deepEqual(harness.submitted, ["ordinary native message"]);

	harness.editor.setText("/reload");
	harness.editor.handleInput("alt-enter");
	assert.match(renderWidget(harness), /\/reload/);

	// Real standalone compaction reports idle before Pi's unawaited TUI queue
	// flush has reached agent_start. The reload must remain held through it.
	harness.compactCalls[0]?.onComplete?.({
		summary: "summary",
		firstKeptEntryId: "entry-1",
		tokensBefore: 100,
		estimatedTokensAfter: 20,
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(harness.submitted, ["ordinary native message"]);

	harness.setIdle(false);
	await harness.emit("turn_start");
	harness.setIdle(true);
	await harness.emit("agent_settled");
	await waitFor(() => harness.submitted.length === 2);
	assert.deepEqual(harness.submitted, ["ordinary native message", "/reload"]);
});

test("holds a follow-up at a length stop so Pi can decide whether to auto-compact", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "after overflow");
	await harness.emit("agent_end", {
		messages: [{ role: "assistant", stopReason: "length", content: [] }],
	});
	assert.equal(harness.sent.length, 0);

	await harness.emit("session_before_compact", { reason: "overflow" });
	await harness.emit("session_compact", { reason: "overflow" });
	harness.setIdle(true);
	await harness.emit("agent_settled");
	await waitFor(() => harness.sent.length === 1);
	assert.equal(harness.sent[0]?.content, "after overflow");
});

test("releases a length-stop hold at settle when Pi does not compact", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "after full-length output");
	await harness.emit("agent_end", {
		messages: [{ role: "assistant", stopReason: "length", content: [] }],
	});
	harness.setIdle(true);
	await harness.emit("agent_settled");
	assert.equal(harness.sent[0]?.content, "after full-length output");
});

test("holds reload until automatic compaction completes", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	await harness.emit("session_before_compact", { reason: "overflow" });
	harness.editor.onSubmit?.("/reload");
	assert.equal(harness.submitted.length, 0);

	await harness.emit("session_compact", { reason: "overflow" });
	await waitFor(() => harness.submitted.length === 1);
	assert.deepEqual(harness.submitted, ["/reload"]);
});

test("captures a compaction command while slash autocomplete is visible", async () => {
	const harness = createHarness({ autocompleteVisible: true });
	await harness.emit("session_start");
	harness.setIdle(true);
	await harness.emit("session_before_compact", { reason: "threshold" });
	harness.editor.setText("/reload");
	harness.editor.handleInput("alt-enter");

	assert.match(renderWidget(harness), /\/reload/);
	assert.deepEqual(harness.submitted, []);
	await harness.emit("session_compact", { reason: "threshold" });
	await waitFor(() => harness.submitted.length === 1);
	assert.deepEqual(harness.submitted, ["/reload"]);
});

test("holds automatic-compaction commands through ordinary native input", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	harness.setIdle(true);
	await harness.emit("session_before_compact", { reason: "threshold" });
	harness.editor.onSubmit?.("ordinary after automatic compaction");
	harness.editor.onSubmit?.("/reload");

	await harness.emit("session_compact", { reason: "threshold" });
	await harness.emit("agent_settled");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(harness.submitted, ["ordinary after automatic compaction"]);

	harness.setIdle(false);
	await harness.emit("turn_start");
	harness.setIdle(true);
	await harness.emit("agent_settled");
	await waitFor(() => harness.submitted.length === 2);
	assert.deepEqual(harness.submitted, ["ordinary after automatic compaction", "/reload"]);
});

test("snapshots rows arriving after reload scheduling at session shutdown", async () => {
	const first = createHarness();
	await first.emit("session_start", { reason: "startup" });
	first.setIdle(true);
	await enqueue(first, "followUp", "/reload");
	await enqueue(first, "followUp", "before shutdown");
	await first.emit("agent_settled");
	await waitFor(() => first.submitted.length === 1);

	await enqueue(first, "followUp", "arrived after scheduling");
	await first.emit("session_shutdown", { reason: "reload" });

	const second = createHarness();
	second.setIdle(true);
	await second.emit("session_start", { reason: "reload" });
	await waitFor(() => second.sent.length === 1);
	assert.equal(second.sent[0]?.content, "before shutdown");
	await second.emit("agent_settled");
	assert.equal(second.sent[1]?.content, "arrived after scheduling");
	assert.match(second.notifications[0]?.message ?? "", /Restored 2 queued rows after reload/);
	await second.emit("session_shutdown", { reason: "quit" });
});

test("preserves a paused queue and attachments across direct runtime reload", async () => {
	const image: ImageContent = { type: "image", data: "AA==", mimeType: "image/png" };
	const first = createHarness();
	await first.emit("session_start", { reason: "startup" });
	await first.emit("input", {
		source: "interactive",
		text: "paused image row",
		images: [image],
		streamingBehavior: "followUp",
	});
	first.editor.handleInput("escape");
	assert.equal(first.aborted, true);
	await first.emit("session_shutdown", { reason: "reload" });

	const second = createHarness();
	second.setIdle(true);
	await second.emit("session_start", { reason: "reload" });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(second.sent.length, 0);
	assert.match(renderWidget(second), /paused/);

	second.editor.handleInput("enter");
	assert.deepEqual(second.sent[0]?.content, [
		{ type: "text", text: "paused image row" },
		image,
	]);
	await second.emit("session_shutdown", { reason: "quit" });
});

test("survives repeated queued reloads without expiry, reordering, or duplication", async () => {
	const reloadCount = 25;
	let runtime = createHarness();
	await runtime.emit("session_start", { reason: "startup" });
	runtime.setIdle(true);
	for (let index = 0; index < reloadCount; index += 1) {
		await enqueue(runtime, "followUp", "/reload");
	}
	await enqueue(runtime, "followUp", "after every reload");
	await runtime.emit("agent_settled");

	for (let index = 0; index < reloadCount; index += 1) {
		await waitFor(() => runtime.submitted.length === 1);
		assert.deepEqual(runtime.submitted, ["/reload"]);
		await runtime.emit("session_shutdown", { reason: "reload" });
		const replacement = createHarness();
		replacement.setIdle(true);
		await replacement.emit("session_start", { reason: "reload" });
		runtime = replacement;
	}

	await waitFor(() => runtime.sent.length === 1);
	assert.deepEqual(runtime.sent.map((item) => item.content), ["after every reload"]);
	await runtime.emit("session_shutdown", { reason: "quit" });
});

test("restores the base editor on shutdown so a reloaded runtime cannot retain stale guards", async () => {
	const harness = createHarness();
	const baseFactory = harness.editorFactory;
	await harness.emit("session_start", { reason: "startup" });
	harness.wrapEditorFactory();
	await harness.emit("agent_start");
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.notEqual(harness.editorFactory, baseFactory);

	await harness.emit("session_shutdown", { reason: "reload" });
	assert.equal(harness.editorFactory, baseFactory);
	harness.editor.onSubmit?.("/reload");
	assert.deepEqual(harness.submitted, ["/reload"]);
});

test("cancels a deferred queued reload when another shutdown wins the race", async () => {
	const harness = createHarness();
	await harness.emit("session_start", { reason: "startup" });
	harness.setIdle(true);
	await enqueue(harness, "followUp", "/reload");
	await harness.emit("agent_settled");
	await harness.emit("session_shutdown", { reason: "quit" });
	await new Promise((resolve) => setTimeout(resolve, 5));
	assert.deepEqual(harness.submitted, []);
});

test("expands restored prompt and full Skill rows from the reloaded runtime", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-queue-reload-resources-"));
	const promptPath = join(dir, "review.md");
	const skillPath = join(dir, "SKILL.md");
	writeFileSync(promptPath, "Old prompt $1");
	writeFileSync(skillPath, "---\nname: bro\ndescription: Plain\n---\nSpeak plainly.");
	const sourceInfo = (path: string): SlashCommandInfo["sourceInfo"] => ({
		path,
		source: "test",
		scope: "temporary",
		origin: "top-level",
	});
	const commands: SlashCommandInfo[] = [
		{ name: "review", source: "prompt", sourceInfo: sourceInfo(promptPath) },
		{ name: "skill:bro", source: "skill", sourceInfo: sourceInfo(skillPath) },
	];
	const image: ImageContent = { type: "image", data: "AA==", mimeType: "image/png" };
	try {
		const first = createHarness({ commands });
		await first.emit("session_start", { reason: "startup" });
		first.setIdle(true);
		await enqueue(first, "followUp", "/reload");
		await first.emit("input", {
			source: "interactive",
			text: "/review this",
			images: [image],
			streamingBehavior: "followUp",
		});
		await enqueue(first, "followUp", "/skill:bro simplify");
		await first.emit("agent_settled");
		await waitFor(() => first.submitted.length === 1);
		await first.emit("session_shutdown", { reason: "reload" });

		writeFileSync(promptPath, "Reloaded prompt $1");
		const second = createHarness({ commands });
		second.setIdle(true);
		await second.emit("session_start", { reason: "reload" });
		await waitFor(() => second.sent.length === 1);
		assert.deepEqual(second.sent[0]?.content, [
			{ type: "text", text: "Reloaded prompt this" },
			image,
		]);
		await second.emit("agent_settled");
		assert.match(String(second.sent[1]?.content), /<skill name="bro"/);
		assert.match(String(second.sent[1]?.content), /simplify$/);
		await second.emit("session_shutdown", { reason: "quit" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

