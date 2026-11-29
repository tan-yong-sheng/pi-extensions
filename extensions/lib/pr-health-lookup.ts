import {
	defaultRunGh,
	fetchSnapshot,
	resolveOpenPrForBranch,
	type GhRunner,
} from "./pr-snapshot.ts";
import { evaluatePrHealth } from "./pr-health.ts";

/**
 * Wall-clock budget for one push-time lookup, covering every gh call it makes.
 *
 * The lookup runs two sequential CLI calls (`gh pr list`, then a GraphQL
 * snapshot), and `defaultRunGh` allows 30s per call, so an unreachable GitHub
 * could hold the push tool-call path for a minute. One deadline over the whole
 * lookup caps that at a few seconds; the advisory is worth less than the push.
 */
export const PR_HEALTH_TIMEOUT_MS = 5_000;

/**
 * Push-time PR health lookup (issue #210).
 *
 * Given the branch a push writes to, resolve its open PR, fetch the PR
 * snapshot (unresolved threads + CI rollup) and evaluate it. Returns the
 * advisory message, or null when there is nothing to say — no open PR, a
 * gh/CLI failure, a lookup that outlived `timeoutMs`, or a healthy PR.
 *
 * Every failure mode returns null: this is an advisory on the push path, so
 * a GitHub outage must never slow down or block a push beyond the deadline.
 * Callers dedupe by (cwd, branch); this function does one lookup.
 */
export async function lookupPrHealth(
	branch: string,
	cwd: string,
	runGh: GhRunner = defaultRunGh,
	timeoutMs: number = PR_HEALTH_TIMEOUT_MS,
): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), timeoutMs);
	});
	try {
		return await Promise.race([fetchHealth(branch, cwd, runGh), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/** The unbounded lookup body; `lookupPrHealth` is what puts a deadline on it. */
async function fetchHealth(
	branch: string,
	cwd: string,
	runGh: GhRunner,
): Promise<string | null> {
	try {
		const lookup = await resolveOpenPrForBranch(branch, cwd, runGh);
		if (lookup.kind !== "found") return null;
		const res = await fetchSnapshot(lookup.owner, lookup.repo, lookup.number, runGh);
		if (!res.snapshot) return null;
		return evaluatePrHealth(res.snapshot).message;
	} catch {
		// Advisory only: a runner that rejects (rather than resolving
		// { ok: false }) must not break the push.
		return null;
	}
}