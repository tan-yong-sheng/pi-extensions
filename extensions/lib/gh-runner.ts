import { execFile } from "node:child_process";

// ---------------------------------------------------------------------------
// Shared `gh` process runner. Every extension that shells out to the GitHub
// CLI resolves the binary the same way: bare `gh` on PATH first (sandbox
// shims and user installs win), with PI_PR_GUARD_GH as the test/override
// hook. We deliberately do NOT use resolveExecutable here: it can pin a
// system path (e.g. /usr/bin/gh) that the sandbox denies, bypassing the PATH
// shim that actually works.
// ---------------------------------------------------------------------------

export interface GhResult {
	ok: boolean;
	code: number | null;
	stdout: string;
	stderr: string;
}

export type GhRunner = (
	args: string[],
	cwd: string | undefined,
) => Promise<GhResult>;

export interface GhRunOptions {
	/** Per-call timeout; defaults to the merge-guard's 30s budget. */
	timeoutMs?: number;
	maxBuffer?: number;
	/** Extra environment for this call only (e.g. GH_HOST). */
	env?: Record<string, string>;
}

/** Timeout for an advisory `gh` call: a slow network must not delay the
 * result the caller is about to hand back to the user. */
export const ADVISORY_GH_TIMEOUT_MS = 5000;

/** Buffer for an advisory `gh` call: the callers read one PR's metadata. */
export const ADVISORY_GH_MAX_BUFFER = 1024 * 1024;

/**
 * The advisory result shape: what a caller needs to decide, without the
 * exit code the merge guard reasons about.
 */
export interface AdvisoryGhResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

/**
 * An advisory `gh` runner: `gh` with a short leash, called with the
 * arguments and the working directory, plus an optional per-call
 * environment.
 */
export type AdvisoryGhRunner = (
	args: string[],
	cwd: string,
	env?: Record<string, string>,
) => Promise<AdvisoryGhResult>;

/**
 * Run `gh` on the advisory leash. Every hook that only needs to know
 * whether the call worked shares this one runner, so the timeout, the
 * buffer, and the binary resolution are stated once.
 */
export async function runAdvisoryGh(
	args: string[],
	cwd: string,
	env?: Record<string, string>,
): Promise<AdvisoryGhResult> {
	const result = await runGh(args, cwd, {
		timeoutMs: ADVISORY_GH_TIMEOUT_MS,
		maxBuffer: ADVISORY_GH_MAX_BUFFER,
		env,
	});
	return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
}

function ghPath(): string {
	return process.env.PI_PR_GUARD_GH ?? "gh";
}

/** Run `gh` with execFile (no shell) and a bounded buffer. */
export function runGh(
	args: string[],
	cwd: string | undefined,
	options: GhRunOptions = {},
): Promise<GhResult> {
	return new Promise<GhResult>((resolve) => {
		execFile(
			ghPath(),
			args,
			{
				cwd,
				timeout: options.timeoutMs ?? 30_000,
				maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
				encoding: "utf8",
				env: options.env ? { ...process.env, ...options.env } : process.env,
			},
			(error, stdout, stderr) => {
				if (error) {
					const code = typeof error.code === "number" ? error.code : null;
					resolve({
						ok: false,
						code,
						stdout: String(stdout ?? ""),
						stderr: String(stderr || error.message),
					});
				} else {
					resolve({
						ok: true,
						code: 0,
						stdout: String(stdout ?? ""),
						stderr: String(stderr ?? ""),
					});
				}
			},
		);
	});
}

/** Default runner shape used by pr-merge-guard and lib/pr-snapshot callers. */
export const defaultRunGh: GhRunner = (args, cwd) => runGh(args, cwd);
