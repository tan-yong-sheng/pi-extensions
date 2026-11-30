// pr-wait.ts — the watcher command, named the same way everywhere it is offered.
//
// Evidence (session mining, 2026-11): `gh pr checks --watch` works and exits 0
// as soon as the PR is green/ready, but nothing named it at the moment an agent
// needed it, so 0 of 15 CI-pending merge blocks were followed by a wait call
// and 9 retried the merge instead. Both the guard's block message and the
// post-push notice quote the command from here, so it is spelled once.
//
// This used to name a script installed by an agent skill. A user-installed
// skill is not a dependency an extension may take (ADR-0008), so the command is
// plain `gh pr checks --watch`: the CLI the guard already depends on.

import { shellQuote } from "./shell-quote.ts";

/**
 * Exact command that waits for one PR's checks instead of polling by hand.
 * `gh pr checks --watch` returns when the checks finish: exit 0 when they
 * passed, exit 8 when one failed.
 */
export function prWaitCommand(pr: number | string, repo?: string): string {
	const args = ["gh pr checks", shellQuote(String(pr))];
	if (repo) args.push("--repo", shellQuote(repo));
	args.push("--watch", "--interval", "30");
	return args.join(" ");
}
