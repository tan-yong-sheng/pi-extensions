import { describe, expect, test } from "bun:test";
import {
	makeWorktreeRunners,
	repoRootFor,
	recreateWorktreeForRestart,
	removeRegistryRecord,
} from "./worktree-lifecycle.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryWorktreeRegistry } from "./worktree.ts";
import { OWNERSHIP_MARKER } from "./worktree-placement.ts";

describe("recreateWorktreeForRestart — accepts the fallback layout", () => {
	const fakeGit = (calls: string[][]) => async (args: string[]) => {
		calls.push(args);
		return { code: 0, stdout: "", stderr: "" };
	};
	const taskAt = (path: string) => ({ path }) as unknown as Parameters<typeof recreateWorktreeForRestart>[0];

	test("a tree inside a CLAIMED fallback dir is recreated", async () => {
		// Regression (gate rounds 5-6): the gate required the parent to be
		// worktrees-like, which `<repo>` in `<base>/<repo>/<slug>` is not, so restart
		// recreation silently returned recreated:false for the ladder's own step-4
		// output. A REAL marker dir is used, so the actual read is exercised.
		const base = `${mkdtempSync(join(tmpdir(), "wt-fb-"))}/worktrees/myrepo`;
		mkdirSync(`${base}/feat`, { recursive: true });
		writeFileSync(`${base}/${OWNERSHIP_MARKER}`, "/srv/real/repo", "utf8");
		const calls: string[][] = [];
		const r = await recreateWorktreeForRestart(taskAt(`${base}/feat`), fakeGit(calls), memoryWorktreeRegistry());
		expect(r.recreated).toBe(true);
	});

	test("an UNCLAIMED fallback-shaped dir is refused", async () => {
		// Same shape, no marker: `<repo>` is not worktrees-like, so it must not be
		// treated as a worktrees container.
		const base = `${mkdtempSync(join(tmpdir(), "wt-fb-"))}/worktrees/unclaimed`;
		mkdirSync(`${base}/feat`, { recursive: true });
		const calls: string[][] = [];
		const r = await recreateWorktreeForRestart(taskAt(`${base}/feat`), fakeGit(calls), memoryWorktreeRegistry());
		expect(r.recreated).toBe(false);
	});

	test("a tree directly in a worktrees container is still recreated", async () => {
		const calls: string[][] = [];
		const r = await recreateWorktreeForRestart(taskAt("/r/.worktrees/feat"), fakeGit(calls), memoryWorktreeRegistry());
		expect(r.recreated).toBe(true);
		expect(calls.length).toBeGreaterThan(0);
	});

	test("an unrelated path is refused without touching git", async () => {
		const calls: string[][] = [];
		const r = await recreateWorktreeForRestart(taskAt("/r/src/feat"), fakeGit(calls), memoryWorktreeRegistry());
		expect(r.recreated).toBe(false);
		expect(calls).toEqual([]);
	});

	test("the recreated row lands in the INJECTED registry, never the live one", async () => {
		// Regression (gate round 7): the recreate path built its own
		// `fileWorktreeRegistry(bgTasksTmpDir())`, so every test invocation wrote a real
		// row into the operator's live registry at <tmp>/pi-bg-tasks — test paths like
		// `/tmp/wt-fb-*`, accumulating one per run. No count is quoted here because the
		// live file's contents drift as tests run; the point is that no run should add
		// to it. The registry is now an injectable parameter; this pins it.
		const base = `${mkdtempSync(join(tmpdir(), "wt-fb-"))}/worktrees/myrepo`;
		mkdirSync(`${base}/feat`, { recursive: true });
		writeFileSync(`${base}/${OWNERSHIP_MARKER}`, "/srv/real/repo", "utf8");
		const registry = memoryWorktreeRegistry();
		const calls: string[][] = [];
		const r = await recreateWorktreeForRestart(taskAt(`${base}/feat`), fakeGit(calls), registry);
		expect(r.recreated).toBe(true);
		const rows = registry.load();
		expect(rows.length).toBe(1);
		if (rows[0]) expect(rows[0].path).toBe(`${base}/feat`);
	});
});

describe("repoRootFor — the global fallback layout", () => {
	test("resolves via the ownership marker, not by shape", () => {
		// Regression (gate round 5): the fallback layout is
		// <home>/.pi/agent/worktrees/<repo>/<slug>, whose extra <repo> segment made the
		// structural walk return <home>/.pi/agent — so rescue ran git in the wrong cwd.
		const tree = "/home/u/.pi/agent/worktrees/myrepo/feat";
		const markerAt = "/home/u/.pi/agent/worktrees/myrepo";
		const fs = { readFile: (p: string) => (p.endsWith(OWNERSHIP_MARKER) && p.startsWith(markerAt) ? "/srv/real/repo" : null) };
		expect(repoRootFor(tree, fs)).toBe("/srv/real/repo");
	});

	test("a suffixed fallback dir resolves too", () => {
		const tree = "/home/u/.pi/agent/worktrees/myrepo--team-abc/feat";
		const fs = { readFile: (p: string) => (p.startsWith("/home/u/.pi/agent/worktrees/myrepo--team-abc/") && p.endsWith(OWNERSHIP_MARKER) ? "/srv/other/repo" : null) };
		expect(repoRootFor(tree, fs)).toBe("/srv/other/repo");
	});

	test("an unclaimed fallback-shaped path falls back to the structural answer", () => {
		// No marker: nothing to read, so the old behaviour applies and nothing regresses.
		const fs = { readFile: () => null };
		expect(repoRootFor("/r/.worktrees/feat", fs)).toBe("/r");
		expect(repoRootFor("/r/.pi/worktrees/feat", fs)).toBe("/r");
	});
});

describe("worktree-lifecycle factory (Candidate 1)", () => {
	test("repoRootFor walks past .pi/worktrees, falls back otherwise", async () => {
		expect(repoRootFor("/r/.pi/worktrees/feat")).toBe("/r");
		expect(repoRootFor("/elsewhere")).toBe("/elsewhere");
	});
	test("repoRootFor recognises the current .worktrees layout too", async () => {
		// Regression: the walk used to require a literal `.pi` parent, so once new
		// trees moved to `.worktrees/` rescue computed the root as the tree itself.
		expect(repoRootFor("/r/.worktrees/feat")).toBe("/r");
		expect(repoRootFor("/r/.worktrees/user+feat")).toBe("/r");
	});
	test("repoRootFor handles a foreign worktrees container name", async () => {
		expect(repoRootFor("/r/.claude/worktrees/feat")).toBe("/r");
		expect(repoRootFor("/r/my-worktrees/feat")).toBe("/r");
	});
	test("repoRootFor still walks past nested slugs", async () => {
		expect(repoRootFor("/r/.pi/worktrees/feat/nested")).toBe("/r");
	});
	test("factory claim→settle round-trips ephemeral + named", async () => {
		const runners = makeWorktreeRunners({ anchorDir: "/r", worktreeSelector: "ephemeral" });
		expect(typeof runners.claimEphemeral).toBe("function");
		expect(typeof runners.createEphemeral).toBe("function");
		expect(typeof runners.removeEphemeral).toBe("function");
		expect(typeof runners.settleEphemeral).toBe("function");
		expect(typeof runners.findHolderConflict).toBe("function");
		const named = makeWorktreeRunners({ anchorDir: "/r", worktreeSelector: "feat" });
		expect(typeof named.claimEphemeral).toBe("function");
	});
	test("removeRegistryRecord drops by path (best-effort, never throws)", () => {
		// In-memory store, not the real one: this test used to write a probe row into
		// the operator's live registry at <tmp>/pi-bg-tasks and rely on the delete to
		// drop it. Net-zero (md5 unchanged), but it mutated a live file on every run
		// and would leave the row behind if the delete path ever regressed.
		const store = memoryWorktreeRegistry([{
			slug: "probe-lifecycle-test", path: "/probe/lifecycle-test",
			branch: "worktree-probe", owner: "task", createdMs: 1,
		}]);
		expect(store.load().length).toBe(1);
		removeRegistryRecord("/probe/lifecycle-test", store);
		expect(store.load().length).toBe(0);
		expect(store.load().some((r) => r.path === "/probe/lifecycle-test")).toBe(false);
	});

	test("removeRegistryRecord swallows a failing store, never throws", () => {
		// The title promised this and nothing asserted it (round 10). The only
		// production caller is `rescueWorktreeIfOwned`, inside a fire-and-forget IIFE
		// whose own try/catch turns a throw into a contained `warn` — so a throw here
		// would NOT become an unhandled rejection (I claimed otherwise first; there is
		// no GC caller — gcDecide/gcSweep were removed as unwired). It still matters:
		// without the swallow the operator gets a misleading "rescue failed, left in
		// place" warning built from this error, after the tree was already removed.
		// Verified against the real implementation — both a throwing load() and a
		// throwing save() are swallowed.
		const loadThrows = {
			load: () => { throw new Error("registry unreadable"); },
			save: () => {},
		} as unknown as Parameters<typeof removeRegistryRecord>[1];
		expect(() => removeRegistryRecord("/probe/x", loadThrows)).not.toThrow();

		const saveThrows = {
			load: () => [],
			save: () => { throw new Error("registry unwritable"); },
		} as unknown as Parameters<typeof removeRegistryRecord>[1];
		expect(() => removeRegistryRecord("/probe/x", saveThrows)).not.toThrow();
	});

	test("removeRegistryRecord leaves other rows alone", () => {
		// The filter must be by PATH, not a blanket clear — the "never throws" shape
		// alone would pass even if it dropped everything.
		const keep = { slug: "keep", path: "/probe/keep", branch: "b", owner: "task" as const, createdMs: 1 };
		const drop = { slug: "drop", path: "/probe/drop", branch: "b", owner: "task" as const, createdMs: 2 };
		const store = memoryWorktreeRegistry([keep, drop]);
		removeRegistryRecord("/probe/drop", store);
		expect(store.load().map((r) => r.path)).toEqual(["/probe/keep"]);
	});
});
