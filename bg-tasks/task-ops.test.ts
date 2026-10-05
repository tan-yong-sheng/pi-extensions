// Orchestration tests for the age-TTL sweep (plan: "Stale session cleanup").
//
// group-expiry.test.ts pins the eligibility predicate; this file pins the three
// decisions layered on top of it — the per-sweep cap, the session-change abort,
// and how a partial or failed outcome is collected. The daemon itself is
// exercised by the isolated-daemon probe, not here: `runExpiryBatch` is the
// seam that takes the close operation as a dependency, so these tests need no
// pueue, no lock, and no subprocess.

import { describe, expect, test } from "bun:test";
import { runExpiryBatch, shouldRemoveShutdownGroup, type CloseGroupResult } from "./task-ops.ts";
import type { ExpiredGroup } from "./group-expiry.ts";

const P = "pi-bg-tasks-s-";

function candidates(count: number, rows = 2): ExpiredGroup[] {
	return Array.from({ length: count }, (_, i) => ({
		group: `${P}${String(i).padStart(2, "0")}`,
		tasks: rows,
	}));
}

type Call = { group: string; rows: number };

function recorder(
	behaviour: (call: Call, index: number) => CloseGroupResult | Promise<CloseGroupResult> = () => ({
		error: null,
		aborted: false,
	}),
): { calls: Call[]; close: (group: string, rows: number) => Promise<CloseGroupResult> } {
	const calls: Call[] = [];
	return {
		calls,
		close: async (group, rows) => {
			const index = calls.length;
			calls.push({ group, rows });
			return behaviour({ group, rows }, index);
		},
	};
}

describe("runExpiryBatch", () => {
	test("closes every candidate in order when nothing goes wrong", async () => {
		const { calls, close } = recorder();
		const result = await runExpiryBatch(candidates(3), close, { maxGroups: 10 });
		expect(result.removed).toEqual([`${P}00`, `${P}01`, `${P}02`]);
		expect(result.deferred).toBe(0);
		expect(result.aborted).toBe(false);
		expect(result.errors).toEqual([]);
		expect(calls.map((c) => c.group)).toEqual([`${P}00`, `${P}01`, `${P}02`]);
	});

	test("passes each group's row count through, so empty groups can take the cheap path", async () => {
		const { calls, close } = recorder();
		await runExpiryBatch([{ group: `${P}empty`, tasks: 0 }, { group: `${P}busy`, tasks: 7 }], close);
		expect(calls).toEqual([{ group: `${P}empty`, rows: 0 }, { group: `${P}busy`, rows: 7 }]);
	});

	test("the cap closes exactly maxGroups and defers the remainder", async () => {
		const { close } = recorder();
		const result = await runExpiryBatch(candidates(40), close, { maxGroups: 10 });
		expect(result.removed).toHaveLength(10);
		expect(result.deferred).toBe(30);
	});

	test("maxGroups 0 means unbounded", async () => {
		const { close } = recorder();
		const result = await runExpiryBatch(candidates(30), close, { maxGroups: 0 });
		expect(result.removed).toHaveLength(30);
		expect(result.deferred).toBe(0);
	});

	test("an abort before the first candidate closes nothing", async () => {
		const { calls, close } = recorder();
		const result = await runExpiryBatch(candidates(3), close, { shouldAbort: () => true });
		expect(result.aborted).toBe(true);
		expect(result.removed).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("an abort between candidates stops after the group already in flight", async () => {
		let checks = 0;
		const { calls, close } = recorder();
		const result = await runExpiryBatch(candidates(3), close, {
			shouldAbort: () => checks++ >= 1,
		});
		expect(result.aborted).toBe(true);
		expect(result.removed).toEqual([`${P}00`]);
		expect(calls.map((c) => c.group)).toEqual([`${P}00`]);
	});

	test("a close that reports aborted stops the batch and records no error", async () => {
		const { calls, close } = recorder((call, index) =>
			index === 1 ? { error: null, aborted: true } : { error: null, aborted: false },
		);
		const result = await runExpiryBatch(candidates(3), close, {});
		expect(result.aborted).toBe(true);
		expect(result.removed).toEqual([`${P}00`]);
		expect(result.errors).toEqual([]);
		expect(calls).toHaveLength(2);
	});

	test("a failed close is collected and the batch continues", async () => {
		const { close } = recorder((call, index) =>
			index === 1
				? { error: `${call.group}: You cannot remove a group, if there're still tasks in it.`, aborted: false }
				: { error: null, aborted: false },
		);
		const result = await runExpiryBatch(candidates(3), close, {});
		expect(result.removed).toEqual([`${P}00`, `${P}02`]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("still tasks in it");
		expect(result.aborted).toBe(false);
	});

	test("every failure is collected, not just the first", async () => {
		const { close } = recorder((call) => ({ error: `${call.group}: boom`, aborted: false }));
		const result = await runExpiryBatch(candidates(3), close, {});
		expect(result.removed).toEqual([]);
		expect(result.errors).toHaveLength(3);
	});

	test("a throwing close is collected as an error and the batch continues", async () => {
		const { calls, close } = recorder((call, index) => {
			if (index === 1) throw new Error("pueue command timed out after 15000ms");
			return { error: null, aborted: false };
		});
		const result = await runExpiryBatch(candidates(3), close, {});
		expect(result.removed).toEqual([`${P}00`, `${P}02`]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0]).toContain("timed out");
		expect(result.aborted).toBe(false);
		expect(calls).toHaveLength(3);
	});

	test("a cancellation-shaped rejection aborts rather than erroring", async () => {
		const { close } = recorder((call, index) => {
			if (index === 0) throw new Error("cancelled");
			return { error: null, aborted: false };
		});
		const result = await runExpiryBatch(candidates(3), close, {});
		expect(result.aborted).toBe(true);
		expect(result.errors).toEqual([]);
		expect(result.removed).toEqual([]);
	});

	test("an AbortError aborts even though its message never says cancelled", async () => {
		// fetch/DOM aborts read "This operation was aborted" — message-only
		// matching would misfile that as a per-group failure.
		const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
		const { close } = recorder((call, index) => {
			if (index === 0) throw abort;
			return { error: null, aborted: false };
		});
		const result = await runExpiryBatch(candidates(3), close, {});
		expect(result.aborted).toBe(true);
		expect(result.errors).toEqual([]);
		expect(result.removed).toEqual([]);
	});

	test("an aborted caller signal classifies a plain throw as an abort", async () => {
		const controller = new AbortController();
		const { close } = recorder((call, index) => {
			if (index === 0) {
				controller.abort();
				throw new Error("socket hang up");
			}
			return { error: null, aborted: false };
		});
		const result = await runExpiryBatch(candidates(3), close, { signal: controller.signal });
		expect(result.aborted).toBe(true);
		expect(result.errors).toEqual([]);
	});

	test("a genuine failure is still collected, not masked as an abort", async () => {
		const { close } = recorder(() => {
			throw new Error("pueue group returned exit 1");
		});
		const result = await runExpiryBatch(candidates(2), close, {});
		expect(result.aborted).toBe(false);
		expect(result.errors).toHaveLength(2);
		expect(result.errors[0]).toContain("exit 1");
	});

	test("an empty candidate list is a no-op, not an error", async () => {
		const { calls, close } = recorder();
		const result = await runExpiryBatch([], close, {});
		expect(result).toEqual({ removed: [], deferred: 0, aborted: false, errors: [] });
		expect(calls).toEqual([]);
	});
});

describe("shouldRemoveShutdownGroup", () => {
	test("removes a group with no foreign rows (own-row count irrelevant)", () => {
		// OCR round 3: the first two cases were identical inputs. The seam
		// takes only (sessionId, foreignRows) — one true case suffices.
		expect(shouldRemoveShutdownGroup("sid", 0)).toBe(true);
	});

	test("keeps a group shared with a foreign session's rows", () => {
		expect(shouldRemoveShutdownGroup("sid", 1)).toBe(false);
	});

	test("keeps a group holding only foreign rows", () => {
		expect(shouldRemoveShutdownGroup("sid", 3)).toBe(false);
	});

	test("keeps a group when the session id is empty", () => {
		expect(shouldRemoveShutdownGroup("", 0)).toBe(false);
	});
});