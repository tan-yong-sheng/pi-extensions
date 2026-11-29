import { describe, expect, it } from "bun:test";
import { lookupPrHealth } from "./pr-health-lookup.ts";
import type { GhResult, GhRunner } from "./pr-snapshot.ts";

// The push path must never wait on GitHub: one deadline bounds the whole
// lookup (two sequential gh calls), not one call.

function ok(stdout = ""): GhResult {
	return { ok: true, code: 0, stdout, stderr: "" };
}

const PR_LIST = '[{"number":42,"url":"https://github.com/o/r/pull/42"}]';

function graphql(unresolved: number, rollup: string): string {
	const nodes = Array.from({ length: unresolved }, () => ({ isResolved: false }));
	return JSON.stringify({
		data: {
			repository: {
				pullRequest: {
					number: 42,
					state: "OPEN",
					isDraft: false,
					mergeable: "MERGEABLE",
					mergeStateStatus: "CLEAN",
					reviewDecision: null,
					headRefOid: "abc",
					url: "https://github.com/o/r/pull/42",
					statusCheckRollup: { state: rollup },
					reviewThreads: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
				},
			},
		},
	});
}

function ghResponder(opts: { prList?: GhResult; graphql?: GhResult } = {}): GhRunner {
	return async (args) => {
		const cmd = args.join(" ");
		if (cmd.startsWith("pr list")) return opts.prList ?? ok(PR_LIST);
		if (cmd.startsWith("api graphql")) return opts.graphql ?? ok(graphql(0, "SUCCESS"));
		return ok("{}");
	};
}

describe("lookupPrHealth", () => {
	it("returns the advisory for a PR with unresolved threads", async () => {
		const msg = await lookupPrHealth("main", "/repo", ghResponder({ graphql: ok(graphql(2, "SUCCESS")) }), 1_000);
		expect(msg).toContain("2 unresolved review threads");
	});

	it("returns null for a healthy PR", async () => {
		expect(await lookupPrHealth("main", "/repo", ghResponder(), 1_000)).toBeNull();
	});

	it("returns null when the branch has no open PR", async () => {
		expect(await lookupPrHealth("main", "/repo", ghResponder({ prList: ok("[]") }), 1_000)).toBeNull();
	});

	it("returns null instead of waiting when the runner outlives the deadline", async () => {
		const hang: GhRunner = () => new Promise<GhResult>(() => {});
		const started = Date.now();
		const msg = await lookupPrHealth("main", "/repo", hang, 50);
		expect(msg).toBeNull();
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("returns null when the runner rejects after the first call", async () => {
		let calls = 0;
		const runner: GhRunner = async (args) => {
			calls++;
			if (args.join(" ").startsWith("pr list")) return ok(PR_LIST);
			throw new Error("gh exploded");
		};
		expect(await lookupPrHealth("main", "/repo", runner, 1_000)).toBeNull();
		expect(calls).toBe(2);
	});
});