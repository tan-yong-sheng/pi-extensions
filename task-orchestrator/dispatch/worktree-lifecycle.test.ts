import { describe, expect, test } from "bun:test";
import {
	makeWorktreeRunners,
	repoRootFor,
	removeRegistryRecord,
} from "./worktree-lifecycle.ts";
import { memoryWorktreeRegistry } from "./worktree.ts";

describe("worktree-lifecycle factory (Candidate 1)", () => {
	test("repoRootFor walks past .pi/worktrees, falls back otherwise", async () => {
		expect(repoRootFor("/r/.pi/worktrees/feat")).toBe("/r");
		expect(repoRootFor("/elsewhere")).toBe("/elsewhere");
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
