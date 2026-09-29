import { describe, expect, test } from "bun:test";
import {
	ensureNamedWorktree,
	flattenWorktreeSlug,
	isLockedWorktree,
	removeNamedWorktree,
	validateWorktreeSlug,
	worktreeBranchName,
	type GitResult,
} from "./worktree.ts";

function scriptGit(script: Record<string, GitResult> | ((args: string[]) => GitResult)) {
	const calls: string[][] = [];
	return {
		calls,
		git: async (args: string[]) => {
			calls.push(args);
			if (typeof script === "function") return script(args);
			const key = args.join(" ");
			const hit = script[key];
			if (!hit) throw new Error(`unstubbed git call: ${key}`);
			return hit;
		},
	};
}

const paths = {
	worktreesDir: (r: string) => `${r}/.pi/worktrees`,
	worktreePathFor: (r: string, slug: string) => `${r}/.pi/worktrees/${flattenWorktreeSlug(slug)}`,
};

describe("validateWorktreeSlug", () => {
	test("accepts simple and nested slugs", () => {
		expect(validateWorktreeSlug("perf-fix")).toBeUndefined();
		expect(validateWorktreeSlug("user/feature_2.0")).toBeUndefined();
	});
	test("rejects empty, traversal, bad chars, overlong", () => {
		expect(validateWorktreeSlug("")).toContain("empty");
		expect(validateWorktreeSlug("../x")).toContain('"." or ".."');
		expect(validateWorktreeSlug("a/b/../../c")).toContain('"." or ".."');
		expect(validateWorktreeSlug("has space")).toContain("letters");
		expect(validateWorktreeSlug("semi;colon")).toContain("letters");
		expect(validateWorktreeSlug("x".repeat(65))).toContain("64");
	});
	test("flatten avoids nesting for branch and dir", () => {
		expect(flattenWorktreeSlug("user/feature")).toBe("user+feature");
		expect(worktreeBranchName("user/feature")).toBe("worktree-user+feature");
	});
});

describe("ensureNamedWorktree", () => {
	test("fresh name runs prune-check then -b add", async () => {
		const g = scriptGit({
			"worktree list --porcelain": { code: 0, stdout: "worktree /repo\nHEAD abc\nbranch refs/heads/main\n", stderr: "" },
			"worktree add -b worktree-perf /repo/.pi/worktrees/perf HEAD": { code: 0, stdout: "", stderr: "" },
		});
		const r = await ensureNamedWorktree({ repoRoot: "/repo", slug: "perf", paths, git: g.git });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.tree).toEqual({ slug: "perf", path: "/repo/.pi/worktrees/perf", branch: "worktree-perf", existed: false });
		expect(g.calls.map((c) => c.join(" "))).toEqual([
			"worktree list --porcelain",
			"worktree add -b worktree-perf /repo/.pi/worktrees/perf HEAD",
		]);
	});
	test("invalid slug fails before any side effect", async () => {
		const g = scriptGit({});
		const r = await ensureNamedWorktree({ repoRoot: "/repo", slug: "../x", paths, git: g.git });
		expect(r.ok).toBe(false);
		expect(g.calls).toEqual([]);
	});
	test("-b collision fails closed (never -B reset)", async () => {
		const g = scriptGit({
			"worktree list --porcelain": { code: 0, stdout: "worktree /repo\n", stderr: "" },
			"worktree add -b worktree-perf /repo/.pi/worktrees/perf HEAD": {
				code: 128, stdout: "", stderr: "fatal: a branch named 'worktree-perf' already exists",
			},
		});
		const r = await ensureNamedWorktree({ repoRoot: "/repo", slug: "perf", paths, git: g.git });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.error).toContain("worktree add failed");
		expect(g.calls.flat().join(" ")).not.toContain("-B");
	});
});

describe("removeNamedWorktree", () => {
	test("locked tree refused without remove", async () => {
		const g = scriptGit({
			"worktree list --porcelain": {
				code: 0,
				stdout: "worktree /repo/.pi/worktrees/perf\nHEAD abc\nlocked\nbranch refs/heads/worktree-perf\n",
				stderr: "",
			},
		});
		const r = await removeNamedWorktree({ repoRoot: "/repo", slug: "perf", paths, git: g.git });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.error).toContain("locked");
		expect(g.calls.map((c) => c.join(" "))).toEqual(["worktree list --porcelain"]);
	});
	test("clean remove plus branch delete, single -f only", async () => {
		const g = scriptGit({
			"worktree list --porcelain": {
				code: 0,
				stdout: "worktree /repo/.pi/worktrees/perf\nHEAD abc\nbranch refs/heads/worktree-perf\n",
				stderr: "",
			},
			"worktree remove -f /repo/.pi/worktrees/perf": { code: 0, stdout: "", stderr: "" },
			"branch -D worktree-perf": { code: 0, stdout: "", stderr: "" },
		});
		const r = await removeNamedWorktree({ repoRoot: "/repo", slug: "perf", paths, git: g.git });
		expect(r.ok).toBe(true);
		const flat = g.calls.flat().join(" ");
		expect(flat).not.toMatch(/-f -f|--force/);
	});
	test("branch delete refusal still succeeds (rescued work kept)", async () => {
		const g = scriptGit({
			"worktree list --porcelain": { code: 0, stdout: "worktree /repo/.pi/worktrees/perf\n", stderr: "" },
			"worktree remove -f /repo/.pi/worktrees/perf": { code: 0, stdout: "", stderr: "" },
			"branch -D worktree-perf": { code: 1, stdout: "", stderr: "not fully merged" },
		});
		const r = await removeNamedWorktree({ repoRoot: "/repo", slug: "perf", paths, git: g.git });
		expect(r.ok).toBe(true);
	});
	test("record path+branch overrides delete settled ephemeral (pending dir under pi-agent slug)", async () => {
		const g = scriptGit({
			"worktree list --porcelain": { code: 0, stdout: "worktree /repo/.pi/worktrees/ephemeral-pending-x\n", stderr: "" },
			"worktree remove -f /repo/.pi/worktrees/ephemeral-pending-x": { code: 0, stdout: "", stderr: "" },
			"branch -D worktree-ephemeral-pending-x": { code: 0, stdout: "", stderr: "" },
		});
		const r = await removeNamedWorktree({
			repoRoot: "/repo", slug: "pi-agent-41", paths, git: g.git,
			path: "/repo/.pi/worktrees/ephemeral-pending-x",
			branch: "worktree-ephemeral-pending-x",
		});
		expect(r.ok).toBe(true);
		expect(g.calls.map((c) => c.join(" "))).toEqual([
			"worktree list --porcelain",
			"worktree remove -f /repo/.pi/worktrees/ephemeral-pending-x",
			"branch -D worktree-ephemeral-pending-x",
		]);
	});
});

describe("worktree registry (U5 R4)", () => {
	const rec = (over: Partial<import("./worktree.ts").WorktreeRecord> = {}) => ({
		slug: "perf",
		path: "/repo/.pi/worktrees/perf",
		branch: "worktree-perf",
		owner: "task" as const,
		taskId: 41,
		createdAt: 1000,
		createdMs: 2000,
		...over,
	});
	test("memory store round-trips and copies defensively", async () => {
		const { memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry([rec()]);
		const loaded = store.load();
		expect(loaded).toEqual([rec()]);
		loaded[0]!.slug = "mutated";
		expect(store.load()[0]!.slug).toBe("perf");
	});
	test("file store filters invalid rows, survives missing file", async () => {
		const { fileWorktreeRegistry } = await import("./worktree.ts");
		const files = new Map<string, string>();
		const fs = {
			readFileSync: (p: string) => {
				if (!files.has(p)) throw new Error("ENOENT");
				return files.get(p)!;
			},
			writeFileSync: (p: string, data: string) => { files.set(p, data); },
		};
		const store = fileWorktreeRegistry("/tmp", fs);
		expect(store.load()).toEqual([]);
		store.save([rec(), { bogus: true } as unknown as import("./worktree.ts").WorktreeRecord]);
		expect(store.load()).toEqual([rec()]);
	});
	test("save failure never throws (best-effort)", async () => {
		const { fileWorktreeRegistry } = await import("./worktree.ts");
		const fs = {
			readFileSync: () => "[]",
			writeFileSync: () => { throw new Error("EROFS"); },
		};
		const store = fileWorktreeRegistry("/tmp", fs);
		expect(() => store.save([rec()])).not.toThrow();
	});
	test("sweep keeps human records and live owners only", async () => {
		const { sweepUnownedRecords } = await import("./worktree.ts");
		const live = rec({ taskId: 41 });
		const dead = rec({ slug: "old", taskId: 42 });
		const human = rec({ slug: "keep", owner: "human", taskId: undefined });
		const { kept, swept } = sweepUnownedRecords([live, dead, human], (r) => r.taskId === 41);
		expect(kept.map((r) => r.slug).sort()).toEqual(["keep", "perf"]);
		expect(swept.map((r) => r.slug)).toEqual(["old"]);
	});
	test("adopt returns loaded records for caller-side live verification", async () => {
		const { adoptRegistryRecords, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry([rec()]);
		expect(adoptRegistryRecords(store)).toEqual([rec()]);
	});
});

describe("worktree ps rows (U3 R7)", () => {
	test("projects records with owner join, age, lock flag, slug sort", async () => {
		const { worktreePsRows, formatWorktreeAge } = await import("./worktree.ts");
		const rows = worktreePsRows([
			{ slug: "b", path: "/r/.pi/worktrees/b", branch: "worktree-b", owner: "task", taskId: 42, createdMs: 1000 },
			{ slug: "a", path: "/r/.pi/worktrees/a", branch: "worktree-a", owner: "human", createdMs: 0 },
		], (p) => p.endsWith("/b"), 61_000);
		expect(rows.map((r) => r.slug)).toEqual(["a", "b"]);
		expect(rows[0]).toEqual({ slug: "a", path: "/r/.pi/worktrees/a", branch: "worktree-a", owner: "human", ageMs: 61_000, locked: false });
		expect(rows[1]!.owner).toBe("pueue:42");
		expect(rows[1]!.locked).toBe(true);
		expect(formatWorktreeAge(30_000)).toBe("<1m");
		expect(formatWorktreeAge(90_000)).toBe("1m");
		expect(formatWorktreeAge(3_600_000)).toBe("1h");
		expect(formatWorktreeAge(3_600_000 * 49)).toBe("2d");
	});
	test("empty registry renders no rows", async () => {
		const { worktreePsRows } = await import("./worktree.ts");
		expect(worktreePsRows([], () => false)).toEqual([]);
	});
});

describe("rescue predicate (U4 R3+R5)", () => {
	const script = (status: GitResult, revs: GitResult) => async (args: string[]) =>
		args[0] === "status" ? status : revs;
	test("clean tree with no new commits removes", async () => {
		const { hasWorktreeChanges } = await import("./worktree.ts");
		expect(await hasWorktreeChanges(script(
			{ code: 0, stdout: "", stderr: "" },
			{ code: 0, stdout: "0\n", stderr: "" },
		), "/wt", "base")).toEqual({ keep: false });
	});
	test("dirty status keeps (dirty)", async () => {
		const { hasWorktreeChanges } = await import("./worktree.ts");
		expect(await hasWorktreeChanges(script(
			{ code: 0, stdout: " M file\n", stderr: "" },
			{ code: 0, stdout: "0\n", stderr: "" },
		), "/wt", "base")).toEqual({ keep: true, reason: "dirty" });
	});
	test("clean status with new commits keeps (commits)", async () => {
		const { hasWorktreeChanges } = await import("./worktree.ts");
		expect(await hasWorktreeChanges(script(
			{ code: 0, stdout: "", stderr: "" },
			{ code: 0, stdout: "2\n", stderr: "" },
		), "/wt", "base")).toEqual({ keep: true, reason: "commits" });
	});
	test("git failure keeps (unknown) — fail closed", async () => {
		const { hasWorktreeChanges } = await import("./worktree.ts");
		expect(await hasWorktreeChanges(script(
			{ code: 128, stdout: "", stderr: "fatal" },
			{ code: 0, stdout: "0\n", stderr: "" },
		), "/wt", "base")).toEqual({ keep: true, reason: "unknown" });
		expect(await hasWorktreeChanges(script(
			{ code: 0, stdout: "", stderr: "" },
			{ code: 128, stdout: "", stderr: "fatal" },
		), "/wt", "base")).toEqual({ keep: true, reason: "unknown" });
	});
	test("missing BASE keeps (no-base) — untrusted terminals never remove", async () => {
		const { hasWorktreeChanges } = await import("./worktree.ts");
		const git = script({ code: 0, stdout: "", stderr: "" }, { code: 0, stdout: "0\n", stderr: "" });
		expect(await hasWorktreeChanges(git, "/wt", undefined)).toEqual({ keep: true, reason: "no-base" });
	});
	test("merge note names path and branch", async () => {
		const { rescueMergeNote } = await import("./worktree.ts");
		const note = rescueMergeNote("perf", "worktree-perf", "/r/.pi/worktrees/perf");
		expect(note).toContain("/r/.pi/worktrees/perf");
		expect(note).toContain("git merge worktree-perf");
	});
});

describe("gc decide + sweep (U7 R8)", () => {
	const OLD = Date.now() - 31 * 24 * 60 * 60 * 1000;
	const rec = (over: Record<string, unknown> = {}) => ({
		slug: "pi-agent-41",
		path: "/r/.pi/worktrees/pi-agent-41",
		branch: "pi-agent-41",
		owner: "task" as const,
		taskId: 41,
		createdMs: OLD,
		...over,
	});
	test("decide: human/pattern/fresh/active skip, stale ephemeral sweeps", async () => {
		const { gcDecide } = await import("./worktree.ts");
		const out = gcDecide([
			rec(),
			rec({ slug: "named", owner: "human", taskId: undefined }),
			rec({ slug: "custom", owner: "task", taskId: 9 }),
			rec({ slug: "pi-agent-42", owner: "task", taskId: 42, createdMs: Date.now() }),
		], (r) => r.taskId === 99);
		const by = Object.fromEntries(out.map((d) => [d.record.slug, d]));
		expect(by["pi-agent-41"]).toMatchObject({ action: "sweep" });
		expect(by["named"]).toMatchObject({ action: "skip", why: "human-owned" });
		expect(by["custom"]).toMatchObject({ action: "skip", why: "pattern-mismatch" });
		expect(by["pi-agent-42"]).toMatchObject({ action: "skip", why: "too-fresh" });
	});
	test("decide: live owner in ANY state exempts (KTD4)", async () => {
		const { gcDecide } = await import("./worktree.ts");
		const out = gcDecide([rec({ taskId: 7 })], (r) => r.taskId === 7);
		expect(out[0]).toMatchObject({ action: "skip", why: "active-owner" });
	});
	test("sweep: locked/dirty/unpushed/failure all keep with reason", async () => {
		const { gcDecide, gcSweep } = await import("./worktree.ts");
		const at = (slug: string) => `/r/.pi/worktrees/${slug}`;
		const decisions = gcDecide([rec(), rec({ slug: "pi-agent-43", path: at("pi-agent-43"), taskId: 43 }), rec({ slug: "pi-agent-44", path: at("pi-agent-44"), taskId: 44 }), rec({ slug: "pi-agent-45", path: at("pi-agent-45"), taskId: 45 })], () => false);
		const probes = {
			isLocked: async (p: string) => p.endsWith("/pi-agent-41"),
			verdict: async (p: string) => p.endsWith("pi-agent-43")
				? { keep: true as const, reason: "dirty" as const }
				: { keep: false as const },
			hasUnpushed: async (p: string) => p.endsWith("pi-agent-44"),
			remove: async (p: string) => p.endsWith("pi-agent-45")
				? { ok: false as const, error: "busy" }
				: { ok: true as const },
		};
		const r = await gcSweep(decisions, probes);
		expect(r.swept).toEqual([]);
		expect(r.skipped.map((s) => `${s.slug}:${s.why}`).sort()).toEqual([
			"pi-agent-41:locked",
			"pi-agent-43:changed:dirty",
			"pi-agent-44:unpushed",
			]);
		expect(r.warnings).toEqual(["pi-agent-45: busy (left in place)"]);
	});
	test("sweep: clean unlocked pushed tree removed", async () => {
		const { gcDecide, gcSweep } = await import("./worktree.ts");
		const decisions = gcDecide([rec()], () => false);
		const r = await gcSweep(decisions, {
			isLocked: async () => false,
			verdict: async () => ({ keep: false as const }),
			hasUnpushed: async () => false,
			remove: async () => ({ ok: true as const }),
		});
		expect(r.swept).toEqual(["pi-agent-41"]);
		expect(r.warnings).toEqual([]);
	});
	test("sandbox pre-gate: pass, block, and no-checker pass", async () => {
		const { sandboxPreGate } = await import("./worktree.ts");
		const ok = await sandboxPreGate("/r", async () => ({ code: 0, stdout: "allowed", stderr: "" }));
		expect(ok.pass).toBe(true);
		const blocked = await sandboxPreGate("/r", async () => ({ code: 1, stdout: "", stderr: "denied" }));
		expect(blocked.pass).toBe(false);
		expect(blocked.evidence).toContain("SHIP-BLOCKER");
		const missing = await sandboxPreGate("/r", async () => { throw new Error("ENOENT"); });
		expect(missing.pass).toBe(true);
		expect(missing.evidence).toContain("no sandbox");
	});
	test("create prunes stale metadata when the dir is gone (U2 crash-residue rule)", async () => {
		const { createEphemeralTree } = await import("./worktree.ts");
		const calls: string[][] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			if (args[0] === "rev-parse") return { code: 0, stdout: "abc\n", stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		// /definitely-gone-... never exists → prune runs before add.
		const out = await createEphemeralTree(git, "/r", "ephemeral-pending-z", "/definitely-gone-u7b-prune-probe");
		expect(out.ok).toBe(true);
		expect(calls[0]).toEqual(["worktree", "prune"]);
		expect(calls[1]![0]).toBe("worktree");
		expect(calls[1]![1]).toBe("add");
	});
});

describe("canonical root (ephemeral wiring)", () => {
	test("walks to toplevel from inside a worktree", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		// /r/.pi/worktrees/x/.git is a FILE (pointer); /r/.git is a dir.
		// The walk treats any .git entry as repo membership (matches the
		// U1 probe), so from inside a tree it climbs to the toplevel.
		const fs = {
			existsSync: (p: string) => p === "/r/.git" || p === "/r/.pi/worktrees/x/.git" || p === "/r/.pi/.git" || p === "/r/.pi/worktrees/.git",
			dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
		};
		expect(findCanonicalGitRoot("/r/.pi/worktrees/x", fs)).toBe("/r");
	});
	test("null outside any repo", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		const fs = { existsSync: () => false, dirname: (p: string) => p };
		expect(findCanonicalGitRoot("/tmp", fs)).toBeNull();
	});
});

describe("isLockedWorktree", () => {
	test("parses porcelain locked flag per worktree block", () => {
		const out = "worktree /a\nHEAD x\n\nworktree /b\nHEAD y\nlocked\n\n";
		expect(isLockedWorktree(out, "/b")).toBe(true);
		expect(isLockedWorktree(out, "/a")).toBe(false);
		expect(isLockedWorktree(out, "/missing")).toBe(false);
	});
});

describe("ephemeral lifecycle primitives (U4b stashed-shape)", () => {
	const paths = {
		worktreesDir: (root: string) => `${root}/.pi/worktrees`,
		worktreePathFor: (root: string, slug: string) => `${root}/.pi/worktrees/${slug.replaceAll("/", "+")}`,
	};
	test("claim reserves row + mkdirs; duplicate claim denied", async () => {
		const { claimEphemeralDir, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry();
		const mkdirs: string[] = [];
		const first = await claimEphemeralDir(store, paths, "/r", "ephemeral-pending-x", (p) => { mkdirs.push(p); });
		expect(first).toEqual({ claimed: true, path: "/r/.pi/worktrees/ephemeral-pending-x" });
		expect(mkdirs).toEqual(["/r/.pi/worktrees/ephemeral-pending-x"]);
		const second = await claimEphemeralDir(store, paths, "/r", "ephemeral-pending-x", () => {});
		expect(second).toEqual({ claimed: false });
	});
	test("claim mkdir failure rolls back the row", async () => {
		const { claimEphemeralDir, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry();
		const out = await claimEphemeralDir(store, paths, "/r", "ephemeral-pending-y", () => { throw new Error("EACCES"); });
		expect(out).toEqual({ claimed: false });
		expect(store.load()).toEqual([]);
	});
	test("create runs add -b + rev-parse BASE", async () => {
		const { createEphemeralTree } = await import("./worktree.ts");
		const calls: string[][] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			if (args[0] === "rev-parse") return { code: 0, stdout: "abc123\n", stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		};
		// U7b: dir-gone (/r/... never exists on this machine) prunes
		// stale metadata before the add — same -b gate, one extra call.
		const out = await createEphemeralTree(git, "/r", "ephemeral-pending-x", "/r/.pi/worktrees/ephemeral-pending-x");
		expect(out).toEqual({ ok: true, baseSha: "abc123" });
		expect(calls[0]).toEqual(["worktree", "prune"]);
		expect(calls[1]).toEqual(["worktree", "add", "-b", "worktree-ephemeral-pending-x", "/r/.pi/worktrees/ephemeral-pending-x", "HEAD"]);
		expect(calls[2]).toEqual(["rev-parse", "HEAD"]);
	});
	test("create add failure is loud", async () => {
		const { createEphemeralTree } = await import("./worktree.ts");
		const git = async () => ({ code: 1, stdout: "", stderr: "branch exists" });
		const out = await createEphemeralTree(git, "/r", "ephemeral-pending-x", "/r/.pi/worktrees/ephemeral-pending-x");
		expect(out.ok).toBe(false);
	});
	test("settle renames slug to pi-agent-<id>, keeps real path+branch", async () => {
		const { settleEphemeralRecord, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry([
			{ slug: "ephemeral-pending-x", path: "/r/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", owner: "task", createdMs: 1 },
		]);
		// U4b fix: the caller passes the REAL branch create made (pending
		// slug) — dirs are never moved. Only the slug becomes pi-agent-<id>.
		settleEphemeralRecord(store, "ephemeral-pending-x", { path: "/r/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", taskId: 41, baseSha: "abc" });
		expect(store.load()).toEqual([
			{ slug: "pi-agent-41", path: "/r/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", owner: "task", taskId: 41, baseSha: "abc", createdMs: expect.any(Number) },
		]);
	});
	test("settle undefined drops the placeholder (rollback)", async () => {
		const { settleEphemeralRecord, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry([
			{ slug: "ephemeral-pending-x", path: "/r/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", owner: "task", createdMs: 1 },
		]);
		settleEphemeralRecord(store, "ephemeral-pending-x", undefined);
		expect(store.load()).toEqual([]);
	});
});
