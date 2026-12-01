// pr-threads.ts — the review-thread commands, named the same way everywhere
// they are offered.
//
// These used to name a script installed by an agent skill, which made a
// user-installed skill a hard dependency of an extension: when the skill was
// renamed, every unresolved-thread remedy became a command that does not
// exist, and the guard had to warn about it at session start. An extension
// must work with nothing but the binaries it already needs (`gh` here), so the
// commands below are plain `gh api graphql` — ADR-0008.

import { shellQuote } from "./shell-quote.ts";

/**
 * Unresolved threads of one pull request, one page of 100.
 * `isResolved`/`isOutdated` let the reader skip threads GitHub still lists but
 * a reviewer already handled.
 */
const LIST_QUERY =
	"query($owner:String!,$repo:String!,$number:Int!){" +
	"repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
	"reviewThreads(first:100){nodes{id isResolved isOutdated path line}}" +
	"}}}";

/** Close one review thread by the node id the listing printed. */
const RESOLVE_MUTATION =
	"mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}";

/** The `owner` and `name` of an `owner/name` slug, or null when it is malformed. */
function splitSlug(slug: string): { owner: string; name: string } | null {
	const [owner, name] = slug.split("/");
	return owner && name ? { owner, name } : null;
}

/**
 * The command that lists the unresolved review threads of one pull request.
 * `repo` is the `owner/name` slug when the merge targets another repository;
 * without it the owner and name come from the current checkout's `origin`.
 */
export function prThreadsListCommand(pr: number | string, repo?: string): string {
	const parts = repo ? splitSlug(repo) : null;
	const owner = parts
		? `owner=${shellQuote(parts.owner)}`
		: `owner="$(gh repo view --json owner -q .owner.login)"`;
	const name = parts
		? `repo=${shellQuote(parts.name)}`
		: `repo="$(gh repo view --json name -q .name)"`;
	return [
		"gh api graphql",
		`-f ${shellQuote(`query=${LIST_QUERY}`)}`,
		`-F ${owner}`,
		`-F ${name}`,
		`-F number=${shellQuote(String(pr))}`,
	].join(" ");
}

/**
 * The command that resolves one review thread. The thread id is left as a
 * placeholder: the caller appends the id the listing printed.
 */
export function prThreadsResolveCommand(): string {
	return `gh api graphql -f ${shellQuote(`query=${RESOLVE_MUTATION}`)} -F 'id=<THREAD_ID>'`;
}