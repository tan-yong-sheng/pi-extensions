import { basename } from "node:path";
import { shellQuote } from "./shell-quote.ts";

/**
 * The worktree command that replaces a refused branch move.
 *
 * Git has two forms and they are not interchangeable:
 *
 *   - `git worktree add -b <name> <path>` creates `<name>` and checks it
 *     out. It fails with "a branch named '<name>' already exists" when the
 *     ref is already there.
 *   - `git worktree add <path> <name>` checks an existing `<name>` out. It
 *     fails with "invalid reference" when the ref is absent, and with
 *     "'<name>' is already used by worktree at '<path>'" when another
 *     worktree already holds it.
 *
 * A "create the ref, then check it out" pair is no workaround for that:
 * `git branch <name>` fails on an existing name exactly as `-b` does. So a
 * recipe has to name the intent — create for a branch that does not exist
 * yet, check out for one that does.
 *
 * Paths are relative to the repository's main checkout, under the house
 * `.worktrees/` directory. The branch name is encoded rather than
 * flattened: `/` and `%` become `%2F` and `%25`, so two distinct
 * branch names never claim the same directory. (A plain `/` → `+`
 * flattening maps `feat/x` and `feat+x` onto one path.)
 */
const WORKTREE_DIR = ".worktrees";

/**
 * The directory a new worktree for `name` goes in. The encoding is
 * injective: distinct branch names get distinct directories.
 */
export function worktreePath(name: string): string {
	return `${WORKTREE_DIR}/${name.replaceAll("%", "%25").replaceAll("/", "%2F")}`;
}

/** How a branch is created: at a start point, or with no history at all. */
export interface CreateOptions {
	/**
	 * The commit-ish the new branch starts from, when the refused command
	 * named one: `git worktree add -b <name> <path> <commit-ish>`.
	 */
	from?: string;
	/** True for an orphan branch: it starts with no history. */
	orphan?: boolean;
	/**
	 * True for a force-create (`switch -C`, `checkout -B`): the branch is
	 * created when it is missing and reset to the start point when it
	 * already exists.
	 */
	forced?: boolean;
	/**
	 * True when the start point is a placeholder rather than a ref: the
	 * refused command named a start point the scanner could not resolve
	 * (`"$BASE"`), so the recipe shows where to put one instead of
	 * printing the expansion as a literal.
	 */
	fromPlaceholder?: boolean;
}

/**
 * `git worktree add -b <name> <path> [<start-point>]` — for a branch that
 * does not exist yet. The start point carries over from the refused
 * command: dropping it would create the branch at the current HEAD
 * instead, which is a different history than the move intended.
 *
 * An orphan branch needs its own form. `git worktree add --orphan <path>`
 * names the branch after the path's basename and takes no start point, so
 * it can only carry a name the path reproduces; a name the path cannot
 * reproduce (one with a slash or a percent), or an orphan with a start
 * point, uses the two-step form instead — the worktree starts detached and
 * the orphan branch is created inside it.
 *
 * A force-create needs its own form for the same reason: `-b` fails on a
 * branch that already exists, where `-B`/`-C` resets it and succeeds. The
 * two-step form creates the worktree detached at the start point and
 * resets the branch inside it, which works whether or not the branch
 * exists.
 */
export function createWorktreeCommand(name: string, options: CreateOptions = {}): string {
	const path = worktreePath(name);
	const from = options.from === undefined
		? (options.fromPlaceholder === true ? " <start-point>" : "")
		: ` ${shellQuote(options.from)}`;
	if (options.orphan === true) {
		if (basename(path) === name && options.from === undefined) {
			return `git worktree add --orphan ${shellQuote(path)}`;
		}
		return `git worktree add --detach ${shellQuote(path)}${from} && ` +
			`git -C ${shellQuote(path)} switch --orphan ${shellQuote(name)}`;
	}
	if (options.forced === true) {
		return `git worktree add --detach ${shellQuote(path)}${from} && ` +
			`git -C ${shellQuote(path)} switch -C ${shellQuote(name)}`;
	}
	return `git worktree add -b ${shellQuote(name)} ${shellQuote(path)}${from}`;
}

/** `git worktree add <path> <name>` — for a branch that already exists. */
export function checkoutWorktreeCommand(name: string): string {
	return `git worktree add ${shellQuote(worktreePath(name))} ${shellQuote(name)}`;
}

/**
 * The recipe for a target with no name to substitute: both forms, each
 * labelled with the case it applies to.
 */
export function genericWorktreeRecipe(): string {
	return [
		"git worktree add -b <branch> .worktrees/<branch>   # branch does not exist yet",
		"git worktree add .worktrees/<branch> <branch>       # branch already exists",
	].join("\n");
}
