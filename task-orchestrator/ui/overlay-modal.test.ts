import { describe, expect, test } from "bun:test";
import { modalIsStale, modalKey, type Modal } from "./overlay-modal.ts";

/**
 * The modal layer is now pure: `modalKey(modal, key)` returns an intent and the
 * inspector performs it. That makes key routing assertable without a backend or
 * a render, which is the point of the extraction.
 */

describe("modalKey: cancel", () => {
	test("esc cancels every modal", () => {
		const modals: Modal[] = [{ kind: "clear" }, { kind: "stop", taskId: 1 }, { kind: "restart", taskId: 1, bulkOffer: null }];

		for (const modal of modals) expect(modalKey(modal, "\u001b")).toEqual({ type: "cancel" });
	});
});

describe("modalKey: clear", () => {
	const modal: Modal = { kind: "clear" };

	test("c clears everything finished", () => {
		expect(modalKey(modal, "c")).toEqual({ type: "clear", successfulOnly: false });
	});

	test("f clears successful only — this is the key that collides with watch-live", () => {
		expect(modalKey(modal, "f")).toEqual({ type: "clear", successfulOnly: true });
	});

	test("uppercase works for both", () => {
		expect(modalKey(modal, "C")).toEqual({ type: "clear", successfulOnly: false });
		expect(modalKey(modal, "F")).toEqual({ type: "clear", successfulOnly: true });
	});

	test("every other key is swallowed, never leaked to the overlay", () => {
		for (const key of ["k", "r", "x", "w", "s", "d"]) {
			expect(modalKey(modal, key)).toEqual({ type: "swallow" });
		}
	});
});

describe("modalKey: stop", () => {
	const modal: Modal = { kind: "stop", taskId: 7 };

	test("k and y stop with a reply", () => {
		expect(modalKey(modal, "k")).toEqual({ type: "stop", taskId: 7, silent: false });
		expect(modalKey(modal, "y")).toEqual({ type: "stop", taskId: 7, silent: false });
	});

	test("x kills silently", () => {
		expect(modalKey(modal, "x")).toEqual({ type: "stop", taskId: 7, silent: true });
	});

	test("the task id travels with the intent, so it cannot act on the wrong task", () => {
		const other: Modal = { kind: "stop", taskId: 9 };

		expect(modalKey(other, "k")).toMatchObject({ taskId: 9 });
	});

	test("f is swallowed here too — it must never start a follow stream", () => {
		expect(modalKey(modal, "f")).toEqual({ type: "swallow" });
	});
});

describe("modalKey: restart", () => {
	test("r and y restart a single task when no bulk is offered", () => {
		const modal: Modal = { kind: "restart", taskId: 3, bulkOffer: null };

		expect(modalKey(modal, "r")).toEqual({ type: "restart", taskId: 3, bulk: undefined });
		expect(modalKey(modal, "y")).toEqual({ type: "restart", taskId: 3, bulk: undefined });
	});

	test("b is swallowed when no bulk offer exists", () => {
		// A single-option modal must not arm bulk mode, which would restart
		// nothing and overwrite logs for no reason.
		const modal: Modal = { kind: "restart", taskId: 3, bulkOffer: null };

		expect(modalKey(modal, "b")).toEqual({ type: "swallow" });
	});

	test("b restarts downstream when the scan found a failed link", () => {
		const modal: Modal = { kind: "restart", taskId: 3, bulkOffer: "failed" };

		expect(modalKey(modal, "b")).toEqual({ type: "restart", taskId: 3, bulk: "failed" });
	});

	test("b restarts downstream when the scan found only success links", () => {
		const modal: Modal = { kind: "restart", taskId: 3, bulkOffer: "all" };

		expect(modalKey(modal, "b")).toEqual({ type: "restart", taskId: 3, bulk: "all" });
	});

	test("f is swallowed", () => {
		expect(modalKey({ kind: "restart", taskId: 1, bulkOffer: null }, "f")).toEqual({ type: "swallow" });
	});
});

describe("modal union: illegal states are unrepresentable", () => {
	test("a modal carries only its own data", () => {
		// The old shape allowed `confirmStopId` and `confirmRestartId` to both be
		// set, with `confirmRestartBulk` meaning nothing for a stop. The union
		// has no such combination to express.
		const stop: Modal = { kind: "stop", taskId: 1 };
		const restart: Modal = { kind: "restart", taskId: 1, bulkOffer: "all" };

		expect("bulkOffer" in stop).toBe(false);
		expect(restart.kind).toBe("restart");
	});

	test("every variant resolves a key without throwing", () => {
		const modals: Modal[] = [{ kind: "clear" }, { kind: "stop", taskId: 1 }, { kind: "restart", taskId: 1, bulkOffer: null }];

		for (const modal of modals) {
			for (const key of ["a", "b", "c", "f", "k", "r", "x", "y", "\u001b", ""]) {
				expect(() => modalKey(modal, key)).not.toThrow();
			}
		}
	});
});

describe("modalIsStale", () => {
	const isActive = (t: any) => t.status.state === "running";
	const isDone = (t: any) => t.status.state === "done";
	const running = { id: 1, status: { state: "running" } };
	const done = { id: 2, status: { state: "done" } };
	const find = (list: any[]) => (id: number) => list.find((t) => t.id === id);

	test("a stop confirm dies with the task it was arming for", () => {
		expect(modalIsStale({ kind: "stop", taskId: 1 }, find([]), isActive, isDone)).toBe(true);
		expect(modalIsStale({ kind: "stop", taskId: 1 }, find([done]), isActive, isDone)).toBe(true);
		expect(modalIsStale({ kind: "stop", taskId: 1 }, find([running]), isActive, isDone)).toBe(false);
	});

	test("a restart confirm dies once the task is no longer finished", () => {
		expect(modalIsStale({ kind: "restart", taskId: 2, bulkOffer: null }, find([running]), isActive, isDone)).toBe(true);
		expect(modalIsStale({ kind: "restart", taskId: 2, bulkOffer: null }, find([done]), isActive, isDone)).toBe(false);
	});

	test("a clear confirm is never stale: it is about the whole list", () => {
		expect(modalIsStale({ kind: "clear" }, find([]), isActive, isDone)).toBe(false);
	});
});
