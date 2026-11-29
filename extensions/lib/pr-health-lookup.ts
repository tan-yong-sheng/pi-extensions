import {
	defaultRunGh,
	fetchSnapshot,
	resolveOpenPrForBranch,
	type GhRunner,
} from "./pr-snapshot.ts";
import { evaluatePrHealth } from "./pr-health.ts";

/**
 * Push-time PR health lookup (issue #210).
 *
 * Given the branch a push writes to, resolve its open PR, fetch the PR
 * snapshot (unresolved threads + CI rollup) and evaluate it. Returns the
 * advisory message, or null when there is nothing to say — no open PR, a
 * gh/CLI failure, or a healthy PR.
 *
 * Every failure mode returns null: this is an advisory on the push path, so
 * a GitHub outage must never slow down or block a push beyond the gh
 * timeout. Callers dedupe by (cwd, branch); this function does one lookup.
 */
export async function lookupPrHealth(
	branch: string,
	cwd: string,
	runGh: GhRunner = defaultRunGh,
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
