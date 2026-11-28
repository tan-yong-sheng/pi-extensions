// Git context for a peer's cwd (ADR-0011). Synchronous on purpose: the peer
// registry and the status listing are synchronous, and `git rev-parse` is a
// few milliseconds against a warm page cache. The answer is cached per cwd for
// GIT_CONTEXT_TTL_MS so a listing never spawns one git per peer per row.
//
// This is the seam that lets a peer row name a branch, and the ambiguity error
// name a directory, without the peer module importing an SDK or a runner.

import { execFileSync } from "node:child_process";
import type { GitContext } from "./protocol.ts";

const GIT_CONTEXT_TTL_MS = 30_000;
const GIT_TIMEOUT_MS = 2_000;

type CacheEntry = { at: number; git: GitContext | null };

function git(args: readonly string[], cwd: string): string | null {
	try {
		return execFileSync("git", [...args], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: GIT_TIMEOUT_MS,
		}).trim();
	} catch {
		return null;
	}
}

function readGitContext(cwd: string): GitContext | null {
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
	const cache = new Map<string, CacheEntry>();
	return (cwd: string): GitContext | null => {
		const now = Date.now();
		const cached = cache.get(cwd);
		if (cached && now - cached.at < GIT_CONTEXT_TTL_MS) return cached.git;
		const git = readGitContext(cwd);
		cache.set(cwd, { at: now, git });
		return git;
	};
}
