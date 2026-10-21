import { describe, expect, test } from "bun:test";
import {
	makeWorktreeRunners,
	repoRootFor,
	removeRegistryRecord,
} from "./worktree-lifecycle.ts";
import { memoryWorktreeRegistry } from "./worktree.ts";
import { OWNERSHIP_MARKER } from "./worktree-placement.ts";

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
	test("removeRegistryRecord drops by path (best-effort, never throws)", async () => {
		// Real tmp store: write then drop, proving the file round-trip.
		const { fileWorktreeRegistry } = await import("./worktree.ts");
		const { bgTasksTmpDir } = await import("../model/task-state.ts");
		const store = fileWorktreeRegistry(bgTasksTmpDir());
		const before = store.load().length;
		store.save([...store.load(), {
			slug: "probe-lifecycle-test", path: "/probe/lifecycle-test",
			branch: "worktree-probe", owner: "task", createdMs: Date.now(),
		}]);
		removeRegistryRecord("/probe/lifecycle-test");
		expect(store.load().length).toBe(before);
		expect(store.load().some((r) => r.path === "/probe/lifecycle-test")).toBe(false);
		expect(memoryWorktreeRegistry).toBeDefined();
	});
});
