// pr-threads.ts — the review-thread command, named the same way everywhere it
// is offered.
//
// The `pr_review_thread` tool used to live in this repo as a Pi tool. It is
// now the `pr-review-threads` agent skill: the same GraphQL, but as a script
// the agent runs, so the capability costs no tool schema and the skill stays
// portable outside this extension. The merge guard still needs to name the
// command that clears an unresolved-thread block, so the path is spelled once
// here, exactly as `lib/pr-wait.ts` does for the babysit-pr watcher.

import { homedir } from "node:os";
import { shellQuote } from "./shell-quote.ts";

/** Where the pr-review-threads skill installs its script. */
export const PR_THREADS_SCRIPT = `${homedir()}/.pi/agent/skills/pr-review-threads/scripts/pr-threads`;

/**
 * The command that lists the unresolved review threads of one pull request.
 * `repo` is the `owner/name` slug when the merge targets another repository.
 *
 * Always the installed skill path, never a bare `pr-threads`: a PATH lookup
 * could resolve to another user's script. When the skill is not installed the
 * command fails loudly with the exact path to install, which is the warning.
 */
export function prThreadsListCommand(pr: number | string, repo?: string): string {
	const args = [PR_THREADS_SCRIPT, "list", shellQuote(String(pr))];
	if (repo) args.push("--repo", shellQuote(repo));
	return args.join(" ");
}

/**
 * The command that resolves one review thread of a pull request.
 *
 * The thread id is left as a placeholder: the caller appends the id the
 * listing printed, then the disposition the skill requires.
 */
export function prThreadsResolveCommand(pr: number | string, repo?: string): string {
	const args = [PR_THREADS_SCRIPT, "resolve", shellQuote(String(pr))];
	if (repo) args.push("--repo", shellQuote(repo));
	return args.join(" ");
}
