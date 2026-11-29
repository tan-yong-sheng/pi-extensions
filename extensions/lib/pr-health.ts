/**
 * PR health verdict for the push-time advisory warning (issue #209).
 *
 * Pure: it turns the facts a PR snapshot already carries (unresolved review
 * threads + CI rollup state) into the verdict and the wording of the warning
 * a user sees when the agent pushes a branch. No network, no CLI, no clock.
 *
 * The wording lives here, in exactly one place, so the push warning and any
 * future surface stay consistent.
 */

import type { PrSnapshot } from "./pr-snapshot.ts";

/** CI health, as far as the snapshot's rollup state says. */
export type CiHealth = "failing" | "pending" | "green" | "none";

/** The advisory verdict for one PR. */
export interface PrHealthVerdict {
  /** CI state, or "none" when the PR has no checks at all. */
  ci: CiHealth;
  /** Unresolved (non-outdated) review threads. */
  unresolvedThreads: number;
  /**
   * The warning text, or null when the PR is healthy and there is nothing to
   * say. The text is advisory only: it never claims the push is blocked and
   * never claims the PR may be merged.
   */
  message: string | null;
}

/** Map a statusCheckRollup state to a CI health. */
export function ciHealthOf(rollupState: string | null | undefined): CiHealth {
	switch (rollupState) {
		case "FAILURE":
		case "ERROR":
			return "failing";
		case "PENDING":
		case "EXPECTED":
			return "pending";
		case "SUCCESS":
			return "green";
		default:
			// No rollup state at all means the PR has no checks (or the host
			// reported none); there is nothing to warn about.
			return "none";
	}
}

/** The CI phrase used in the message, or null when CI is healthy. */
function ciPhrase(ci: CiHealth): string | null {
	switch (ci) {
		case "failing":
			return "CI is failing";
		case "pending":
			return "CI is still running";
		default:
			return null;
	}
}

/**
 * Turn a PR snapshot into a push-time advisory verdict.
 *
 * A fully healthy PR (green CI, no unresolved threads) yields an empty
 * verdict: `ci: "green"`, `unresolvedThreads: 0`, `message: null`.
 */
export function evaluatePrHealth(pr: PrSnapshot): PrHealthVerdict {
	const ci = ciHealthOf(pr.rollupState);
	const unresolvedThreads = pr.unresolvedThreads;
	const parts: string[] = [];

	const ciText = ciPhrase(ci);
	if (ciText !== null) parts.push(ciText);
	if (unresolvedThreads > 0) {
		parts.push(`${unresolvedThreads} unresolved review thread${unresolvedThreads === 1 ? "" : "s"}`);
	}

	const message = parts.length === 0 ? null : `PR #${pr.number}: ${parts.join(", ")}.`;
	return { ci, unresolvedThreads, message };
}
