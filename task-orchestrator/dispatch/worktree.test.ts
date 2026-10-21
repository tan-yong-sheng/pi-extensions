import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEphemeralTree,
	flattenWorktreeSlug,
	removeEphemeralWorktree,
	gitChildEnv,
	LOCAL_REPO_ENV_VARS,
	runGit,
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

// CUT 2026-09-29: `ensureNamedWorktree` + slug-derived `removeNamedWorktree`
// removed as unwired (no prod creator for named trees). `removeEphemeralWorktree`
// (record path+branch) is the only remove; history in git (db29ff9).

describe("removeEphemeralWorktree", () => {
	test("locked tree refused without remove", async () => {
		const g = scriptGit({
			"worktree list --porcelain": {
				code: 0,
				stdout: "worktree /repo/.pi/worktrees/ephemeral-pending-x\nHEAD abc\nlocked\nbranch refs/heads/worktree-ephemeral-pending-x\n",
				stderr: "",
			},
		});
		const r = await removeEphemeralWorktree({ repoRoot: "/repo", slug: "ephemeral-pending-x", path: "/repo/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", git: g.git });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.error).toContain("locked");
		expect(g.calls.map((c) => c.join(" "))).toEqual(["worktree list --porcelain"]);
	});
	test("clean remove plus branch delete, single -f only", async () => {
		const g = scriptGit({
			"worktree list --porcelain": {
				code: 0,
				stdout: "worktree /repo/.pi/worktrees/ephemeral-pending-x\nHEAD abc\nbranch refs/heads/worktree-ephemeral-pending-x\n",
				stderr: "",
			},
			"worktree remove -f /repo/.pi/worktrees/ephemeral-pending-x": { code: 0, stdout: "", stderr: "" },
			"branch -D worktree-ephemeral-pending-x": { code: 0, stdout: "", stderr: "" },
		});
		const r = await removeEphemeralWorktree({ repoRoot: "/repo", slug: "ephemeral-pending-x", path: "/repo/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", git: g.git });
		expect(r.ok).toBe(true);
		const flat = g.calls.flat().join(" ");
		expect(flat).not.toMatch(/-f -f|--force/);
	});
	test("branch delete refusal still succeeds (rescued work kept)", async () => {
		const g = scriptGit({
			"worktree list --porcelain": { code: 0, stdout: "worktree /repo/.pi/worktrees/ephemeral-pending-x\nHEAD abc\nbranch refs/heads/worktree-ephemeral-pending-x\n", stderr: "" },
			"worktree remove -f /repo/.pi/worktrees/ephemeral-pending-x": { code: 0, stdout: "", stderr: "" },
			"branch -D worktree-ephemeral-pending-x": { code: 1, stdout: "", stderr: "not fully merged" },
		});
		const r = await removeEphemeralWorktree({ repoRoot: "/repo", slug: "ephemeral-pending-x", path: "/repo/.pi/worktrees/ephemeral-pending-x", branch: "worktree-ephemeral-pending-x", git: g.git });
		expect(r.ok).toBe(true);
	});
	test("invalid slug fails before any side effect", async () => {
		const g = scriptGit({});
		const r = await removeEphemeralWorktree({ repoRoot: "/repo", slug: "../x", path: "/repo/.pi/worktrees/x", branch: "worktree-x", git: g.git });
		expect(r.ok).toBe(false);
		expect(g.calls).toEqual([]);
	});
	test("OCR R3: rebranched tree refuses (branch mismatch fail-closed)", async () => {
		const { worktreeBranchMatches } = await import("./worktree.ts");
		const g = scriptGit({
			"worktree list --porcelain": { code: 0, stdout: "worktree /repo/.pi/worktrees/feat\nHEAD abc\nbranch refs/heads/other\n", stderr: "" },
		});
		const r = await removeEphemeralWorktree({ repoRoot: "/repo", slug: "feat", path: "/repo/.pi/worktrees/feat", branch: "worktree-feat", git: g.git });
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(r.error).toContain("not on worktree-feat");
		expect(g.calls.map((c) => c.join(" "))).toEqual(["worktree list --porcelain"]);
		expect(worktreeBranchMatches("worktree /a\nbranch refs/heads/b\n", "/a", "b")).toBe(true);
		expect(worktreeBranchMatches("worktree /a\nbranch refs/heads/b\n", "/a", "c")).toBe(false);
		expect(worktreeBranchMatches("worktree /a\n", "/missing", "b")).toBe(false);
	});
});

describe("removeEphemeralTree rollback ownership (OCR R2)", () => {
	test("unregistered path: rmdir only, branch untouched", async () => {
		const { removeEphemeralTree } = await import("./worktree.ts");
		const calls: string[][] = [];
		let rmdirs: string[] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			// Add failed on branch collision: path NOT registered.
			if (args[0] === "worktree") return { code: 0, stdout: "worktree /repo\n", stderr: "" };
			throw new Error(`must not run: ${args.join(" ")}`);
		};
		await removeEphemeralTree(git, "/repo", "feat", "/repo/.pi/worktrees/feat", (p) => { rmdirs.push(p); });
		expect(rmdirs).toEqual(["/repo/.pi/worktrees/feat"]);
		expect(calls.map((c) => c.join(" "))).toEqual(["worktree list --porcelain"]);
	});
	test("registered path: remove + rmdir + branch -D (owned)", async () => {
		const { removeEphemeralTree } = await import("./worktree.ts");
		const calls: string[][] = [];
		let rmdirs: string[] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			return { code: 0, stdout: "worktree /repo/.pi/worktrees/feat\n", stderr: "" };
		};
		await removeEphemeralTree(git, "/repo", "feat", "/repo/.pi/worktrees/feat", (p) => { rmdirs.push(p); });
		expect(rmdirs).toEqual(["/repo/.pi/worktrees/feat"]);
		const flat = calls.map((c) => c.join(" "));
		expect(flat).toContain("worktree remove --force /repo/.pi/worktrees/feat");
		expect(flat).toContain("branch -D worktree-feat");
	});
	test("OCR R3: refused remove stops (locked tree keeps files+branch)", async () => {
		const { removeEphemeralTree } = await import("./worktree.ts");
		const calls: string[][] = [];
		let rmdirs: string[] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			if (args[0] === "branch") throw new Error(`must not run: ${args.join(" ")}`);
				if (args[0] === "worktree" && args[1] === "list") return { code: 0, stdout: "worktree /repo/.pi/worktrees/feat\n", stderr: "" };
				// git refuses (e.g. locked): rollback must stop here.
				return { code: 128, stdout: "", stderr: "locked" };
		};
		await removeEphemeralTree(git, "/repo", "feat", "/repo/.pi/worktrees/feat", (p) => { rmdirs.push(p); });
		expect(rmdirs).toEqual([]);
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
});

// CUT 2026-09-29: `worktreePsRows` row model removed as unwired —
// the Details `Worktree:` line is the only surface. History in git (439506d).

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

// CUT 2026-09-29: `gcDecide`/`gcSweep` (U7 R8) + `sandboxPreGate` (U7 R9)
// removed as unwired (no trigger, no caller). Rescue-at-terminal is the only
// reaper; nono stays a manual operator check. History in git (25e5629).

// fs stub helper: .git DIRS (not files) count while climbing. Worktree
// `.git` pointers live UNDER the root; stale residue files above it stop
// the walk (live-probe pueue:184/186: stale `~/.git` file overshoot).
const rootFs = (gitDirs: string[]) => ({
	existsSync: (p: string) => gitDirs.some((d) => p === `${d}/.git` || p === d),
	dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
	isGitDir: (p: string) => gitDirs.includes(p),
});

describe("canonical root (ephemeral wiring)", () => {
	test("walks to toplevel from inside a worktree", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		// /r/.git is a dir (root); the worktree's own `.git` FILE pointer
		// is not on the climb path above it — only dirs count.
		expect(findCanonicalGitRoot("/r/.pi/worktrees/x", rootFs(["/r"])) ).toBe("/r");
	});
	test("null outside any repo", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		const fs = { existsSync: () => false, dirname: (p: string) => p, isGitDir: () => false };
		expect(findCanonicalGitRoot("/tmp", fs)).toBeNull();
	});
	test("climbs from a plain repo subdirectory (no .git there)", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		expect(findCanonicalGitRoot("/r/src/deep", rootFs(["/r"]))).toBe("/r");
	});
	test("R2 follow-up: walk never ascends past $HOME (dotfiles scope is not an anchor)", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		// Even with a `.git` DIR at $HOME, the walk stops before it:
		// home is never a worktree anchor, and `/` is never adopted.
		const fs = {
			existsSync: () => true,
			dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
			isGitDir: (p: string) => p === process.env.HOME || p === "/home/u/vp",
		};
		expect(findCanonicalGitRoot("/home/u/vp/src", fs)).toBe("/home/u/vp");
		expect(findCanonicalGitRoot("/home/u/other", fs)).toBeNull();
	});
	test("R2 follow-up legacy: stale ~/.git FILE above a repo is ignored (no overshoot to $HOME)", async () => {
		const { findCanonicalGitRoot } = await import("./worktree.ts");
		// Mirrors live-probe pueue:184/186: repo at /home/u/vp (.git DIR),
		// stale 0-byte FILE at /home/u/.git (worktree residue). Dirs-only
		// hits pass the file by: root is the repo, never the file's dir.
		// (Regression: the old existsSync walk treated the file as a hit
		// and overshot to $HOME.)
		const fs = {
			existsSync: (p: string) => p === "/home/u/vp/.git" || p === "/home/u/.git",
			dirname: (p: string) => p.split("/").slice(0, -1).join("/") || "/",
			isGitDir: (p: string) => p === "/home/u/vp",
		};
		expect(findCanonicalGitRoot("/home/u/vp/src", fs)).toBe("/home/u/vp");
	});
});

describe("named create-or-resume (N1)", () => {
	const paths = {
		worktreesDir: (root: string) => `${root}/.pi/worktrees`,
		worktreePathFor: (root: string, slug: string) => `${root}/.pi/worktrees/${slug.replaceAll("/", "+")}`,
	};
	test("claim adopts existing row (resume) instead of denying", async () => {
		const { claimNamedDir, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry([{
			slug: "feat", path: "/r/.pi/worktrees/feat", branch: "worktree-feat",
			owner: "task", taskId: 41, baseSha: "old", createdMs: 1,
		}]);
		const out = await claimNamedDir(store, paths, "/r", "feat", () => { throw new Error("mkdir must not run on resume"); });
		expect(out).toEqual({ claimed: true, path: "/r/.pi/worktrees/feat", resumed: true });
	});
	test("OCR high: occupied unregistered dir refused before row write", async () => {
		const { claimNamedDir, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry();
		let mkdirs = 0;
		const out = await claimNamedDir(store, paths, "/r", "taken", () => { mkdirs++; }, Date.now(), {
			existsSync: () => true,
		});
		expect(out).toEqual({ claimed: false });
		expect(mkdirs).toBe(0);
		expect(store.load()).toEqual([]);
	});
	test("OCR medium: suppressed save failure reports claim denied", async () => {
		const { claimNamedDir, fileWorktreeRegistry } = await import("./worktree.ts");
		const store = fileWorktreeRegistry("/tmp", {
			readFileSync: () => "[]",
			writeFileSync: () => { throw new Error("EROFS"); },
		});
		const out = await claimNamedDir(store, paths, "/r", "nosave", () => {}, Date.now(), {
			existsSync: () => false,
		});
		expect(out).toEqual({ claimed: false });
	});
	test("claim fresh name reserves row + flattens nested slug", async () => {
		const { claimNamedDir, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry();
		const mkdirs: string[] = [];
		const out = await claimNamedDir(store, paths, "/r", "user/feat", (p) => { mkdirs.push(p); });
		expect(out).toEqual({ claimed: true, path: "/r/.pi/worktrees/user+feat", resumed: false });
		expect(mkdirs).toEqual(["/r/.pi/worktrees/user+feat"]);
		expect(store.load()[0]).toMatchObject({ slug: "user+feat", branch: "worktree-user+feat" });
	});
	test("create over live tree refreshes BASE (no add)", async () => {
		const { createEphemeralTree } = await import("./worktree.ts");
		const calls: string[][] = [];
		const git = async (args: string[]) => {
			calls.push(args);
			if (args[0] === "worktree") return { code: 0, stdout: "worktree /r/.pi/worktrees/feat\nHEAD abc\nbranch refs/heads/worktree-feat\n", stderr: "" };
			if (args[0] === "rev-parse") return { code: 0, stdout: "newbase\n", stderr: "" };
			throw new Error(`unstubbed: ${args.join(" ")}`);
		};
		const out = await createEphemeralTree(git, "/r", "feat", "/r/.pi/worktrees/feat");
		expect(out).toEqual({ ok: true, baseSha: "newbase", existed: true });
		expect(calls.map((c) => c.join(" "))).toEqual(["worktree list --porcelain", "rev-parse HEAD"]);
	});
	test("OCR R2: live tree on the wrong branch fails closed", async () => {
		const { createEphemeralTree } = await import("./worktree.ts");
		const git = async (args: string[]) => {
			if (args[0] === "worktree") return { code: 0, stdout: "worktree /r/.pi/worktrees/feat\nHEAD abc\nbranch refs/heads/other\n", stderr: "" };
			throw new Error(`must not proceed: ${args.join(" ")}`);
		};
		const out = await createEphemeralTree(git, "/r", "feat", "/r/.pi/worktrees/feat");
		expect(out.ok).toBe(false);
		if (out.ok) return;
		expect(out.error).toContain("unexpected branch");
	});
	test("settle upserts under the stable slug (no pi-agent rename)", async () => {
		const { settleNamedRecord, memoryWorktreeRegistry } = await import("./worktree.ts");
		const store = memoryWorktreeRegistry([{
			slug: "feat", path: "/r/.pi/worktrees/feat", branch: "worktree-feat",
			owner: "task", taskId: 41, baseSha: "old", createdMs: 1,
		}]);
		settleNamedRecord(store, "feat", { path: "/r/.pi/worktrees/feat", branch: "worktree-feat", taskId: 42, baseSha: "new" });
		expect(store.load()).toEqual([{
			slug: "feat", path: "/r/.pi/worktrees/feat", branch: "worktree-feat",
			owner: "task", taskId: 42, baseSha: "new", createdMs: expect.any(Number),
		}]);
		const store2 = memoryWorktreeRegistry([{
			slug: "feat", path: "/r/.pi/worktrees/feat", branch: "worktree-feat",
			owner: "task", taskId: 42, baseSha: "new", createdMs: 1,
		}]);
		settleNamedRecord(store2, "feat", undefined, "/r/.pi/worktrees/feat");
		expect(store2.load()).toEqual([]);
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
		// N1: live-tree probe runs first (empty list → absent); then
		// dir-gone (/r/... never exists) prunes stale metadata before the
		// add — same -b gate, two extra calls.
		const out = await createEphemeralTree(git, "/r", "ephemeral-pending-x", "/r/.pi/worktrees/ephemeral-pending-x");
		expect(out).toEqual({ ok: true, baseSha: "abc123" });
		expect(calls[0]).toEqual(["worktree", "list", "--porcelain"]);
		expect(calls[1]).toEqual(["worktree", "prune"]);
		expect(calls[2]).toEqual(["worktree", "add", "-b", "worktree-ephemeral-pending-x", "/r/.pi/worktrees/ephemeral-pending-x", "HEAD"]);
		expect(calls[3]).toEqual(["rev-parse", "HEAD"]);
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

describe("runGit environment scrub (#43)", () => {
	const hasGit = (() => {
		try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
	})();

	const withEnv = async <T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> => {
		const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
		for (const [key, value] of Object.entries(vars)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		try {
			return await run();
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};

	const initRepo = (root: string) => {
		mkdirSync(root, { recursive: true });
		const env = { ...process.env };
		for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
		execFileSync("git", ["init", "-q"], { cwd: root, env, stdio: "pipe" });
	};

	test.skipIf(!hasGit)("an inherited GIT_DIR cannot retarget a runGit call", async () => {
		// The production half of #33: the suite was fixed to scrub its own
		// environment, which left `runGit` itself exposed. With GIT_DIR set, `git -C
		// <own>` resolves the OTHER repository, so every git call the extension makes
		// from a git hook would operate on the operator's repo.
		const own = mkdtempSync(join(tmpdir(), "wt-own-"));
		const victim = mkdtempSync(join(tmpdir(), "wt-victim-"));
		try {
			initRepo(own);
			initRepo(victim);
			const res = await withEnv(
				{ GIT_DIR: join(victim, ".git"), GIT_WORK_TREE: victim },
				() => runGit(["rev-parse", "--absolute-git-dir"], own),
			);
			expect(res.code).toBe(0);
			// The call must report the repo it was pointed at, not the one the
			// inherited variable names.
			expect(realpathSync(res.stdout.trim())).toBe(realpathSync(join(own, ".git")));
			expect(realpathSync(res.stdout.trim())).not.toBe(realpathSync(join(victim, ".git")));
		} finally {
			rmSync(own, { recursive: true, force: true });
			rmSync(victim, { recursive: true, force: true });
		}
	});

	test.skipIf(!hasGit)("LOCAL_REPO_ENV_VARS covers what the installed git calls local", () => {
		// The list is a snapshot of `git rev-parse --local-env-vars`. A test that only
		// compares the constant to itself cannot notice a git upgrade adding a variable
		// that `runGit` would then inherit — so this asks the installed git directly.
		// A failure here means: extend the list, do not delete this test.
		const reported = execFileSync("git", ["rev-parse", "--local-env-vars"], {
			stdio: "pipe",
			env: (() => {
				const env = { ...process.env };
				for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
				return env;
			})(),
		})
			.toString()
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.sort();
		const declared: readonly string[] = [...LOCAL_REPO_ENV_VARS].sort();
		// Report the sets, not just a boolean: the fix is "add the missing name".
		expect({ missing: reported.filter((k) => !declared.includes(k)) }).toEqual({ missing: [] });
		expect({ stale: declared.filter((k) => !reported.includes(k)) }).toEqual({ stale: [] });
	});

	test.skipIf(!hasGit)("gitChildEnv drops every local-repository variable", () => {
		// Asserted on the environment directly as well: a behavioural test alone would
		// let a future change scrub only the names it happens to exercise.
		const vars = Object.fromEntries(LOCAL_REPO_ENV_VARS.map((key) => [key, "/nonexistent"]));
		const saved = Object.entries(vars).map(([key, value]) => [key, process.env[key]] as const);
		Object.assign(process.env, vars);
		try {
			const env = gitChildEnv();
			for (const key of LOCAL_REPO_ENV_VARS) expect(env[key]).toBeUndefined();
			// The no-prompt hardening must survive the scrub.
			expect(env.GIT_TERMINAL_PROMPT).toBe("0");
			expect(env.GIT_ASKPASS).toBe("");
			// And process.env itself must be untouched: this process inherited those
			// variables for a reason.
			expect(process.env.GIT_DIR).toBe("/nonexistent");
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});
});

describe("runGit hardening (layer 2: hooks)", () => {
	const hasGit = (() => {
		try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
	})();


	// Shared with the production runner (#43): one list, the one with evidence behind
	// it. A second copy here could drift from what runGit actually scrubs, and the
	// test would then pass against an environment the runner never sees.
	function fixtureEnv(): NodeJS.ProcessEnv {
		const env = { ...process.env };
		for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
		return env;
	}

	// One git call that can only ever see its own fixture. `stdio: "pipe"` only
	// keeps fixture output out of the test log; execFileSync throws on a non-zero
	// exit regardless of stdio.
	function fixtureGit(args: string[], cwd?: string): string {
		return execFileSync("git", args, { cwd, stdio: "pipe", env: fixtureEnv() }).toString();
	}

	// createEphemeralTree runs the production runner, which spreads process.env and
	// takes no env argument, so for that one call the variables have to be gone
	// from the process. Restored in a `finally`, and restored exactly including
	// "was unset" (`process.env[key] = undefined` would store the literal string).
	async function withoutLocalRepoEnv<T>(run: () => T | Promise<T>): Promise<T> {
		const saved = LOCAL_REPO_ENV_VARS.map((key) => [key, process.env[key]] as const);
		for (const [key] of saved) delete process.env[key];
		try {
			return await run();
		} finally {
			for (const [key, value] of saved) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	}

	const resolvedRepo = (cwd: string) => realpathSync(fixtureGit(["-C", cwd, "rev-parse", "--absolute-git-dir"]).trim());
	const fixtureRepo = (root: string) => realpathSync(join(root, ".git"));

	// Regression for a demonstrated bug: a post-checkout hook that exits 1 makes
	// `git worktree add` return non-zero EVEN THOUGH the tree was created, and
	// createEphemeralTree read that as failure -> rollback of a healthy tree.
	test.skipIf(!hasGit)("a failing post-checkout hook cannot make createEphemeralTree roll back", async () => {
		const root = mkdtempSync(join(tmpdir(), "wt-hook-"));
		const marker = join(root, "hook-ran");
		try {
			fixtureGit(["init", "-q", root]);
			fixtureGit(["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
			// Pin the target. A mis-targeted run used to reach a repository where
			// `worktree add` can fail for reasons unrelated to the hook, which made the
			// control below pass for the wrong reason.
			expect(resolvedRepo(root)).toBe(fixtureRepo(root));
			// A fixture hook dir selected by REPO-LOCAL config, so it runs
			// regardless of the operator's global core.hooksPath or git's init
			// template. Without this the control below depends on ambient config:
			// a machine-wide core.hooksPath would skip this fixture and the
			// expect(...).toThrow() assertion would fail.
			const hookDir = join(root, ".git", "fixture-hooks");
			mkdirSync(hookDir, { recursive: true });
			const hook = join(hookDir, "post-checkout");
			// Quote the marker: a temp dir with spaces or shell metacharacters
			// would otherwise break the hook for fixture reasons instead of
			// exercising the behaviour under test.
			const quotedMarker = `'${marker.replace(/'/g, `'\\''`)}'`;
			writeFileSync(hook, `#!/bin/sh\ntouch ${quotedMarker}\nexit 1\n`);
			chmodSync(hook, 0o755);
			fixtureGit(["-C", root, "config", "core.hooksPath", hookDir]);
			mkdirSync(join(root, ".pi", "worktrees"), { recursive: true });

			// CONTROL: unhardened git must fail here. Without this the test would
			// pass even if our hardening did nothing. (command-line -c from
			// runGit outranks this repo-local core.hooksPath, so the hardened
			// run below still suppresses hooks.)
			expect(() => fixtureGit(["worktree", "add", "-b", "control-branch", join(root, "ctl"), "HEAD"], root)).toThrow();
			expect(existsSync(marker)).toBe(true); // the hostile hook really did run
			rmSync(marker, { force: true });

			// The fix: our runner suppresses hooks, so this must succeed cleanly.
			const res = await withoutLocalRepoEnv(() => createEphemeralTree(runGit, root, "hooktest", join(root, ".pi", "worktrees", "hooktest")));
			expect(res.ok).toBe(true);
			expect(existsSync(join(root, ".pi", "worktrees", "hooktest", ".git"))).toBe(true);
			expect(existsSync(marker)).toBe(false); // hooks never ran
			expect(resolvedRepo(root)).toBe(fixtureRepo(root)); // the hardened run stayed in the fixture
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	// Regression: a push runs the suite with a repository exported in the
	// environment, so a fixture that inherits it retargets that repository. This
	// injects the leak and asserts a bystander repo comes out untouched.
	test.skipIf(!hasGit)("the fixture cannot retarget a repository inherited through GIT_DIR", async () => {
		const victim = mkdtempSync(join(tmpdir(), "wt-victim-"));
		const root = mkdtempSync(join(tmpdir(), "wt-hook-"));
		const victimGit = (args: string[]) => fixtureGit(["-C", victim, ...args]);
		// `git config --get` exits 1 when the key is unset, so "unset" is a value.
		const victimConfig = (key: string) => {
			try {
				return victimGit(["config", "--get", key]).trim();
			} catch {
				return "";
			}
		};
		const snapshot = () => ({
			hooksPath: victimConfig("core.hooksPath"),
			bare: victimConfig("core.bare"),
			worktrees: victimGit(["worktree", "list", "--porcelain"]),
			branches: victimGit(["branch", "--list"]),
		});
		try {
			for (const dir of [victim, root]) {
				fixtureGit(["init", "-q", dir]);
				fixtureGit(["-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
			}
			mkdirSync(join(root, ".pi", "worktrees"), { recursive: true });
			const before = snapshot();

			// The pre-push environment: git names the repository it is operating on.
			// The suite runs this way on every push from a linked worktree.
			const inherited = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
			process.env.GIT_DIR = join(victim, ".git");
			process.env.GIT_WORK_TREE = victim;
			try {
				// The hazard is live here, so the assertions below cannot pass merely
				// because the victim is out of reach: this raw call ignores cwd and
				// lands on the repository the environment named.
				expect(realpathSync(execFileSync("git", ["-C", root, "rev-parse", "--absolute-git-dir"]).toString().trim())).toBe(realpathSync(join(victim, ".git")));

				fixtureGit(["-C", root, "config", "core.hooksPath", join(root, ".git", "fixture-hooks")]);
				const tree = join(root, ".pi", "worktrees", "victimcheck");
				const res = await withoutLocalRepoEnv(() => createEphemeralTree(runGit, root, "victimcheck", tree));
				// Without these the test would pass on a failed create: an untouched
				// victim is indistinguishable from a run that never got as far as writing.
				expect(res.ok).toBe(true);
				expect(existsSync(join(tree, ".git"))).toBe(true);
			} finally {
				for (const [key, value] of Object.entries(inherited)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}

			expect(snapshot()).toEqual(before);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(victim, { recursive: true, force: true });
		}
	});
});
