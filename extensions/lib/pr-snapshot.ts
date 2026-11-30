import { execFile } from "node:child_process";

// ---------------------------------------------------------------------------
// Pull request snapshot reader, shared by pr-merge-guard and any other
// extension that needs to know a PR's unresolved review threads and CI
// rollup state. Lives in lib/ so the second consumer does not have to copy
// it (issue #206).
// ---------------------------------------------------------------------------

export interface GhResult {
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
}

export type GhRunner = (args: string[], cwd: string | undefined) => Promise<GhResult>;

let cachedGhPath: string | undefined;

/**
 * Resolve the gh binary. Prefer PATH (which honors sandbox shims and user
 * installs) over a hard-coded path; PI_PR_GUARD_GH overrides for tests.
 * We deliberately do NOT use resolveExecutable here: it can pin a system
 * path (e.g. /usr/bin/gh) that the sandbox denies, bypassing the PATH shim
 * that actually works.
 */
function ghPath(): string {
	if (cachedGhPath === undefined) {
		cachedGhPath = process.env.PI_PR_GUARD_GH ?? "gh";
	}
	return cachedGhPath;
}

/** Default gh runner: execFile with a timeout, no shell. */
export const defaultRunGh: GhRunner = (args, cwd) =>
	new Promise<GhResult>((resolve) => {
		execFile(
			ghPath(),
			args,
			{ cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (error) {
					const code = typeof error.code === "number" ? error.code : null;
					resolve({ ok: false, code, stdout: String(stdout ?? ""), stderr: String(stderr ?? error.message) });
				} else {
					resolve({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
				}
			},
		);
	});

// ---------------------------------------------------------------------------
// PR URL parsing
// ---------------------------------------------------------------------------

const PR_URL_RE = /https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

/** Parse a GitHub PR URL into owner/repo/number, keeping the host for the host check. */
export function parsePrUrl(url: string): { owner: string; repo: string; number: number; host: string } | null {
	const m = PR_URL_RE.exec(url);
	if (!m) return null;
	const number = Number(m[3]);
	if (!Number.isInteger(number) || number <= 0) return null;
	const host = /https?:\/\/([^/]+)\//.exec(url)?.[1] ?? "github.com";
	return { owner: m[1], repo: m[2], number, host };
}

// ---------------------------------------------------------------------------
// Snapshot types + fetching
// ---------------------------------------------------------------------------

/** What a PR looks like from the remote's point of view. */
export interface PrSnapshot {
	number: number;
	state: string;
	isDraft: boolean;
	mergeable: string | null;
	mergeStateStatus: string | null;
	reviewDecision: string | null;
	headRefOid: string | null;
	url: string;
	/** Raw statusCheckRollup state (SUCCESS, PENDING, FAILURE, ...). */
	rollupState: string | null;
	/** Unresolved (non-outdated) review threads. */
	unresolvedThreads: number;
	/** True when the thread count hit the page cap and may be incomplete. */
	threadsTruncated: boolean;
}

/** The fields `resolveViaPrView` needs from a merge target. */
export interface PrSelectorTarget {
	selector?: string;
	repoOverride?: string;
	cwd: string;
	/** MergeTarget carries a human label; accepted here so callers can pass it through. */
	label?: string;
}

export interface ResolvedPr {
	owner: string;
	repo: string;
	number: number;
}

export function parseRepoOverride(s: string): { owner: string; repo: string } | null {
	const parts = s.split("/").filter((p) => p.length > 0);
	if (parts.length === 2) return { owner: parts[0], repo: parts[1] };
	if (parts.length === 3) return { owner: parts[1], repo: parts[2] };
	return null;
}

export async function resolveViaPrView(target: PrSelectorTarget, runGh: GhRunner): Promise<ResolvedPr | { error: string }> {
	const args = ["pr", "view"];
	if (target.selector !== undefined) args.push(target.selector);
	args.push("--json", "number,url");
	if (target.repoOverride) args.push("-R", target.repoOverride);
	const res = await runGh(args, target.cwd);
	if (!res.ok) {
		return { error: `gh pr view failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
	}
	let data: { number?: unknown; url?: unknown };
	try {
		data = JSON.parse(res.stdout) as { number?: unknown; url?: unknown };
	} catch {
		return { error: "gh pr view returned non-JSON output" };
	}
	const number = Number(data.number);
	const url = typeof data.url === "string" ? data.url : "";
	const parsed = parsePrUrl(url);
	if (!Number.isInteger(number) || number <= 0 || !parsed) {
		return { error: "could not resolve PR number/repo from gh pr view output" };
	}
	return { owner: parsed.owner, repo: parsed.repo, number };
}

export const THREADS_PAGE = 100;
export const THREADS_MAX_PAGES = 10; // 1000-thread cap, matching @henryqw/pi-pr

export interface SnapshotResult {
	snapshot?: PrSnapshot;
	error?: string;
}

/** Fetch a PR snapshot (fields + rollup + paginated unresolved-thread count). Exported for tests. */
export async function fetchSnapshot(owner: string, repo: string, number: number, runGh: GhRunner): Promise<SnapshotResult> {
	let cursor: string | null = null;
	let unresolved = 0;
	let truncated = false;
	let baseFields: Omit<PrSnapshot, "unresolvedThreads" | "threadsTruncated" | "rollupState"> | null = null;

	for (let page = 0; page < THREADS_MAX_PAGES; page++) {
		const query =
			"query($owner:String!,$repo:String!,$number:Int!,$cursor:String){" +
			"repository(owner:$owner,name:$repo){pullRequest(number:$number){" +
			"number state isDraft mergeable mergeStateStatus reviewDecision headRefOid url " +
			`reviewThreads(first:${THREADS_PAGE},after:$cursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}` +
			"}}}";
		const args = [
			"api", "graphql",
			"-f", `query=${query}`,
			"-F", `owner=${owner}`,
			"-F", `repo=${repo}`,
			"-F", `number=${number}`,
		];
		if (cursor !== null) args.push("-f", `cursor=${cursor}`);
		const res = await runGh(args, undefined);
		if (!res.ok) {
			return { error: `gh api graphql failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
		}
		let data: {
			data?: {
				repository?: {
					pullRequest?: {
						number?: number; state?: string; isDraft?: boolean;
						mergeable?: string | null; mergeStateStatus?: string | null;
						reviewDecision?: string | null; headRefOid?: string | null; url?: string;
						reviewThreads?: {
							nodes?: { isResolved?: boolean }[];
							pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
						};
					} | null;
				} | null;
			};
			errors?: { message?: string }[];
		};
		try {
			data = JSON.parse(res.stdout) as typeof data;
		} catch {
			return { error: "gh api graphql returned non-JSON output" };
		}
		if (data.errors && data.errors.length > 0) {
			return { error: `GitHub GraphQL error: ${(data.errors[0]?.message ?? "unknown").slice(0, 300)}` };
		}
		const pr = data.data?.repository?.pullRequest;
		if (!pr) return { error: "PR not found (null pullRequest)" };
		if (baseFields === null) {
			baseFields = {
				number: Number(pr.number ?? number),
				state: String(pr.state ?? ""),
				isDraft: Boolean(pr.isDraft),
				mergeable: pr.mergeable ?? null,
				mergeStateStatus: pr.mergeStateStatus ?? null,
				reviewDecision: pr.reviewDecision ?? null,
				headRefOid: pr.headRefOid ?? null,
				url: String(pr.url ?? ""),
			};
		}
		const threads = pr.reviewThreads;
		const nodes = threads?.nodes ?? [];
		for (const n of nodes) if (n.isResolved === false) unresolved++;
		const pageInfo = threads?.pageInfo;
		if (!pageInfo?.hasNextPage) {
			return finishSnapshot(owner, repo, number, baseFields, unresolved, false, runGh);
		}
		cursor = pageInfo.endCursor ?? null;
		if (cursor === null) {
			truncated = true;
			break;
		}
	}
	// Exhausted max pages with more threads remaining.
	truncated = true;
	if (!baseFields) return { error: "PR snapshot has no base fields" };
	return finishSnapshot(owner, repo, number, baseFields, unresolved, true, runGh);
}

type BaseFields = Omit<PrSnapshot, "unresolvedThreads" | "threadsTruncated" | "rollupState">;

/** Attach the CI rollup to the collected fields; a rollup read failure fails
 * the whole snapshot so the merge guard stays fail-closed. */
async function finishSnapshot(
	owner: string,
	repo: string,
	number: number,
	baseFields: BaseFields,
	unresolvedThreads: number,
	threadsTruncated: boolean,
	runGh: GhRunner,
): Promise<SnapshotResult> {
	const rollup = await fetchRollupState(owner, repo, number, baseFields.headRefOid, runGh);
	if ("error" in rollup) return { error: rollup.error };
	return { snapshot: { ...baseFields, rollupState: rollup.state, unresolvedThreads, threadsTruncated } };
}

// ---------------------------------------------------------------------------
// Check rollup state — kept separate from the threads query so a PAT without
// checks:read cannot fail the whole PR snapshot.
// ---------------------------------------------------------------------------

/**
 * Read the PR's CI rollup state. Prefers GraphQL `statusCheckRollup{state}`
 * (a minimal query — the contexts-expanded rollup 403s on fine-grained PATs).
 * When GraphQL fails or answers incompletely, falls back to REST check-runs +
 * commit status on the head SHA and merges them the way the rollup does.
 * `{state:null}` means the PR verifiably has no checks; `{error}` means the
 * state could not be read and the caller must fail closed.
 */
async function fetchRollupState(
	owner: string,
	repo: string,
	number: number,
	headSha: string | null,
	runGh: GhRunner,
): Promise<{ state: string | null } | { error: string }> {
	const gql =
		"query($owner:String!,$repo:String!,$number:Int!){" +
		"repository(owner:$owner,name:$repo){pullRequest(number:$number){statusCheckRollup{state}}}}";
	const res = await runGh(
		["api", "graphql", "-f", `query=${gql}`, "-F", `owner=${owner}`, "-F", `repo=${repo}`, "-F", `number=${number}`],
		undefined,
	);
	if (res.ok) {
		try {
			const data = JSON.parse(res.stdout) as {
				data?: {
					repository?: {
						pullRequest?: ({ statusCheckRollup?: { state?: string | null } | null } & { statusCheckRollup?: unknown }) | null;
					} | null;
				};
				errors?: { message?: string }[];
			};
			if (!data.errors?.length) {
				const pullRequest = data.data?.repository?.pullRequest;
				// Only an explicit `statusCheckRollup: null` on an existing PR
				// proves the PR has no checks. A missing field, a missing PR or
				// an unexpected shape is an incomplete answer, not an absence:
				// fall through to REST rather than report "no checks".
				if (pullRequest && "statusCheckRollup" in pullRequest) {
					const rollup = pullRequest.statusCheckRollup as { state?: string | null } | null;
					if (rollup === null) return { state: null };
					const state = rollup.state;
					// Only a state the evaluator understands may pass through:
					// an unknown state would add no CI-blocking reason and let
					// the merge through. Anything else goes to the REST path.
					if (typeof state === "string" && KNOWN_ROLLUP_STATES.has(state)) return { state };
				}
			}
		} catch {
			// Non-JSON — fall through to REST.
		}
	}

	if (!headSha) return { error: "PR head SHA unknown; cannot read check status" };
	const [runsRes, statusRes] = await Promise.all([
		runGh(["api", `repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`], undefined),
		runGh(["api", `repos/${owner}/${repo}/commits/${headSha}/status`], undefined),
	]);
	if (!runsRes.ok || !statusRes.ok) {
		const detail = [runsRes, statusRes].filter((r) => !r.ok).map((r) => r.stderr || r.stdout || `exit ${r.code}`).join("; ");
		return { error: `could not read check status: ${detail.trim().slice(0, 300)}` };
	}
	const fromRuns = checkRunsState(runsRes.stdout);
	const fromStatus = commitStatusState(statusRes.stdout);
	// A parse failure is not an absence of checks: fail closed instead.
	if (fromRuns === "invalid" || fromStatus === "invalid") {
		return { error: "could not read check status: unreadable response from GitHub" };
	}
	if (fromRuns === null && fromStatus === null) return { state: null }; // both endpoints answered: verifiably no checks
	return { state: mergeRollupStates(fromRuns, fromStatus) };
}

/**
 * The rollup states the merge evaluator understands. SUCCESS carries no CI
 * reason; PENDING/EXPECTED block as ci-pending; FAILURE/ERROR block as
 * ci-failing. Any other state is treated as unreadable.
 */
const KNOWN_ROLLUP_STATES = new Set(["SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR"]);

/**
 * Derive SUCCESS/PENDING/FAILURE from `commits/{sha}/check-runs`.
 * `null` = the commit has no check runs; `"invalid"` = the response could not
 * be read (bad JSON, unexpected shape, missing or inconsistent count, or a
 * truncated first page) and must not be mistaken for "no checks".
 */
function checkRunsState(stdout: string): string | null | "invalid" {
	let body: { total_count?: number; check_runs?: { status?: string; conclusion?: string | null }[] };
	try {
		body = JSON.parse(stdout) as typeof body;
	} catch {
		return "invalid";
	}
	if (!body || typeof body !== "object") return "invalid";
	if (!Array.isArray(body.check_runs)) return "invalid";
	if (typeof body.total_count !== "number") return "invalid";
	const runs = body.check_runs;
	const total = body.total_count;
	// The count must match the page exactly: a smaller page hides runs, a
	// larger count means the page was truncated.
	if (total !== runs.length) return "invalid";
	if (total === 0) return null;
	let pending = false;
	let failed = false;
	for (const run of runs) {
		// A null (or non-object) entry would make `run.status` throw, escaping
		// fetchSnapshot instead of failing closed through SnapshotResult.
		if (!run || typeof run !== "object") return "invalid";
		if (run.status !== "completed") { pending = true; continue; }
		const c = run.conclusion;
		if (c === "success" || c === "neutral" || c === "skipped") continue;
		failed = true;
	}
	if (pending) return "PENDING";
	return failed ? "FAILURE" : "SUCCESS";
}

/**
 * Derive state from `commits/{sha}/status` (combined commit status).
 * `null` = the commit has no statuses; `"invalid"` = unreadable response.
 */
function commitStatusState(stdout: string): string | null | "invalid" {
	let body: { state?: string; total_count?: number; statuses?: unknown[] };
	try {
		body = JSON.parse(stdout) as typeof body;
	} catch {
		return "invalid";
	}
	if (!body || typeof body !== "object") return "invalid";
	if (!Array.isArray(body.statuses)) return "invalid";
	if (typeof body.total_count !== "number") return "invalid";
	if (body.total_count !== body.statuses.length) return "invalid";
	if (body.total_count === 0) return null;
	const s = (body.state ?? "").toUpperCase();
	return s === "SUCCESS" || s === "PENDING" || s === "FAILURE" || s === "ERROR" ? s : "invalid";
}

/** Merge check-runs and commit-status states the way statusCheckRollup does:
 * pending wins, then failure, then success. Anything unrecognized is
 * treated as failure, so an unknown state cannot read as green. */
function mergeRollupStates(a: string | null, b: string | null): string {
	if (a === "PENDING" || b === "PENDING") return "PENDING";
	if (a === "FAILURE" || a === "ERROR" || b === "FAILURE" || b === "ERROR") return "FAILURE";
	if (a === "SUCCESS" || a === null || b === "SUCCESS" || b === null) return "SUCCESS";
	return "FAILURE";
}

// ---------------------------------------------------------------------------
// Branch → open PR lookup (issue #208)
// ---------------------------------------------------------------------------

/**
 * What a branch-to-PR lookup found. `none` covers both "no PR at all" and
 * "only closed/merged PRs" because the query filters `--state open`.
 */
export type BranchPrLookup =
	| { kind: "found"; number: number; owner: string; repo: string }
	| { kind: "none" }
	| { kind: "error"; error: string };

/**
 * Resolve a pushed branch to its open pull request.
 *
 * `branch` is the remote side of the push refspec (see
 * `pushDestinationRef` in git-trunk-commit-guard.ts): `main` for
 * `feature:main`, `refs/heads/new` for `HEAD:refs/heads/new`. A leading
 * `refs/heads/` is stripped because `gh pr list --head` wants a branch name.
 *
 * The gh CLI runs in `cwd` so it resolves the repository from that checkout's
 * remote, exactly like the push site's own `git push <remote>` would. Every
 * failure mode — missing gh binary, auth, network, non-GitHub remote, bad
 * output — returns `{ kind: "error" }`; nothing throws, so a caller on the
 * push path can swallow it.
 */
/** The owner/repo the cwd's checkout points at, per the gh CLI. */
async function repoOfCwd(
	cwd: string | undefined,
	runGh: GhRunner,
): Promise<{ owner: string; repo: string } | null> {
	const res = await runGh(["repo", "view", "--json", "owner,name"], cwd);
	if (!res.ok) return null;
	try {
		const data = JSON.parse(res.stdout) as { owner?: { login?: unknown }; name?: unknown };
		const owner = typeof data.owner?.login === "string" ? data.owner.login : "";
		const name = typeof data.name === "string" ? data.name : "";
		if (!owner || !name) return null;
		return { owner, repo: name };
	} catch {
		return null;
	}
}

export async function resolveOpenPrForBranch(
	branch: string,
	cwd: string | undefined,
	runGh: GhRunner,
): Promise<BranchPrLookup> {
	const name = branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch;
	if (name.length === 0) return { kind: "none" };
	const res = await runGh(
		["pr", "list", "--head", name, "--state", "open", "--json", "number,url", "--limit", "1"],
		cwd,
	);
	if (!res.ok) {
		return { kind: "error", error: `gh pr list failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}` };
	}
	let data: unknown;
	try {
		data = JSON.parse(res.stdout);
	} catch {
		return { kind: "error", error: "gh pr list returned non-JSON output" };
	}
	if (!Array.isArray(data)) {
		return { kind: "error", error: "gh pr list returned a non-array result" };
	}
	for (const entry of data) {
		const number = Number((entry as { number?: unknown })?.number);
		if (!Number.isInteger(number) || number <= 0) continue;
		const url = typeof (entry as { url?: unknown }).url === "string" ? (entry as { url: string }).url : "";
		const parsed = parsePrUrl(url);
		if (parsed) return { kind: "found", number, owner: parsed.owner, repo: parsed.repo };
		// gh always reports a URL, but if it ever does not, fall back to the
		// repository the cwd points at — the same one the push targets.
		const repo = await repoOfCwd(cwd, runGh);
		if (repo) return { kind: "found", number, owner: repo.owner, repo: repo.repo };
		return { kind: "error", error: `could not resolve the repository of PR #${number}` };
	}
	if (data.length === 0) return { kind: "none" };
	return { kind: "error", error: "gh pr list returned entries without a usable number" };
}
