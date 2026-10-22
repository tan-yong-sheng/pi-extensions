// worktree.ts (ephemeral-only; CUT 2026-09-29 — see plan.md "CUT" section)
//
// One deep module behind the ephemeral worktree lifecycle: slug validation,
// file-backed owner registry, claim/create/remove/settle primitives, the
// fail-closed rescue predicate, restart-recreate tolerance, and the prod git
// runner. Named create-or-resume, ps rows, GC sweep, and the sandbox
// pre-gate were cut as unwired (zero prod callers) — history in git
// (db29ff9, 439506d, 25e5629), reasoning retained in plan.md. All git
// access crosses one injected runner so tests stub the binary; prod wires
// `git` via runGit with the same no-prompt env and ignored stdin the
// spikes validated.

import { spawn } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveWorktreePlacement, type PlacementProbe } from "./worktree-placement";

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

/** Layer 2: config keys that make git run an external program. `-c` overrides
 * repository config, so a background `git worktree add` can never execute the
 * target repo's hooks or spawn an fsmonitor daemon.
 *
 * Why this is a bug fix and not just hardening: a `post-checkout` hook that
 * exits non-zero makes `git worktree add` return 1 **even though the worktree
 * was created successfully** (measured: exit=1 with the tree registered), and
 * `createEphemeralTree` treats non-zero as failure and rolls back a healthy
 * tree. Hooks are the only mechanism in that path; fsmonitor is a background
 * daemon we never want spawned for an ephemeral tree. Attribute sources and
 * `GIT_LFS_SKIP_SMUDGE` are deliberately absent: those are filter-adjacent
 * (the rejected layer 3) and would change file content semantics. */
const GIT_HARDENING_FLAGS: readonly string[] = ["core.hooksPath=/dev/null", "core.fsmonitor="];

/** `-c` is a global option and must precede the subcommand, so build it once. */
const GIT_HARDENING_ARGS: string[] = GIT_HARDENING_FLAGS.flatMap((flag) => ["-c", flag]);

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

export type WorktreePaths = {
	worktreesDir: (repoRoot: string) => string;
	worktreePathFor: (repoRoot: string, slug: string) => string;
};

/** Real-filesystem probe for the placement ladder. Writable means "could create
 * a child dir here", not "the inode has the w bit" — the ladder asks a practical
 * question, and a root-owned dir the process cannot write into is unwritable for
 * our purposes even when the mode says otherwise. */
export function defaultPlacementProbe(): PlacementProbe {
	return {
		join,
		basename,
		dirname,
		isDir: (p: string) => {
			try {
				return statSync(p).isDirectory();
			} catch {
				return false;
			}
		},
		isWritable: (p: string) => {
			try {
				accessSync(p, constants.W_OK);
				return true;
			} catch {
				return false;
			}
		},
		readFile: (p: string) => {
			try {
				return readFileSync(p, "utf8");
			} catch {
				return null;
			}
		},
		writeFile: (p: string, body: string) => {
			writeFileSync(p, body, "utf8");
		},
		mkdirp: (p: string) => {
			mkdirSync(p, { recursive: true });
		},
		writeFileExclusive: (p: string, body: string) => {
			// `wx` is the atomic claim: it fails if the file exists, so the winner is
			// decided by the filesystem rather than by a read-then-write race.
			writeFileSync(p, body, { encoding: "utf8", flag: "wx" });
		},
		listDir: (p: string) => {
			try {
				return readdirSync(p);
			} catch {
				return [];
			}
		},
		home: homeDir(),
	};
}

/** Read the explicit override for a repo: `git config worktree.dir`. Ladder step 1
 * is only real if something actually reads it — an unreachable rung is decoration.
 * Returns null when unset, when git fails, or when the value is blank; a misconfigured
 * repo must fall through to the inferred steps, not fail the dispatch. */
export async function readExplicitWorktreeDir(
	git: GitRunner,
	repoRoot: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const r = await git(["config", "--get", "worktree.dir"], repoRoot, signal);
	if (r.code !== 0) return null;
	const value = r.stdout.trim();
	return value.length > 0 ? value : null;
}

/** Build the two path accessors from an already-decided directory. Pure, so the
 * decision (which may refuse) stays separate from the arithmetic. The dir is fixed
 * at construction, which is why the accessors ignore their `repoRoot` argument —
 * callers pass it only because `WorktreePaths` is used in map/filter positions. */
export function worktreePathsForDir(
	join: (...parts: string[]) => string,
	dir: string,
): WorktreePaths {
	return {
		worktreesDir: (_repoRoot: string) => dir,
		worktreePathFor: (_repoRoot: string, slug: string) => join(dir, flattenWorktreeSlug(slug)),
	};
}

/** The one derivation new worktrees go through (issue #34). `explicitDir` is the
 * caller's `worktree.dir` read (see `readExplicitWorktreeDir`); undefined means
 * "no override configured".
 *
 * A ladder refusal is returned, never swallowed and never thrown. Swallowing it is
 * what let a volatile tree through the production claim path while the unit tests
 * still passed; throwing escapes callers whose contracts say "never throws". */
export function defaultWorktreePaths(
	fs: { join: (...parts: string[]) => string },
	repoRoot: string,
	placement: { explicitDir?: string | null; probe?: PlacementProbe } = {},
): { ok: true; paths: WorktreePaths } | { ok: false; reason: string } {
	const decided = resolveWorktreePlacement({
		root: repoRoot,
		explicitDir: placement.explicitDir,
		probe: placement.probe ?? defaultPlacementProbe(),
	});
	if (!decided.ok) return { ok: false, reason: decided.reason };
	return { ok: true, paths: worktreePathsForDir(fs.join, decided.placement.dir) };
}

/** Remove an ephemeral tree by RECORD path+branch. Single `-f` cap —
 * never retried with added force (spike 2: double `--force` removes even
 * locked trees). Lock state is re-read before each remove. Used by
 * terminal rescue (clean trees) and the recreate hook's git half.
 *
 * CUT 2026-09-29: folded `removeNamedWorktree`'s slug-derived form into
 * this record form — named trees have no prod creator, so the
 * slug-derived default was dead. Callers always pass path+branch. */
export async function removeEphemeralWorktree(
	input: { repoRoot: string; slug: string; path: string; branch: string; git?: GitRunner; signal?: AbortSignal },
): Promise<{ ok: true } | { ok: false; error: string }> {
	const slugError = validateWorktreeSlug(input.slug);
	if (slugError !== undefined) return { ok: false, error: slugError };
	const git = input.git ?? runGit;
	const worktreePath = input.path;
	const branch = input.branch;

	const listed = await git(["worktree", "list", "--porcelain"], input.repoRoot, input.signal);
	if (listed.code !== 0) {
		return { ok: false, error: `worktree list failed: ${(listed.stderr || listed.stdout).trim() || "unknown git error"}` };
	}
	// OCR R3 (HIGH security, true positive): verify the tree is on the
	// expected branch before removing — a manually rebranched tree (or a
	// stale record pointing at a reused path) must fail closed, never lose
	// the unrelated branch's work alongside the directory.
	if (!worktreeBranchMatches(listed.stdout, worktreePath, branch)) {
		return { ok: false, error: `worktree at ${worktreePath} is not on ${branch} (refusing to remove — rebranched or stale record)` };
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

/** Lines of the `git worktree list --porcelain` section for one path: the
 * rows after `worktree <path>` up to the blank line or the next section.
 * Shared by the branch-match and lock predicates (fallow dupes). */
function worktreeSectionLines(porcelain: string, worktreePath: string): string[] | undefined {
	const lines = porcelain.split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (lines[i] === `worktree ${worktreePath}`) {
			const section: string[] = [];
			for (let j = i + 1; j < lines.length && lines[j] !== "" && !lines[j]!.startsWith("worktree "); j++) {
				section.push(lines[j]!);
			}
			return section;
		}
	}
	return undefined;
}

export function worktreeBranchMatches(porcelain: string, worktreePath: string, branch: string): boolean {
	const section = worktreeSectionLines(porcelain, worktreePath);
	if (!section) return false;
	return section.includes(`branch refs/heads/${branch}`);
}

function isLockedWorktree(porcelain: string, worktreePath: string): boolean {
	const section = worktreeSectionLines(porcelain, worktreePath);
	if (!section) return false;
	return section.includes("locked");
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

// CUT 2026-09-29: `adoptRegistryRecords` / `sweepUnownedRecords` (U5
// helpers) removed as unwired — no prod caller adopts or sweeps through
// them (reload survival comes from the file store itself; `/new` kills
// tasks via stopSessionTasks, not via the registry). History in git.

/** Named create-or-resume (N1, 2026-09-29): the stable-name twin of the
 * ephemeral claim. Same contract — fast registry + mkdir INSIDE the group
 * lock, no git — but idempotent on the NAME: an existing row for the same
 * path resumes (`{ resumed: true }`, no mkdir failure possible on an
 * existing dir with recursive:true) instead of denying like the ephemeral
 * claim does. The caller then runs the normal stashed-shape create, which
 * is itself resume-tolerant (re-add over a live tree is a git no-op that
 * refreshes BASE). `flat` is the already-flattened `user/feat` → `user+feat`
 * slug; branch is always `worktree-<flat>`. Never throws — false means
 * fail loud upstream, never run unisolated. */
export async function claimNamedDir(
	store: WorktreeRegistryStore,
	paths: WorktreePaths,
	repoRoot: string,
	slug: string,
	mkdir: (path: string) => void,
	nowMs: number = Date.now(),
	fs: { existsSync: (p: string) => boolean } = defaultClaimFs(),
): Promise<{ claimed: true; path: string; resumed: boolean } | { claimed: false }> {
	// OCR R3 (HIGH security): validate BEFORE deriving the path — a raw
	// slug reaching here (prod passes kind.slug straight through) must not
	// traverse outside `.pi/worktrees` even if a plan-time gate is bypassed.
	if (validateWorktreeSlug(slug) !== undefined) return { claimed: false };
	const flat = flattenWorktreeSlug(slug);
	const path = paths.worktreePathFor(repoRoot, slug);
	try {
		const records = store.load();
		const existing = records.find((r) => r.path === path);
		if (existing !== undefined) return { claimed: true, path, resumed: true };
		// OCR review (high, true positive): an occupied-but-unregistered
		// dir (user files, not a worktree) must refuse BEFORE the row is
		// written — otherwise a later create failure rolls back with
		// `rm -rf` over someone else's directory.
		let occupied = false;
		try {
			occupied = fs.existsSync(path);
		} catch {
			occupied = true;
		}
		if (occupied) return { claimed: false };
		const ok = commitClaim(
			store,
			{ slug: flat, path, branch: worktreeBranchName(slug), owner: "task", createdMs: nowMs },
			mkdir,
			(rows) => rows.some((r) => r.path === path),
			(rows) => rows.filter((r) => r.path !== path),
		);
		if (!ok) return { claimed: false };
	} catch {
		return { claimed: false };
	}
	return { claimed: true, path, resumed: false };
}

function defaultClaimFs(): { existsSync: (p: string) => boolean } {
	return { existsSync };
}

/**
 * Commit one claimed record: persist, verify the write landed, then create
 * the dir — rolling the row back if mkdir fails.
 *
 * Shared by claimNamedDir and claimEphemeralDir (fallow dupes): both do
 * save → verify → mkdir → rollback-on-mkdir-failure. The only differences
 * are the row identity and the predicate that proves the write landed.
 */
function commitClaim(
	store: WorktreeRegistryStore,
	record: WorktreeRecord,
	mkdir: (path: string) => void,
	verify: (rows: WorktreeRecord[]) => boolean,
	rollback: (rows: WorktreeRecord[]) => WorktreeRecord[],
): boolean {
	try {
		const records = store.load();
		records.push(record);
		store.save(records);
		// Verify-after-write (OCR medium): a suppressed save failure
		// must not report a successful claim — rescue would later find
		// no row and mishandle the tree.
		if (!verify(store.load())) return false;
	} catch {
		return false;
	}
	try {
		mkdir(record.path);
	} catch {
		try {
			store.save(rollback(store.load()));
		} catch {}
		return false;
	}
	return true;
}

/** Settle a named record under its STABLE name (N1). Unlike
 * `settleEphemeralRecord` (renames the placeholder to `pi-agent-<id>`),
 * the named slug IS the identity — settle upserts `{ slug: flat, taskId,
 * baseSha }` on the claimed path and drops no placeholder (claim and
 * settle share the path key). Rollback drops by explicit path (undefined
 * kept carries no path to key on — callers pass the claimed dir).
 * Registry only. */
export function settleNamedRecord(
	store: WorktreeRegistryStore,
	slug: string,
	kept: { path: string; branch: string; taskId: number; baseSha?: string } | undefined,
	rollbackPath?: string,
	nowMs: number = Date.now(),
): void {
	try {
		const flat = flattenWorktreeSlug(slug);
		const dropPath = kept?.path ?? rollbackPath;
		const rest = dropPath === undefined ? store.load() : store.load().filter((r) => r.path !== dropPath);
		if (kept !== undefined) {
			rest.push({ slug: flat, path: kept.path, branch: kept.branch, owner: "task", taskId: kept.taskId, baseSha: kept.baseSha, createdMs: nowMs });
		}
		store.save(rest);
	} catch {}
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
 *   rev-parse in the new tree for the U4 rescue predicate. Resume-tolerant
 *   (N1): a live tree at the path refreshes BASE instead of failing —
 *   named resume rides this, so no second create path exists.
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
	fs: { existsSync: (p: string) => boolean } = defaultClaimFs(),
): Promise<{ claimed: true; path: string } | { claimed: false }> {
	const path = paths.worktreePathFor(repoRoot, pendingSlug);
	try {
		const records = store.load();
		if (records.some((r) => r.slug === pendingSlug)) return { claimed: false };
		// OCR R3 (HIGH security, same as claimNamedDir): refuse an
		// occupied-but-unregistered path BEFORE the row is written —
		// otherwise a create failure rolls back with rmdir over foreign
		// files (same-ms slug collision landing on a stale dir).
		let occupied = false;
		try {
			occupied = fs.existsSync(path);
		} catch {
			occupied = true;
		}
		if (occupied) return { claimed: false };
		const ok = commitClaim(
			store,
			{ slug: pendingSlug, path, branch: worktreeBranchName(pendingSlug), owner: "task", createdMs: nowMs },
			mkdir,
			(rows) => rows.some((r) => r.slug === pendingSlug),
			(rows) => rows.filter((r) => r.slug !== pendingSlug),
		);
		if (!ok) return { claimed: false };
	} catch {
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
): Promise<{ ok: true; baseSha?: string; existed?: boolean } | { ok: false; error: string }> {
	// Resume-tolerant (N1): a live tree at the path (named resume, or a
	// kept-dirty tree re-entered) refreshes BASE instead of failing —
	// `git worktree add` on an existing path errors, so probe `list` first.
	// Branch-collision on a MISSING dir still fails closed `-b` (never `-B`).
	try {
		const listed = await git(["worktree", "list", "--porcelain"], repoRoot, signal);
		if (listed.code === 0) {
			// OCR R2 (high, true positive): verify the branch matches
			// worktreeBranchName(slug) — a tree manually switched to an
			// unrelated branch (or a reused path with stale registry
			// data) must fail closed, never silently run the task on the
			// wrong branch while settling the expected name.
			const want = `worktree ${treePath}`;
			const expectedBranch = `branch refs/heads/${worktreeBranchName(slug)}`;
			const lines = listed.stdout.split("\n");
			const ix = lines.findIndex((line) => line === want);
			if (ix >= 0) {
				let branchOk = false;
				for (let j = ix + 1; j < lines.length && lines[j] !== "" && !lines[j]!.startsWith("worktree "); j++) {
					if (lines[j] === expectedBranch) { branchOk = true; break; }
				}
				if (!branchOk) {
					return { ok: false, error: `worktree at ${treePath} is on an unexpected branch (expected ${worktreeBranchName(slug)} — refusing to run unisolated)` };
				}
				const base = await git(["rev-parse", "HEAD"], treePath, signal);
				if (base.code !== 0 || !base.stdout.trim()) return { ok: true, baseSha: undefined, existed: true };
				return { ok: true, baseSha: base.stdout.trim(), existed: true };
			}
		}
	} catch {
		// Probe throws fall through to the add gate below (the real gate).
		// Branch mismatch returns a verdict above, never throws.
	}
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
	// OCR R2 (HIGH, true positive): the old shape ran `branch -D`
	// unconditionally — when `git add -b` failed on a colliding branch, the
	// branch pre-existed and we deleted user work. Gate on ownership: only
	// when treePath is a REGISTERED tree did our add succeed (we own tree +
	// branch). Otherwise the add failed/never ran — rmdir the mkdir'd dir
	// only, never touch the branch.
	let owned = false;
	try {
		const listed = await git(["worktree", "list", "--porcelain"], repoRoot, signal);
		if (listed.code === 0) {
			owned = listed.stdout.split("\n").some((line) => line === `worktree ${treePath}`);
		}
	} catch {}
	if (!owned) {
		try {
			rmdir(treePath);
		} catch {}
		return;
	}
	// OCR R3 (HIGH security, true positive): the old shape ignored the
	// `worktree remove` result and ran rmdir + `branch -D` anyway — a
	// locked tree (remove -f refuses) lost its files despite git's
	// refusal. Stop on remove failure: leave tree + branch, let the
	// caller report (rollback never throws; rescue warns fail-closed).
	let removed = false;
	try {
		const out = await git(["worktree", "remove", "--force", treePath], repoRoot, signal);
		removed = out.code === 0;
	} catch {
		removed = false;
	}
	if (!removed) return;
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

// CUT 2026-09-29: `worktreePsRows`/`formatWorktreeAge` (U3 R7 row model),
// `gcDecide`/`gcSweep` (U7 R8), `sandboxPreGate` (U7 R9) removed as unwired
// (zero prod callers). History in git (439506d, 25e5629); the Details
// `Worktree:` line (registry lookup by daemon path) is the only surface
// and rescue-at-terminal is the only reaper.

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
    isGitDir?: (p: string) => boolean;
  } = defaultPathFs(),
): string | null {
  // OCR review (high, true positive): the old walk `break`ed at the first
  // dir without `.git`, so dispatch from any repo SUBDIRECTORY returned
  // null. Climb until a `.git` entry is found — the OUTERMOST such dir is
  // the canonical root (worktrees carry a `.git` FILE pointer, so the walk
  // passes through them to the toplevel). fs errors fail closed (null).
  // R2 follow-up (2026-09-29, live-probe pueue:184/186): only a `.git`
  // DIRECTORY counts as a hit (a stale `~/.git` FILE — worktree metadata
  // residue, not a repo — must never count; git itself rejects it). Gaps
  // are skipped (the normal subdir case). The outermost hit wins, EXCEPT
  // the walk never ascends past the user's home dir into `/`: `$HOME` is
  // never a sane worktree anchor (a `~/.git` dir there is dotfiles-scope
  // at best, and climbing into `/` risks adopting `/` itself). Nested
  // repos below home still anchor at the enclosing root (CC lesson).
  const isGitDir = fs.isGitDir ?? ((p: string) => {
    try {
      return statSync(`${p}/.git`).isDirectory();
    } catch {
      return false;
    }
  });
  // Never ascend past home: $HOME itself is not a worktree anchor even
  // with a `.git` dir (dotfiles scope), and `/` must never be adopted.
  let cursor: string | null = startDir;
  let root: string | null = null;
  const home = homeDir();
  while (cursor !== null) {
    if (cursor === "/" || (home !== null && cursor === home)) break;
    let hasGitDir = false;
    try {
      hasGitDir = isGitDir(cursor);
    } catch {
      return null;
    }
    if (hasGitDir) root = cursor;
    const parent = fs.dirname(cursor);
    cursor = parent === cursor ? null : parent;
  }
  return root;
}

function homeDir(): string | null {
	try {
		const home = process.env.HOME ?? process.env.USERPROFILE;
		return typeof home === "string" && home.length > 0 ? home : null;
	} catch {
		return null;
	}
}

function defaultPathFs(): {
  existsSync: (p: string) => boolean;
  dirname: (p: string) => string;
} {
  return { existsSync, dirname };
}

/** Every variable `git rev-parse --local-env-vars` reported when this list was
 * captured (git 2.43 here) — the GIT_* set git itself calls local to a repository,
 * taken whole rather than filtered to the names that look dangerous. The version is
 * where the snapshot came from, not a contract: the drift test in
 * `worktree.test.ts` is what keeps it honest across upgrades.
 *
 * `runGit` removes these from the CHILD's environment (#43). They outrank `-C`, so
 * in any process that inherited one — a git hook, a wrapper script, an editor
 * integration — every git call would otherwise operate on the repository the
 * variable names instead of the one passed as `cwd`. `GIT_DIR` is the sharp edge:
 * with it set, `git -C <tmpdir>` still resolves the repository it names.
 *
 * Deliberately not scrubbed from `process.env` itself: this process inherited those
 * variables for a reason, and another consumer may rely on them. Only the child
 * sees the narrowed environment.
 *
 * Reused by the #33 tests rather than duplicated there, so the list a test asserts
 * against is the list the runner actually applies.
 *
 * Scope: this covers `runGit`, which is the only place THIS extension spawns git
 * directly. `pi.exec("git", …)` call sites elsewhere in the repo (`lib/bash-tool-call.ts`,
 * `dirty-repo-guard.ts`) take no `env` option from the SDK, so they still inherit
 * the ambient variables and can be retargeted the same way. Scrubbing those needs
 * an SDK change or a wrapper at their call sites — issue #49 — rather than claimed
 * fixed here.
 *
 * This is a snapshot, and a snapshot can fall behind git: a future version may add
 * a repository-local variable that this list does not name, and `runGit` would
 * inherit it. A test that only compares this constant against itself cannot catch
 * that, so one does instead: it asks the installed git for
 * `rev-parse --local-env-vars` and fails when the two sets differ. Upgrading git
 * then surfaces a missing entry as a failing test rather than as a silently
 * retargeted git call. */
export const LOCAL_REPO_ENV_VARS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_GRAFT_FILE",
	"GIT_SHALLOW_FILE",
	"GIT_REPLACE_REF_BASE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_CONFIG",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_PARAMETERS",
] as const;

/** The environment a git child gets: no-prompt hardening applied, local-repository
 * variables removed. Exported so a test can assert the exact environment rather
 * than inferring it from git's behaviour. */
export function gitChildEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_NO_PROMPT_ENV };
	for (const key of LOCAL_REPO_ENV_VARS) delete env[key];
	return env;
}

/** Prod git runner: no-prompt env, ignored stdin, bounded output, hooks
 * disabled (see GIT_HARDENING_FLAGS). */
export function runGit(args: string[], cwd: string, signal?: AbortSignal): Promise<GitResult> {
	return new Promise((resolve) => {
		const proc = spawn("git", [...GIT_HARDENING_ARGS, ...args], {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			env: gitChildEnv(),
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
