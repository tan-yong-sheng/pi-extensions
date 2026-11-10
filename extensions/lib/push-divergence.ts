/**
 * Warn before a push publishes a branch that is behind its base branch AND
 * would conflict with it.
 *
 * The decision logic shared by two surfaces:
 *
 * 1. `extensions/push-divergence-guard.ts` — the Pi extension. It watches
 *    `tool_call`/`user_bash` for `git push`, runs `git push --dry-run
 *    --porcelain` to learn which refs would be sent, and delivers the
 *    warning through `pi.sendMessage` so it lands in the LLM's context.
 *    This is the primary path: it works on every repository regardless of
 *    whether lefthook or husky is installed, and the warning reaches the
 *    model, not just the TUI.
 *
 * 2. The `pre-push` hook entry point (`main`/`readStdin` at the bottom).
 *    Kept for pushes the agent did not make through Pi — a human running
 *    `git push` in a terminal, or a CI job. The hook is handed the exact
 *    ref and sha on stdin, so there is no command line to parse.
 *
 * Two properties this module exists to guarantee:
 *
 * 1. The base tip is the remote's, never a stale `refs/remotes/origin/<base>`.
 *    A divergence answer computed against a stale tracking ref says "up to
 *    date" when the branch is not, and a wrong warning is worse than none.
 * 2. Nothing here can block a push. The hook path exits 0 on every path,
 *    including a crash; the extension path catches every error and lets
 *    the push proceed.
 *
 * The warning is also narrow on purpose. Being behind the base branch is the
 * normal state of a feature branch (measured: 17 of 35 branches on this
 * repository were behind `origin/main`), so warning on `behind > 0` alone
 * would fire on roughly half of all pushes and almost always harmlessly.
 * It warns only when the merge would actually conflict.
 */

import { runGitIn } from "./git-env.ts";
import { shellQuote } from "./shell-quote.ts";

/** One line of a pre-push hook's stdin, parsed. */
export interface PushedRef {
	/** The local ref being pushed, e.g. `refs/heads/mybranch`. */
	localRef: string;
	/** The local commit being pushed. All zeroes means "delete this ref". */
	localSha: string;
	/** The remote ref it lands on. */
	remoteRef: string;
	/** The remote's current commit at that ref. All zeroes means it is new. */
	remoteSha: string;
}

/** A pushed ref that is a branch, i.e. worth checking against a base. */
export interface PushedBranch {
	/** Branch name without the `refs/heads/` prefix. */
	branch: string;
	localSha: string;
}

const ZERO_SHA = /^0+$/;

/** Characters git forbids in a refname, plus ASCII control bytes. */
const UNSAFE_REF_CHARS = /[\s~^:?*[\]\\\x00-\x1f\x7f]/;

/**
 * Whether a string is safe to place in a git argv position as a ref or branch
 * name.
 *
 * The base branch name comes from `refs/remotes/<remote>/HEAD`, a symbolic
 * ref whose target git sets from the remote's advertised HEAD at clone time.
 * That makes it attacker-controlled: a malicious remote can point HEAD at
 * `refs/heads/--upload-pack=<cmd>`. The name is then passed as the refspec of
 * `git fetch --no-tags <remote> <name>`, and git parses an argument starting
 * with `-` as an *option*, not a refspec — so it runs `<cmd>` on the pusher's
 * machine. Verified against git 2.43: `git fetch origin
 * --upload-pack=/tmp/evil main` executed the script.
 *
 * Rejecting a leading `-` is the load-bearing rule; the rest mirrors git's own
 * refname rules closely enough to keep legitimate names (`release/1.2`,
 * `feature_foo`, `my.remote`) working while refusing traversal (`..`) and
 * option-shaped input.
 */
export function isSafeRefName(name: string): boolean {
	if (name.length === 0) return false;
	if (name.startsWith("-") || name.startsWith("/")) return false;
	if (name.endsWith("/") || name.endsWith(".")) return false;
	if (name.includes("..") || name.includes("@{") || name.includes("//")) {
		return false;
	}
	if (UNSAFE_REF_CHARS.test(name)) return false;
	return !name.split("/").some((part) => part.startsWith("."));
}

/**
 * Parse the ref lines git feeds a pre-push hook on stdin.
 *
 * Each line is `<local ref> <local sha> <remote ref> <remote sha>`. Only
 * branches are returned: a tag, or a ref under any other namespace, has no
 * base branch to be behind. Deletions are dropped — their local sha is all
 * zeroes, and there is nothing to merge.
 *
 * The remote sha being zero means the branch is *new* on the remote, which is
 * the ordinary case for a feature branch's first push, so those lines are
 * kept. What matters is that the branch exists locally with real commits.
 */
export function parsePushedRefs(input: string): PushedBranch[] {
	const out: PushedBranch[] = [];
	for (const line of input.split("\n")) {
		const parts = line.trim().split(/\s+/).filter(Boolean);
		if (parts.length < 4) continue;
		const [localRef, localSha] = parts;
		if (!localRef.startsWith("refs/heads/")) continue;
		if (ZERO_SHA.test(localSha)) continue;
		out.push({
			branch: localRef.slice("refs/heads/".length),
			localSha,
		});
	}
	return out;
}

/** The runner seam: every git call the check makes goes through this. */
export type GitRunner = (
	cwd: string,
	args: string[],
	/**
	 * Optional per-call timeout in milliseconds. `main` passes the time
	 * remaining in the overall budget, so a slow remote cannot push the check
	 * past its deadline. Runners that ignore it still work; `defaultRunner`
	 * honours it.
	 */
	timeoutMs?: number,
) => Promise<{ stdout: string; stderr: string; code: number; killed?: boolean }>;

/**
 * How long any single git call may take.
 *
 * This matters because the check runs inside a `pre-push` hook: a hang here
 * hangs the push. `git ls-remote` against an unreachable host blocks
 * indefinitely — measured: a blackhole address did not return within 60 s and
 * had to be killed. The no-prompt environment stops credential prompts but
 * says nothing about a host that never answers, so the bound has to come from
 * here.
 *
 * Four seconds is generous for a local or LAN remote, and short enough that a
 * dead one costs the pusher less than they would wait for the push itself.
 * It also has to stay under the test runner's per-test timeout, which is why
 * it is not larger.
 */
export const GIT_TIMEOUT_MS = 4_000;

/**
 * How many pushed refs the check will look at, and how long the whole check
 * may take across all of them.
 *
 * Each branch costs several git calls, and a push can carry many refs (a
 * `git push --all`, or a tag-and-branch push). Without a bound, a large push
 * against a slow remote could hold the hook for minutes even though every
 * individual call times out. Ten seconds is enough to check the handful of
 * branches a normal push carries, and a push larger than that is unusual
 * enough that skipping the warning is the right trade.
 *
 * This is a budget for *starting* new work, not a hard wall-clock guarantee.
 * `runGitIn` sends SIGTERM at the timeout and waits up to 5 s for SIGKILL if
 * the child ignores it, so the last in-flight call can finish a few seconds
 * past the deadline. The worst case is therefore the budget plus one call's
 * timeout plus that grace — about 19 s — which is still far below the minutes
 * an unbounded check could take, and is the reason the number is not
 * advertised as an exact bound.
 */
export const MAX_REFS_CHECKED = 20;
export const OVERALL_BUDGET_MS = 10_000;

/** The default runner: git in the repository, with the narrowed environment. */
export const defaultRunner: GitRunner = async (cwd, args, timeoutMs) => {
	// `timeoutMs` is the time left in the overall budget, which starts larger
	// than the per-call bound. Taking it verbatim would let one call run for
	// the whole budget and defeat the per-call cap, so the smaller of the two
	// wins.
	const result = await runGitIn(cwd, args, {
		timeout: Math.min(timeoutMs ?? GIT_TIMEOUT_MS, GIT_TIMEOUT_MS),
	});
	// `killed` is carried through, not folded into `code`: a timed-out child
	// reports `code: 1` (it died on a signal), which `mergeConflicts` would
	// otherwise read as a genuine conflict and warn about a merge that never
	// happened.
	return {
		stdout: result.stdout,
		stderr: result.stderr,
		code: result.code,
		killed: result.killed,
	};
};

/**
 * The base branch a pushed branch should be compared against.
 *
 * Takes the remote the branch is actually pushed to, because the base name and
 * the base tip must come from the same place. Deriving the name from `origin`
 * while reading the tip from a fork would compare two unrelated repositories
 * and produce a warning that means nothing.
 *
 * `<remote>/HEAD` gives that remote's default branch, whose *name* never goes
 * stale — only the ref it points at does, and that is what the caller
 * re-fetches. `main` and `master` are the fallbacks.
 *
 * Returns null when the remote has no default branch and neither `main` nor
 * `master` exists there. That is a question with no answer, and the caller
 * stays silent rather than guessing.
 */
export async function resolveBaseBranch(
	git: GitRunner,
	cwd: string,
	remote: string,
): Promise<string | null> {
	const head = await git(cwd, [
		"symbolic-ref",
		"--quiet",
		"--short",
		`refs/remotes/${remote}/HEAD`,
	]);
	if (head.code === 0) {
		const raw = head.stdout.trim();
		// Strip the `<remote>/` prefix by position, not by regex: a remote name
		// may contain regex metacharacters (dots are common), and building a
		// pattern from it would match more than the literal prefix.
		//
		// Only accept a value that actually carries the prefix. `refs/remotes/
		// <remote>/HEAD` is a symbolic ref whose target is repository
		// configuration, so it can point anywhere — `refs/heads/topic`, or
		// `upstream/main`. Using such a value as a branch name would query the
		// remote for `refs/heads/refs/heads/topic` and silently pick the wrong
		// base, or suppress the warning entirely. Anything unexpected falls
		// through to the `main`/`master` candidates.
		const prefix = `${remote}/`;
		if (raw.startsWith(prefix)) {
			const name = raw.slice(prefix.length);
			// The value is attacker-controlled (see isSafeRefName). Anything
			// option-shaped falls through to the `main`/`master` candidates
			// rather than reaching `git fetch` as a refspec.
			if (isSafeRefName(name)) return name;
		}
	}
	for (const candidate of ["main", "master"]) {
		const exists = await git(cwd, [
			"show-ref",
			"--verify",
			"--quiet",
			`refs/remotes/${remote}/${candidate}`,
		]);
		if (exists.code === 0) return candidate;
	}
	return null;
}

/** The remote a branch pushes to. */
export async function resolveRemote(
	git: GitRunner,
	cwd: string,
	branch: string,
): Promise<string> {
	const configured = await git(cwd, [
		"config",
		"--get",
		`branch.${branch}.remote`,
	]);
	const name = configured.stdout.trim();
	// Same argument-injection concern as the base name: a remote name reaches
	// `ls-remote` and `fetch` as argv. This is repository configuration rather
	// than remote-controlled data, so it is defence in depth, but a malformed
	// value should not silently become the remote.
	if (name && isSafeRefName(name)) return name;
	return "origin";
}

/**
 * The base branch's tip as the remote currently has it.
 *
 * `ls-remote` asks the remote without touching the local repository, so it
 * cannot be fooled by a stale tracking ref. When the tip is not yet in the
 * local object store the base is fetched — `merge-tree` needs the commit to
 * exist, so this is required, not an optimisation.
 */
export async function resolveBaseTip(
	git: GitRunner,
	cwd: string,
	remote: string,
	base: string,
): Promise<string | null> {
	const listed = await git(cwd, [
		"ls-remote",
		remote,
		`refs/heads/${base}`,
	]);
	if (listed.code !== 0) return null;
	const tip = listed.stdout.trim().split(/\s+/)[0];
	if (!tip || ZERO_SHA.test(tip)) return null;

	const present = await git(cwd, ["cat-file", "-e", `${tip}^{commit}`]);
	if (present.code === 0) return tip;

	const fetched = await git(cwd, [
		"fetch",
		"--no-tags",
		remote,
		base,
	]);
	if (fetched.code !== 0) return null;

	const nowPresent = await git(cwd, ["cat-file", "-e", `${tip}^{commit}`]);
	return nowPresent.code === 0 ? tip : null;
}

/**
 * Whether merging the base tip into the pushed commit would conflict.
 *
 * `merge-tree --write-tree` computes the merge entirely in the object
 * database: it does not touch the working tree, the index, or any branch. It
 * exits 1 on a conflict and 0 on a clean merge. Any other failure is
 * treated as "cannot tell", which the caller reads as silent.
 */
export async function mergeConflicts(
	git: GitRunner,
	cwd: string,
	baseTip: string,
	pushedSha: string,
): Promise<boolean | null> {
	const merged = await git(cwd, [
		"merge-tree",
		"--write-tree",
		baseTip,
		pushedSha,
	]);
	// A killed `merge-tree` exits on a signal, which the runner reports as
	// `code: 1` — the same code a real conflict produces. Without this check a
	// timeout would be reported to the pusher as a conflict that never
	// happened, which is the one wrong answer this guard must not give.
	if (merged.killed) return null;
	if (merged.code === 0) return false;
	if (merged.code === 1) return true;
	return null;
}

/** How many commits the pushed branch lacks from the base. */
export async function countBehind(
	git: GitRunner,
	cwd: string,
	baseTip: string,
	pushedSha: string,
): Promise<number | null> {
	const counted = await git(cwd, [
		"rev-list",
		"--count",
		`${pushedSha}..${baseTip}`,
	]);
	if (counted.code !== 0) return null;
	const n = Number.parseInt(counted.stdout.trim(), 10);
	return Number.isNaN(n) ? null : n;
}

/** What the check concluded about one pushed branch. */
export interface DivergenceVerdict {
	/** The branch was behind the base and the merge would conflict. */
	conflicts: boolean;
	/** Commits the branch lacks from the base. */
	behind: number;
	/** The base branch name, for the message. */
	base: string;
	/** The remote the base was read from. */
	remote: string;
}

/**
 * Decide whether one pushed branch needs a warning.
 *
 * Returns null when there is nothing to say: the branch is not behind, the
 * merge is clean, or the question could not be answered. A question that could
 * not be answered is silent on purpose — a warning on every offline push
 * trains the reader to ignore the guard, and the guard's only value is the
 * positive signal.
 */
export async function evaluateBranch(
	git: GitRunner,
	cwd: string,
	branch: PushedBranch,
): Promise<DivergenceVerdict | null> {
	const remote = await resolveRemote(git, cwd, branch.branch);
	const base = await resolveBaseBranch(git, cwd, remote);
	if (!base) return null;

	const baseTip = await resolveBaseTip(git, cwd, remote, base);
	if (!baseTip) return null;

	const behind = await countBehind(git, cwd, baseTip, branch.localSha);
	if (behind === null || behind === 0) return null;

	const conflicts = await mergeConflicts(git, cwd, baseTip, branch.localSha);
	if (conflicts !== true) return null;

	return { conflicts: true, behind, base, remote };
}

/**
 * Strip terminal control bytes from a value that came from git config.
 *
 * `branch.<name>.remote` is repository configuration, which is not a trusted
 * source: a cloned repository can carry any string there. Interpolated raw into
 * the warning it could inject a newline and forge extra output lines, or carry
 * an escape sequence. The warning is read by a human in a terminal, so the
 * safe move is to remove the bytes rather than trust the config.
 *
 * C0 controls, DEL, and C1 controls are all dropped; everything else is left
 * alone so a legitimate remote name survives. Newline is a C0 control, so it
 * goes too — that is the byte that would let a config value forge an extra
 * output line.
 */
function stripControlBytes(value: string): string {
	return value.replace(/[\x00-\x1F\x7F-\x9F]/g, "");
}

/** The warning text. Plain text: no ANSI, no control bytes. */
export function formatWarning(verdict: DivergenceVerdict): string {
	const behind = verdict.behind;
	const base = stripControlBytes(verdict.base);
	const remote = stripControlBytes(verdict.remote);
	// The suggested command is meant to be copied and pasted, and its words
	// came from git config and ref names — both attacker-influenced in a
	// cloned repository. Quote them so a name containing `;`, `$` or a space
	// cannot turn the suggestion into a different command.
	const quotedBase = shellQuote(base);
	const quotedRemote = shellQuote(remote);
	return [
		`push divergence: this branch is ${behind} commit(s) behind ${remote}/${base} and the merge conflicts.`,
		"Rebase before opening the PR:",
		`  git fetch ${quotedRemote} ${quotedBase} && git rebase ${quotedRemote}/${quotedBase}`,
		"Push is not blocked.",
	].join("\n");
}

/**
 * Read the whole of stdin.
 *
 * The hook's stdin carries the ref lines, and they must all be read before
 * the process exits — a partial read would miss a ref and silently skip a
 * branch. Resolves to an empty string when stdin is not readable, which the
 * caller reads as "nothing was pushed".
 */
export async function readStdin(): Promise<string> {
	if (process.stdin.isTTY) return "";
	const chunks: Buffer[] = [];
	try {
		for await (const chunk of process.stdin) {
			chunks.push(Buffer.from(chunk));
		}
	} catch {
		return "";
	}
	return Buffer.concat(chunks).toString();
}

/**
 * Run the check over the refs on stdin and print any warnings.
 *
 * Always returns 0. Git aborts a push when the hook fails, and this check
 * must never be the reason a push is refused. The exit code is returned
 * rather than forced with `process.exit`, so a test can call this without
 * ending the test process.
 */
export async function main(
	cwd: string,
	input: string,
	git: GitRunner = defaultRunner,
): Promise<number> {
	try {
		const branches = parsePushedRefs(input);
		// Bound the whole check, not just each git call. A push can carry many
		// refs, and each branch costs several git invocations; without a cap a
		// large push could hold the hook for minutes even though every
		// individual call times out. Past the cap the check stops and stays
		// silent — a warning is worth having, a slow push is not.
		//
		// The deadline is enforced twice: before each branch, and by clamping
		// every git call's timeout to the time remaining. Checking only
		// between branches would let one branch's several sequential calls
		// overrun the budget by tens of seconds.
		const deadline = Date.now() + OVERALL_BUDGET_MS;
		const bounded: GitRunner = async (callCwd, args) => {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return { stdout: "", stderr: "", code: 1 };
			return git(callCwd, args, remaining);
		};
		for (const branch of branches.slice(0, MAX_REFS_CHECKED)) {
			if (Date.now() >= deadline) break;
			const verdict = await evaluateBranch(bounded, cwd, branch);
			if (verdict) process.stderr.write(`${formatWarning(verdict)}\n`);
		}
	} catch {
		// A crash here would abort the push. Silence is the safe failure.
	}
	return 0;
}

/* The command entry point, when this file is run directly as
 * `bun extensions/lib/push-divergence.ts` by the pre-push hook. */
if (import.meta.main) {
	const cwd = process.cwd();
	const input = await readStdin();
	process.exit(await main(cwd, input));
}
