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

test("keeps steering and follow-ups in independent FIFOs", () => {
	const queue = new DeliveryQueue<string>();
	queue.enqueue("followUp", "later one", ["one.png"]);
	queue.enqueue("steer", "steer one");
	queue.enqueue("followUp", "later two");
	queue.enqueue("steer", "steer two");

	assert.deepEqual(
		queue.snapshot().map((item) => [item.lane, item.text]),
		[
			["steer", "steer one"],
			["steer", "steer two"],
			["followUp", "later one"],
			["followUp", "later two"],
		],
	);
	assert.equal(queue.shift("steer")?.text, "steer one");
	assert.equal(queue.shift("followUp")?.text, "later one");
});

test("selects the globally most recent item before navigating spatially", () => {
	const queue = new DeliveryQueue();
	const firstSteer = queue.enqueue("steer", "steer one");
	const latestFollowUp = queue.enqueue("followUp", "later");
	const latestSteer = queue.enqueue("steer", "steer two");

	assert.equal(queue.mostRecentId(), latestSteer.id);
	assert.equal(queue.previousId(), latestSteer.id);
	assert.equal(queue.previousId(latestSteer.id), firstSteer.id);
	assert.equal(queue.nextId(latestSteer.id), latestFollowUp.id);
	assert.equal(queue.nextId(latestFollowUp.id), firstSteer.id);
});

test("edits a row without changing its stable lane position", () => {
	const queue = new DeliveryQueue();
	const first = queue.enqueue("steer", "first");
	queue.enqueue("steer", "second");

	assert.equal(queue.update(first.id, "first, edited"), true);
	assert.deepEqual(queue.laneSnapshot("steer").map((item) => item.text), ["first, edited", "second"]);
});

test("restores failed batches at the front in their original order", () => {
	const queue = new DeliveryQueue();
	queue.enqueue("followUp", "first");
	queue.enqueue("followUp", "second");
	const failed = queue.shiftAll("followUp");
	queue.enqueue("followUp", "third");
	queue.prependMany(failed);

	assert.deepEqual(queue.laneSnapshot("followUp").map((item) => item.text), ["first", "second", "third"]);
});

test("restores queue snapshots with stable IDs, recency, images, and collision-free counters", () => {
	const original = new DeliveryQueue<string>();
	const first = original.enqueue("steer", "first", ["one.png"]);
	const mostRecent = original.enqueue("followUp", "second", ["two.png"]);
	const snapshot = original.snapshot();

	const restored = new DeliveryQueue<string>();
	restored.restore(snapshot);
	assert.deepEqual(restored.snapshot(), snapshot);
	assert.equal(restored.mostRecentId(), mostRecent.id);
	assert.equal(restored.get(first.id)?.images[0], "one.png");
	const next = restored.enqueue("steer", "third");
	assert.equal(next.id, "steer-3");
	assert.ok(next.sequence > mostRecent.sequence);
});

test("rejects duplicate row IDs in restored snapshots", () => {
	const queue = new DeliveryQueue();
	const row = queue.enqueue("steer", "one");
	assert.throws(() => queue.restore([row, { ...row, text: "duplicate" }]), /Duplicate queued row ID/);
});

test("edit sessions keep cross-lane drafts private until commit", () => {
	const queue = new DeliveryQueue();
	const steer = queue.enqueue("steer", "steer original");
	const followUp = queue.enqueue("followUp", "later original");
	const edit = new QueueEditSession(followUp, "composer draft");

	edit.select(steer, "later edited");
	assert.equal(edit.textFor(followUp.id), "later edited");
	assert.equal(queue.get(followUp.id)?.text, "later original");
	edit.commit(queue, "steer edited");

	assert.deepEqual(queue.snapshot().map((item) => item.text), ["steer edited", "later edited"]);
	assert.equal(edit.composerDraft, "composer draft");
});

test("empty drafts remove text-only rows but preserve image-only rows", () => {
	const queue = new DeliveryQueue<string>();
	const textOnly = queue.enqueue("steer", "delete me");
	const imageOnly = queue.enqueue("followUp", "", ["image.png"]);

	const deleteEdit = new QueueEditSession(textOnly, "");
	assert.deepEqual(deleteEdit.commit(queue, ""), { updated: 0, removed: 1, moved: 0 });
	const imageEdit = new QueueEditSession(imageOnly, "");
	assert.deepEqual(imageEdit.commit(queue, ""), { updated: 1, removed: 0, moved: 0 });
	assert.deepEqual(queue.get(imageOnly.id)?.images, ["image.png"]);
});

test("removal marks delete any row on commit, including image-only rows", () => {
	const queue = new DeliveryQueue<string>();
	const imageOnly = queue.enqueue("followUp", "", ["image.png"]);
	queue.enqueue("followUp", "keep me");

	const edit = new QueueEditSession(imageOnly, "");
	assert.equal(edit.toggleRemoved(imageOnly.id), true);
	assert.equal(edit.toggleRemoved(imageOnly.id), false);
	assert.equal(edit.toggleRemoved(imageOnly.id), true);
	assert.deepEqual(edit.commit(queue, ""), { updated: 0, removed: 1, moved: 0 });
	assert.deepEqual(queue.laneSnapshot("followUp").map((item) => item.text), ["keep me"]);
});

test("lane toggles re-lane rows to the destination tail on commit only", () => {
	const queue = new DeliveryQueue();
	const promote = queue.enqueue("followUp", "promote me");
	queue.enqueue("steer", "steer one");
	queue.enqueue("steer", "steer two");

	const edit = new QueueEditSession(promote, "");
	assert.equal(edit.toggleLane(promote.id), "steer");
	assert.equal(edit.laneFor(promote.id), "steer");
	assert.equal(queue.get(promote.id)?.lane, "followUp");

	assert.deepEqual(edit.commit(queue, "promote me"), { updated: 1, removed: 0, moved: 1 });
	assert.deepEqual(
		queue.laneSnapshot("steer").map((item) => item.text),
		["steer one", "steer two", "promote me"],
	);
	assert.equal(queue.get(promote.id)?.id, promote.id);
	assert.equal(queue.laneLength("followUp"), 0);
});

test("toggling a lane twice leaves the row untouched at commit", () => {
	const queue = new DeliveryQueue();
	const first = queue.enqueue("steer", "first");
	queue.enqueue("steer", "second");

	const edit = new QueueEditSession(first, "");
	edit.toggleLane(first.id);
	edit.toggleLane(first.id);
	assert.deepEqual(edit.commit(queue, "first"), { updated: 1, removed: 0, moved: 0 });
	assert.deepEqual(queue.laneSnapshot("steer").map((item) => item.text), ["first", "second"]);
});
