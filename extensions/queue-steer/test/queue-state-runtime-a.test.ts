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

test("renders stacked lane boxes with steering above follow-ups", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "write the README");
	await enqueue(harness, "steer", "check the API first");

	const rendered = renderWidget(harness);
	const lines = rendered.split("\n");
	assert.equal(lines.filter((line) => line.startsWith("┌")).length, 2);
	assert.ok(rendered.indexOf("steering queue (1)") < rendered.indexOf("check the API first"));
	assert.ok(rendered.indexOf("check the API first") < rendered.indexOf("follow-ups (1)"));
	assert.ok(rendered.indexOf("follow-ups (1)") < rendered.indexOf("write the README"));
	assert.match(rendered, /next turn/);
	assert.match(rendered, /after this run/);
});

test("colors each lane's full box instead of only its row label", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "blue row");
	await enqueue(harness, "followUp", "yellow row");
	const calls: Array<[string, string]> = [];
	const widgetFactory = harness.widget as (tui: unknown, theme: any) => { render(width: number): string[] };
	const component = widgetFactory({}, {
		fg(color: string, text: string): string {
			calls.push([color, text]);
			return text;
		},
	});

	component.render(76);
	assert.ok(calls.some(([color, text]) => color === "accent" && text.startsWith("┌ steering queue")));
	assert.ok(calls.some(([color, text]) => color === "warning" && text.startsWith("┌ follow-ups")));
	assert.ok(calls.some(([color, text]) => color === "muted" && text === "blue row"));
	assert.ok(calls.some(([color, text]) => color === "muted" && text === "yellow row"));
});

test("keeps queued text aligned when its row becomes the live editor", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "aligned message");

	const queuedLine = renderWidget(harness).split("\n").find((line) => line.includes("aligned message"));
	harness.editor.handleInput("alt-up");
	const editingLine = renderWidget(harness).split("\n").find((line) => line.includes("aligned message"));

	assert.ok(queuedLine);
	assert.ok(editingLine);
	assert.equal(queuedLine.indexOf("aligned message"), editingLine.indexOf("aligned message"));
});

test("uses compact queue chrome at narrow terminal widths", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "a long steering row that needs clipping");
	await enqueue(harness, "followUp", "a long follow-up row that needs clipping");
	const widgetFactory = harness.widget as (tui: unknown, theme: any) => { render(width: number): string[] };
	const component = widgetFactory({}, { fg: (_color: string, text: string) => text });

	const narrow = component.render(30);
	assert.ok(
		narrow.every((line) => visibleWidth(line) <= 30),
		JSON.stringify(narrow.map((line) => [visibleWidth(line), line])),
	);
	assert.deepEqual(component.render(20), ["queued S1 F1"]);
});

test("injects one owned steering row at Pi's native turn boundary", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "first steer");
	await enqueue(harness, "steer", "second steer");

	await harness.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.deepEqual(harness.sent[0], { content: "first steer", options: { deliverAs: "steer" } });
	assert.match(renderWidget(harness), /second steer/);
	assert.doesNotMatch(renderWidget(harness), /first steer/);
});

test("injects follow-ups through Pi's native continuation queue at agent_end", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "later one");
	await enqueue(harness, "followUp", "later two");

	await harness.emit("agent_end");
	assert.deepEqual(harness.sent[0], { content: "later one", options: { deliverAs: "followUp" } });
	assert.match(renderWidget(harness), /later two/);
});

test("restores only the unsent tail after a synchronous all-mode batch failure", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-queue-partial-send-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ followUpMode: "all" }));
	const harness = createHarness({ cwd, projectTrusted: true, sendFailureAt: 2 });
	try {
		await harness.emit("session_start");
		await enqueue(harness, "followUp", "accepted first");
		await enqueue(harness, "followUp", "restore second");
		await enqueue(harness, "followUp", "restore third");

		await harness.emit("agent_end");
		assert.deepEqual(harness.sent.map((item) => item.content), ["accepted first"]);
		const rendered = renderWidget(harness);
		assert.doesNotMatch(rendered, /accepted first/);
		assert.match(rendered, /restore second/);
		assert.match(rendered, /restore third/);
		assert.match(harness.notifications.at(-1)?.message ?? "", /synthetic send failure/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("restores an idle row after a synchronous send failure", async () => {
	const harness = createHarness({ sendFailureAt: 1 });
	await harness.emit("session_start");
	harness.setIdle(true);
	await enqueue(harness, "followUp", "retry me");

	await harness.emit("agent_settled");
	assert.equal(harness.sent.length, 0);
	assert.match(renderWidget(harness), /retry me/);
	assert.match(harness.notifications.at(-1)?.message ?? "", /synthetic send failure/);
});

test("delivers image-bearing command text as a message without dropping attachments", async () => {
	const harness = createHarness();
	const image: ImageContent = { type: "image", data: "AA==", mimeType: "image/png" };
	await harness.emit("session_start");
	await harness.emit("input", {
		source: "interactive",
		text: "/reload",
		images: [image],
		streamingBehavior: "followUp",
	});

	assert.doesNotMatch(renderWidget(harness), /command row/);
	await harness.emit("agent_end");
	assert.deepEqual(harness.sent[0], {
		content: [{ type: "text", text: "/reload" }, image],
		options: { deliverAs: "followUp" },
	});
	assert.deepEqual(harness.submitted, []);
});

test("does not take ownership of interactive-source input outside TUI mode", async () => {
	const modes: ("rpc" | "json" | "print")[] = ["rpc", "json", "print"];
	for (const mode of modes) {
		const harness = createHarness({ mode });
		await harness.emit("session_start", { reason: "startup" });
		const results = await harness.emit("input", {
			source: "interactive",
			text: "/reload",
			streamingBehavior: "followUp",
		});
		assert.deepEqual(results, [{ action: "continue" }]);
		assert.equal(harness.sent.length, 0);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(harness.compactCalls.length, 0);
		assert.equal(harness.editorInstallCount, 0);
		assert.equal(harness.widget, undefined);
	}
});

test("honours Pi all-mode settings and pins the whole edited lane", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-queue-steer-all-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(
		join(cwd, ".pi", "settings.json"),
		JSON.stringify({ steeringMode: "all", followUpMode: "all" }),
	);
	try {
		const steering = createHarness({ cwd, projectTrusted: true });
		await steering.emit("session_start");
		await enqueue(steering, "steer", "steer one");
		await enqueue(steering, "steer", "steer two");
		steering.editor.handleInput("alt-up");
		await steering.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
		assert.equal(steering.sent.length, 0);
		steering.editor.handleInput("enter");
		await steering.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
		assert.deepEqual(steering.sent.map((item) => item.content), ["steer one", "steer two"]);

		const followUps = createHarness({ cwd, projectTrusted: true });
		await followUps.emit("session_start");
		await enqueue(followUps, "followUp", "later one");
		await enqueue(followUps, "followUp", "later two");
		await followUps.emit("agent_end");
		assert.deepEqual(followUps.sent.map((item) => item.content), ["later one", "later two"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("restarts an all-mode lane in FIFO order after it stays pinned through settle", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-queue-steer-all-restart-"));
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ followUpMode: "all" }));
	try {
		const harness = createHarness({ cwd, projectTrusted: true });
		await harness.emit("session_start");
		await enqueue(harness, "followUp", "restart one");
		await enqueue(harness, "followUp", "restart two");
		harness.editor.handleInput("alt-up");
		await harness.emit("agent_end");
		assert.equal(harness.sent.length, 0);

		harness.setIdle(true);
		await harness.emit("agent_settled");
		harness.editor.handleInput("enter");
		assert.deepEqual(harness.sent, [{ content: "restart one", options: undefined }]);
		await harness.emit("agent_end");
		assert.deepEqual(harness.sent, [
			{ content: "restart one", options: undefined },
			{ content: "restart two", options: { deliverAs: "followUp" } },
		]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Alt+Up enters at the most recently enqueued row across both lanes", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "latest later");
	await enqueue(harness, "steer", "latest overall");
	await enqueue(harness, "followUp", "newest overall");

	harness.editor.handleInput("alt-up");
	assert.equal(harness.editor.getText(), "newest overall");
	assert.match(renderWidget(harness), /› newest overall/);
});

test("Alt+Up and Alt+Down navigate spatially while retaining row drafts", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "steer", "steer one");
	await enqueue(harness, "steer", "steer two");
	await enqueue(harness, "followUp", "later one");

	harness.editor.handleInput("alt-up");
	harness.editor.setText("later one edited");
	harness.editor.handleInput("alt-up");
	assert.equal(harness.editor.getText(), "steer two");
	harness.editor.handleInput("\x1b[1;3B");
	assert.equal(harness.editor.getText(), "later one edited");
});

test("queue editing stashes and restores an unrelated composer draft", async () => {
	const harness = createHarness();
	await harness.emit("session_start");
	await enqueue(harness, "followUp", "queued row");
	harness.editor.setText("unrelated composer draft");

	harness.editor.handleInput("alt-up");
	assert.equal(harness.editor.getText(), "queued row");
	harness.editor.setText("queued row edited");
	harness.editor.handleInput("enter");
	assert.equal(harness.editor.getText(), "unrelated composer draft");
});

