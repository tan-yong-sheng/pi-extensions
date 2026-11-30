// pr-wait.ts — the watcher command, named the same way everywhere it is offered.
//
// Evidence (session mining, 2026-11): `gh pr checks --watch` works and exits 0
// once every check has passed, but nothing named it at the moment an agent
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
 * `gh pr checks` exit codes: 0 when every check passed, 8 when they are still
 * pending, and any other nonzero exit when a check failed or the command itself
 * failed (a branch with no checks created yet exits nonzero too). `--watch`
 * returns once the checks finish, so a return means the checks ended, not that
 * the PR is green or ready: a failing check or a draft comes back too.
 */
export function prWaitCommand(pr: number | string, repo?: string): string {
	const args = ["gh pr checks", shellQuote(String(pr))];
	if (repo) args.push("--repo", shellQuote(repo));
	args.push("--watch", "--interval", "30");
	return args.join(" ");
}
