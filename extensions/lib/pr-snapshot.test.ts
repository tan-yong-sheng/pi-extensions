import { describe, expect, test } from "bun:test";
import {
	type BranchPrLookup,
	fetchSnapshot,
	type GhResult,
	type GhRunner,
	resolveOpenPrForBranch,
} from "./pr-snapshot.ts";

// resolveOpenPrForBranch is the push-time PR lookup (issue #208): it must
// return a typed result for every gh outcome and never throw, because the
// caller sits on the push path where an exception would block the push.

function ok(stdout = ""): GhResult {
	return { ok: true, code: 0, stdout, stderr: "" };
}

function fail(stderr = "boom", code: number | null = 1): GhResult {
	return { ok: false, code, stdout: "", stderr };
}

/** A runner keyed on the exact argv, recording the cwd each call saw. */
function runner(map: Record<string, GhResult>) {
	const cwds: (string | undefined)[] = [];
	const run: GhRunner = async (args, cwd) => {
		cwds.push(cwd);
		return map[args.join(" ")] ?? ok("[]");
	};
	return { run, cwds };
}

const LIST_ARGS = "pr list --head main --state open --json number,url --limit 1";

describe("resolveOpenPrForBranch", () => {
	test("returns the open PR number for the branch", async () => {
		const { run } = runner({ [LIST_ARGS]: ok('[{"number":42,"url":"https://github.com/o/r/pull/42"}]') });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res).toEqual({ kind: "found", number: 42, owner: "o", repo: "r" } satisfies BranchPrLookup);
	});

	test("passes the push site cwd through to gh", async () => {
		const { run, cwds } = runner({ [LIST_ARGS]: ok("[]") });
		await resolveOpenPrForBranch("main", "/push/site", run);
		expect(cwds).toEqual(["/push/site"]);
	});

	test("returns none when gh lists no open PR (covers closed/merged-only)", async () => {
		const { run } = runner({ [LIST_ARGS]: ok("[]") });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res).toEqual({ kind: "none" } satisfies BranchPrLookup);
	});

	test("strips a refs/heads/ prefix before querying", async () => {
		const { run } = runner({
			"pr list --head new --state open --json number,url --limit 1": ok('[{"number":7,"url":"https://github.com/o/r/pull/7"}]'),
		});
		const res = await resolveOpenPrForBranch("refs/heads/new", "/repo", run);
		expect(res).toEqual({ kind: "found", number: 7, owner: "o", repo: "r" });
	});

	test("returns none for an empty branch without calling gh", async () => {
		let called = false;
		const run: GhRunner = async () => {
			called = true;
			return ok("[]");
		};
		const res = await resolveOpenPrForBranch("refs/heads/", "/repo", run);
		expect(res).toEqual({ kind: "none" });
		expect(called).toBe(false);
	});

	test("surfaces a missing gh binary as an error result, not a throw", async () => {
		const run: GhRunner = async () => fail("spawn gh ENOENT", null);
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res.kind).toBe("error");
		if (res.kind === "error") expect(res.error).toContain("gh pr list failed");
	});

	test("surfaces auth/network/API failure as an error result", async () => {
		const { run } = runner({ [LIST_ARGS]: fail("HTTP 401: Bad credentials", 1) });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res.kind).toBe("error");
		if (res.kind === "error") expect(res.error).toContain("401");
	});

	test("surfaces non-GitHub remote failure as an error result", async () => {
		const { run } = runner({ [LIST_ARGS]: fail("no git remotes found", 1) });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res.kind).toBe("error");
	});

	test("surfaces non-JSON gh output as an error result", async () => {
		const { run } = runner({ [LIST_ARGS]: ok("not json") });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res.kind).toBe("error");
		if (res.kind === "error") expect(res.error).toContain("non-JSON");
	});

	test("surfaces a non-array gh result as an error result", async () => {
		const { run } = runner({ [LIST_ARGS]: ok('{"number":42}') });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res.kind).toBe("error");
	});

	test("skips malformed entries and uses the first usable number", async () => {
		const { run } = runner({ [LIST_ARGS]: ok('[{"number":"x"},{"number":9,"url":"https://github.com/o/r/pull/9"}]') });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res).toEqual({ kind: "found", number: 9, owner: "o", repo: "r" });
	});

	test("errors when every entry lacks a usable number", async () => {
		const { run } = runner({ [LIST_ARGS]: ok('[{"number":null}]') });
		const res = await resolveOpenPrForBranch("main", "/repo", run);
		expect(res.kind).toBe("error");
	});
});

// fetchSnapshot: the CI rollup is fetched separately from the review-threads
// query so a token that cannot read check runs cannot sink the whole snapshot.
describe("fetchSnapshot rollup state", () => {
	const THREADS_QUERY = JSON.stringify({
		data: {
			repository: {
				pullRequest: {
					number: 7,
					state: "OPEN",
					isDraft: false,
					mergeable: "MERGEABLE",
					mergeStateStatus: "CLEAN",
					reviewDecision: null,
					headRefOid: "deadbeef",
					url: "https://github.com/o/r/pull/7",
					reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false, endCursor: null } },
				},
			},
		},
	});
	const ROLLUP_QUERY = (state: string | null) =>
		JSON.stringify({ data: { repository: { pullRequest: { statusCheckRollup: state === null ? null : { state } } } } });
	const REST_RUNS = JSON.stringify({ total_count: 1, check_runs: [{ status: "completed", conclusion: "success" }] });
	const REST_STATUS = JSON.stringify({ state: "success", total_count: 1, statuses: [{}] });

	/** Routes api graphql by query content and api REST by path. Unknown
	 * requests fail loudly, so a misrouted call cannot pass as a default. */
	function snapshotRunner(opts: {
		rollupGraphql?: GhResult;
		checkRuns?: GhResult;
		commitStatus?: GhResult;
	}) {
		const calls: string[] = [];
		const run = async (args: string[]): Promise<GhResult> => {
			const cmd = args.join(" ");
			calls.push(cmd);
			if (cmd.startsWith("api graphql")) {
				if (cmd.includes("statusCheckRollup")) return opts.rollupGraphql ?? ok(ROLLUP_QUERY("SUCCESS"));
				return ok(THREADS_QUERY);
			}
			if (cmd.includes("/check-runs")) return opts.checkRuns ?? ok(REST_RUNS);
			if (cmd.includes("/status")) return opts.commitStatus ?? ok(REST_STATUS);
			return fail(`unexpected gh call: ${cmd}`, 1);
		};
		return { run, calls };
	}

	test("uses the minimal GraphQL rollup query when it succeeds", async () => {
		const res = await fetchSnapshot("o", "r", 7, snapshotRunner({ rollupGraphql: ok(ROLLUP_QUERY("PENDING")) }).run);
		expect(res.snapshot?.rollupState).toBe("PENDING");
		expect(res.snapshot?.unresolvedThreads).toBe(1);
	});

	test("falls back to REST check status when the rollup query is denied", async () => {
		const runner = snapshotRunner({ rollupGraphql: fail("Resource not accessible by personal access token", 1) });
		const res = await fetchSnapshot("o", "r", 7, runner.run);
		expect(runner.calls.some((c) => c.includes("/check-runs"))).toBe(true);
		expect(runner.calls.some((c) => c.includes("/status"))).toBe(true);
		// check-runs success + commit status success → SUCCESS
		expect(res.snapshot?.rollupState).toBe("SUCCESS");
	});

	test("REST fallback reports pending when either source is pending", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({
				rollupGraphql: fail("denied", 1),
				checkRuns: ok(JSON.stringify({ total_count: 1, check_runs: [{ status: "in_progress", conclusion: null }] })),
				commitStatus: ok(REST_STATUS),
			}).run,
		);
		expect(res.snapshot?.rollupState).toBe("PENDING");
	});

	test("fails closed when every rollup source fails", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({
				rollupGraphql: fail("denied", 1),
				checkRuns: fail("denied", 1),
				commitStatus: fail("denied", 1),
			}).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("reports null rollup when GraphQL says the PR has no checks", async () => {
		const res = await fetchSnapshot("o", "r", 7, snapshotRunner({ rollupGraphql: ok(ROLLUP_QUERY(null)) }).run);
		expect(res.snapshot?.rollupState).toBeNull();
	});

	test("falls back to REST when the rollup field is missing from the response", async () => {
		const noField = JSON.stringify({ data: { repository: { pullRequest: { number: 7 } } } });
		const res = await fetchSnapshot("o", "r", 7, snapshotRunner({ rollupGraphql: ok(noField) }).run);
		expect(res.snapshot?.rollupState).toBe("SUCCESS");
	});

	test("falls back to REST when the rollup response is malformed JSON", async () => {
		const res = await fetchSnapshot("o", "r", 7, snapshotRunner({ rollupGraphql: ok("not json") }).run);
		// Malformed GraphQL output falls through to REST, which answers SUCCESS.
		expect(res.snapshot?.rollupState).toBe("SUCCESS");
	});

	test("fails closed when the REST check-runs response is malformed", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({ rollupGraphql: fail("denied", 1), checkRuns: ok("not json") }).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("fails closed when the check-runs page is truncated", async () => {
		const truncated = JSON.stringify({
			total_count: 250,
			check_runs: [{ status: "completed", conclusion: "success" }],
		});
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({ rollupGraphql: fail("denied", 1), checkRuns: ok(truncated) }).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("fails closed when the commit status response has no state", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({ rollupGraphql: fail("denied", 1), commitStatus: ok('{"total_count":1,"statuses":[{}]}') }).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("fails closed when the check-runs response omits the count", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({
				rollupGraphql: fail("denied", 1),
				checkRuns: ok('{"check_runs":[{"status":"completed","conclusion":"success"}]}'),
			}).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("fails closed when the check-runs count contradicts the page", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({
				rollupGraphql: fail("denied", 1),
				checkRuns: ok('{"total_count":0,"check_runs":[{"status":"completed","conclusion":"failure"}]}'),
			}).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("fails closed when the commit status response omits the count", async () => {
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({ rollupGraphql: fail("denied", 1), commitStatus: ok("{}") }).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("fails closed when a check-runs entry is null", async () => {
		const withNull = JSON.stringify({
			total_count: 1,
			check_runs: [null],
		});
		const res = await fetchSnapshot(
			"o", "r", 7,
			snapshotRunner({ rollupGraphql: fail("denied", 1), checkRuns: ok(withNull) }).run,
		);
		expect(res.snapshot).toBeUndefined();
		expect(res.error).toContain("check status");
	});

	test("falls back to REST when GraphQL reports an unknown rollup state", async () => {
		const res = await fetchSnapshot("o", "r", 7, snapshotRunner({ rollupGraphql: ok(ROLLUP_QUERY("WEIRD")) }).run);
		expect(res.snapshot?.rollupState).toBe("SUCCESS");
	});

	test("uses the REST fallback when the GraphQL rollup answer is malformed", async () => {
		const runner = snapshotRunner({ rollupGraphql: ok("not json") });
		const res = await fetchSnapshot("o", "r", 7, runner.run);
		expect(runner.calls.some((c) => c.includes("/check-runs"))).toBe(true);
		expect(res.snapshot?.rollupState).toBe("SUCCESS");
	});
});
