// worktree-lifecycle.ts (Candidate 1, architecture review 2026-09-29)
//
// One deep module behind the worktree end-of-life + dispatch-runner policy.
// Moved verbatim out of index.ts (the SDK-touch file ADR-0001 says stays
// thin): terminal rescue, root derivation, registry delete, restart
// recreate, and the six runner adapters (now one factory — the named-vs-
// ephemeral branch lives here once, not 4× across index.ts/subagent.ts).
// worktree.ts keeps the git/registry primitives; this module owns the
// POLICY over them. Static imports only (worktree.ts + task-state.ts) —
// the C3 cycle ban holds: neither index.ts nor subagent.ts is imported.

import { mkdirSync, rmSync } from "node:fs";
import nodePath from "node:path";
import {
	claimEphemeralDir,
	claimNamedDir,
	createEphemeralTree,
	defaultWorktreePaths,
	fileWorktreeRegistry,
	findCanonicalGitRoot,
	hasWorktreeChanges,
	removeEphemeralTree,
	removeEphemeralWorktree,
	rescueMergeNote,
	runGit,
	settleEphemeralRecord,
	settleNamedRecord,
	validateWorktreeSlug,
	worktreeBranchName,
	type GitRunner,
	type WorktreeRecord,
} from "./worktree.ts";
import { bgTasksTmpDir, runningHoldersIn, type PueueTask } from "../model/task-state.ts";
import { worktreeKindFor, type DispatchRunners } from "./task-dispatch.ts";

export function repoRootFor(worktreePath: string): string {
	// Named trees live at <root>/.pi/worktrees/<slug>; walk up past the
	// worktrees dir to the canonical root. Falls back to the worktree
	// itself (remove runs `git worktree remove` fine from anywhere).
	const parts = worktreePath.split("/");
	const idx = parts.lastIndexOf("worktrees");
	if (idx > 1 && parts[idx - 1] === ".pi") return parts.slice(0, idx - 1).join("/") || "/";
	return worktreePath;
}

export function removeRegistryRecord(path: string): void {
	try {
		const store = fileWorktreeRegistry(bgTasksTmpDir());
		store.save(store.load().filter((r) => r.path !== path));
	} catch {
		// Best-effort; GC treats the leftover as unowned-but-kept.
	}
}

/** Terminal rescue hook (U4). Runs at every delivery confirm point
 * (followUp/immediate/silent/untrusted) plus vanish. Fire-and-forget:
 * rescue I/O must never block the latency-sensitive flush path. */
export function rescueWorktreeIfOwned(
	task: PueueTask,
	_sessionId: string,
	kind: string,
	warn: (msg: string) => void = (msg) => console.error(msg),
	git: GitRunner = runGit,
): void {
	let records: WorktreeRecord[];
	try {
		records = fileWorktreeRegistry(bgTasksTmpDir()).load();
	} catch {
		return;
	}
	const taskPath = typeof task.path === "string" ? task.path : undefined;
	if (!taskPath) return;
	const record = records.find((r) => r.path === taskPath);
	if (!record || record.owner !== "task") return;
	void (async () => {
		try {
			if (kind === "untrusted" || !record.baseSha) {
				warn(`[bg-tasks] worktree kept (no BASE record, fail closed): ${record.path}. ${rescueMergeNote(record.slug, record.branch, record.path)}`);
				return;
			}
			const verdict = await hasWorktreeChanges(git, record.path, record.baseSha);
			if (!verdict.keep) {
				// Ephemeral records keep the pending dir under a
				// pi-agent-<id> slug (dirs are never moved) — delete by
				// RECORD path+branch, never slug-derived.
				const removed = await removeEphemeralWorktree({ repoRoot: repoRootFor(record.path), slug: record.slug, path: record.path, branch: record.branch, git });
				if (!removed.ok) {
					warn(`[bg-tasks] worktree remove failed, left in place: ${record.path} (${removed.error})`);
					return;
				}
				removeRegistryRecord(record.path);
				return;
			}
			warn(`[bg-tasks] ${rescueMergeNote(record.slug, record.branch, record.path)} (${verdict.reason})`);
		} catch (error) {
			warn(`[bg-tasks] worktree rescue failed, left in place: ${record.path} (${error instanceof Error ? error.message : String(error)})`);
		}
	})();
}

/** Recreate hook for `pueue restart -i` on removed trees (U7b/N1).
 * Derives path+branch from the task's OWN daemon path (immutable across
 * restart), never the registry (rescue drops the row). See the original
 * docblock in git history (e3947da^:index.ts) for the probe verdict. */
export async function recreateWorktreeForRestart(
	task: PueueTask,
	git: GitRunner = runGit,
): Promise<{ recreated: true } | { recreated: false; error?: string }> {
	const taskPath = typeof task.path === "string" ? task.path : undefined;
	if (!taskPath) return { recreated: false };
	const dirName = nodePath.basename(taskPath);
	const parentDir = nodePath.dirname(taskPath);
	const grandParentDir = nodePath.basename(nodePath.dirname(parentDir));
	const underWorktreesDir = nodePath.basename(parentDir) === "worktrees" && grandParentDir === ".pi";
	if (!underWorktreesDir) return { recreated: false };
	const slug = dirName;
	const slugValid = slug.split("+").every((seg) => validateWorktreeSlug(seg) === undefined);
	if (!slugValid && !slug.startsWith("ephemeral-pending-")) {
		return { recreated: false, error: `removed dir has no recoverable worktree slug: ${taskPath} (re-dispatch instead of restart)` };
	}
	const repoRoot = repoRootFor(taskPath);
	const created = await createEphemeralTree(git, repoRoot, slug, taskPath);
	if (!created.ok) return { recreated: false, error: created.error };
	try {
		const store = fileWorktreeRegistry(bgTasksTmpDir());
		const rows = store.load();
		const ix = rows.findIndex((r) => r.path === taskPath);
		const row: WorktreeRecord = ix >= 0
			? { ...rows[ix]!, baseSha: created.baseSha ?? rows[ix]!.baseSha, createdMs: Date.now() }
			: { slug, path: taskPath, branch: worktreeBranchName(slug), owner: "task", baseSha: created.baseSha, createdMs: Date.now() };
		if (ix >= 0) rows[ix] = row;
		else rows.push(row);
		store.save(rows);
	} catch (error) {
		return { recreated: false, error: `registry refresh failed for ${taskPath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	return { recreated: true };
}

export type WorktreeRunnerDeps = {
	/** Session cwd (bg_task) or dispatch workDir (subagent) — the anchor. */
	anchorDir: string;
	/** The raw `worktree:` selector value for kind classification. */
	worktreeSelector: string | undefined;
};

/** The six worktree runners + holder check as one factory. The named-vs-
 * ephemeral branch lives here once (candidate 5 fold: holder default
 * included — callers pass nothing worktree-specific). Callers supply pueue
 * + delivery plumbing; lifecycle policy stays inside. */
export function makeWorktreeRunners(deps: WorktreeRunnerDeps): Pick<DispatchRunners,
	| "claimEphemeral" | "createEphemeral" | "removeEphemeral" | "settleEphemeral"
	| "findHolderConflict"
> {
	const rootOf = (anchor: string): string | null => findCanonicalGitRoot(anchor);
	return {
		claimEphemeral: async (claimSlug, _path, _branch) => {
			const root = rootOf(deps.anchorDir);
			if (root === null) return { claimed: false as const };
			const kind = worktreeKindFor(deps.worktreeSelector);
			if (kind?.kind === "named") {
				return claimNamedDir(
					fileWorktreeRegistry(bgTasksTmpDir()),
					defaultWorktreePaths(nodePath),
					root,
					kind.slug,
					(path) => mkdirSync(path, { recursive: true }),
				);
			}
			return claimEphemeralDir(
				fileWorktreeRegistry(bgTasksTmpDir()),
				defaultWorktreePaths(nodePath),
				root,
				claimSlug,
				(path) => mkdirSync(path, { recursive: true }),
			);
		},
		createEphemeral: async (slug, treePath, _branch, sig) => {
			const root = rootOf(deps.anchorDir);
			if (root === null) return { ok: false as const, error: "no git repository at session cwd" };
			return createEphemeralTree(runGit, root, slug, treePath, sig ?? undefined);
		},
		removeEphemeral: async (slug, treePath) => {
			const root = rootOf(deps.anchorDir);
			if (root === null) return;
			await removeEphemeralTree(runGit, root, slug, treePath, (path) => rmSync(path, { recursive: true, force: true }));
		},
		settleEphemeral: (settleSlug, kept, rollbackPath) => {
			const kind = worktreeKindFor(deps.worktreeSelector);
			if (kind?.kind === "named") {
				settleNamedRecord(fileWorktreeRegistry(bgTasksTmpDir()), kind.slug, kept, rollbackPath);
				return;
			}
			settleEphemeralRecord(fileWorktreeRegistry(bgTasksTmpDir()), settleSlug, kept);
		},
		findHolderConflict: ({ directory, afterList }, live) => {
			// U6 dep-aware holder check over the live snapshot the lock
			// already fetched. after-gated successors pass; queued/stashed
			// never block (grill Q7).
			const holders = runningHoldersIn(live as PueueTask[], directory);
			const blocker = holders.find((t) => !afterList.includes(t.id));
			return blocker ? { taskId: blocker.id } : undefined;
		},
	};
}
