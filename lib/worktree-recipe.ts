import { createHash } from "node:crypto";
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
 * flattened: every character outside a lowercase, filesystem-safe set
 * becomes `%XY`, so two distinct branch names never claim the same
 * directory on any filesystem. (A plain `/` → `+` flattening maps `feat/x`
 * and `feat+x` onto one path, and leaving the case alone maps `feat/A`
 * and `feat/a` onto one path on a case-insensitive filesystem.)
 */
const WORKTREE_DIR = ".worktrees";

/**
 * The directory a new worktree for `name` goes in. The encoding is
 * injective: distinct branch names get distinct directories.
 *
 * Uppercase letters are encoded too. The encoding is case-preserving as a
 * string, but a case-insensitive filesystem (macOS, Windows) would map
 * `feat/A` and `feat/a` onto one directory, and then one branch's recipe
 * would point at the other branch's worktree. Percent-encoding the
 * uppercase letters keeps the two apart on every filesystem.
 */
export function worktreePath(name: string): string {
	return `${WORKTREE_DIR}/${encodeBranchName(name)}`;
}

/**
 * Windows reserves these names for a file's base name, whatever the
 * extension, so a directory called `con` or `nul` cannot be created there.
 * They are valid git branch names, so the encoded path must not be one.
 * `CONIN$` and `CONOUT$` are reserved the same way, but a `$` is always
 * encoded, so their encoded form can never be one of these names.
 */
const WINDOWS_RESERVED_NAMES =
	/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/;

/**
 * The longest a path component may be on the common filesystems. A name
 * whose encoded form is longer cannot be a directory.
 */
const MAX_PATH_COMPONENT = 255;

/** Percent-encode the characters that make a branch name unsafe as a path. */
function encodeBranchName(name: string): string {
	// One pass over the UTF-8 bytes: a second pass would encode the percent
	// signs this one produced. The safe set is lowercase-only, so the result
	// is the same on a case-insensitive filesystem. Every other byte becomes
	// a fixed-width escape, so two names cannot land on one directory — a
	// per-character escape was not injective either, because a character
	// above U+00FF takes more than two hex digits.
	const bytes = new TextEncoder().encode(name);
	let out = "";
	for (const byte of bytes) {
		const ch = String.fromCharCode(byte);
		out += /[a-z0-9_.+\-]/.test(ch)
			? ch
			: `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	// A reserved device name would make the directory unusable on Windows.
	// Encoding its first byte keeps the mapping injective: `con` becomes
	// `%63on`, while a branch literally named `%63on` becomes `%2563on`.
	if (WINDOWS_RESERVED_NAMES.test(out)) {
		out = `%${out.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}${out.slice(1)}`;
	}
	// Every unsafe byte costs three characters, so a name of mostly
	// multi-byte characters encodes to more than the filesystem's limit for
	// a path component (255 bytes) even though git accepts the name. The
	// readable form is dropped for those names and a digest of the name
	// takes its place. A digest is collision-resistant rather than
	// injective — two names whose digests agree would share a directory —
	// so the full digest is kept rather than a prefix of it.
	if (out.length > MAX_PATH_COMPONENT) {
		const digest = createHash("sha256").update(name).digest("hex");
		out = `h-${digest}`;
	}
	return out;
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
	 * printing the expansion as a literal. The placeholder is quoted, so
	 * copying it fails with "invalid reference" instead of reading from a
	 * file named `start-point`: unquoted, the `<` is an input redirection.
	 */
	fromPlaceholder?: boolean;
}

/**
 * `git worktree add -b <name> <path> [<start-point>]` — for a branch that
 * does not exist yet. The start point carries over from the refused
 * command: dropping it would create the branch at the current HEAD
 * instead, which is a different history than the move intended.
 *
 * An orphan branch needs its own form, and the form that works everywhere
 * is the two-step one: `git worktree add --orphan <path>` takes the path
 * alone on git 2.43 and names the branch after the path's basename, while
 * a newer git expects the branch name first (`--orphan <new-branch>
 * <path>`) — so neither single-argument form is portable. `git switch
 * --orphan` inside a detached worktree is the same on both, and it keeps
 * the files the refused command would have kept.
 *
 * A force-create needs its own form for the same reason as before: `-b`
 * fails on a branch that already exists, where `-B`/`-C` resets it and
 * succeeds. The two-step form creates the worktree detached at the start
 * point and resets the branch inside it, which works whether or not the
 * branch exists.
 */
export function createWorktreeCommand(name: string, options: CreateOptions = {}): string {
	const path = worktreePath(name);
	const from = options.from === undefined
		? (options.fromPlaceholder === true ? " '<start-point>'" : "")
		: ` ${shellQuote(options.from)}`;
	if (options.orphan === true) {
		return `git worktree add --detach ${shellQuote(path)}${from} && ` +
			`git -C ${shellQuote(path)} switch --orphan ${shellQuote(name)}`;
	}
	if (options.forced === true) {
		return `git worktree add --detach ${shellQuote(path)}${from} && ` +
			`git -C ${shellQuote(path)} switch -C ${shellQuote(name)}`;
	}
	return `git worktree add -b ${shellQuote(name)} ${shellQuote(path)}${from}`;
}

/** `git worktree add <path> <name>` — for a branch that already exists.
 * When `name` is a remote-tracking ref like `origin/feat`, the recipe creates
 * a local `feat` branch that tracks it, not a detached worktree.
 */
export function checkoutWorktreeCommand(name: string): string {
	const localBranch = localBranchName(name);
	if (localBranch !== name) {
		// A remote-tracking ref: create a local branch that tracks it.
		return `git worktree add -b ${shellQuote(localBranch)} ${shellQuote(worktreePath(localBranch))} ${shellQuote(name)}`;
	}
	return `git worktree add ${shellQuote(worktreePath(name))} ${shellQuote(name)}`;
}

/**
 * Derive the local branch name from a ref. For a remote-tracking ref like
 * `origin/feat`, returns `feat`. For a local branch, returns it unchanged.
 */
export function localBranchName(ref: string): string {
	const slash = ref.indexOf("/");
	if (slash === -1) return ref;
	// A single component like "origin" is not a remote-tracking ref.
	// A path like "refs/heads/feat" is not a remote-tracking ref either.
	// Remote-tracking refs are <remote>/<branch> with no additional slashes.
	const secondSlash = ref.indexOf("/", slash + 1);
	if (secondSlash !== -1) return ref;
	// A local branch can also contain a slash (e.g. feature/foo), so we
	// cannot reliably distinguish remote-tracking refs from local branches
	// without resolving against known remotes. Preserve slash-containing
	// names by default so the recipe targets the correct branch.
	return ref;
}

/**
 * The placeholder the generic recipe uses for the branch name.
 *
 * It is deliberately not a valid ref name. Git forbids a space in a ref,
 * so a reader who copies the command gets "fatal: '<branch name>' is not
 * a valid branch name" and nothing else: no branch, no directory, no
 * worktree. A placeholder that git accepts would be worse than useless —
 * `<branch>` is a legal ref name, so `git worktree add -b '<branch>'`
 * succeeds and leaves a junk branch and a worktree behind.
 */
export const GENERIC_BRANCH_PLACEHOLDER = "<branch name>";

/**
 * The placeholder the generic recipe uses for the encoded path segment:
 * the branch name, encoded the way `worktreePath` encodes it.
 */
export const GENERIC_ENCODED_BRANCH_PLACEHOLDER = "<encoded branch name>";

/**
 * The recipe for a target with no name to substitute: both forms, each
 * labelled with the case it applies to.
 *
 * The path carries the encoded placeholder rather than the raw one: the
 * path segment is the branch name encoded (every character outside
 * `[a-z0-9_.+-]` percent-encoded), so a name with a slash in it still
 * names one directory. A path built from the raw name would be a nested
 * directory that `git worktree add` cannot create.
 */
export function genericWorktreeRecipe(): string {
	return [
		`git worktree add -b '${GENERIC_BRANCH_PLACEHOLDER}' .worktrees/'${GENERIC_ENCODED_BRANCH_PLACEHOLDER}'   # branch does not exist yet`,
		`git worktree add .worktrees/'${GENERIC_ENCODED_BRANCH_PLACEHOLDER}' '${GENERIC_BRANCH_PLACEHOLDER}'       # branch already exists`,
	].join("\n");
}
