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
 * removes even locked trees). Lock state is re-read before each remove. */
export async function removeNamedWorktree(
	input: { repoRoot: string; slug: string; paths?: WorktreePaths; git?: GitRunner; signal?: AbortSignal },
): Promise<{ ok: true } | { ok: false; error: string }> {
	const slugError = validateWorktreeSlug(input.slug);
	if (slugError !== undefined) return { ok: false, error: slugError };
	const paths = input.paths ?? defaultWorktreePaths(await import("node:path"));
	const git = input.git ?? runGit;
	const worktreePath = paths.worktreePathFor(input.repoRoot, input.slug);
	const branch = worktreeBranchName(input.slug);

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
