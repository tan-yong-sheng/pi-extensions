import { describe, expect, test } from "bun:test";
import { ciHealthOf, evaluatePrHealth } from "./pr-health.ts";
import type { PrSnapshot } from "./pr-snapshot.ts";

// The verdict drives the push-time advisory warning, so every rollup state ×
// thread-count combination that changes the wording needs a test.

function snapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
	return {
		number: 42,
		state: "OPEN",
		isDraft: false,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		headRefOid: "abc123",
		url: "https://github.com/o/r/pull/42",
		rollupState: "SUCCESS",
		unresolvedThreads: 0,
		threadsTruncated: false,
		...overrides,
	};
}

const ROLLUP_STATES = ["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED", null] as const;
const THREAD_COUNTS = [0, 1, 3];

describe("ciHealthOf", () => {
	test("maps failing rollup states", () => {
		expect(ciHealthOf("FAILURE")).toBe("failing");
		expect(ciHealthOf("ERROR")).toBe("failing");
	});
	test("maps pending rollup states", () => {
		expect(ciHealthOf("PENDING")).toBe("pending");
		expect(ciHealthOf("EXPECTED")).toBe("pending");
	});
	test("maps success to green", () => {
		expect(ciHealthOf("SUCCESS")).toBe("green");
	});
	test("maps a missing rollup state to none", () => {
		expect(ciHealthOf(null)).toBe("none");
		expect(ciHealthOf(undefined)).toBe("none");
		expect(ciHealthOf("SOMETHING_ELSE")).toBe("none");
	});
});

describe("evaluatePrHealth", () => {
	test("a healthy PR produces no warning", () => {
		const verdict = evaluatePrHealth(snapshot());
		expect(verdict.ci).toBe("green");
		expect(verdict.unresolvedThreads).toBe(0);
		expect(verdict.message).toBeNull();
	});

	test("green CI with unresolved threads mentions the count only", () => {
		const verdict = evaluatePrHealth(snapshot({ unresolvedThreads: 2 }));
		expect(verdict.message).toBe("PR #42: 2 unresolved review threads.");
	});

	test("one unresolved thread uses the singular form", () => {
		const verdict = evaluatePrHealth(snapshot({ unresolvedThreads: 1 }));
		expect(verdict.message).toBe("PR #42: 1 unresolved review thread.");
	});

	test("failing CI is distinguished from pending CI", () => {
		const failing = evaluatePrHealth(snapshot({ rollupState: "FAILURE", unresolvedThreads: 0 }));
		expect(failing.ci).toBe("failing");
		expect(failing.message).toBe("PR #42: CI is failing.");

		const pending = evaluatePrHealth(snapshot({ rollupState: "PENDING", unresolvedThreads: 0 }));
		expect(pending.ci).toBe("pending");
		expect(pending.message).toBe("PR #42: CI is still running.");
	});

	test("failing CI and threads are both named", () => {
		const verdict = evaluatePrHealth(snapshot({ rollupState: "ERROR", unresolvedThreads: 3 }));
		expect(verdict.message).toBe("PR #42: CI is failing, 3 unresolved review threads.");
	});

	test("green CI produces no CI mention", () => {
		const verdict = evaluatePrHealth(snapshot({ rollupState: "SUCCESS", unresolvedThreads: 4 }));
		expect(verdict.message).not.toContain("CI");
		expect(verdict.message).toContain("4 unresolved review threads");
	});

	test("a PR with no checks and no threads produces no warning", () => {
		const verdict = evaluatePrHealth(snapshot({ rollupState: null, unresolvedThreads: 0 }));
		expect(verdict.ci).toBe("none");
		expect(verdict.message).toBeNull();
	});

	test("every rollup state x thread count combination", () => {
		for (const rollupState of ROLLUP_STATES) {
			for (const unresolvedThreads of THREAD_COUNTS) {
				const verdict = evaluatePrHealth(snapshot({ rollupState, unresolvedThreads }));
				const expectedEmpty =
					(rollupState === "SUCCESS" || rollupState === null) && unresolvedThreads === 0;
				expect(verdict.message === null).toBe(expectedEmpty);
				if (verdict.message !== null) {
					expect(verdict.message).toContain("PR #42");
					if (rollupState === "FAILURE" || rollupState === "ERROR") {
						expect(verdict.message).toContain("CI is failing");
					}
					if (rollupState === "PENDING" || rollupState === "EXPECTED") {
						expect(verdict.message).toContain("CI is still running");
					}
					if (rollupState === "SUCCESS" || rollupState === null) {
						expect(verdict.message).not.toContain("CI");
					}
					if (unresolvedThreads > 0) {
						expect(verdict.message).toContain(`${unresolvedThreads} unresolved review thread`);
					} else {
						expect(verdict.message).not.toContain("unresolved review thread");
					}
				}
			}
		}
	});

	test("the message is advisory: it never says the push is blocked or allowed", () => {
		for (const rollupState of ROLLUP_STATES) {
			for (const unresolvedThreads of THREAD_COUNTS) {
				const message = evaluatePrHealth(snapshot({ rollupState, unresolvedThreads })).message;
				if (message === null) continue;
				expect(message.toLowerCase()).not.toContain("block");
				expect(message.toLowerCase()).not.toContain("allowed");
				expect(message.toLowerCase()).not.toContain("may be merged");
				expect(message.toLowerCase()).not.toContain("safe to merge");
			}
		}
	});

	test("the PR number in the message comes from the snapshot", () => {
		const verdict = evaluatePrHealth(snapshot({ number: 254, rollupState: "FAILURE" }));
		expect(verdict.message).toContain("#254");
	});
});
