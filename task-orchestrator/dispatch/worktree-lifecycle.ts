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

import { mkdirSync, readFileSync, rmSync } from "node:fs";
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
	type WorktreeRegistryStore,
} from "./worktree.ts";
import { bgTasksTmpDir, runningHoldersIn, type PueueTask } from "../model/task-state.ts";
import { worktreeKindFor, type DispatchRunners } from "./task-dispatch.ts";
import { isWorktreesLikeDir, OWNERSHIP_MARKER } from "./worktree-placement.ts";

export function repoRootFor(
	worktreePath: string,
	fs: { readFile: (p: string) => string | null } = defaultMarkerFs(),
): string {
	// The global fallback layout is `<home>/.pi/agent/worktrees/<repo>/<slug>`, which
	// inserts an extra `<repo>` segment, so shape alone cannot identify the root.
	// The ownership marker at `<repo>/` records it, and reading it is exact. Tried
	// first because it is the only layout that needs it; every other layout falls
	// through to the purely structural walk below.
	const marked = rootFromOwnershipMarker(worktreePath, fs);
	if (marked !== null) return marked;

	// Trees live at <root>/<worktrees container>/<slug>. The container's name varies:
	// `.worktrees` (current default, one segment), `.pi/worktrees` (legacy, two),
	// `.claude/worktrees` (two), or anything else step 2 of the placement ladder
	// accepted. Find the last segment ending in "worktrees" and take everything
	// before its container. Falls back to the worktree itself, which is safe because
	// `git worktree remove` runs fine from anywhere.
	const parts = worktreePath.split("/");
	let idx = -1;
	for (let i = parts.length - 1; i >= 0; i -= 1) {
		// Same predicate the ladder and the recreate gate use, imported so the three
		// cannot drift. A bare endsWith also matches `notworktrees`, which would drop
		// a real path segment from the computed root.
		if (isWorktreesLikeDir(parts[i])) {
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

/** Walk up from a tree path looking for a directory that carries the ownership
 * marker; its contents ARE the repo root. This is what makes the global-fallback
 * layout readable — that layout has an extra `<repo>` segment no shape rule can
 * interpret. Returns null when no ancestor is claimed. */
export function rootFromOwnershipMarker(
	worktreePath: string,
	fs: { readFile: (p: string) => string | null } = defaultMarkerFs(),
): string | null {
	const parts = worktreePath.split("/");
	// Start at the tree's parent and climb; a marker at the tree itself would be the
	// tree's own container only if the tree is a bare dir, so parent-first is right.
	for (let i = parts.length - 1; i >= 1; i -= 1) {
		const dir = parts.slice(0, i).join("/");
		if (dir.length === 0) break;
		let owner: string | null = null;
		try {
			owner = fs.readFile(`${dir}/${OWNERSHIP_MARKER}`);
		} catch {
			owner = null;
		}
		if (owner !== null && owner.trim().length > 0) return owner.trim();
	}
	return null;
}

function defaultMarkerFs(): { readFile: (p: string) => string | null } {
	return {
		readFile: (p: string) => {
			try {
				return readFileSync(p, "utf8");
			} catch {
				return null;
			}
		},
	};
}

export function removeRegistryRecord(path: string, registry?: WorktreeRegistryStore): void {
	try {
		const store = registry ?? fileWorktreeRegistry(bgTasksTmpDir());
		store.save(store.load().filter((r) => r.path !== path));
	} catch {
		// Best-effort: the tree is already gone, so a failing registry must not turn a
		// completed removal into a warning. Not quite harmless, though — a surviving row
		// makes a later claimNamedDir report resumed:true for a tree that no longer
		// exists. There is no GC to collect it: gcDecide/gcSweep were removed as unwired.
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
	registry?: WorktreeRegistryStore,
): Promise<{ recreated: true } | { recreated: false; error?: string }> {
	const taskPath = typeof task.path === "string" ? task.path : undefined;
	if (!taskPath) return { recreated: false };
	const dirName = nodePath.basename(taskPath);
	const parentDir = nodePath.dirname(taskPath);
	// Either layout counts: `.worktrees/<slug>` (current) or `.pi/worktrees/<slug>`
	// (legacy). Restart recovery must keep accepting the legacy shape until those
	// trees are reaped, or a pre-standard tree silently loses its recreate path.
	// The container is the immediate parent in both, so its name is the whole test.
	// Same predicate as the placement ladder and repoRootFor — imported, not
	// re-implemented, so the three cannot drift apart again.
	// Two accepted shapes: a tree directly inside a worktrees container, or a tree
	// inside a CLAIMED fallback dir (`~/.pi/agent/worktrees/<repo>/<slug>`, where the
	// parent is `<repo>` and carries the ownership marker). The marker is what makes
	// the second shape identifiable, since no name rule can interpret `<repo>`.
	const inContainer = isWorktreesLikeDir(nodePath.basename(parentDir));
	const inClaimedFallback = rootFromOwnershipMarker(taskPath) !== null;
	if (!inContainer && !inClaimedFallback) return { recreated: false };
	const slug = dirName;
	const slugValid = slug.split("+").every((seg) => validateWorktreeSlug(seg) === undefined);
	if (!slugValid && !slug.startsWith("ephemeral-pending-")) {
		return { recreated: false, error: `removed dir has no recoverable worktree slug: ${taskPath} (re-dispatch instead of restart)` };
	}
	const repoRoot = repoRootFor(taskPath);
	const created = await createEphemeralTree(git, repoRoot, slug, taskPath);
	if (!created.ok) return { recreated: false, error: created.error };
	try {
		// Resolved HERE, not as a default parameter: a default is evaluated before the
		// body, so it would build the registry on early-return paths too and place a
		// `bgTasksTmpDir()` throw outside this catch — where it escaped the function
		// instead of becoming a refusal.
		const store = registry ?? fileWorktreeRegistry(bgTasksTmpDir());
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
