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

let cachedGhPath: string | undefined;

function ghPath(): string {
	if (cachedGhPath === undefined) {
		cachedGhPath = process.env.PI_PR_GUARD_GH ?? "gh";
	}
	return cachedGhPath;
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
						stderr: String(stderr ?? error.message),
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
