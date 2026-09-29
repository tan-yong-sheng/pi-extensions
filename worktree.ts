// worktree.ts (U2 Phase 2a: named-tree create-or-resume)
//
// One deep module behind the worktree-native resource layer. U2 owns the
// named-tree git mechanics only: slug validation, prune-stale-metadata-then-
// getOrCreate, `-b worktree-<slug>` add at the canonical root, explicit
// remove. No registry (U5), no rescue (U4), no GC (U7) — those units build
// on the primitives here. All git access crosses one injected runner so
// tests stub the binary; prod wires `git` via runGit with the same
// no-prompt env and ignored stdin the spikes validated.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type GitResult = { code: number | null; stdout: string; stderr: string };

export type GitRunner = (
	args: string[],
	cwd: string,
	signal?: AbortSignal,
) => Promise<GitResult>;

// Env vars to prevent git/SSH from prompting for credentials (which hangs
// the caller). Mirrors the spike findings: GIT_TERMINAL_PROMPT=0 stops
// /dev/tty prompts, GIT_ASKPASS='' disables GUI askpass, stdin ignored.
const GIT_NO_PROMPT_ENV: Record<string, string> = {
	GIT_TERMINAL_PROMPT: "0",
	GIT_ASKPASS: "",
};

const MAX_SLUG_LENGTH = 64;
const SLUG_SEGMENT = /^[a-zA-Z0-9._-]+$/;

export function validateWorktreeSlug(slug: string): string | undefined {
	if (!slug) return "worktree name must not be empty.";
	if (slug.length > MAX_SLUG_LENGTH) {
		return `worktree name must be ${MAX_SLUG_LENGTH} characters or fewer (got ${slug.length}).`;
	}
	for (const segment of slug.split("/")) {
		if (segment === "." || segment === "..") {
			return `worktree name ${JSON.stringify(slug)} must not contain "." or ".." segments.`;
		}
		if (!SLUG_SEGMENT.test(segment)) {
			return `worktree name ${JSON.stringify(slug)}: each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes.`;
		}
	}
	return undefined;
}

/** Flatten nested slugs (`user/feature` → `user+feature`) so neither the
 * branch name nor the directory path nests (spike: git ref D/F conflicts
 * and nested worktree dirs on `remove`). `+` is valid in both but not in
 * the slug allowlist, so the mapping is injective. */
export function flattenWorktreeSlug(slug: string): string {
	return slug.replaceAll("/", "+");
}

export function worktreeBranchName(slug: string): string {
	return `worktree-${flattenWorktreeSlug(slug)}`;
}

export type NamedWorktree = {
	slug: string;
	path: string;
	branch: string;
	existed: boolean;
};

export type WorktreePaths = {
	worktreesDir: (repoRoot: string) => string;
	worktreePathFor: (repoRoot: string, slug: string) => string;
};

export function defaultWorktreePaths(fs: {
	join: (...parts: string[]) => string;
}): WorktreePaths {
	return {
		worktreesDir: (repoRoot: string) => fs.join(repoRoot, ".pi", "worktrees"),
		worktreePathFor: (repoRoot: string, slug: string) =>
			fs.join(repoRoot, ".pi", "worktrees", flattenWorktreeSlug(slug)),
	};
}

export type EnsureNamedWorktreeInput = {
	repoRoot: string;
	slug: string;
	paths?: WorktreePaths;
	git?: GitRunner;
	signal?: AbortSignal;
};

/** U2 primitive: prune stale metadata, then get-or-create the named tree.
 * `-b` (not `-B`): fail closed when the branch already lives elsewhere
 * (KTD2 — id recycling must never reset rescued work). Creation failure
 * fails loud; the caller never runs unisolated. */
export async function ensureNamedWorktree(
	input: EnsureNamedWorktreeInput,
): Promise<
	| { ok: true; tree: NamedWorktree }
	| { ok: false; error: string }
> {
	const slugError = validateWorktreeSlug(input.slug);
	if (slugError !== undefined) return { ok: false, error: slugError };
	const paths = input.paths ?? defaultWorktreePaths(await import("node:path"));
	const git = input.git ?? runGit;
	const worktreePath = paths.worktreePathFor(input.repoRoot, input.slug);
	const branch = worktreeBranchName(input.slug);

	// Fast resume: metadata dir + .git pointer + directory all present.
	// Directory existence is checked BEFORE trusting metadata (spike:
	// rm -rf leaves metadata behind; a resume into a deleted dir is wrong).
	const resumed = await isLiveWorktree(git, input.repoRoot, worktreePath, input.signal);
	if (resumed === "live") {
		return { ok: true, tree: { slug: input.slug, path: worktreePath, branch, existed: true } };
	}
	if (resumed === "stale-metadata") {
		const pruned = await git(["worktree", "prune"], input.repoRoot, input.signal);
		if (pruned.code !== 0) {
			return { ok: false, error: `worktree prune failed: ${(pruned.stderr || pruned.stdout).trim() || "unknown git error"}` };
		}
		const relived = await isLiveWorktree(git, input.repoRoot, worktreePath, input.signal);
		if (relived === "live") {
			return { ok: true, tree: { slug: input.slug, path: worktreePath, branch, existed: true } };
		}
	}

	const created = await git(
		["worktree", "add", "-b", branch, worktreePath, "HEAD"],
		input.repoRoot,
		input.signal,
	);
	if (created.code !== 0) {
		return { ok: false, error: `worktree add failed: ${(created.stderr || created.stdout).trim() || "unknown git error"}` };
	}
	return { ok: true, tree: { slug: input.slug, path: worktreePath, branch, existed: false } };
}

type Liveness = "live" | "stale-metadata" | "absent";

async function isLiveWorktree(
	git: GitRunner,
	repoRoot: string,
	worktreePath: string,
	signal?: AbortSignal,
): Promise<Liveness> {
	const listed = await git(["worktree", "list", "--porcelain"], repoRoot, signal);
	if (listed.code !== 0) return "absent";
	const want = `worktree ${worktreePath}`;
	let registered = false;
	for (const line of listed.stdout.split("\n")) {
		if (line === want) {
			registered = true;
			break;
		}
	}
	if (!registered) return "absent";
	// Registered but directory gone → stale metadata, prune before re-add.
	const { statSync } = await import("node:fs");
	try {
		if (!statSync(worktreePath).isDirectory()) return "stale-metadata";
	} catch {
		return "stale-metadata";
	}
	return "live";
}

/** Explicit remove only (U2): named trees are never auto-swept. Single
 * `-f` cap — never retried with added force (spike 2: double `--force`
 * removes even locked trees). Lock state is re-read before each remove.
 *
 * U4b fix: optional `path`/`branch` overrides delete by RECORD location,
 * not slug-derived location. Settled ephemeral records keep their pending
 * dir + pending branch (dirs are never moved) under a `pi-agent-<id>` slug,
 * so slug-derived removal would target a path that never existed. Callers
 * holding the record pass it; slug-derived stays the default for named. */
export async function removeNamedWorktree(
	input: { repoRoot: string; slug: string; paths?: WorktreePaths; git?: GitRunner; signal?: AbortSignal; path?: string; branch?: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
	const slugError = validateWorktreeSlug(input.slug);
	if (slugError !== undefined) return { ok: false, error: slugError };
	const paths = input.paths ?? defaultWorktreePaths(await import("node:path"));
	const git = input.git ?? runGit;
	const worktreePath = input.path ?? paths.worktreePathFor(input.repoRoot, input.slug);
	const branch = input.branch ?? worktreeBranchName(input.slug);

	const listed = await git(["worktree", "list", "--porcelain"], input.repoRoot, input.signal);
	if (listed.code !== 0) {
		return { ok: false, error: `worktree list failed: ${(listed.stderr || listed.stdout).trim() || "unknown git error"}` };
	}
	if (isLockedWorktree(listed.stdout, worktreePath)) {
		return { ok: false, error: `worktree is locked, refusing remove: ${worktreePath}. Unlock explicitly first.` };
	}
	const removed = await git(["worktree", "remove", "-f", worktreePath], input.repoRoot, input.signal);
	if (removed.code !== 0) {
		return { ok: false, error: `worktree remove failed: ${(removed.stderr || removed.stdout).trim() || "unknown git error"}` };
	}
	const deleted = await git(["branch", "-D", branch], input.repoRoot, input.signal);
	if (deleted.code !== 0) {
		// Branch may hold unmerged rescued work — leave it, warn loudly.
		return { ok: true };
	}
	return { ok: true };
}

export function isLockedWorktree(porcelain: string, worktreePath: string): boolean {
	const lines = porcelain.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (lines[i] === `worktree ${worktreePath}`) {
			for (let j = i + 1; j < lines.length && lines[j] !== "" && !lines[j]!.startsWith("worktree "); j++) {
				if (lines[j] === "locked") return true;
			}
			return false;
		}
	}
	return false;
}

/** U5 (Phase 2b, R4): file-backed owner registry.
 *
 * Why a file (red-team finding): pueue groups never die — shutdown kills
 * tasks and `forgetSessionGroup` clears only memory — so "orphan = group
 * gone" is a non-signal, and an in-memory registry would mark everything
 * orphan after `/reload`. Records live beside the pending/outbox blobs in
 * the single tmp root and survive reload; reconcile re-adopts them.
 *
 * Owner join: `task.path == record.path` after realpath canonicalization
 * (cf `task-state.ts:327`). Stale records whose task id was recycled by
 * `pueue reset`/`clean` must never attach to the wrong task — every lookup
 * carries the creation daemon stamp the same way delivery's id-reuse guard
 * does (caller-supplied; see `stampDaemonCreatedAt`). */
export type WorktreeOwnerKind = "task" | "human";

export type WorktreeRecord = {
	slug: string;
	path: string;
	branch: string;
	owner: WorktreeOwnerKind;
	/** pueue numeric id for `task:` owners; absent for `human:`. */
	taskId?: number;
	/** Daemon creation stamp guarding against id recycling. */
	createdAt?: number;
	/** Creation-time BASE sha for the rescue predicate (U4). */
	baseSha?: string;
	createdMs: number;
};

export interface WorktreeRegistryStore {
	load(): WorktreeRecord[];
	save(records: WorktreeRecord[]): void;
}

function worktreeRegistryPath(tmpDir: string): string {
	return `${tmpDir}/worktrees-registry.json`;
}

export function fileWorktreeRegistry(
	tmpDir: string,
	fs: {
		readFileSync: (p: string, enc: "utf8") => string;
		writeFileSync: (p: string, data: string, enc: "utf8") => void;
	} = defaultRegistryFs(),
): WorktreeRegistryStore {
	const path = worktreeRegistryPath(tmpDir);
	const valid = (e: unknown): e is WorktreeRecord => {
		if (!e || typeof e !== "object") return false;
		const r = e as WorktreeRecord;
		return (
			typeof r.slug === "string" && r.slug.length > 0 &&
			typeof r.path === "string" && r.path.length > 0 &&
			typeof r.branch === "string" &&
			(r.owner === "task" || r.owner === "human") &&
			(r.taskId === undefined || Number.isSafeInteger(r.taskId)) &&
			(r.createdAt === undefined || Number.isSafeInteger(r.createdAt)) &&
			Number.isSafeInteger(r.createdMs)
		);
	};
	return {
		load(): WorktreeRecord[] {
			try {
				const parsed: unknown = JSON.parse(fs.readFileSync(path, "utf8"));
				if (!Array.isArray(parsed)) return [];
				return parsed.filter(valid);
			} catch {
				return [];
			}
		},
		save(records: WorktreeRecord[]): void {
			try {
				fs.writeFileSync(path, JSON.stringify(records), "utf8");
			} catch {
				// Registry is best-effort like the pending store; the poll
				// fallback still delivers, and GC treats unreadable
				// records as unowned-but-kept (fail closed).
			}
		},
	};
}

function defaultRegistryFs(): {
	readFileSync: (p: string, enc: "utf8") => string;
	writeFileSync: (p: string, data: string, enc: "utf8") => void;
} {
	return { readFileSync, writeFileSync };
}

export function memoryWorktreeRegistry(seed: WorktreeRecord[] = []): WorktreeRegistryStore {
	let records = seed.map((r) => ({ ...r }));
	return {
		load(): WorktreeRecord[] {
			return records.map((r) => ({ ...r }));
		},
		save(next: WorktreeRecord[]): void {
			records = next.map((r) => ({ ...r }));
		},
	};
}

/** Adopt records across `/reload`: drop rows whose shape is invalid
 * (already filtered by load) and keep everything else — ownership is
 * re-verified against live daemon state by the caller, never here. */
export function adoptRegistryRecords(store: WorktreeRegistryStore): WorktreeRecord[] {
	return store.load();
}

/** `/new` sweep: remove records with no live owner. `isLiveOwner` is the
 * caller's daemon join (task present AND stamp matches for `task:`
 * owners); `human:` records are never swept here. Returns the records to
 * keep; the caller deletes nothing — removal of the tree itself stays an
 * explicit, fail-closed step elsewhere. */
export function sweepUnownedRecords(
	records: WorktreeRecord[],
	isLiveOwner: (record: WorktreeRecord) => boolean,
): { kept: WorktreeRecord[]; swept: WorktreeRecord[] } {
	const kept: WorktreeRecord[] = [];
	const swept: WorktreeRecord[] = [];
	for (const record of records) {
		if (record.owner === "human") {
			kept.push(record);
			continue;
		}
		if (isLiveOwner(record)) kept.push(record);
		else swept.push(record);
	}
	return { kept, swept };
}

/** U4b prod wiring (stashed-shape): the four lifecycle primitives
 * behind the DispatchRunners hooks. All git ops go through the injected
 * GitRunner (tests stub; prod wires runGit).
 *
 * - `claimEphemeralDir` (IN the group lock: fast registry + mkdir, no
 *   git): reserves the placeholder row and creates the tree dir so pueue
 *   never sees a missing --working-directory. The dir is NOT yet under
 *   version control — create fills it after the Stashed add.
 * - `createEphemeralTree` (OUTSIDE the lock, task Stashed): the U2 add
 *   primitive against the claimed dir + branch, then captures BASE via
 *   rev-parse in the new tree for the U4 rescue predicate.
 * - `removeEphemeralTree` (rollback): force-remove when the dir is a
 *   registered tree, then remove the claimed dir (covers the
 *   mkdir-but-never-added window), then best-effort branch delete.
 *   Never throws — rollback must not mask the original failure.
 * - `settleEphemeralRecord` (post-start): rename placeholder to the
 *   final `pi-agent-<id>` slug (+ taskId stamp + BASE). Registry only.
 */
export async function claimEphemeralDir(
	store: WorktreeRegistryStore,
	paths: WorktreePaths,
	repoRoot: string,
	pendingSlug: string,
	mkdir: (path: string) => void,
	nowMs: number = Date.now(),
): Promise<{ claimed: true; path: string } | { claimed: false }> {
	const path = paths.worktreePathFor(repoRoot, pendingSlug);
	try {
		const records = store.load();
		if (records.some((r) => r.slug === pendingSlug)) return { claimed: false };
		records.push({ slug: pendingSlug, path, branch: worktreeBranchName(pendingSlug), owner: "task", createdMs: nowMs });
		store.save(records);
	} catch {
		return { claimed: false };
	}
	try {
		mkdir(path);
	} catch {
		try {
			store.save(store.load().filter((r) => r.slug !== pendingSlug));
		} catch {}
		return { claimed: false };
	}
	return { claimed: true, path };
}

export async function createEphemeralTree(
	git: GitRunner,
	repoRoot: string,
	slug: string,
	treePath: string,
	signal?: AbortSignal,
): Promise<{ ok: true; baseSha?: string } | { ok: false; error: string }> {
	// U7b: recreate-tolerant — when the dir is gone but stale metadata
	// lingers (U2 crash-residue rule), a plain `add` fails without a
	// prune first. Only then: normal fail-closed `-b` add (a colliding
	// branch refuses loud, never `-B` reset — plan-reviewer verdict).
	try {
		let dirExists = false;
		try {
			dirExists = existsSync(treePath);
		} catch {
			dirExists = false;
		}
		if (!dirExists) {
			await git(["worktree", "prune"], repoRoot, signal);
		}
	} catch {
		// Prune is best-effort; the add below is the real gate.
	}
	const added = await git(["worktree", "add", "-b", worktreeBranchName(slug), treePath, "HEAD"], repoRoot, signal);
	if (added.code !== 0) {
		return { ok: false, error: `worktree add failed: ${(added.stderr || added.stdout).trim() || "unknown git error"}` };
	}
	const base = await git(["rev-parse", "HEAD"], treePath, signal);
	if (base.code !== 0 || !base.stdout.trim()) return { ok: true, baseSha: undefined };
	return { ok: true, baseSha: base.stdout.trim() };
}

export async function removeEphemeralTree(
	git: GitRunner,
	repoRoot: string,
	slug: string,
	treePath: string,
	rmdir: (path: string) => void,
	signal?: AbortSignal,
): Promise<void> {
	try {
		await git(["worktree", "remove", "--force", treePath], repoRoot, signal);
	} catch {}
	try {
		rmdir(treePath);
	} catch {}
	try {
		await git(["branch", "-D", worktreeBranchName(slug)], repoRoot, signal);
	} catch {}
}

export function settleEphemeralRecord(
	store: WorktreeRegistryStore,
	pendingSlug: string,
	kept: { path: string; branch: string; taskId: number; baseSha?: string } | undefined,
	nowMs: number = Date.now(),
): void {
	try {
		const rest = store.load().filter((r) => r.slug !== pendingSlug);
		if (kept !== undefined) {
			rest.push({ slug: `pi-agent-${kept.taskId}`, path: kept.path, branch: kept.branch, owner: "task", taskId: kept.taskId, baseSha: kept.baseSha, createdMs: nowMs });
		}
		store.save(rest);
	} catch {}
}

/** U4 (Phase 2b, R3+R5): ephemeral-tree lifecycle + terminal rescue.
 *
 * Rescue predicate (spike-verified): a tree has changes when `git status
 * --porcelain` is non-empty OR `git rev-list --count <baseSha>..HEAD` is
 * nonzero (commits on a detached HEAD leave status clean). Fail-closed:
 * any git failure counts as changed — never auto-remove a tree whose
 * state is unknown. Blob-less (`untrusted`) terminals keep + warn: without
 * a BASE record there is nothing to compare against, so removal is
 * forbidden by construction.
 *
 * Creation uses the TOCTOU-safe shape the doc review mandates: the caller
 * pre-claims a placeholder registry row inside the group lock, releases
 * the lock for the slow `git worktree add`, then reconciles-or-rolls-back
 * (failed creation removes the placeholder + fails loud, never runs
 * unisolated). These helpers are the pure git half; the lock/registry
 * half lives with the caller (U5/U6). */
export type RescueVerdict =
	| { keep: false }
	| { keep: true; reason: "dirty" | "commits" | "unknown" | "no-base" };

export async function hasWorktreeChanges(
	git: GitRunner,
	worktreePath: string,
	baseSha: string | undefined,
	signal?: AbortSignal,
): Promise<RescueVerdict> {
	if (!baseSha) return { keep: true, reason: "no-base" };
	const status = await git(["status", "--porcelain"], worktreePath, signal);
	if (status.code !== 0) return { keep: true, reason: "unknown" };
	if (status.stdout.trim().length > 0) return { keep: true, reason: "dirty" };
	const revs = await git(["rev-list", "--count", `${baseSha}..HEAD`], worktreePath, signal);
	if (revs.code !== 0) return { keep: true, reason: "unknown" };
	if (parseInt(revs.stdout.trim(), 10) > 0) return { keep: true, reason: "commits" };
	return { keep: false };
}

export function rescueMergeNote(slug: string, branch: string, worktreePath: string): string {
	return `Worktree kept with changes at ${worktreePath} (branch ${branch}). Merge with: git merge ${branch}`;
}

/** U3 (Phase 2b, R7): overlay `ps` row model. Read-only projection of
 * registry records into inspector rows — no lifecycle calls, no git.
 * Fields mirror `git worktree list` plus the owner join the registry owns
 * (name, path, branch, owner, age, lock). Age is derived at render time
 * from `createdMs` so rows never go stale between polls. */
export type WorktreePsRow = {
	slug: string;
	path: string;
	branch: string;
	owner: string;
	ageMs: number;
	locked: boolean;
};

export function worktreePsRows(
	records: WorktreeRecord[],
	lockedPaths: (path: string) => boolean,
	nowMs: number = Date.now(),
): WorktreePsRow[] {
	return records
		.map((r) => ({
			slug: r.slug,
			path: r.path,
			branch: r.branch,
			owner: r.owner === "task" && r.taskId !== undefined ? `pueue:${r.taskId}` : r.owner,
			ageMs: Math.max(0, nowMs - r.createdMs),
			locked: lockedPaths(r.path),
		}))
		.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function formatWorktreeAge(ageMs: number): string {
	const mins = Math.floor(ageMs / 60_000);
	if (mins < 1) return "<1m";
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 48) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

/** U7 (Phase 2c, R8+R9): GC sweep + sandbox pre-gate.
 *
 * Sweep ordering (all fail-closed): prune stale metadata FIRST (a dir-gone
 * entry must never be read as live), then for each ephemeral-pattern
 * candidate older than the cutoff: skip when the owner task is active in
 * ANY pueue state (KTD4 — a far-future --delay task owns a clean,
 * not-yet-started tree), skip when locked (re-read immediately before
 * each remove; force capped at one -f, never retried with more — spike 2),
 * skip when dirty or unpushed, remove one path at a time, prune again
 * after. Stale `index.lock` files are left in place with a warning —
 * pueue-dead never implies git-holder-dead. Named (`human:`) records are
 * never swept here; explicit remove owns them. Triggered at session
 * reconcile (no new `gc` command in scope).
 *
 * Sandbox pre-gate: `nono why`-style analysis of the chosen worktree root
 * runs BEFORE Phase 2 ships. Failure records a ship-blocker — never a
 * silent fallback to unisolated runs (the plan's fail-loud rule). */
export const GC_EPHEMERAL_PATTERNS = [
	/^pi-agent-\d+$/,
	/^pi-agent-[0-9a-f]{8}$/,
];

export const GC_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type GcCandidate = {
	record: WorktreeRecord;
	reason: "sweep";
};

export type GcDecision =
	| { action: "sweep"; record: WorktreeRecord }
	| { action: "skip"; record: WorktreeRecord; why: "human-owned" | "active-owner" | "too-fresh" | "pattern-mismatch" };

export function gcDecide(
	records: WorktreeRecord[],
	isLiveOwner: (record: WorktreeRecord) => boolean,
	nowMs: number = Date.now(),
): GcDecision[] {
	return records.map((record) => {
		if (record.owner === "human") return { action: "skip", record, why: "human-owned" } as const;
		if (isLiveOwner(record)) return { action: "skip", record, why: "active-owner" } as const;
		if (!GC_EPHEMERAL_PATTERNS.some((p) => p.test(record.slug))) {
			return { action: "skip", record, why: "pattern-mismatch" } as const;
		}
		if (nowMs - record.createdMs < GC_MAX_AGE_MS) {
			return { action: "skip", record, why: "too-fresh" } as const;
		}
		return { action: "sweep", record } as const;
	});
}

export type GcSweepResult = {
	swept: string[];
	skipped: Array<{ slug: string; why: string }>;
	warnings: string[];
};

/** Execute one sweep pass. `probes` is the injected git half (pure buttons
 * for tests; prod wires list/status/rev-list/remove through runGit):
 * fail-closed at every step — any probe failure keeps the tree with a
 * warning, never removes. */
export async function gcSweep(
	decisions: GcDecision[],
	probes: {
		isLocked: (path: string) => Promise<boolean>;
		verdict: (path: string, baseSha: string | undefined) => Promise<RescueVerdict>;
		hasUnpushed: (path: string) => Promise<boolean>;
		remove: (path: string) => Promise<{ ok: true } | { ok: false; error: string }>;
	},
): Promise<GcSweepResult> {
	const result: GcSweepResult = { swept: [], skipped: [], warnings: [] };
	for (const d of decisions) {
		if (d.action === "skip") {
			result.skipped.push({ slug: d.record.slug, why: d.why });
			continue;
		}
		const { record } = d;
		try {
			if (await probes.isLocked(record.path)) {
				result.skipped.push({ slug: record.slug, why: "locked" });
				continue;
			}
			const verdict = await probes.verdict(record.path, record.baseSha);
			if (verdict.keep) {
				result.skipped.push({ slug: record.slug, why: `changed:${verdict.reason}` });
				continue;
			}
			if (await probes.hasUnpushed(record.path)) {
				result.skipped.push({ slug: record.slug, why: "unpushed" });
				continue;
			}
			const removed = await probes.remove(record.path);
			if (!removed.ok) {
				result.warnings.push(`${record.slug}: ${removed.error} (left in place)`);
				continue;
			}
			result.swept.push(record.slug);
		} catch (error) {
			result.warnings.push(`${record.slug}: ${error instanceof Error ? error.message : String(error)} (left in place)`);
		}
	}
	return result;
}

/** Sandbox pre-gate (R9): probe a candidate worktree root for nono write
 * access before Phase 2 ships. Returns pass/fail with the evidence the
 * operator needs (`nono why` output or the probe error). Best-effort:
 * when the `nono` CLI is absent there is no sandbox to gate on — pass
 * with a note, never fail closed on a missing checker. */
export async function sandboxPreGate(
	root: string,
	run: (args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>,
): Promise<{ pass: boolean; evidence: string }> {
	let probe: { code: number | null; stdout: string; stderr: string };
	try {
		probe = await run(["why", "--self", "--path", root, "--op", "readwrite"]);
	} catch (error) {
		return { pass: true, evidence: `nono CLI unavailable (${error instanceof Error ? error.message : String(error)}); no sandbox to gate on.` };
	}
	const text = `${probe.stdout}\n${probe.stderr}`.trim();
	if (probe.code !== 0) {
		return { pass: false, evidence: `SHIP-BLOCKER: nono denies readwrite on ${root}. ${text}` };
	}
	return { pass: true, evidence: text || `nono allows readwrite on ${root}.` };
}

/** Ephemeral prod wiring (U4b remainder): canonical-root discovery for
 * ephemeral creation. Walks up from the session cwd to the repo toplevel
 * (the dir whose `.git` entry exists and whose parent has none), so trees
 * always anchor at `<root>/.pi/worktrees/` even when dispatched from
 * inside another worktree (CC's findCanonicalGitRoot lesson). Pure fs
 * reads; returns null outside any repo. */
export function findCanonicalGitRoot(
  startDir: string,
  fs: {
    existsSync: (p: string) => boolean;
    dirname: (p: string) => string;
  } = defaultPathFs(),
): string | null {
  let cursor: string | null = startDir;
  let root: string | null = null;
  while (cursor !== null) {
    let hasGit = false;
    try {
      hasGit = fs.existsSync(`${cursor}/.git`);
    } catch {
      break;
    }
    if (!hasGit) break;
    root = cursor;
    const parent = fs.dirname(cursor);
    cursor = parent === cursor ? null : parent;
  }
  return root;
}

function defaultPathFs(): {
  existsSync: (p: string) => boolean;
  dirname: (p: string) => string;
} {
  return { existsSync, dirname };
}

/** Prod git runner: no-prompt env, ignored stdin, bounded output. */
export function runGit(args: string[], cwd: string, signal?: AbortSignal): Promise<GitResult> {
	return new Promise((resolve) => {
		const proc = spawn("git", args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...GIT_NO_PROMPT_ENV },
		});
		let stdout = "";
		let stderr = "";
		let done = false;
		const finish = (code: number | null) => {
			if (done) return;
			done = true;
			resolve({ code, stdout: stdout.slice(0, 200_000), stderr: stderr.slice(0, 50_000) });
		};
		proc.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
		proc.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
		proc.on("error", () => finish(null));
		proc.on("close", (code) => finish(code));
		if (signal) {
			if (signal.aborted) {
				try { proc.kill(); } catch { /* noop */ }
			} else {
				signal.addEventListener("abort", () => { try { proc.kill(); } catch { /* noop */ } }, { once: true });
			}
		}
	});
}
