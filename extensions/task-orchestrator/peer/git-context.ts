// Git context for a peer's cwd (ADR-0011). Synchronous on purpose: the peer
// registry and the status listing are synchronous, and `git rev-parse` is a
// few milliseconds against a warm page cache. The answer is cached per cwd for
// GIT_CONTEXT_TTL_MS so a listing never spawns one git per peer per row.
//
// This is the seam that lets a peer row name a branch, and the ambiguity error
// name a directory, without the peer module importing an SDK or a runner.
//
// Two environment details matter here. The child gets `gitChildEnv()`, because a
// Pi session started from a hook or a script inherits GIT_DIR and GIT_WORK_TREE —
// and git honours those over our cwd, so an inherited GIT_DIR would report this
// repository's branch for every peer. The binary is resolved through the shared
// `resolveExecutable`, so GIT_BIN works like every other tool override in this
// extension.

import { execFileSync } from "node:child_process";
import { gitChildEnv } from "../../lib/git-env.ts";
import { resolveExecutable } from "../../lib/resolve-bin.ts";
import type { GitContext } from "./protocol.ts";

const GIT_CONTEXT_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 2_000;

type CacheEntry = { at: number; git: GitContext | null };

// Only `rev-parse` runs here: it reads refs and spawns no hook, so the worktree
// helpers' `-c core.hooksPath=/dev/null` hardening has nothing to disable.
function createGit(binary: string) {
	return (args: readonly string[], cwd: string): string | null => {
		try {
			return execFileSync(binary, [...args], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: GIT_TIMEOUT_MS,
				env: gitChildEnv(),
			}).trim();
		} catch {
			return null;
		}
	};
}

function readGitContext(
	git: (args: readonly string[], cwd: string) => string | null,
	cwd: string,
): GitContext | null {
	const worktree = git(["rev-parse", "--show-toplevel"], cwd);
	if (!worktree) return null;
	const head = git(["rev-parse", "HEAD"], cwd);
	if (!head) return null;
	const branchName = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
	return {
		worktree,
		// "HEAD" is what --abbrev-ref prints for a detached checkout.
		branch: branchName && branchName !== "HEAD" ? branchName : null,
		head,
	};
}

export type GitContextProbe = (cwd: string) => GitContext | null;

export function createGitContext(): GitContextProbe {
	const binary = resolveExecutable({ names: ["git"], envVar: "GIT_BIN" });
	// No git on this machine is not a peer problem: rows simply carry no branch.
	if (!binary) return () => null;
	const git = createGit(binary);
	const cache = new Map<string, CacheEntry>();
	return (cwd: string): GitContext | null => {
		const now = Date.now();
		const cached = cache.get(cwd);
		if (cached && now - cached.at < GIT_CONTEXT_TTL_MS) return cached.git;
		const context = readGitContext(git, cwd);
		cache.set(cwd, { at: now, git: context });
		return context;
	};
}
