import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CAPTURE_GRACE_MS,
	Delivery,
	TOMBSTONE_MAX_AGE_MS,
	memoryPendingStore,
	memorySettledOutbox,
	memoryVanishTombstones,
	filePendingStore,
	fileSettledOutbox,
	fileVanishTombstones,
	processDelivery,
	type PendingEntry,
	type VanishTombstone,
} from "./delivery.ts";
import {
	GROUP,
	type PueueTask,
} from "../model/task-state.ts";

const SID = "test-session";

function shellTask(id: number, state: string, result?: string, label = `pi-session:${SID};completion:follow-up`, createdAt = "2026-09-24T00:00:00Z"): PueueTask {
	const status = result === undefined ? { [state]: {} } : { [state]: { result } };
	return { id, group: GROUP, status, label, command: `echo T${id}`, created_at: createdAt } as unknown as PueueTask;
}

function blob(id: number, extra: Partial<PendingEntry> = {}): PendingEntry {
	return { id, sessionId: SID, group: GROUP, onCompletion: "follow-up", command: `echo T${id}`, queuedAt: 1, ...extra };
}

function settled(ids: number[]): Delivery {
	// Explicit store ⇒ memory outbox by ctor default (no tmpfile leak).
	const d = new Delivery({ store: memoryPendingStore(ids.map((id) => blob(id))) });
	return d;
}

// Explicit paths keep these stores off the default ones, so a test cannot read
// another test's rows; the temp directory itself still comes from tmpdir().
function fileStores(dir: string) {
	return {
		store: filePendingStore(join(dir, "pending.json")),
		outbox: fileSettledOutbox(join(dir, "settled.json")),
		tombstones: fileVanishTombstones(join(dir, "vanished.json")),
	};
}

describe("waiter-wins", () => {
	test("active→terminal edge classifies follow-up; host confirm silences repeats", () => {
		const d = settled([]);
		const running = shellTask(1, "Running");
		expect(d.observe([running], SID, "poll", true).followUp).toEqual([]);
		const done = shellTask(1, "Done", "success");
		const first = d.observe([done], SID, "waiter", true);
		expect(first.followUp.map((t) => t.task.id)).toEqual([1]);
		// No confirm yet (send unacked): the next pass retries instead of
		// stranding the task as observed-done.
		const retry = d.observe([done], SID, "poll", true);
		expect(retry.followUp.map((t) => t.task.id)).toEqual([1]);
		d.confirmFollowUp(SID, 1, "OUT", "success");
		const after = d.observe([done], SID, "poll", true);
		expect(after.followUp).toEqual([]);
		expect(after.immediate).toEqual([]);
	});
});

describe("poll-fallback", () => {
	test("a failing waiter still delivers through the poll edge", async () => {
		const d = settled([2]);
		expect(await d.waitForId(2)).toBe(false); // no runner: poll owns it
		const out = d.observe([shellTask(2, "Done", "success")], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([2]);
	});
});

describe("settled-flush-once", () => {
	test("subagent follow-up waits for its captured child output before becoming flushable", async () => {
		const task = shellTask(13, "Done", "success", `pi-session:${SID};completion:follow-up;subagent:scout`);
		let resolveLog!: (output: string | undefined) => void;
		let outputReadyCalls = 0;
		const d = new Delivery({
			store: memoryPendingStore([blob(13)]),
			readLog: () => new Promise((resolve) => { resolveLog = resolve; }),
			onFollowUpReady: () => { outputReadyCalls++; },
		});
		d.enqueueFollowUp(task, SID);
		expect(d.flushable()).toEqual([]);
		await Promise.resolve();

		const log = `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "EXPECTED_CHILD_RESULT" }] } })}\n`;
		resolveLog(log);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(d.flushable().map((entry) => entry.output)).toEqual([log]);
		expect(outputReadyCalls).toBe(1);
	});

	test("flushable skips confirmed entries so a racing confirm can't double-send", () => {
		const d = settled([3]);
		const task = shellTask(3, "Done", "success");
		d.enqueueFollowUp(task, SID);
		expect(d.flushable().map((e) => e.numericId)).toEqual([3]);
		d.confirmFollowUp(SID, 3, "OUT", "success");
		expect(d.flushable()).toEqual([]);
		expect(d.blob(3)).toBeUndefined();
	});

	test("classify-time snapshot rides the settled entry for the graph", () => {
		const d = settled([12]);
		const held = shellTask(11, "Done", "success", `pi-session:${SID};completion:hold;chain:10`);
		const live = [held, shellTask(12, "Done", "success")];
		const out = d.observe(live, SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([12]);
		expect(out.followUp[0]?.live?.map((t: { id: number }) => t.id).sort()).toEqual([11, 12]);
		d.enqueueFollowUp(live[1]!, SID, live as never[]);
		const entry = d.flushable().find((e) => e.numericId === 12);
		expect(entry?.live?.map((t) => t.id).sort()).toEqual([11, 12]);
	});
});

describe("reload-adopt-once", () => {
	test("delayed-still-stashed pending skips the waiter; poll owns delivery", () => {
		const store = memoryPendingStore([blob(7, { delay: "10 seconds" })]);
		const d = new Delivery({ store });
		// Post-reload: task still Stashed (delay not elapsed) — no waiter
		// (it would hang rc=124); the poll/settle flush delivers at terminal.
		const stashed = shellTask(7, "Stashed");
		const out = d.reconcile([stashed], SID);
		expect(out.spawnWaiters).toEqual([]);
		expect(out.followUp).toEqual([]);
		// Same task, no delay stamped (old blob): waiter as before.
		const store2 = memoryPendingStore([blob(8)]);
		const d2 = new Delivery({ store: store2 });
		const out2 = d2.reconcile([shellTask(8, "Stashed")], SID);
		expect(out2.spawnWaiters).toEqual([{ sessionId: SID, numericId: 8 }]);
	});

	test("active pending respawns a waiter; terminal-undelivered pending delivers once", () => {
		const d = settled([4, 5]);
		const active = shellTask(4, "Running");
		const terminal = shellTask(5, "Done", "success");
		const out = d.reconcile([active, terminal], SID);
		expect(out.spawnWaiters).toEqual([{ sessionId: SID, numericId: 4 }]);
		expect(out.followUp.map((t) => t.task.id)).toEqual([5]);
		// Host confirms the adopted delivery: the next reconcile is quiet.
		d.confirmFollowUp(SID, 5, "OUT", "success");
		const again = d.reconcile([active, terminal], SID);
		expect(again.followUp).toEqual([]);
		// The active adoption re-spawns every reconcile (waiter is
		// idempotent fire-and-forget in the host); the terminal is once.
		expect(again.spawnWaiters).toEqual([{ sessionId: SID, numericId: 4 }]);
	});

	test("pre-reload terminal history without a blob stays silent", () => {
		const d = settled([]);
		const out = d.reconcile([shellTask(9, "Done", "success")], SID);
		expect(out.followUp).toEqual([]);
		expect(out.immediate).toEqual([]);
	});
});

describe("chains++ (explicit silent middles, walking follow-up tail)", () => {
	test("explicit-silent middle link classifies silent and stamps output, never follow-up", async () => {
		// chains++: silence is per-link explicit — no chainId gate. Output
		// still stamps for the tail walk.
		const store = memoryPendingStore([
			blob(20, { onCompletion: "silent", chainAfter: [] }),
			blob(22, { onCompletion: "follow-up", chainAfter: [21, 20] }),
		]);
		const d = new Delivery({ store, readLog: async () => "CHAIN_OUT" });
		const link = shellTask(20, "Done", "success", `pi-session:${SID};completion:silent`);
		const out = d.observe([link], SID, "poll", true);
		expect(out.followUp).toEqual([]);
		expect(out.immediate).toEqual([]);
		expect(out.silent.map((t) => t.task.id)).toEqual([20]);
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 0));
		expect(d.blob(20)?.output).toBe("CHAIN_OUT");
		d.confirmSilent(SID, 20);
		// Reload: retained blob is delivery truth, never re-delivers.
		const reloaded = new Delivery({ store });
		expect(reloaded.observe([link], SID, "poll", true).silent).toEqual([]);
		expect(reloaded.observe([link], SID, "poll", true).followUp).toEqual([]);
		// Successor tail blob (undelivered) is still pending work — vanish
		// reports it only after grace (seen + aged + 2 misses). Seed the
		// grace as satisfied: the blob was seen present long ago.
		reloaded.updateBlob(22, { seenAt: 1, queuedAt: 1, vanishMisses: 1 });
		expect(reloaded.checkVanish([link], SID).map((p) => p.id)).toEqual([22]);
	});

	test("follow-up link with after deps classifies follow-up exactly once", () => {
		const store = memoryPendingStore([
			blob(20, { onCompletion: "silent", chainAfter: [], output: "CHAIN_OUT", result: "success" }),
			blob(22, { onCompletion: "follow-up", chainAfter: [21, 20] }),
		]);
		const d = new Delivery({ store });
		const tail = shellTask(22, "Done", "success", `pi-session:${SID};completion:follow-up;chain:21,20`);
		const out = d.observe([tail], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([22]);
		expect(out.silent).toEqual([]);
		expect(out.immediate).toEqual([]);
		d.confirmFollowUp(SID, 22, "TAIL_OUT", "success");
		expect(d.observe([tail], SID, "poll", true).followUp).toEqual([]);
	});

	test("legacy chainid/tail label still classifies by own onCompletion", () => {
		// Compat: old daemon labels (chainid:/tail:1) parse; the segments
		// carry no semantics — a legacy silent link stays silent, a legacy
		// tail:1 follow-up link still wakes. Blobs present (dispatched),
		// so the M3 first-sight gate does not apply.
		const d = settled([30, 31]);
		const legacySilent = shellTask(30, "Done", "success", `pi-session:${SID};completion:silent;chainid:abc123`);
		expect(d.observe([legacySilent], SID, "poll", true).silent.map((t) => t.task.id)).toEqual([30]);
		const legacyTail = shellTask(31, "Done", "success", `pi-session:${SID};completion:follow-up;chain:30;chainid:abc123;tail:1`);
		expect(d.observe([legacyTail], SID, "poll", true).followUp.map((t) => t.task.id)).toEqual([31]);
	});
});

describe("hold-migration", () => {
	// U5-removed, U6 migration: pre-change hold labels behave as silent links
	// with kept output — no park, no claim, no footer count. These tests lock
	// the migration semantics; the hold-park tests they replace are deleted.
	test("legacy hold link classifies silent with stamped output, never parks", async () => {
		const store = memoryPendingStore([blob(6, { onCompletion: "hold", chainAfter: [] })]);
		const d = new Delivery({ store, readLog: async () => "MIGRATED_OUT" });
		const held = shellTask(6, "Done", "success", `pi-session:${SID};completion:hold`);
		const out = d.observe([held], SID, "poll", true);
		expect(out.followUp).toEqual([]);
		expect(out.immediate).toEqual([]);
		expect(out.silent.map((t) => t.task.id)).toEqual([6]);
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 0));
		expect(d.blob(6)?.output).toBe("MIGRATED_OUT");
		d.confirmSilent(SID, 6);
		// Reload: delivered blob is truth, never re-delivers.
		const reloaded = new Delivery({ store });
		expect(reloaded.observe([held], SID, "poll", true).silent).toEqual([]);
		expect(reloaded.checkVanish([held], SID)).toEqual([]);
	});

	test("retained legacy ancestor blob keeps stamped output for the tail walk", async () => {
		// Post-C3 ancestor retention (164→166, 167→169) still applies to
		// pre-change blobs: the tail walk reads stamped output.
		const store = memoryPendingStore([
			blob(6, { onCompletion: "hold", chainAfter: [], output: "HELD_OUT", result: "success" }),
			blob(7, { onCompletion: "hold", chainAfter: [6] }),
		]);
		const d = new Delivery({ store });
		expect(d.blob(6)?.output).toBe("HELD_OUT");
		// Successor 7 still references 6 → blob survives confirm so the
		// tail graph walk finds stamped output; vanish cleans it once the
		// daemon drops the task.
		d.confirmSilent(SID, 6);
		expect(d.blob(6)?.output).toBe("HELD_OUT");
		await d.checkVanish([], SID);
		expect(d.blob(7)).toBeDefined();
	});

	test("write-through refresh attaches chainAfter instead of overwriting", () => {
		const store = memoryPendingStore([blob(6, { onCompletion: "silent", chainAfter: [] })]);
		const held = shellTask(6, "Done", "success", `pi-session:${SID};completion:silent;chain:5`);
		const d = new Delivery({ store });
		d.observe([held], SID, "poll", true);
		d.checkVanish([held], SID);
		expect(d.blob(6)?.chainAfter).toEqual([5]);
	});
});

describe("vanish-once", () => {
	test("absent-undelivered blobs surface once; delivered blobs are removed", () => {
		const d = settled([7, 8]);
		// Grace satisfied: both blobs were seen present long ago (2nd miss fires).
		d.updateBlob(7, { seenAt: 1, queuedAt: 1, vanishMisses: 1 });
		d.updateBlob(8, { seenAt: 1, queuedAt: 1, vanishMisses: 1 });
		d.confirmImmediate(SID, 8);
		const notes = d.checkVanish([], SID);
		expect(notes.map((p) => p.id)).toEqual([7]);
		d.confirmVanish(SID, 7);
		expect(d.checkVanish([], SID)).toEqual([]);
		expect(d.blob(7)).toBeUndefined();
	});

	test("daemon id-reuse drops the stale blob instead of noting", () => {
		const store = memoryPendingStore([blob(10, { daemonCreatedAt: "OLD" })]);
		const d = new Delivery({ store });
		const recycled = shellTask(10, "Running", undefined, `pi-session:${SID};completion:follow-up`, "NEW");
		expect(d.checkVanish([recycled], SID)).toEqual([]);
		expect(d.blob(10)).toBeUndefined();
	});

	test("plain generation rows never promote into vanish tombstones on rehydrate", () => {
		// Round-2 medium: every dispatch persists its generation, but a
		// reload must NOT restore those rows as vanish markers — or the
		// matching pending run (blobSeq <= tombstoned) would suppress its
		// own run at reconcile even though it was never vanish-noted.
		const store = memoryPendingStore([]);
		const tombstones = memoryVanishTombstones();
		const d = new Delivery({ store, tombstones });
		d.noteDispatch(SID, 56, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
		expect(d.blob(56)?.runSeq).toBe(1);
		const reloaded = new Delivery({ store, tombstones });
		expect(reloaded.vanishTombstonedSeq(SID, 56)).toBeUndefined();
		const out = reloaded.reconcile([shellTask(56, "Done", "success")], SID);
		expect(out.followUp.map((t) => t.task.id)).toEqual([56]);
	});

	test("malformed tombstone rows are rejected, never NaN-poisoning generations", () => {
		// Round-2 medium: a stale row with non-numeric runSeq/at must not
		// make noteDispatch mint NaN and break ordering for that id.
		const store = memoryPendingStore([]);
		const tombstones = memoryVanishTombstones([
			{ sessionId: SID, numericId: 57, runSeq: Number.NaN, at: Number.NaN } as unknown as never,
		]);
		const d = new Delivery({ store, tombstones });
		d.noteDispatch(SID, 57, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
		expect(d.blob(57)?.runSeq).toBe(1);
	});

	test("per-row activity timestamps age out independently", () => {
		// Round-2 low: activity on id A must not refresh the age of idle
		// id B. B's row keeps its old `at`; after 7d idle it drops at
		// rehydrate while generation rows for active ids survive.
		const old = Date.now() - TOMBSTONE_MAX_AGE_MS - 1000;
		const store = memoryPendingStore([]);
		const tombstones = memoryVanishTombstones([
			{ sessionId: SID, numericId: 58, runSeq: 3, at: old },
			{ sessionId: SID, numericId: 59, runSeq: 1, at: Date.now() },
		]);
		const d = new Delivery({ store, tombstones });
		d.noteDispatch(SID, 59, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
		const reloaded = new Delivery({ store, tombstones });
		expect(reloaded.vanishTombstonedSeq(SID, 59)).toBeUndefined();
		// 58 was idle past the window: expired at rehydrate.
		expect(reloaded.blob(58)).toBeUndefined();
	});
});

describe("dormant fields", () => {
	test("stall-era keys are stripped on next write", () => {
		const store = memoryPendingStore([]);
		const d = new Delivery({ store });
		d.noteDispatch(SID, 11, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
		store.save([
			{ ...blob(11), heldSince: 1, holdReminders: 2, holdNextAt: 3, stallHash: "h", stallAt: 4, stallSampledAt: 5, stallNotified: true } as PendingEntry,
		]);
		d.updateBlob(11, { result: "success" });
		const entry = d.blob(11) as Record<string, unknown>;
		for (const key of ["heldSince", "holdReminders", "holdNextAt", "stallHash", "stallAt", "stallSampledAt", "stallNotified"]) {
			expect(entry[key]).toBeUndefined();
		}
		expect(entry.result).toBe("success");
	});
});

describe("vanish-grace", () => {
	test("never-seen blob never vanish-notes (dispatch→snapshot race)", () => {
		// Fresh dispatch (queuedAt=now): the H2 queuedAt-proxy keeps it
		// young, so both absences grace regardless of seenAt.
		const store = memoryPendingStore([blob(30, { queuedAt: Date.now() })]);
		const d = new Delivery({ store });
		// Fresh dispatch, never observed present: first absence must not note.
		expect(d.checkVanish([], SID)).toEqual([]);
		expect(d.blob(30)).toBeDefined();
		// Still absent but young: still no note (min-age gate).
		expect(d.checkVanish([], SID)).toEqual([]);
	});

	test("pre-upgrade absent blob backfills via queuedAt instead of leaking (H2)", () => {
		// No seenAt (predates the grace fields), long absent: the queuedAt
		// proxy puts it through the normal age/miss gates — miss 1 graces.
		const store = memoryPendingStore([blob(34, { queuedAt: 1 })]);
		const d = new Delivery({ store });
		expect(d.checkVanish([], SID)).toEqual([]);
		expect(d.blob(34)?.vanishMisses).toBe(1);
		// Miss 2 notes: no permanent leak, no silent loss.
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([34]);
	});

	test("seen-but-young blob holds the min-age gate even after misses (M4)", () => {
		const store = memoryPendingStore([blob(35, { seenAt: Date.now(), queuedAt: Date.now(), vanishMisses: 1 })]);
		const d = new Delivery({ store });
		// Second consecutive absence, but dispatched seconds ago: still
		// no note. Only the never-seen and miss-count legs were locked
		// before; this locks the age leg.
		expect(d.checkVanish([], SID)).toEqual([]);
		expect(d.blob(35)).toBeDefined();
	});

	test("first absence after sighting counts, second absence notes", () => {
		const store = memoryPendingStore([blob(31, { seenAt: 1, queuedAt: 1, vanishMisses: 0 })]);
		const d = new Delivery({ store });
		expect(d.checkVanish([], SID)).toEqual([]); // miss 1: grace
		expect(d.blob(31)?.vanishMisses).toBe(1);
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([31]); // miss 2: note
	});

	test("sighting resets the miss counter", () => {
		const store = memoryPendingStore([blob(32, { seenAt: 1, queuedAt: 1, vanishMisses: 1 })]);
		const d = new Delivery({ store });
		const live = shellTask(32, "Running");
		expect(d.checkVanish([live], SID)).toEqual([]);
		expect(d.blob(32)?.vanishMisses).toBe(0);
		expect(d.checkVanish([], SID)).toEqual([]); // miss 1 again
	});

	test("vanish note does not poison a later real Success (supersede)", () => {
		const store = memoryPendingStore([blob(33, { seenAt: 1, queuedAt: 1, vanishMisses: 1 })]);
		const d = new Delivery({ store });
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([33]);
		d.confirmVanish(SID, 33);
		// The id stays re-notifiable: the real terminal delivery follows.
		const done = shellTask(33, "Done", "success");
		const out = d.observe([done], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([33]);
	});

	test("noteDispatch bumps runSeq per generation (restart re-run is a new run)", () => {
		const store = memoryPendingStore([]);
		const d = new Delivery({ store });
		d.noteDispatch(SID, 36, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
		expect(d.blob(36)?.runSeq).toBe(1);
		d.noteDispatch(SID, 36, { onCompletion: "follow-up", command: "x", queuedAt: 2 });
		expect(d.blob(36)?.runSeq).toBe(2);
	});

	test("repeated restarts keep minting strictly newer generations (no runSeq reuse)", () => {
		const store = memoryPendingStore([]);
		const d = new Delivery({ store });
		d.noteDispatch(SID, 38, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
		expect(d.blob(38)?.runSeq).toBe(1);
		// Complete → restart → complete → restart: the blob is removed
		// on every reset/confirm, but the generation ledger survives in
		// memory (and in the tombstone file across reload).
		d.confirmFollowUp(SID, 38, "OUT", "success");
		d.resetForRestart(SID, 38);
		d.noteDispatch(SID, 38, { onCompletion: "follow-up", command: "x", queuedAt: 2 });
		expect(d.blob(38)?.runSeq).toBe(2);
		d.confirmFollowUp(SID, 38, "OUT2", "success");
		d.resetForRestart(SID, 38);
		d.noteDispatch(SID, 38, { onCompletion: "follow-up", command: "x", queuedAt: 3 });
		expect(d.blob(38)?.runSeq).toBe(3);
	});

	test("vanish tombstone survives reload: vanish→reload→Success re-notifies (H3)", () => {
		const store = memoryPendingStore([blob(37, { seenAt: 1, queuedAt: 1, vanishMisses: 1, runSeq: 1 })]);
		const tombstones = memoryVanishTombstones();
		const d = new Delivery({ store, tombstones });
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([37]);
		d.confirmVanish(SID, 37);
		// Reload: fresh Delivery on the SAME stores. The blob is gone
			// (consumed by the vanish note), the tombstone persists as a
			// vanishedSeq marker (NOT a generation row — plain rows must
			// never promote into tombstones, round-2 medium).
		const reloaded = new Delivery({ store, tombstones });
		expect(reloaded.vanishTombstonedSeq(SID, 37)).toBe(1);
		// The real Success arrives post-reload with no blob. Same
		// generation or older → the record-only pass stays quiet...
		const quiet = reloaded.observe([shellTask(37, "Done", "success")], SID, "reconcile", false);
		expect(quiet.followUp).toEqual([]);
		// ...but a NEW run (re-dispatch bumps runSeq past the tombstone)
		// re-notifies instead of being suppressed.
		reloaded.noteDispatch(SID, 37, { onCompletion: "follow-up", command: "x", queuedAt: 3 });
		expect(reloaded.blob(37)?.runSeq).toBe(2);
		const out = reloaded.reconcile([shellTask(37, "Done", "success")], SID);
		expect(out.followUp.map((t) => t.task.id)).toEqual([37]);
	});
});

describe("durable-outbox", () => {
	test("enqueue persists; reload rehydrates the queued placeholder", async () => {
		const store = memoryPendingStore([blob(40)]);
		const outbox = memorySettledOutbox();
		const d = new Delivery({ store, outbox, readLog: async () => "OUT40" });
		const task = shellTask(40, "Done", "success");
		d.enqueueFollowUp(task, SID);
		expect(outbox.load().map((e) => e.numericId)).toEqual([40]);
		// Reload: new Delivery on the same outbox file rehydrates. The
		// capture was still in flight, so the row is gated until
		// beginSession resolves it (no reader here ⇒ release).
		const reloaded = new Delivery({ store, outbox });
		reloaded.beginSession(SID);
		expect(reloaded.flushable().map((e) => e.numericId)).toEqual([40]);
		// Confirm drains both memory and outbox.
		reloaded.confirmFollowUp(SID, 40, "OUT40", "success");
		expect(reloaded.flushable()).toEqual([]);
		expect(outbox.load()).toEqual([]);
		await Promise.resolve();
	});

	test("async output capture persists without losing the placeholder", async () => {
		// Capture-gated flush (plan.md `<recent-output>` row): the entry
		// is NOT flushable until readLog resolves, so the notify always
		// carries output. Placeholder still persists immediately.
		const store = memoryPendingStore([blob(41)]);
		const outbox = memorySettledOutbox();
		let resolveLog!: (v: string) => void;
		const gate = new Promise<string>((r) => { resolveLog = r; });
		const d = new Delivery({ store, outbox, readLog: () => gate });
		d.enqueueFollowUp(shellTask(41, "Done", "success"), SID);
		expect(d.flushable()).toEqual([]);
		expect(outbox.load().map((e) => e.numericId)).toEqual([41]);
		// The pending-capture gate must be durable, not just in-memory.
		expect(outbox.load()[0]).toMatchObject({ numericId: 41, outputReady: false });
		resolveLog("LATE_OUT");
		await gate;
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 0));
		expect(d.blob(41)?.output).toBe("LATE_OUT");
		expect(d.flushable().find((e) => e.numericId === 41)?.output).toBe("LATE_OUT");
	});

	test("reload after capture rehydrates output, not just the placeholder (M4)", async () => {
		const store = memoryPendingStore([blob(42)]);
		const outbox = memorySettledOutbox();
		const d = new Delivery({ store, outbox, readLog: async () => "CAPTURED_OUT" });
		d.enqueueFollowUp(shellTask(42, "Done", "success"), SID);
		await Promise.resolve();
		await new Promise((r) => setTimeout(r, 0));
		expect(d.flushable().find((e) => e.numericId === 42)?.output).toBe("CAPTURED_OUT");
		// Reload after the async capture resolved: the reloaded instance sees
		// the output, not an empty placeholder. Reload *during* capture is
		// the case below — the gate is durable and the log is re-read.
		const reloaded = new Delivery({ store, outbox });
		expect(reloaded.flushable().find((e) => e.numericId === 42)?.output).toBe("CAPTURED_OUT");
	});

	test("reload during capture re-reads the log instead of dropping the output", async () => {
		const store = memoryPendingStore([blob(60)]);
		const outbox = memorySettledOutbox();
		const a = new Delivery({ store, outbox, readLog: () => new Promise<string>(() => {}) });
		a.enqueueFollowUp(shellTask(60, "Done", "success"), SID);
		expect(a.flushable()).toEqual([]);
		expect(outbox.load()[0]).toMatchObject({ numericId: 60, outputReady: false });
		a.shutdown(); // reload: this instance stops mid-capture
		const b = new Delivery({ store, outbox, readLog: async () => "RECOVERED_OUT" });
		b.beginSession(SID);
		// Gated while the resumed read is in flight, never output-less.
		expect(b.flushable()).toEqual([]);
		await new Promise((r) => setTimeout(r, 0));
		expect(b.flushable().find((e) => e.numericId === 60)?.output).toBe("RECOVERED_OUT");
	});

	test("a resumed capture that fails still delivers the notify", async () => {
		const store = memoryPendingStore([blob(61)]);
		const outbox = memorySettledOutbox();
		const a = new Delivery({ store, outbox, readLog: () => new Promise<string>(() => {}) });
		a.enqueueFollowUp(shellTask(61, "Done", "success"), SID);
		a.shutdown();
		const b = new Delivery({
			store,
			outbox,
			readLog: async () => {
				throw new Error("log gone");
			},
		});
		b.beginSession(SID);
		expect(b.flushable()).toEqual([]);
		await new Promise((r) => setTimeout(r, 0));
		expect(b.flushable().map((e) => e.numericId)).toEqual([61]);
		expect(b.flushable()[0]?.output).toBeUndefined();
	});

	test("no reader bound: the reloaded placeholder is released, not stranded", () => {
		const store = memoryPendingStore([blob(62)]);
		const outbox = memorySettledOutbox();
		const a = new Delivery({ store, outbox, readLog: () => new Promise<string>(() => {}) });
		a.enqueueFollowUp(shellTask(62, "Done", "success"), SID);
		a.shutdown();
		const b = new Delivery({ store, outbox });
		b.beginSession(SID);
		expect(b.flushable().map((e) => e.numericId)).toEqual([62]);
		expect(outbox.load()[0]?.outputReady).toBe(true);
	});

	test("an old pending row is not sent output-less while its resumed read runs", async () => {
		// The gate must be bounded from the read's own start, not the row's
		// age: a long downtime would otherwise open the gate in the same tick
		// the read starts, losing the output this layer exists to recover.
		const store = memoryPendingStore([blob(65)]);
		const outbox = memorySettledOutbox([
			{
				numericId: 65,
				sessionId: SID,
				task: shellTask(65, "Done", "success"),
				outputReady: false,
				settledAt: Date.now() - CAPTURE_GRACE_MS * 10,
			},
		]);
		let release!: (v: string) => void;
		const read = new Promise<string>((r) => {
			release = r;
		});
		const b = new Delivery({ store, outbox, readLog: () => read });
		b.beginSession(SID);
		expect(b.flushable()).toEqual([]);
		release("LATE_RECOVERED");
		await new Promise((r) => setTimeout(r, 0));
		expect(b.flushable().find((e) => e.numericId === 65)?.output).toBe("LATE_RECOVERED");
	});

	test("the grace backstop releases a gate that has no read running", () => {
		// Defensive path: a row can carry the gate with no capture in flight
		// (resume never ran). Old rows open, young rows stay gated.
		const store = memoryPendingStore([blob(66), blob(67)]);
		const old = memorySettledOutbox([
			{
				numericId: 66,
				sessionId: SID,
				task: shellTask(66, "Done", "success"),
				outputReady: false,
				settledAt: Date.now() - CAPTURE_GRACE_MS - 1,
			},
		]);
		expect(new Delivery({ store, outbox: old }).flushable().map((e) => e.numericId)).toEqual([66]);
		const young = memorySettledOutbox([
			{
				numericId: 67,
				sessionId: SID,
				task: shellTask(67, "Done", "success"),
				outputReady: false,
				settledAt: Date.now(),
			},
		]);
		expect(new Delivery({ store, outbox: young }).flushable()).toEqual([]);
	});

	test("a restarted run reads its own log, not the previous run's output", async () => {
		// Restart inside the capture window reuses the key. The dropped row
		// must release the key (so the re-run starts a read) and the old read
		// must not stamp the new run's row.
		const store = memoryPendingStore([blob(70)]);
		const outbox = memorySettledOutbox();
		const pending: Array<(v: string) => void> = [];
		const d = new Delivery({
			store,
			outbox,
			readLog: () =>
				new Promise<string>((r) => {
					pending.push(r);
				}),
		});
		const task = shellTask(70, "Done", "success");
		const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
		d.enqueueFollowUp(task, SID);
		await tick();
		expect(pending).toHaveLength(1);
		d.resetForRestart(SID, 70);
		d.enqueueFollowUp(task, SID);
		await tick();
		expect(pending).toHaveLength(2);
		pending[0]("OLD_RUN_OUTPUT");
		await tick();
		expect(d.flushable()).toEqual([]);
		pending[1]("NEW_RUN_OUTPUT");
		await tick();
		expect(d.flushable().find((e) => e.numericId === 70)?.output).toBe("NEW_RUN_OUTPUT");
	});

	test("dropping a session releases its capture keys", async () => {
		// Without the release the re-enqueued row would reuse a key whose read
		// is still in flight and never start its own.
		const store = memoryPendingStore([blob(71)]);
		const outbox = memorySettledOutbox();
		const pending: Array<(v: string) => void> = [];
		const d = new Delivery({
			store,
			outbox,
			readLog: () =>
				new Promise<string>((r) => {
					pending.push(r);
				}),
		});
		const task = shellTask(71, "Done", "success");
		const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
		d.enqueueFollowUp(task, SID);
		await tick();
		expect(pending).toHaveLength(1);
		d.dropSession(SID);
		d.enqueueFollowUp(task, SID);
		await tick();
		expect(pending).toHaveLength(2);
	});

	test("a second enqueue for a row already being captured starts no second read", async () => {
		const store = memoryPendingStore([blob(73)]);
		const outbox = memorySettledOutbox();
		const pending: Array<(v: string) => void> = [];
		const d = new Delivery({
			store,
			outbox,
			readLog: () =>
				new Promise<string>((r) => {
					pending.push(r);
				}),
		});
		const task = shellTask(73, "Done", "success");
		const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
		d.enqueueFollowUp(task, SID);
		await tick();
		d.enqueueFollowUp(task, SID);
		await tick();
		expect(pending).toHaveLength(1);
	});

	test("an in-flight capture that outlives the grace opens the gate", () => {
		// A live capture must still let the notify through once its hold expires
		// (no timer: the bound is re-read on the next flushable()). Which epoch
		// the bound uses is pinned separately by the old-pending-row test above.
		const store = memoryPendingStore([blob(72)]);
		const outbox = memorySettledOutbox([
			{
				numericId: 72,
				sessionId: SID,
				task: shellTask(72, "Done", "success"),
				outputReady: false,
				settledAt: Date.now(),
			},
		]);
		const b = new Delivery({ store, outbox, readLog: () => new Promise<string>(() => {}) });
		b.beginSession(SID);
		expect(b.flushable()).toEqual([]);
		const realNow = Date.now;
		Date.now = () => realNow() + CAPTURE_GRACE_MS + 1;
		try {
			expect(b.flushable().map((e) => e.numericId)).toEqual([72]);
		} finally {
			Date.now = realNow;
		}
	});

	test("a resumed capture never resurrects a purged foreign row", async () => {
		const store = memoryPendingStore([blob(63)]);
		const outbox = memorySettledOutbox();
		const a = new Delivery({ store, outbox, readLog: () => new Promise<string>(() => {}) });
		a.enqueueFollowUp(shellTask(63, "Done", "success"), SID);
		a.shutdown();
		const b = new Delivery({ store, outbox });
		let reads = 0;
		b.bindHostAdapters(async () => true, async () => {
			reads++;
			return "LATE_OUT";
		});
		// bindHostAdapters resumes the capture, then the new session id
		// purges the row before the log read resolves (prod order).
		b.beginSession("other-session");
		// The read is started on a microtask; let it run, then confirm it was
		// issued and that its late result was discarded with the purged row.
		await new Promise((r) => setTimeout(r, 0));
		expect(reads).toBe(1);
		expect(b.flushable()).toEqual([]);
		expect(outbox.load()).toEqual([]);
	});
});

describe("session-scoped-flush", () => {
	test("new session id purges foreign rows; same-id reload keeps delivering", () => {
		// 2026-10-05 leak: pueue:59/63 (old session) delivered into the
		// new session via the unfiltered flush. The settled queue + outbox
		// are keyed by GROUP, not session — scope the flush by session.
		const OTHER = "other-session";
		const store = memoryPendingStore([blob(50)]);
		const outbox = memorySettledOutbox();
		const d = new Delivery({ store, outbox });
		d.enqueueFollowUp(shellTask(50, "Done", "success"), SID);
		expect(d.flushable().map((e) => e.numericId)).toEqual([50]);
		// New session id (fresh process after /new): same outbox file,
		// like prod where the file is shared by GROUP key.
		const next = new Delivery({ store, outbox });
		next.beginSession(OTHER);
		expect(next.flushable()).toEqual([]);
		expect(outbox.load()).toEqual([]);
	});

	test("same-id reload still flushes rehydrated rows", async () => {
		const store = memoryPendingStore([blob(51)]);
		const outbox = memorySettledOutbox();
		const d = new Delivery({ store, outbox });
		d.enqueueFollowUp(shellTask(51, "Done", "success"), SID);
		expect(d.flushable().map((e) => e.numericId)).toEqual([51]);
		const reloaded = new Delivery({ store, outbox });
		reloaded.beginSession(SID);
		expect(reloaded.flushable().map((e) => e.numericId)).toEqual([51]);
		reloaded.confirmFollowUp(SID, 51, "OUT", "success");
		expect(reloaded.flushable()).toEqual([]);
		expect(outbox.load()).toEqual([]);
		await Promise.resolve();
	});

	test("reload shutdown sequence preserves rows; quit shutdown sequence drops them", () => {
		// OCR round 1 (high): session_shutdown called dropSession BEFORE
		// the reload guard, so a /reload wiped the same session's queued
		// notifies from memory + outbox and the rehydrated process found
		// nothing. The existing tests above never model the OLD process's
		// shutdown — they beginSession on a fresh Delivery directly. This
		// test replays the exact handler statement order in
		// task-orchestrator/index.ts session_shutdown for both reasons:
		//   reload: return BEFORE dropSession (rows survive rehydrate)
		//   quit:   dropSession (rows gone, next session clean)
		const store = memoryPendingStore([blob(54)]);
		const outbox = memorySettledOutbox();
		const old = new Delivery({ store, outbox });
		old.beginSession(SID);
		old.enqueueFollowUp(shellTask(54, "Done", "success"), SID);
		expect(old.flushable().map((e) => e.numericId)).toEqual([54]);
		// --- reload path: handler returns early, no dropSession ---
		// (mirrors `if (event.reason === "reload") return;` preceding
		// the drop in the handler). New process rehydrates from the same
		// outbox file, like prod where the file is GROUP-keyed.
		const reloaded = new Delivery({ store, outbox });
		reloaded.beginSession(SID);
		expect(reloaded.flushable().map((e) => e.numericId)).toEqual([54]);
		// --- quit path: handler calls dropSession on the old instance ---
		old.dropSession(SID);
		expect(old.flushable()).toEqual([]);
		const next = new Delivery({ store, outbox });
		next.beginSession(SID);
		// Nothing to rehydrate: the closing session's rows were dropped
		// from memory + outbox, so a later same-id process finds nothing
		// (correct — that session will never flush again).
		expect(next.flushable()).toEqual([]);
		expect(outbox.load()).toEqual([]);
	});

	test("dropSession on non-reload shutdown removes only the closing session", () => {
		const OTHER = "other-session";
		const store = memoryPendingStore([blob(52), blob(53, { sessionId: OTHER })]);
		const outbox = memorySettledOutbox();
		const d = new Delivery({ store, outbox });
		d.beginSession(SID);
		d.enqueueFollowUp(shellTask(52, "Done", "success"), SID);
		// A stale row from a dead session that never shut down cleanly
		// (no dropSession ran for it). While SID is current it can't flush.
		d.enqueueFollowUp(
			shellTask(53, "Done", "success", `pi-session:${OTHER};completion:follow-up`),
			OTHER,
		);
		expect(d.flushable().map((e) => e.numericId)).toEqual([52]);
		// Non-reload shutdown: only the closing session's row drops.
		d.dropSession(SID);
		expect(d.flushable()).toEqual([]);
		expect(outbox.load().map((e) => e.numericId)).toEqual([53]);
		// The other session's row is untouched (not our shutdown).
		d.beginSession(OTHER);
		expect(d.flushable().map((e) => e.numericId)).toEqual([53]);
	});
});

describe("restart-reset", () => {
	test("resetForRestart clears the silent-kill marker so the re-run keeps its wake", () => {
		const d = settled([]);
		const running = shellTask(9, "Running");
		d.observe([running], SID, "poll", true);
		d.markSilent(SID, 9);
		expect(d.isSilent(SID, 9)).toBe(true);
		d.resetForRestart(SID, 9);
		expect(d.isSilent(SID, 9)).toBe(false);
		// Re-run completes with follow-up wake intact (not immediate).
		d.markQueued(SID, 9, "queued");
		d.observe([shellTask(9, "Running")], SID, "poll", true);
		const out = d.observe([shellTask(9, "Done", "success")], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([9]);
		expect(out.immediate).toEqual([]);
	});
});

describe("silenced follow-up routing", () => {
	test("a killed follow-up link classifies immediate with silenced:true, never the wake path", () => {
		// The host's immediate arm sends a manual-stop note and confirms
		// synchronously; the trusted follow-up queue is never involved. This
		// is what makes the host's `kind` a constant there rather than a
		// per-task decision, and why the non-silenced case above must stay in
		// `followUp` — the two arms are disjoint by construction.
		const d = settled([]);
		d.observe([shellTask(7, "Running")], SID, "poll", true);
		d.markSilent(SID, 7);
		const out = d.observe([shellTask(7, "Done", "success")], SID, "poll", true);
		expect(out.followUp).toEqual([]);
		expect(out.immediate.map((t) => t.task.id)).toEqual([7]);
		// The classify-time flag rides the effect, so the host never re-asks.
		expect(out.immediate.map((t) => t.silenced)).toEqual([true]);
	});
});

describe("m3-forged-label", () => {
	test("first-sight follow-up label with no dispatch blob degrades to untrusted, never follow-up", () => {
		const d = settled([]);
		// No blob (direct `pueue add` forgery), never observed before.
		const forged = shellTask(50, "Done", "success");
		const out = d.observe([forged], SID, "poll", true);
		expect(out.followUp).toEqual([]);
		expect(out.untrusted.map((t) => t.task.id)).toEqual([50]);
	});

	test("dispatched task (blob present) keeps the trusted follow-up path", () => {
		const d = settled([51]);
		const out = d.observe([shellTask(51, "Done", "success")], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([51]);
		expect(out.untrusted).toEqual([]);
	});

	test("watched active→terminal edge still wakes without a blob (restart/vanish re-delivery)", () => {
		const d = settled([]);
		d.observe([shellTask(52, "Running")], SID, "poll", true);
		const out = d.observe([shellTask(52, "Done", "success")], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([52]);
		expect(out.untrusted).toEqual([]);
	});

	test("vanish-confirmed id re-delivers as follow-up, not untrusted", () => {
		const store = memoryPendingStore([blob(53, { seenAt: 1, queuedAt: 1, vanishMisses: 1, runSeq: 1 })]);
		const d = new Delivery({ store });
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([53]);
		d.confirmVanish(SID, 53);
		const out = d.observe([shellTask(53, "Done", "success")], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([53]);
		expect(out.untrusted).toEqual([]);
	});

	test("persisted tombstone authorizes the post-reload run through the M3 gate", () => {
		const store = memoryPendingStore([blob(54, { seenAt: 1, queuedAt: 1, vanishMisses: 1, runSeq: 1 })]);
		const tombstones = memoryVanishTombstones();
		const d = new Delivery({ store, tombstones });
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([54]);
		d.confirmVanish(SID, 54);
		// Reload: vanishConfirmed is gone, but the tombstone persists.
		// The daemon re-created the id and the agent re-dispatched
		// (new blob, runSeq 2 > tombstoned 1): the M3 gate must trust
		// it as the post-vanish run, not degrade to untrusted.
		const reloaded = new Delivery({ store, tombstones });
		reloaded.noteDispatch(SID, 54, { onCompletion: "follow-up", command: "x", queuedAt: 3 });
		expect(reloaded.blob(54)?.runSeq).toBe(2);
		const out = reloaded.observe([shellTask(54, "Done", "success")], SID, "poll", true);
		expect(out.followUp.map((t) => t.task.id)).toEqual([54]);
		expect(out.untrusted).toEqual([]);
	});

	test("same-generation Success after vanish+reload stays suppressed (per-run-once)", () => {
		const store = memoryPendingStore([blob(55, { seenAt: 1, queuedAt: 1, vanishMisses: 1, runSeq: 1 })]);
		const tombstones = memoryVanishTombstones();
		const d = new Delivery({ store, tombstones });
		expect(d.checkVanish([], SID).map((p) => p.id)).toEqual([55]);
		d.confirmVanish(SID, 55);
		// Reload with NO re-dispatch: the same run re-observed as
		// terminal must NOT notify again (tombstone alone is not
		// authorization — round-2 high). First-sight + no blob would
		// otherwise route untrusted; the record-only path stays quiet.
		const reloaded = new Delivery({ store, tombstones });
		const out = reloaded.observe([shellTask(55, "Done", "success")], SID, "poll", true);
		expect(out.followUp).toEqual([]);
		expect(reloaded.observe([shellTask(55, "Done", "success")], SID, "reconcile", false).followUp).toEqual([]);
	});
});

describe("ocr-record-only-reconcile", () => {
	test("pre-reload terminal history without a blob stays silent (existing rule covers the reconcile mark)", () => {
		// The record-only reconcile pass pre-marks blob-less terminal
		// history as delivered, so the later poll is quiet — the OCR
		// scenario (reconcile mark -> notifying retry) cannot wake
		// precisely because delivery truth was already established.
		const d = settled([]);
		const forged = shellTask(61, "Done", "success");
		const quiet = d.observe([forged], SID, "reconcile", false);
		expect(quiet.followUp).toEqual([]);
		expect(quiet.untrusted).toEqual([]);
		const out = d.observe([forged], SID, "poll", true);
		expect(out.followUp).toEqual([]);
		expect(out.untrusted).toEqual([]);
		expect(out.immediate).toEqual([]);
	});

});
describe("process-wiring", () => {
	test("the process singleton keeps the settled queue on disk", () => {
		// The durable capture gate only works if the process singleton's outbox
		// is the file store. The constructor's memory default exists for tests,
		// so a call site that passes only `store` silently loses the gate.
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-wiring-"));
		const previous = process.env.TMPDIR;
		process.env.TMPDIR = dir;
		try {
			const d = processDelivery();
			d.beginSession(SID);
			d.enqueueFollowUp(shellTask(901, "Done", "success"), SID);
			const written = readdirSync(join(dir, "pi-bg-tasks"));
			expect(written.some((name) => name.startsWith("settled-"))).toBe(true);
		} finally {
			// Assigning `undefined` to process.env stringifies to "undefined",
			// which would repoint tmpdir() at ./undefined for the whole run.
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the capture gate written by the file outbox is what a second Delivery resumes from", async () => {
		// The behavioural test above proves a settled file appears; it cannot see
		// whether the row inside still carries the pending-capture gate, and every
		// reload-during-capture test uses a memory outbox. A broken file round
		// trip (serialize, parse, rehydrate) would leave them all green — the same
		// blind spot as the defect this layer fixes, found live rather than here.
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-gate-"));
		const previous = process.env.TMPDIR;
		process.env.TMPDIR = dir;
		try {
			const durable = { store: filePendingStore(), outbox: fileSettledOutbox(), tombstones: fileVanishTombstones() };
			const a = new Delivery({ ...durable, readLog: () => new Promise<string>(() => {}) });
			a.beginSession(SID);
			a.enqueueFollowUp(shellTask(903, "Done", "success"), SID);
			expect(a.flushable()).toEqual([]);
			a.shutdown(); // reload: this instance stops mid-capture

			const onDisk = fileSettledOutbox().load();
			const persisted = onDisk.find((e) => e.numericId === 903);
			expect(persisted?.outputReady).toBe(false);
			expect(persisted?.settledAt).toBeDefined();

			const b = new Delivery({ ...durable, readLog: async () => "ROUND_TRIP_OUT" });
			b.beginSession(SID);
			// Catches a resume that marks the row ready before the read returns
			// (an output-less notify); on its own it cannot tell "gated" from
			// "rehydrated nothing", nor from a fresh row still inside the age
			// grace. The `settledAt` comparison later in this test covers
			// provenance, to within a millisecond.
			expect(b.flushable()).toEqual([]);
			// Restore TMPDIR before yielding: the stores resolved their paths at
			// construction, but the variable is process-global and another file
			// could read tmpdir() during the suspension.
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			await new Promise((r) => setTimeout(r, 0));
			const resumed = b.flushable().find((e) => e.numericId === 903);
			expect(resumed?.output).toBe("ROUND_TRIP_OUT");
			// settledAt is stamped once, at enqueue, and carried through the file
			// unchanged; a match is evidence it was not re-stamped on resume — a
			// re-stamp inside the same millisecond would also match.
			expect(resumed?.settledAt).toBe(persisted?.settledAt);
		} finally {
			if (previous === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// The three capture-release paths below had memory-only coverage. A memory
	// outbox is exactly the blind spot that hid the 2026-10-20 defect, so each
	// is pinned here on the file stores a reload actually reads.
	test("a file-outbox capture resumed after a reload releases the row when the read fails", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-filefail-"));
		try {
			const a = new Delivery({ ...fileStores(dir), readLog: () => new Promise<string>(() => {}) });
			a.beginSession(SID);
			a.enqueueFollowUp(shellTask(904, "Done", "success"), SID);
			expect(a.flushable()).toEqual([]);
			a.shutdown();
			// The gate reached the file, so the second instance is resuming a real
			// capture rather than racing a row it merely found already open.
			expect(fileSettledOutbox(join(dir, "settled.json")).load()[0]?.outputReady).toBe(false);

			const b = new Delivery({
				...fileStores(dir),
				readLog: async () => {
					throw new Error("log gone");
				},
			});
			b.beginSession(SID);
			expect(b.flushable()).toEqual([]);
			await new Promise((r) => setTimeout(r, 0));
			// Released output-less: a lost log must not strand the notify. The row
			// has to be IN the flush set — `released?.output` alone would pass on an
			// empty set, which is the failure mode this test exists to catch.
			const released = b.flushable();
			expect(released.map((e) => e.numericId)).toEqual([904]);
			expect(released[0]?.output).toBeUndefined();
			// The release is durable, so a third process cannot re-gate the row.
			expect(fileSettledOutbox(join(dir, "settled.json")).load()[0]?.outputReady).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the file outbox rehydrates a stale capture gate, and the age bound opens only the stale one", () => {
		// Defensive twin of the test above: no reader is ever bound, so only the
		// row's own persisted `settledAt` can open the gate. Both rows must come
		// back from disk for the pair to distinguish "old" from "gated forever".
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-filegrace-"));
		try {
			const outboxPath = join(dir, "settled.json");
			const { store: pending, outbox } = fileStores(dir);
			outbox.save([
				{
					numericId: 905,
					sessionId: SID,
					task: shellTask(905, "Done", "success"),
					outputReady: false,
					settledAt: Date.now() - CAPTURE_GRACE_MS - 1,
				},
				{
					numericId: 906,
					sessionId: SID,
					task: shellTask(906, "Done", "success"),
					outputReady: false,
					settledAt: Date.now(),
				},
			]);
			// No beginSession: resumePendingCaptures would release both rows and
			// hide whether the age bound reads the rehydrated timestamp.
			const d = new Delivery({ store: pending, outbox: fileSettledOutbox(outboxPath) });
			expect(d.flushable().map((e) => e.numericId)).toEqual([905]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a file-outbox resumed capture never resurrects a row purged by a new session", async () => {
		// Production order: adapters bind (and resume the read) before the new
		// session id purges foreign rows. The surviving question is whether the
		// late result is discarded on disk as well as in memory.
		const dir = mkdtempSync(join(tmpdir(), "pi-bg-tasks-filepurge-"));
		try {
			const a = new Delivery({ ...fileStores(dir), readLog: () => new Promise<string>(() => {}) });
			a.beginSession(SID);
			a.enqueueFollowUp(shellTask(907, "Done", "success"), SID);
			a.shutdown();

			const b = new Delivery({ ...fileStores(dir) });
			let reads = 0;
			b.bindHostAdapters(async () => true, async () => {
				reads++;
				return "LATE_OUT";
			});
			b.beginSession("other-session");
			await new Promise((r) => setTimeout(r, 0));
			expect(reads).toBe(1);
			expect(b.flushable()).toEqual([]);
			expect(fileSettledOutbox(join(dir, "settled.json")).load()).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("index.ts wires delivery through processDelivery, not a partial constructor", () => {
		// Structural pin for the 2026-10-20 defect: the singleton passed only
		// `store`, so Delivery fell back to its test default and the settled
		// outbox was a memory object in production. A behavioural test cannot
		// see index.ts's call site, so assert the call site itself. Strip
		// block and full-line comments first, then anchor at line start: a
		// trailing `// const delivery = processDelivery();` must not satisfy
		// the pin either, since trailing comments are left intact.
		const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "");
		expect(src).not.toContain("new Delivery(");
		expect(src).toMatch(/^\s*const delivery = processDelivery\(\{[\s\S]*?\}\);\s*(\/\/.*)?$/m);
	});

	test("a vanish tombstone written to disk rehydrates on a new Delivery", () => {
		// processDelivery makes the file tombstone store reachable, so the
		// write+rehydrate round trip is now a production path. A lost marker
		// re-notifies a same-run retry; a marker that leaks into a NEW run
		// suppresses a legitimate notification. Pin both across a restart.
		// The memory-store twin above covers the same behaviour in-process; the
		// increment here is the constructor rehydrating from the file.
		const dir = mkdtempSync(join(tmpdir(), "pi-vanish-lifecycle-"));
		const path = join(dir, "vanished.json");
		try {
			const store = memoryPendingStore([]);
			const before = new Delivery({ store, tombstones: fileVanishTombstones(path) });
			before.noteDispatch(SID, 71, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
			before.confirmVanish(SID, 71);
			expect(before.vanishTombstonedSeq(SID, 71)).toBe(1);

			const after = new Delivery({ store, tombstones: fileVanishTombstones(path) });
			expect(after.vanishTombstonedSeq(SID, 71)).toBe(1);

			// Same run resurfacing: suppressed. The blob was consumed by
			// confirmVanish, so this hits the record-only path, not the
			// blobSeq<=tombstoned gate. A new dispatch mints a newer seq, so its
			// terminal Success still notifies.
			expect(after.reconcile([shellTask(71, "Done", "success")], SID).followUp).toEqual([]);
			after.noteDispatch(SID, 71, { onCompletion: "follow-up", command: "x", queuedAt: 1 });
			expect(after.blob(71)?.runSeq).toBe(2);
			expect(after.reconcile([shellTask(71, "Done", "success")], SID).followUp.map((t) => t.task.id)).toEqual([71]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("the file tombstone store round-trips valid rows and rejects junk", () => {
		// processDelivery makes the file store reachable in production, and it
		// loads a file that a user or a crash could have written. Invalid rows
		// must never become tombstones that suppress a later run's notify.
		const dir = mkdtempSync(join(tmpdir(), "pi-vanish-store-"));
		const path = join(dir, "vanished.json");
		try {
			const store = fileVanishTombstones(path);
			const rows: VanishTombstone[] = [
				{ sessionId: "s1", numericId: 7, runSeq: 2, at: 1_000 },
				{ sessionId: "s1", numericId: 8, runSeq: 3, at: 2_000, vanishedSeq: 4 },
			];
			store.save(rows);
			expect(store.load()).toEqual(rows);

			writeFileSync(
				path,
				JSON.stringify([{ sessionId: "s1" }, { numericId: 9, runSeq: 1, at: 1 }, null, "x"]),
			);
			expect(store.load()).toEqual([]);

			writeFileSync(path, "not json");
			expect(store.load()).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
