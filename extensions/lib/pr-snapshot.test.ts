import { describe, expect, test } from "bun:test";
import {
	type BranchPrLookup,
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
