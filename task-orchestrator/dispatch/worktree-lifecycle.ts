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
	readExplicitWorktreeDir,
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
	// Trees live at <root>/<worktrees container>/<slug>. The container's name varies:
	// `.worktrees` (current default, one segment), `.pi/worktrees` (legacy, two),
	// `.claude/worktrees` (two), or anything else step 2 of the placement ladder
	// accepted. Find the last segment ending in "worktrees" and take everything
	// before its container. Falls back to the worktree itself, which is safe because
	// `git worktree remove` runs fine from anywhere.
	const parts = worktreePath.split("/");
	let idx = -1;
	for (let i = parts.length - 1; i >= 0; i -= 1) {
		// Same rule as the placement ladder: the segment is "worktrees" or ends in a
		// separator + "worktrees". A bare endsWith also matches `notworktrees`, which
		// would drop a real path segment from the computed root.
		if (/^worktrees$/i.test(parts[i]) || /[.\-_]worktrees$/i.test(parts[i])) {
			idx = i;
			break;
		}
	}
	if (idx <= 0) return worktreePath;
	// `.pi` / `.claude` own the container's name, so the container starts one earlier.
	const parent = parts[idx - 1];
	const containerStart = parent === ".pi" || parent === ".claude" ? idx - 1 : idx;
	const root = parts.slice(0, containerStart).join("/");
	return root.length > 0 ? root : "/";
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
	// Either layout counts: `.worktrees/<slug>` (current) or `.pi/worktrees/<slug>`
	// (legacy). Restart recovery must keep accepting the legacy shape until those
	// trees are reaped, or a pre-standard tree silently loses its recreate path.
	// The container is the immediate parent in both, so its name is the whole test.
	const containerName = nodePath.basename(parentDir);
	// Same predicate as the placement ladder and repoRootFor. A bare endsWith also
	// accepts `notworktrees`, which then runs git with the tree itself as cwd.
	const isContainer = /^worktrees$/i.test(containerName) || /[.\-_]worktrees$/i.test(containerName);
	if (!isContainer) return { recreated: false };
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
			// Step 1 of the ladder is `git config worktree.dir`; read it here so the
			// explicit rung is reachable in production, not just in tests.
			const explicitDir = await readExplicitWorktreeDir(runGit, root);
			const resolved = defaultWorktreePaths(nodePath, root, { explicitDir });
			// A refusal (volatile repo, unwritable root with no home) must refuse the
			// claim. Degrading to the in-repo default here is what silently created a
			// /tmp tree in an earlier round.
			if (!resolved.ok) return { claimed: false as const };
			const paths = resolved.paths;
			if (kind?.kind === "named") {
				return claimNamedDir(
					fileWorktreeRegistry(bgTasksTmpDir()),
					paths,
					root,
					kind.slug,
					(path) => mkdirSync(path, { recursive: true }),
				);
			}
			return claimEphemeralDir(
				fileWorktreeRegistry(bgTasksTmpDir()),
				paths,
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
